// Offline media engines: ComfyUI (SD 1.5 / SDXL / Flux / AnimateDiff / SVD / Wan / CogVideoX workflows),
// AUTOMATIC1111 / Forge (txt2img API) and an FFmpeg storyboard video synthesiser.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import type { ImageRequest, VideoRequest, MediaResult } from './common';
import { poll, extFromMime, sizeFor, aspectOf, ASPECTS, reportProgress, hasProgressListener } from './common';
import { ratioOf, planLocal, nativeBase, LocalPlan, imageDims } from './quality';
import { a1111Sampler, a1111Scheduler } from './profile';

const trim = (u: string) => u.replace(/\/+$/, '');

// ------------------------------------------------------------------ status
export async function comfyAvailable(url: string): Promise<boolean> {
  try { const r = await fetch(trim(url) + '/system_stats', { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
}
export async function a1111Available(url: string): Promise<boolean> {
  try { const r = await fetch(trim(url) + '/sdapi/v1/options', { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
}

// ------------------------------------------------------------------ ComfyUI
/** A ComfyUI combo input's choices: old format [[...choices], {...}], new format ["COMBO", { options: [...] }]. */
export function comboOptions(spec: any): string[] {
  if (!Array.isArray(spec)) return [];
  if (Array.isArray(spec[0])) return spec[0].filter((x: unknown) => typeof x === 'string');
  const opts = spec[1]?.options;
  return Array.isArray(opts) ? opts.filter((x: unknown) => typeof x === 'string') : [];
}

export async function comfyCheckpoints(url: string): Promise<string[]> {
  try {
    const j: any = await (await fetch(trim(url) + '/object_info/CheckpointLoaderSimple', { signal: AbortSignal.timeout(4000) })).json();
    return comboOptions(j?.CheckpointLoaderSimple?.input?.required?.ckpt_name);
  } catch { return []; }
}

/** Default text-to-image graph (ComfyUI API format) for SD 1.5 / SDXL checkpoints. */
export interface SamplerTune { cfg?: number; sampler?: string; scheduler?: string }
export function comfyTxt2ImgGraph(ckpt: string, r: ImageRequest, tune: SamplerTune = {}) {
  const sdxl = /xl|sdxl|pony|illustrious/i.test(ckpt);
  return {
    '3': { class_type: 'KSampler', inputs: { seed: r.seed, steps: r.steps, cfg: tune.cfg ?? (sdxl ? 6 : 7), sampler_name: tune.sampler ?? 'euler_ancestral', scheduler: tune.scheduler ?? 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: r.width, height: r.height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: r.prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: r.negative, clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'SAMMI', images: ['8', 0] } },
  };
}

/**
 * Fill a user-exported ComfyUI workflow (File → Export (API)) with values.
 * Placeholders: "{{prompt}}", "{{negative}}", "{{seed}}", "{{width}}", "{{height}}", "{{steps}}", "{{frames}}", "{{seconds}}".
 * A string that is exactly a numeric placeholder becomes a number.
 */
export function fillWorkflow(graph: unknown, vars: Record<string, string | number>): any {
  const walk = (v: any): any => {
    if (typeof v === 'string') {
      const exact = v.match(/^\{\{(\w+)\}\}$/);
      if (exact && exact[1] in vars) return vars[exact[1]];
      return v.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(graph);
}

/** First output file of a finished ComfyUI history entry (images / gifs / videos). */
export function comfyFirstOutput(hist: any, prefer: 'image' | 'video'): { filename: string; subfolder: string; type: string } | null {
  const outs = Object.values(hist?.outputs ?? {}) as any[];
  const all: { filename: string; subfolder: string; type: string }[] = [];
  for (const o of outs) for (const key of ['videos', 'gifs', 'images']) for (const f of o?.[key] ?? []) if (f?.filename) all.push({ filename: f.filename, subfolder: f.subfolder ?? '', type: f.type ?? 'output' });
  const isVid = (f: { filename: string }) => /\.(mp4|webm|gif|webp|mov)$/i.test(f.filename);
  return (prefer === 'video' ? all.find(isVid) : all.find((f) => !/\.(mp4|webm|mov)$/i.test(f.filename))) ?? all[0] ?? null;
}

/**
 * Step progress from ComfyUI: it sends {type:'progress', data:{value, max, prompt_id}} over /ws to the client that queued
 * the job. Connected only while someone is listening (withProgress); if the socket cannot open, progress falls back to
 * elapsed time. Returns the latest reading and a close function.
 */
export async function comfyProgressSocket(base: string, clientId: string, Ws: any = (globalThis as any).WebSocket): Promise<{ latest: (promptId: string) => { value: number; max: number } | undefined; close: () => void }> {
  const none = { latest: () => undefined, close: () => undefined };
  if (typeof Ws !== 'function') return none;
  const seen = new Map<string, { value: number; max: number }>();
  let ws: any;
  try {
    ws = new Ws(base.replace(/^http/i, 'ws') + '/ws?clientId=' + encodeURIComponent(clientId));
    const opened = await new Promise<boolean>((res) => {
      const t = setTimeout(() => res(false), 2000);
      ws.addEventListener('open', () => { clearTimeout(t); res(true); });
      ws.addEventListener('error', () => { clearTimeout(t); res(false); });
    });
    if (!opened) { try { ws.close(); } catch { /* ignore */ } return none; }
    ws.addEventListener('message', (ev: any) => {
      if (typeof ev.data !== 'string') return; // binary frames are preview images
      try {
        const m = JSON.parse(ev.data);
        if (m?.type === 'progress' && Number.isFinite(m.data?.value) && Number.isFinite(m.data?.max) && m.data.max > 0) seen.set(String(m.data.prompt_id ?? ''), { value: m.data.value, max: m.data.max });
      } catch { /* not JSON */ }
    });
  } catch { return none; }
  return { latest: (id) => seen.get(id) ?? seen.get(''), close: () => { try { ws.close(); } catch { /* ignore */ } } };
}

export async function comfyRun(url: string, graph: any, prefer: 'image' | 'video', timeoutMs: number, signal?: AbortSignal, onTick?: (s: number) => void) {
  const base = trim(url);
  const listening = hasProgressListener();
  const clientId = listening ? 'sammi-' + Math.random().toString(36).slice(2, 10) : 'sammi';
  const sock = listening ? await comfyProgressSocket(base, clientId) : null;
  let out: Awaited<ReturnType<typeof comfyFirstOutput>> | null | undefined;
  try {
    const r = await fetch(base + '/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: clientId }), signal });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.prompt_id) throw new Error('ComfyUI rejected the workflow: ' + JSON.stringify(j.error ?? j.node_errors ?? j).slice(0, 300));
    const id = j.prompt_id as string;
    const tick = (s: number) => {
      onTick?.(s);
      const p = sock?.latest(id);
      reportProgress(p ? { engine: 'ComfyUI', elapsedS: s, step: p.value, steps: p.max, percent: Math.round((p.value / p.max) * 100) } : { engine: 'ComfyUI', elapsedS: s });
    };
    try {
      out = await poll(async () => {
        const h: any = await (await fetch(`${base}/history/${id}`, { signal })).json().catch(() => ({}));
        const entry = h?.[id];
        if (!entry) return undefined;
        if (entry.status?.status_str === 'error') throw new Error('ComfyUI job failed: ' + JSON.stringify(entry.status?.messages ?? '').slice(0, 300));
        return comfyFirstOutput(entry, prefer) ?? (entry.status?.completed ? null : undefined);
      }, { everyMs: 1000, timeoutMs, signal, onTick: tick });
    } catch (e) {
      // Cancelled or timed out: stop the job inside ComfyUI too, so the GPU is not left rendering a picture nobody will see.
      await comfyStopJob(base, id).catch(() => undefined);
      throw e;
    }
  } finally { sock?.close(); }
  if (!out) throw new Error('ComfyUI finished but produced no output file (does the workflow end with a Save node?).');
  const v = await fetch(`${base}/view?filename=${encodeURIComponent(out.filename)}&subfolder=${encodeURIComponent(out.subfolder)}&type=${encodeURIComponent(out.type)}`, { signal });
  if (!v.ok) throw new Error('could not download ComfyUI output');
  return { buf: Buffer.from(await v.arrayBuffer()), ext: path.extname(out.filename).slice(1) || extFromMime(v.headers.get('content-type'), prefer === 'video' ? 'mp4' : 'png') };
}

/**
 * Stop one ComfyUI job: remove it from the pending queue, or interrupt it if it is the one running.
 * Only this job is touched — another client's running job is never interrupted.
 */
export async function comfyStopJob(url: string, promptId: string, fetchImpl: typeof fetch = fetch): Promise<'removed' | 'interrupted' | 'not-found'> {
  const base = trim(url);
  const q: any = await (await fetchImpl(base + '/queue', { signal: AbortSignal.timeout(5000) })).json().catch(() => ({}));
  const has = (list: any) => Array.isArray(list) && list.some((item: any) => Array.isArray(item) && item[1] === promptId);
  const post = (p: string, body: unknown) => fetchImpl(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  if (has(q?.queue_running)) { await post('/interrupt', { prompt_id: promptId }); return 'interrupted'; }
  if (has(q?.queue_pending)) { await post('/queue', { delete: [promptId] }); return 'removed'; }
  return 'not-found';
}

/** Upscale models ComfyUI can see (models/upscale_models). */
export async function comfyUpscalers(url: string): Promise<string[]> {
  try {
    const j: any = await (await fetch(trim(url) + '/object_info/UpscaleModelLoader', { signal: AbortSignal.timeout(4000) })).json();
    return comboOptions(j?.UpscaleModelLoader?.input?.required?.model_name);
  } catch { return []; }
}

/** Prefer a general-purpose 4× ESRGAN model. */
export function pickUpscaler(list: string[]): string | undefined {
  return list.find((m) => /realesrgan_x4plus\.|x4plus\.pth/i.test(m)) ?? list.find((m) => /4x|x4/i.test(m)) ?? list[0];
}

/**
 * Full local pipeline in one ComfyUI job: base pass → optional hires-fix pass (latent ×1.5, denoise 0.45)
 * → optional 4× model upscale (tiled internally by ComfyUI) → exact Lanczos resize to the target → save.
 * Node ids 5 (latent) and 6 (positive prompt) are stable for callers/tests.
 */
export function comfyPipelineGraph(ckpt: string, r: ImageRequest, plan: LocalPlan, o: { tune?: SamplerTune; upscaler?: string }) {
  const sdxl = /xl|sdxl|pony|illustrious/i.test(ckpt);
  const tune = o.tune ?? {};
  const g: Record<string, any> = {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: plan.base.width, height: plan.base.height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: r.prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: r.negative, clip: ['4', 1] } },
    '3': { class_type: 'KSampler', inputs: { seed: r.seed, steps: r.steps, cfg: tune.cfg ?? (sdxl ? 6 : 7), sampler_name: tune.sampler ?? 'euler_ancestral', scheduler: tune.scheduler ?? 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
  };
  let latent: [string, number] = ['3', 0];
  if (plan.hires > 1) {
    g['10'] = { class_type: 'LatentUpscaleBy', inputs: { upscale_method: 'bislerp', scale_by: Number(plan.hires.toFixed(3)), samples: latent } };
    g['11'] = { class_type: 'KSampler', inputs: { seed: r.seed + 1, steps: Math.max(10, Math.round(r.steps * 0.6)), cfg: tune.cfg ?? (sdxl ? 6 : 7), sampler_name: tune.sampler ?? 'euler_ancestral', scheduler: tune.scheduler ?? 'normal', denoise: 0.45, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['10', 0] } };
    latent = ['11', 0];
  }
  g['8'] = { class_type: 'VAEDecode', inputs: { samples: latent, vae: ['4', 2] } };
  let image: [string, number] = ['8', 0];
  if (plan.upscale === 'model' && o.upscaler) {
    g['12'] = { class_type: 'UpscaleModelLoader', inputs: { model_name: o.upscaler } };
    g['13'] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['12', 0], image } };
    image = ['13', 0];
  }
  if (plan.upscale !== 'none') {
    g['14'] = { class_type: 'ImageScale', inputs: { upscale_method: 'lanczos', width: plan.target.width, height: plan.target.height, crop: 'center', image } };
    image = ['14', 0];
  }
  g['9'] = { class_type: 'SaveImage', inputs: { filename_prefix: 'SAMMI', images: image } };
  return g;
}

/** Upscale-only job for an existing picture (cloud/free results, "upscale this to 4K"). */
export function comfyUpscaleGraph(uploaded: string, target: { width: number; height: number }, upscaler?: string) {
  const g: Record<string, any> = { '1': { class_type: 'LoadImage', inputs: { image: uploaded } } };
  let image: [string, number] = ['1', 0];
  if (upscaler) {
    g['2'] = { class_type: 'UpscaleModelLoader', inputs: { model_name: upscaler } };
    g['3'] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['2', 0], image } };
    image = ['3', 0];
  }
  g['4'] = { class_type: 'ImageScale', inputs: { upscale_method: 'lanczos', width: target.width, height: target.height, crop: 'center', image } };
  g['5'] = { class_type: 'SaveImage', inputs: { filename_prefix: 'SAMMI_up', images: ['4', 0] } };
  return g;
}

export async function comfyUpload(url: string, buf: Buffer, ext: string, signal?: AbortSignal): Promise<string> {
  const fd = new FormData();
  fd.append('image', new Blob([new Uint8Array(buf)], { type: ext === 'png' ? 'image/png' : 'image/jpeg' }), `sammi_in_${Date.now()}.${ext}`);
  fd.append('overwrite', 'true');
  const r = await fetch(trim(url) + '/upload/image', { method: 'POST', body: fd, signal });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.name) throw new Error('ComfyUI upload failed');
  return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
}

/** AI-upscale an existing image with ComfyUI's upscaler to an exact size. */
export async function comfyUpscale(url: string, src: { buf: Buffer; ext: string }, target: { width: number; height: number }, signal?: AbortSignal): Promise<{ buf: Buffer; ext: string; upscaler: string | null }> {
  const up = pickUpscaler(await comfyUpscalers(url)) ?? null;
  const name = await comfyUpload(url, src.buf, src.ext, signal);
  const o = await comfyRun(url, comfyUpscaleGraph(name, target, up ?? undefined), 'image', 10 * 60_000, signal);
  return { ...o, upscaler: up };
}

export interface ComfyImageOpts { checkpoint?: string; workflowFile?: string; tune?: SamplerTune; lowMemory?: boolean; baseOverride?: number; noHires?: boolean; signal?: AbortSignal; onTick?: (s: number) => void; onPlan?: (p: LocalPlan, ckpt: string, upscaler?: string) => void }

export async function comfyImage(url: string, r: ImageRequest, opts: ComfyImageOpts): Promise<MediaResult> {
  const target = r.target ?? { width: r.width, height: r.height };
  if (opts.workflowFile) {
    // a user workflow decides its own pipeline; we only fill the placeholders with the delivered size
    const graph = fillWorkflow(JSON.parse(fs.readFileSync(opts.workflowFile, 'utf8')), { prompt: r.prompt, negative: r.negative, seed: r.seed, width: target.width, height: target.height, steps: r.steps });
    const o = await comfyRun(url, graph, 'image', 15 * 60_000, opts.signal, opts.onTick);
    return { ...o, engine: 'ComfyUI · ' + path.basename(opts.workflowFile) };
  }
  const ckpts = await comfyCheckpoints(url);
  const ckpt = opts.checkpoint && ckpts.includes(opts.checkpoint) ? opts.checkpoint : ckpts[0];
  if (!ckpt) throw new Error('ComfyUI has no checkpoints. Run “Install & Calibrate Local Image Engine”, or put a model in ComfyUI/models/checkpoints.');
  const upscaler = pickUpscaler(await comfyUpscalers(url));
  const plan = planLocal(target, nativeBase(ckpt), { upscaler: !!upscaler, lowMemory: !!opts.lowMemory, baseOverride: opts.baseOverride, noHires: opts.noHires });
  opts.onPlan?.(plan, ckpt, upscaler);
  const graph = comfyPipelineGraph(ckpt, r, plan, { tune: opts.tune, upscaler });
  const o = await comfyRun(url, graph, 'image', 20 * 60_000, opts.signal, opts.onTick);
  const how = [plan.hires > 1 ? `hires ×${plan.hires.toFixed(2)}` : '', plan.upscale === 'model' ? `AI-upscaled (${upscaler!.replace(/\.(pth|safetensors)$/i, '')})` : plan.upscale === 'lanczos' ? 'resampled' : ''].filter(Boolean).join(', ');
  return { ...o, engine: 'ComfyUI · ' + ckpt.replace(/\.(safetensors|ckpt)$/i, '') + (how ? ` · ${how}` : ''), width: target.width, height: target.height, method: plan.upscale === 'model' ? 'ai-upscale' : plan.upscale === 'lanczos' ? 'resampled' : 'native', native: plan.decoded };
}

/** Exact-size Lanczos resize (fill + centre crop) with FFmpeg — the non-AI fallback, always labelled as such. */
export async function lanczosResize(src: { buf: Buffer; ext: string }, target: { width: number; height: number }, signal?: AbortSignal): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-rs-'));
  try {
    const inp = path.join(dir, 'in.' + (src.ext || 'png')), out = path.join(dir, 'out.png');
    fs.writeFileSync(inp, src.buf);
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', inp, '-vf', `scale=${target.width}:${target.height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${target.width}:${target.height}`, '-frames:v', '1', out], signal, 120_000);
    return fs.readFileSync(out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export async function comfyVideo(url: string, r: VideoRequest, workflowFile: string, opts: { signal?: AbortSignal; onTick?: (s: number) => void }): Promise<MediaResult> {
  const fps = 8;
  const graph = fillWorkflow(JSON.parse(fs.readFileSync(workflowFile, 'utf8')), { prompt: r.prompt, negative: r.negative, seed: r.seed, seconds: r.seconds, frames: r.seconds * fps, width: 512, height: 512, steps: 20 });
  const o = await comfyRun(url, graph, 'video', 30 * 60_000, opts.signal, opts.onTick);
  return { ...o, engine: 'ComfyUI · ' + path.basename(workflowFile), seconds: r.seconds };
}

// ------------------------------------------------------------------ AUTOMATIC1111 / Forge
export interface A1111Opts { signal?: AbortSignal; lowMemory?: boolean; baseOverride?: number; noHires?: boolean; tune?: SamplerTune; label?: string }

/** Sampler fields of an Automatic1111 / Forge request (ComfyUI ids → WebUI names; scheduler only when chosen). */
export function a1111TuneFields(tune: SamplerTune | undefined): { cfg_scale: number; sampler_name: string; scheduler?: string } {
  const out: { cfg_scale: number; sampler_name: string; scheduler?: string } = { cfg_scale: tune?.cfg ?? 7, sampler_name: a1111Sampler(tune?.sampler) ?? 'Euler a' };
  const sch = a1111Scheduler(tune?.scheduler);
  if (sch) out.scheduler = sch;
  return out;
}

async function a1111Model(base: string, signal?: AbortSignal): Promise<string> {
  try { const opt: any = await (await fetch(base + '/sdapi/v1/options', { signal })).json(); return String(opt?.sd_model_checkpoint ?? ''); } catch { return ''; }
}

/** Extras tab: R-ESRGAN 4x+ (or Lanczos) to an exact size; null when the WebUI could not do it. */
async function a1111Upscale(base: string, b64: string, target: { width: number; height: number }, model: boolean, signal?: AbortSignal): Promise<string | null> {
  const up = await fetch(base + '/sdapi/v1/extra-single-image', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ image: b64, resize_mode: 1, upscaling_resize_w: target.width, upscaling_resize_h: target.height, upscaling_crop: true, upscaler_1: model ? 'R-ESRGAN 4x+' : 'Lanczos', upscaler_2: 'None', extras_upscaler_2_visibility: 0 }),
  });
  const uj: any = await up.json().catch(() => ({}));
  return up.ok && uj.image ? String(uj.image).replace(/^data:[^,]+,/, '') : null;
}

/**
 * While a WebUI request is in flight, cancelling it also asks the server to stop (/sdapi/v1/interrupt): aborting the HTTP
 * request alone leaves Forge/Automatic1111 rendering. Returns the function that removes the listener once the request ends.
 */
export function a1111InterruptOnAbort(base: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): () => void {
  if (!signal) return () => undefined;
  const onAbort = () => { void fetchImpl(base + '/sdapi/v1/interrupt', { method: 'POST', signal: AbortSignal.timeout(5000) }).catch(() => undefined); };
  if (signal.aborted) { onAbort(); return () => undefined; }
  signal.addEventListener('abort', onAbort, { once: true });
  return () => signal.removeEventListener('abort', onAbort);
}

/**
 * While a WebUI request runs, read /sdapi/v1/progress once a second and report the sampler step, percent and the
 * server's ETA. Only when someone is listening (withProgress). Returns the stop function.
 */
export function a1111ProgressWhile(base: string, label: string, fetchImpl: typeof fetch = fetch, everyMs = 1000): () => void {
  if (!hasProgressListener()) return () => undefined;
  const t0 = Date.now();
  let stopped = false;
  const report = reportProgress; // captured here: the async context is still the job's
  const loop = async () => {
    while (!stopped) {
      await new Promise((r) => setTimeout(r, everyMs));
      if (stopped) break;
      const elapsedS = Math.round((Date.now() - t0) / 1000);
      try {
        const j: any = await (await fetchImpl(base + '/sdapi/v1/progress?skip_current_image=true', { signal: AbortSignal.timeout(3000) })).json();
        const steps = Number(j?.state?.sampling_steps) || undefined, step = Number.isFinite(j?.state?.sampling_step) ? Number(j.state.sampling_step) : undefined;
        if (stopped) break;
        report({ engine: label, elapsedS, step, steps, percent: Number.isFinite(j?.progress) ? Math.round(j.progress * 100) : undefined, etaS: Number.isFinite(j?.eta_relative) && j.eta_relative > 0 ? Math.round(j.eta_relative) : undefined });
      } catch { if (!stopped) report({ engine: label, elapsedS }); }
    }
  };
  void loop();
  return () => { stopped = true; };
}

export async function a1111Image(url: string, r: ImageRequest, o: A1111Opts = {}): Promise<MediaResult> {
  const base = trim(url);
  const target = r.target ?? { width: r.width, height: r.height };
  let model = await a1111Model(base, o.signal);
  const plan = planLocal(target, nativeBase(model), { upscaler: true, lowMemory: !!o.lowMemory, baseOverride: o.baseOverride, noHires: o.noHires });
  const body: any = { prompt: r.prompt, negative_prompt: r.negative, steps: r.steps, width: plan.base.width, height: plan.base.height, ...a1111TuneFields(o.tune), seed: r.seed, batch_size: 1, n_iter: 1 };
  if (plan.hires > 1) Object.assign(body, { enable_hr: true, hr_scale: Number(plan.hires.toFixed(3)), hr_upscaler: 'Latent', denoising_strength: 0.45, hr_second_pass_steps: Math.max(10, Math.round(r.steps * 0.6)) });
  const stopOnCancel = a1111InterruptOnAbort(base, o.signal);
  const stopProgress = a1111ProgressWhile(base, o.label ?? 'Automatic1111');
  const res = await fetch(base + '/sdapi/v1/txt2img', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: o.signal, body: JSON.stringify(body) }).finally(() => { stopOnCancel(); stopProgress(); });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.images?.[0]) throw new Error(`${o.label ?? 'Automatic1111'} error: ` + JSON.stringify(j.detail ?? j.error ?? j).slice(0, 300));
  try { model = JSON.parse(j.info ?? '{}').sd_model_name ?? model; } catch { /* ignore */ }
  let b64: string = j.images[0].replace(/^data:[^,]+,/, '');
  let method: MediaResult['method'] = 'native';
  if (plan.upscale !== 'none') {
    const up = await a1111Upscale(base, b64, target, plan.upscale === 'model', o.signal);
    if (up) { b64 = up; method = plan.upscale === 'model' ? 'ai-upscale' : 'resampled'; }
  }
  return { buf: Buffer.from(b64, 'base64'), ext: 'png', engine: (o.label ?? 'Automatic1111') + (model ? ' · ' + model : '') + (method === 'ai-upscale' ? ' · AI-upscaled (R-ESRGAN 4x+)' : ''), width: target.width, height: target.height, method, native: plan.decoded };
}

/** Size the model paints at for an edit: up to ~1.5× native pixels, same aspect as the target, multiples of 64. */
export function editGenSize(target: { width: number; height: number }, native: number): { width: number; height: number } {
  const k = Math.min(1, Math.sqrt(((native * 1.5) ** 2) / (target.width * target.height)));
  return { width: Math.max(256, Math.round((target.width * k) / 64) * 64), height: Math.max(256, Math.round((target.height * k) / 64) * 64) };
}

/**
 * Image-to-image / inpaint on Automatic1111 or Forge (/sdapi/v1/img2img). With a mask (white = repaint, black = keep)
 * it inpaints; `fill` picks what the masked area starts from (1 = original pixels, 2 = latent noise for outpainting).
 */
export async function a1111Img2Img(url: string, src: { buf: Buffer; ext: string }, r: ImageRequest, denoise: number, o: A1111Opts & { mask?: Buffer; fill?: 0 | 1 | 2 | 3; maskBlur?: number; kind?: string } = {}): Promise<MediaResult> {
  const base = trim(url);
  const target = r.target ?? { width: r.width, height: r.height };
  let model = await a1111Model(base, o.signal);
  const gen = editGenSize(target, o.baseOverride ?? nativeBase(model));
  const body: any = {
    init_images: [src.buf.toString('base64')], prompt: r.prompt, negative_prompt: r.negative, steps: Math.max(r.steps, Math.ceil(12 / Math.max(0.2, denoise))),
    ...a1111TuneFields(o.tune), seed: r.seed, width: gen.width, height: gen.height, denoising_strength: Math.max(0.05, Math.min(1, denoise)), resize_mode: 0, batch_size: 1, n_iter: 1,
  };
  if (o.mask) Object.assign(body, { mask: o.mask.toString('base64'), mask_blur: o.maskBlur ?? 4, inpainting_fill: o.fill ?? 1, inpaint_full_res: false, inpainting_mask_invert: 0 });
  const stopOnCancel = a1111InterruptOnAbort(base, o.signal);
  const stopProgress = a1111ProgressWhile(base, o.label ?? 'Automatic1111');
  const res = await fetch(base + '/sdapi/v1/img2img', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: o.signal, body: JSON.stringify(body) }).finally(() => { stopOnCancel(); stopProgress(); });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.images?.[0]) throw new Error(`${o.label ?? 'Automatic1111'} img2img error: ` + JSON.stringify(j.detail ?? j.error ?? j).slice(0, 300));
  try { model = JSON.parse(j.info ?? '{}').sd_model_name ?? model; } catch { /* ignore */ }
  let b64: string = j.images[0].replace(/^data:[^,]+,/, '');
  let method: MediaResult['method'] = 'native';
  if (target.width !== gen.width || target.height !== gen.height) {
    const bigger = target.width * target.height > gen.width * gen.height;
    const up = await a1111Upscale(base, b64, target, bigger, o.signal);
    if (up) { b64 = up; method = bigger ? 'ai-upscale' : 'resampled'; }
  }
  return { buf: Buffer.from(b64, 'base64'), ext: 'png', engine: `${o.label ?? 'Automatic1111'} ${o.kind ?? (o.mask ? 'inpaint' : 'img2img')}` + (model ? ' · ' + model : '') + ` · strength ${denoise.toFixed(2)}`, width: target.width, height: target.height, method, native: gen };
}

