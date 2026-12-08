// Offline media engines: ComfyUI (SD 1.5 / SDXL / Flux / AnimateDiff / SVD / Wan / CogVideoX workflows),
// AUTOMATIC1111 / Forge (txt2img API) and an FFmpeg storyboard video synthesiser.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import type { ImageRequest, VideoRequest, MediaResult } from './common';
import { poll, extFromMime, sizeFor, aspectOf, ASPECTS } from './common';
import { ratioOf, planLocal, nativeBase, LocalPlan } from './quality';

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

async function comfyRun(url: string, graph: any, prefer: 'image' | 'video', timeoutMs: number, signal?: AbortSignal, onTick?: (s: number) => void) {
  const base = trim(url);
  const r = await fetch(base + '/prompt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: 'sammi' }), signal });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.prompt_id) throw new Error('ComfyUI rejected the workflow: ' + JSON.stringify(j.error ?? j.node_errors ?? j).slice(0, 300));
  const id = j.prompt_id as string;
  const out = await poll(async () => {
    const h: any = await (await fetch(`${base}/history/${id}`, { signal })).json().catch(() => ({}));
    const entry = h?.[id];
    if (!entry) return undefined;
    if (entry.status?.status_str === 'error') throw new Error('ComfyUI job failed: ' + JSON.stringify(entry.status?.messages ?? '').slice(0, 300));
    return comfyFirstOutput(entry, prefer) ?? (entry.status?.completed ? null : undefined);
  }, { everyMs: 1000, timeoutMs, signal, onTick });
  if (!out) throw new Error('ComfyUI finished but produced no output file (does the workflow end with a Save node?).');
  const v = await fetch(`${base}/view?filename=${encodeURIComponent(out.filename)}&subfolder=${encodeURIComponent(out.subfolder)}&type=${encodeURIComponent(out.type)}`, { signal });
  if (!v.ok) throw new Error('could not download ComfyUI output');
  return { buf: Buffer.from(await v.arrayBuffer()), ext: path.extname(out.filename).slice(1) || extFromMime(v.headers.get('content-type'), prefer === 'video' ? 'mp4' : 'png') };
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

async function comfyUpload(url: string, buf: Buffer, ext: string, signal?: AbortSignal): Promise<string> {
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

export interface ComfyImageOpts { checkpoint?: string; workflowFile?: string; tune?: SamplerTune; lowMemory?: boolean; baseOverride?: number; signal?: AbortSignal; onTick?: (s: number) => void; onPlan?: (p: LocalPlan, ckpt: string, upscaler?: string) => void }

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
  const plan = planLocal(target, nativeBase(ckpt), { upscaler: !!upscaler, lowMemory: !!opts.lowMemory, baseOverride: opts.baseOverride });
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
export async function a1111Image(url: string, r: ImageRequest, o: { signal?: AbortSignal; lowMemory?: boolean; baseOverride?: number } = {}): Promise<MediaResult> {
  const base = trim(url);
  const target = r.target ?? { width: r.width, height: r.height };
  let model = '';
  try { const opt: any = await (await fetch(base + '/sdapi/v1/options', { signal: o.signal })).json(); model = String(opt?.sd_model_checkpoint ?? ''); } catch { /* ignore */ }
  const plan = planLocal(target, nativeBase(model), { upscaler: true, lowMemory: !!o.lowMemory, baseOverride: o.baseOverride });
  const body: any = { prompt: r.prompt, negative_prompt: r.negative, steps: r.steps, width: plan.base.width, height: plan.base.height, cfg_scale: 7, sampler_name: 'Euler a', seed: r.seed, batch_size: 1, n_iter: 1 };
  if (plan.hires > 1) Object.assign(body, { enable_hr: true, hr_scale: Number(plan.hires.toFixed(3)), hr_upscaler: 'Latent', denoising_strength: 0.45, hr_second_pass_steps: Math.max(10, Math.round(r.steps * 0.6)) });
  const res = await fetch(base + '/sdapi/v1/txt2img', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: o.signal, body: JSON.stringify(body) });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.images?.[0]) throw new Error('Automatic1111 error: ' + JSON.stringify(j.detail ?? j.error ?? j).slice(0, 300));
  try { model = JSON.parse(j.info ?? '{}').sd_model_name ?? model; } catch { /* ignore */ }
  let b64: string = j.images[0].replace(/^data:[^,]+,/, '');
  let method: MediaResult['method'] = 'native';
  if (plan.upscale !== 'none') {
    // Extras tab: R-ESRGAN 4x+ to the exact size (crop keeps the aspect exact)
    const up = await fetch(base + '/sdapi/v1/extra-single-image', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: o.signal,
      body: JSON.stringify({ image: b64, resize_mode: 1, upscaling_resize_w: target.width, upscaling_resize_h: target.height, upscaling_crop: true, upscaler_1: plan.upscale === 'model' ? 'R-ESRGAN 4x+' : 'Lanczos', upscaler_2: 'None', extras_upscaler_2_visibility: 0 }),
    });
    const uj: any = await up.json().catch(() => ({}));
    if (up.ok && uj.image) { b64 = String(uj.image).replace(/^data:[^,]+,/, ''); method = plan.upscale === 'model' ? 'ai-upscale' : 'resampled'; }
  }
  return { buf: Buffer.from(b64, 'base64'), ext: 'png', engine: 'Automatic1111' + (model ? ' · ' + model : '') + (method === 'ai-upscale' ? ' · AI-upscaled (R-ESRGAN 4x+)' : ''), width: target.width, height: target.height, method, native: plan.decoded };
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