export interface Pad { left: number; top: number; right: number; bottom: number }
/** Outpaint margins: multiples of 8, 0–1024 px per side. */
export function cleanPad(p: Partial<Pad> | undefined): Pad {
  const c = (n: unknown) => Math.max(0, Math.min(1024, Math.round((Number(n) || 0) / 8) * 8));
  return { left: c(p?.left), top: c(p?.top), right: c(p?.right), bottom: c(p?.bottom) };
}

/**
 * Outpaint input for WebUIs: the picture on a bigger canvas (new borders smeared from the edge pixels) and a mask that is
 * white over the new area plus `overlap` px into the old picture so the seam is repainted. Made with FFmpeg.
 */
export async function padForOutpaint(src: { buf: Buffer; ext: string }, pad: Pad, overlap = 16, signal?: AbortSignal): Promise<{ image: Buffer; mask: Buffer; width: number; height: number }> {
  const d = imageDims(src.buf);
  if (!d) throw new Error('unreadable image');
  const W = d.width + pad.left + pad.right, H = d.height + pad.top + pad.bottom;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-pad-'));
  try {
    const inp = path.join(dir, 'in.' + (src.ext || 'png')), img = path.join(dir, 'img.png'), mask = path.join(dir, 'mask.png');
    fs.writeFileSync(inp, src.buf);
    const fill = [pad.left ? `left=${pad.left}` : '', pad.right ? `right=${pad.right}` : '', pad.top ? `top=${pad.top}` : '', pad.bottom ? `bottom=${pad.bottom}` : ''].filter(Boolean).join(':');
    await runFfmpeg(['-y', '-loglevel', 'error', '-i', inp, '-vf', `format=rgb24,pad=${W}:${H}:${pad.left}:${pad.top}:gray${fill ? `,fillborders=${fill}:mode=smear` : ''}`, '-frames:v', '1', img], signal, 60_000);
    const ox = pad.left ? overlap : 0, oy = pad.top ? overlap : 0;
    const kw = d.width - ox - (pad.right ? overlap : 0), kh = d.height - oy - (pad.bottom ? overlap : 0);
    await runFfmpeg(['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=white:s=${W}x${H}`, '-vf', `format=rgb24,drawbox=x=${pad.left + ox}:y=${pad.top + oy}:w=${Math.max(1, kw)}:h=${Math.max(1, kh)}:color=black:t=fill`, '-frames:v', '1', mask], signal, 60_000);
    return { image: fs.readFileSync(img), mask: fs.readFileSync(mask), width: W, height: H };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ------------------------------------------------------------------ FFmpeg storyboard
export function ffmpegPath(): string | null {
  try {
    let p: string = require('ffmpeg-static');
    if (p && p.includes('app.asar')) p = p.replace('app.asar', 'app.asar.unpacked'); // packaged build
    return p && fs.existsSync(p) ? p : null;
  } catch { return null; }
}

/** Build FFmpeg args: each still gets a slow Ken-Burns zoom, joined with cross-fades, H.264 MP4. */
export function storyboardArgs(frames: string[], out: string, o: { secondsPerShot: number; width: number; height: number; fps?: number; fade?: number }): string[] {
  const fps = o.fps ?? 25, fade = Math.min(o.fade ?? 0.6, o.secondsPerShot / 3);
  const d = Math.round(o.secondsPerShot * fps);
  const W = o.width, H = o.height;
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  for (const f of frames) args.push('-i', f);
  const parts: string[] = [];
  frames.forEach((_, i) => {
    const dir = i % 2 === 0 ? `min(zoom+0.0011,1.18)` : `if(eq(on,0),1.18,max(zoom-0.0011,1.0))`;
    parts.push(`[${i}:v]scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase,crop=${W * 2}:${H * 2},zoompan=z='${dir}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${d}:s=${W}x${H}:fps=${fps},setsar=1,format=yuv420p[v${i}]`);
  });
  let last = 'v0';
  for (let i = 1; i < frames.length; i++) {
    const offset = (o.secondsPerShot * i - fade * i).toFixed(2);
    const label = i === frames.length - 1 ? 'vout' : `x${i}`;
    parts.push(`[${last}][v${i}]xfade=transition=fade:duration=${fade.toFixed(2)}:offset=${offset}[${label}]`);
    last = label;
  }
  if (frames.length === 1) parts.push(`[v0]null[vout]`);
  args.push('-filter_complex', parts.join(';'), '-map', '[vout]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-r', String(fps), out);
  return args;
}

/** Wrap text for a title card (≈ 34 chars per line, max 5 lines). */
export function wrapText(t: string, width = 34, maxLines = 5) {
  const words = t.split(/\s+/);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > width) { if (cur) lines.push(cur); cur = w; } else cur = (cur + ' ' + w).trim();
    if (lines.length >= maxLines) break;
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines.join('\n');
}

export function runFfmpeg(args: string[], signal?: AbortSignal, timeoutMs = 10 * 60_000): Promise<void> {
  const bin = ffmpegPath();
  if (!bin) return Promise.reject(new Error('FFmpeg is not available (reinstall dependencies: npm install).'));
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d; if (err.length > 4000) err = err.slice(-4000); });
    const t = setTimeout(() => { p.kill(); reject(new Error('FFmpeg timed out')); }, timeoutMs);
    signal?.addEventListener('abort', () => { p.kill(); }, { once: true });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve() : reject(new Error('FFmpeg failed: ' + err.trim().split('\n').slice(-3).join(' ').slice(0, 300))); });
  });
}

/** Render a dark HUD-style title card PNG with FFmpeg (used when no image engine is available). */
export async function titleCard(text: string, out: string, idx: number, total: number, W: number, H: number, signal?: AbortSignal) {
  const dir = path.dirname(out);
  const txt = path.join(dir, `card${idx}.txt`);
  fs.writeFileSync(txt, wrapText(text), 'utf8');
  const font = ['segoeui.ttf', 'arial.ttf', 'Nirmala.ttc'].map((f) => path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', f)).find((f) => fs.existsSync(f));
  const esc = (p: string) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
  const hues = ['0x04121f', '0x061a24', '0x0a1426', '0x071b1a'];
  const fontArg = font ? `fontfile='${esc(font)}':` : '';
  const vf = [
    `drawbox=x=0:y=0:w=iw:h=ih:color=0x22d3ee@0.05:t=fill`,
    `vignette=PI/4`,
    `drawtext=${fontArg}textfile='${esc(txt)}':fontcolor=0xe0f7ff:fontsize=${Math.round(H / 15)}:line_spacing=${Math.round(H / 60)}:x=(w-text_w)/2:y=(h-text_h)/2`,
    `drawtext=${fontArg}text='S.A.M.M.I.  STORYBOARD  ${idx + 1}/${total}':fontcolor=0x67e8f9@0.8:fontsize=${Math.round(H / 40)}:x=(w-text_w)/2:y=h-${Math.round(H / 10)}`,
  ].join(',');
  await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${hues[idx % hues.length]}:s=${W}x${H}`, '-vf', vf, '-frames:v', '1', out], signal, 60_000);
}

/** Mood palette for an offline sketch, picked from the words in the prompt. */
export function sketchPalette(prompt: string): [string, string, string] {
  const p = prompt.toLowerCase();
  const sets: [RegExp, [string, string, string]][] = [
    [/sunset|sunrise|dusk|dawn|golden|fire|desert|autumn/, ['0x2a0f3d', '0xff7a45', '0xffd27a']],
    [/ocean|sea|beach|wave|lake|river|water|rain|ice|snow|winter/, ['0x021b2e', '0x0e7490', '0x7dd3fc']],
    [/forest|jungle|tree|garden|grass|nature|mountain|valley|tea/, ['0x07170d', '0x166534', '0x86efac']],
    [/night|neon|cyberpunk|city|space|galaxy|star|future|sci-?fi/, ['0x0b0423', '0x7e22ce', '0x22d3ee']],
    [/flower|love|rose|pink|cute|candy|cherry/, ['0x2a0a1d', '0xdb2777', '0xfbcfe8']],
  ];
  return sets.find(([re]) => re.test(p))?.[1] ?? ['0x030812', '0x0e7490', '0x67e8f9'];
}

/**
 * Offline fallback when no AI image engine is available: a clean, clearly-labelled concept card rendered with FFmpeg
 * (mood gradient from the prompt + the prompt as a caption). Never pretends to be an AI render.
 */
export async function offlineSketch(r: ImageRequest, signal?: AbortSignal): Promise<MediaResult> {
  const W = Math.min(1280, Math.max(512, r.width)), H = Math.min(1280, Math.max(512, r.height));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-sketch-'));
  try {
    const out = path.join(dir, 'sketch.png');
    const txt = path.join(dir, 'caption.txt');
    fs.writeFileSync(txt, wrapText(r.prompt, Math.round(W / 26), 6), 'utf8');
    const [c0, c1, c2] = sketchPalette(r.prompt);
    const font = ['segoeui.ttf', 'arial.ttf', 'Nirmala.ttc'].map((f) => path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', f)).find((f) => fs.existsSync(f));
    const esc = (p: string) => p.replace(/\\/g, '/').replace(/:/g, '\\:');
    const fontArg = font ? `fontfile='${esc(font)}':` : '';
    const seed = r.seed % 100000;
    const vf = [
      `geq=r='(${parseInt(c0.slice(2, 4), 16)}*(1-Y/H)+${parseInt(c1.slice(2, 4), 16)}*(Y/H))*(0.85+0.15*sin((X+${seed})/97))':g='(${parseInt(c0.slice(4, 6), 16)}*(1-Y/H)+${parseInt(c1.slice(4, 6), 16)}*(Y/H))*(0.85+0.15*cos((Y+${seed})/83))':b='(${parseInt(c0.slice(6, 8), 16)}*(1-Y/H)+${parseInt(c1.slice(6, 8), 16)}*(Y/H))'`,
      'noise=alls=6:allf=t', 'vignette=PI/5',
      `drawbox=x=${Math.round(W * 0.06)}:y=${Math.round(H * 0.06)}:w=${Math.round(W * 0.88)}:h=${Math.round(H * 0.88)}:color=${c2}@0.35:t=2`,
      `drawtext=${fontArg}textfile='${esc(txt)}':fontcolor=0xffffff:fontsize=${Math.round(H / 18)}:line_spacing=${Math.round(H / 70)}:x=(w-text_w)/2:y=(h-text_h)/2:shadowcolor=black@0.6:shadowx=2:shadowy=2`,
      `drawtext=${fontArg}text='OFFLINE SKETCH  ·  S.A.M.M.I.':fontcolor=${c2}@0.9:fontsize=${Math.round(H / 34)}:x=(w-text_w)/2:y=h-${Math.round(H / 8)}`,
    ].join(',');
    await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=${c0}:s=${W}x${H}`, '-vf', vf, '-frames:v', '1', out], signal, 60_000);
    return { buf: fs.readFileSync(out), ext: 'png', engine: 'Offline sketch (FFmpeg)', width: W, height: H };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Shot list for a storyboard: the prompt seen from a few cinematic angles. */
export function storyboardShots(prompt: string, n: number): string[] {
  const beats = ['establishing wide shot', 'medium shot, main subject in focus', 'close-up detail', 'dramatic angle, golden light', 'final wide shot, atmospheric'];
  return Array.from({ length: n }, (_, i) => `${prompt}, ${beats[i % beats.length]}`);
}

/** Output frame size for an aspect ratio; `long` = length of the longer side. */
export function videoDims(aspect: VideoRequest['aspect'], long = 1280): { W: number; H: number } {
  const [a, b] = ASPECTS[aspect] ?? [ratioOf(aspect), 1];
  const even = (n: number) => Math.round(n / 2) * 2;
  return a >= b ? { W: long, H: even((long * b) / a) } : { W: even((long * a) / b), H: long };
}

/** Seconds per shot so that n shots with cross-fades last `total` seconds. */
export function secondsPerShot(total: number, n: number, fade = 0.6) { return Math.max(1.5, (total + (n - 1) * fade) / n); }

/** Assemble stills (or title cards) into an MP4. */
export async function storyboardVideo(stills: string[], r: VideoRequest, signal?: AbortSignal): Promise<MediaResult> {
  const { W, H } = videoDims(r.aspect, 1280);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-sb-'));
  try {
    const out = path.join(work, 'out.mp4');
    const per = secondsPerShot(r.seconds, stills.length);
    await runFfmpeg(storyboardArgs(stills, out, { secondsPerShot: per, width: W, height: H, fade: 0.6 }), signal);
    return { buf: fs.readFileSync(out), ext: 'mp4', engine: '', width: W, height: H, seconds: r.seconds };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

export async function titleCardStills(prompt: string, n: number, aspect: VideoRequest['aspect'], signal?: AbortSignal): Promise<{ files: string[]; dir: string }> {
  const { W, H } = videoDims(aspect, 1920);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-cards-'));
  const shots = storyboardShots(prompt, n);
  const files: string[] = [];
  for (let i = 0; i < n; i++) { const f = path.join(dir, `card${i}.png`); await titleCard(shots[i], f, i, n, W, H, signal); files.push(f); }
  return { files, dir };
}

// ------------------------------------------------------------------ image-to-image (ComfyUI)
/** img2img graph: the source picture is re-painted at `denoise` strength (0.2 keeps it, 0.7 reimagines it). */
export function comfyImg2ImgGraph(ckpt: string, uploaded: string, r: ImageRequest, denoise: number, gen: { width: number; height: number }, o: { tune?: SamplerTune; upscaler?: string; target?: { width: number; height: number } }) {
  const sdxl = /xl|sdxl|pony|illustrious/i.test(ckpt);
  const g: Record<string, any> = {
    '1': { class_type: 'LoadImage', inputs: { image: uploaded } },
    '2': { class_type: 'ImageScale', inputs: { upscale_method: 'lanczos', width: gen.width, height: gen.height, crop: 'center', image: ['1', 0] } },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '5': { class_type: 'VAEEncode', inputs: { pixels: ['2', 0], vae: ['4', 2] } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: r.prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: r.negative, clip: ['4', 1] } },
    '3': { class_type: 'KSampler', inputs: { seed: r.seed, steps: Math.max(r.steps, Math.ceil(12 / Math.max(0.2, denoise))), cfg: o.tune?.cfg ?? (sdxl ? 6 : 7), sampler_name: o.tune?.sampler ?? 'euler_ancestral', scheduler: o.tune?.scheduler ?? 'normal', denoise: Math.max(0.05, Math.min(1, denoise)), model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  };
  let image: [string, number] = ['8', 0];
  const t = o.target ?? gen;
  if (t.width * t.height > gen.width * gen.height && o.upscaler) {
    g['12'] = { class_type: 'UpscaleModelLoader', inputs: { model_name: o.upscaler } };
    g['13'] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['12', 0], image } };
    image = ['13', 0];
  }
  if (t.width !== gen.width || t.height !== gen.height) { g['14'] = { class_type: 'ImageScale', inputs: { upscale_method: 'lanczos', width: t.width, height: t.height, crop: 'center', image } }; image = ['14', 0]; }
  g['9'] = { class_type: 'SaveImage', inputs: { filename_prefix: 'SAMMI_i2i', images: image } };
  return g;
}

/** Re-paint an existing picture with a prompt (image-to-image). */
export async function comfyImg2Img(url: string, src: { buf: Buffer; ext: string }, r: ImageRequest, denoise: number, opts: { checkpoint?: string; tune?: SamplerTune; baseOverride?: number; signal?: AbortSignal }): Promise<MediaResult> {
  const ckpts = await comfyCheckpoints(url);
  const ckpt = opts.checkpoint && ckpts.includes(opts.checkpoint) ? opts.checkpoint : ckpts[0];
  if (!ckpt) throw new Error('ComfyUI has no checkpoints.');
  const target = r.target ?? { width: r.width, height: r.height };
  const native = opts.baseOverride ?? nativeBase(ckpt);
  // denoise at up to ~1.5× native pixels (enough detail, safe on 4 GB), upscale the rest
  const k = Math.min(1, Math.sqrt(((native * 1.5) ** 2) / (target.width * target.height)));
  const gen = { width: Math.max(256, Math.round((target.width * k) / 64) * 64), height: Math.max(256, Math.round((target.height * k) / 64) * 64) };
  const upscaler = pickUpscaler(await comfyUpscalers(url));
  const name = await comfyUpload(url, src.buf, src.ext, opts.signal);
  const o = await comfyRun(url, comfyImg2ImgGraph(ckpt, name, r, denoise, gen, { tune: opts.tune, upscaler, target }), 'image', 15 * 60_000, opts.signal);
  return { ...o, engine: `ComfyUI img2img · ${ckpt.replace(/\.(safetensors|ckpt)$/i, '')} · strength ${denoise.toFixed(2)}`, width: target.width, height: target.height, method: target.width * target.height > gen.width * gen.height ? (upscaler ? 'ai-upscale' : 'resampled') : 'native', native: gen };
}

// ------------------------------------------------------------------ inpaint / outpaint (ComfyUI)
/**
 * Inpaint or outpaint graph (core ComfyUI nodes only).
 *  inpaint : source + mask picture (white = repaint). strength ≥ 0.99 → VAEEncodeForInpaint (fresh content),
 *            lower → VAEEncode + SetLatentNoiseMask (keeps the original's structure inside the mask).
 *  outpaint: ImagePadForOutpaint grows the canvas and makes the mask for the new border.
 * The result is composited back over the original with the same mask, so unmasked pixels stay untouched.
 */
export function comfyMaskedGraph(ckpt: string, mode: 'inpaint' | 'outpaint', names: { src: string; mask?: string }, r: ImageRequest, denoise: number, gen: { width: number; height: number },
  o: { tune?: SamplerTune; upscaler?: string; target?: { width: number; height: number }; pad?: Pad; feather?: number; seamFix?: boolean; seamDenoise?: number }) {
  const sdxl = /xl|sdxl|pony|illustrious/i.test(ckpt);
  const scale = (image: [string, number]) => ({ class_type: 'ImageScale', inputs: { upscale_method: 'lanczos', width: gen.width, height: gen.height, crop: 'disabled', image } });
  const g: Record<string, any> = {
    '1': { class_type: 'LoadImage', inputs: { image: names.src } },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: r.prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: r.negative, clip: ['4', 1] } },
  };
  if (mode === 'outpaint') {
    const p = o.pad ?? { left: 0, top: 0, right: 0, bottom: 0 };
    g['30'] = { class_type: 'ImagePadForOutpaint', inputs: { image: ['1', 0], left: p.left, top: p.top, right: p.right, bottom: p.bottom, feathering: o.feather ?? 40 } };
    g['2'] = scale(['30', 0]);
    g['31'] = { class_type: 'MaskToImage', inputs: { mask: ['30', 1] } };
    g['32'] = scale(['31', 0]);
  } else {
    if (!names.mask) throw new Error('inpainting needs a mask');
    g['2'] = scale(['1', 0]);
    g['20'] = { class_type: 'LoadImage', inputs: { image: names.mask } };
    g['32'] = scale(['20', 0]);
  }
  g['22'] = { class_type: 'ImageToMask', inputs: { image: ['32', 0], channel: 'red' } };
  const fresh = mode === 'outpaint' || denoise >= 0.99;
  if (fresh) g['5'] = { class_type: 'VAEEncodeForInpaint', inputs: { pixels: ['2', 0], vae: ['4', 2], mask: ['22', 0], grow_mask_by: mode === 'outpaint' ? 8 : 10 } };
  else {
    g['5'] = { class_type: 'VAEEncode', inputs: { pixels: ['2', 0], vae: ['4', 2] } };
    g['23'] = { class_type: 'SetLatentNoiseMask', inputs: { samples: ['5', 0], mask: ['22', 0] } };
  }
  const d = fresh ? 1 : Math.max(0.05, Math.min(1, denoise));
  g['3'] = { class_type: 'KSampler', inputs: { seed: r.seed, steps: Math.max(r.steps, Math.ceil(12 / Math.max(0.2, d))), cfg: o.tune?.cfg ?? (sdxl ? 6 : 7), sampler_name: o.tune?.sampler ?? 'euler_ancestral', scheduler: o.tune?.scheduler ?? 'normal', denoise: d, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: fresh ? ['5', 0] : ['23', 0] } };
  g['8'] = { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } };
  // feathered copy of the mask for the final blend, so hard-edged masks leave no visible seam
  const r8 = Math.max(4, Math.min(31, Math.round(Math.max(gen.width, gen.height) / 96)));
  g['25'] = { class_type: 'MaskToImage', inputs: { mask: ['22', 0] } };
  g['26'] = { class_type: 'ImageBlur', inputs: { image: ['25', 0], blur_radius: r8, sigma: r8 / 2 } };
  g['27'] = { class_type: 'ImageToMask', inputs: { image: ['26', 0], channel: 'red' } };
  g['24'] = { class_type: 'ImageCompositeMasked', inputs: { destination: ['2', 0], source: ['8', 0], x: 0, y: 0, resize_source: false, mask: ['27', 0] } };
  let image: [string, number] = ['24', 0];
  // v4.7 seam pass (outpaint): re-sample only a band straddling the old/new boundary at low denoise, so texture and
  // lighting run across it instead of meeting at a line. Band = mask grown by w minus mask shrunk by w, feathered.
  if (mode === 'outpaint' && o.seamFix !== false) {
    const w = Math.max(16, Math.round(Math.max(gen.width, gen.height) / 24));
    g['40'] = { class_type: 'GrowMask', inputs: { mask: ['22', 0], expand: w, tapered_corners: true } };
    g['41'] = { class_type: 'GrowMask', inputs: { mask: ['22', 0], expand: -w, tapered_corners: true } };
    g['42'] = { class_type: 'MaskComposite', inputs: { destination: ['40', 0], source: ['41', 0], x: 0, y: 0, operation: 'subtract' } };
    g['43'] = { class_type: 'MaskToImage', inputs: { mask: ['42', 0] } };
    g['44'] = { class_type: 'ImageBlur', inputs: { image: ['43', 0], blur_radius: Math.min(31, Math.round(w / 2)), sigma: w / 4 } };
    g['45'] = { class_type: 'ImageToMask', inputs: { image: ['44', 0], channel: 'red' } };
    g['46'] = { class_type: 'VAEEncode', inputs: { pixels: ['24', 0], vae: ['4', 2] } };
    g['47'] = { class_type: 'SetLatentNoiseMask', inputs: { samples: ['46', 0], mask: ['45', 0] } };
    const sd = o.seamDenoise ?? 0.4;
    g['48'] = { class_type: 'KSampler', inputs: { seed: r.seed + 1, steps: Math.max(12, Math.ceil(r.steps * 0.6)), cfg: o.tune?.cfg ?? (sdxl ? 6 : 7), sampler_name: o.tune?.sampler ?? 'euler_ancestral', scheduler: o.tune?.scheduler ?? 'normal', denoise: sd, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['47', 0] } };
    g['49'] = { class_type: 'VAEDecode', inputs: { samples: ['48', 0], vae: ['4', 2] } };
    g['50'] = { class_type: 'ImageCompositeMasked', inputs: { destination: ['24', 0], source: ['49', 0], x: 0, y: 0, resize_source: false, mask: ['45', 0] } };
    image = ['50', 0];
  }
  const t = o.target ?? gen;
  if (t.width * t.height > gen.width * gen.height && o.upscaler) {
    g['12'] = { class_type: 'UpscaleModelLoader', inputs: { model_name: o.upscaler } };
    g['13'] = { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['12', 0], image } };
    image = ['13', 0];
  }
  if (t.width !== gen.width || t.height !== gen.height) { g['14'] = { class_type: 'ImageScale', inputs: { upscale_method: 'lanczos', width: t.width, height: t.height, crop: 'center', image } }; image = ['14', 0]; }
  g['9'] = { class_type: 'SaveImage', inputs: { filename_prefix: mode === 'outpaint' ? 'SAMMI_outpaint' : 'SAMMI_inpaint', images: image } };
  return g;
}

/** Inpaint (mask) or outpaint (pad) an existing picture on ComfyUI. `r.target` is the delivered size. */
export async function comfyMasked(url: string, mode: 'inpaint' | 'outpaint', src: { buf: Buffer; ext: string }, r: ImageRequest, denoise: number,
  opts: { mask?: Buffer; pad?: Pad; checkpoint?: string; tune?: SamplerTune; baseOverride?: number; signal?: AbortSignal; seamFix?: boolean }): Promise<MediaResult> {
  const ckpts = await comfyCheckpoints(url);
  const ckpt = opts.checkpoint && ckpts.includes(opts.checkpoint) ? opts.checkpoint : ckpts[0];
  if (!ckpt) throw new Error('ComfyUI has no checkpoints.');
  const target = r.target ?? { width: r.width, height: r.height };
  const gen = editGenSize(target, opts.baseOverride ?? nativeBase(ckpt));
  const upscaler = pickUpscaler(await comfyUpscalers(url));
  const srcName = await comfyUpload(url, src.buf, src.ext, opts.signal);
  const maskName = mode === 'inpaint' && opts.mask ? await comfyUpload(url, opts.mask, 'png', opts.signal) : undefined;
  const graph = comfyMaskedGraph(ckpt, mode, { src: srcName, mask: maskName }, r, denoise, gen, { tune: opts.tune, upscaler, target, pad: opts.pad, seamFix: opts.seamFix ?? process.env.SAMMI_SEAM_FIX !== '0' }); // SAMMI_SEAM_FIX=0: before/after measurement only
  const o = await comfyRun(url, graph, 'image', 15 * 60_000, opts.signal);
  const bigger = target.width * target.height > gen.width * gen.height;
  return { ...o, engine: `ComfyUI ${mode} · ${ckpt.replace(/\.(safetensors|ckpt)$/i, '')}${mode === 'inpaint' ? ` · strength ${denoise.toFixed(2)}` : opts.seamFix === false || (opts.seamFix == null && process.env.SAMMI_SEAM_FIX === '0') ? '' : ' · seam pass'}`, width: target.width, height: target.height, method: bigger ? (upscaler ? 'ai-upscale' : 'resampled') : 'native', native: gen };
}
