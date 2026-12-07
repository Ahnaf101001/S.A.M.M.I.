// Offline media engines: ComfyUI (SD 1.5 / SDXL / Flux / AnimateDiff / SVD / Wan / CogVideoX workflows),
// AUTOMATIC1111 / Forge (txt2img API) and an FFmpeg storyboard video synthesiser.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import type { ImageRequest, VideoRequest, MediaResult } from './common';
import { poll, extFromMime, sizeFor, aspectOf } from './common';

const trim = (u: string) => u.replace(/\/+$/, '');

// ------------------------------------------------------------------ status
export async function comfyAvailable(url: string): Promise<boolean> {
  try { const r = await fetch(trim(url) + '/system_stats', { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
}
export async function a1111Available(url: string): Promise<boolean> {
  try { const r = await fetch(trim(url) + '/sdapi/v1/options', { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
}

// ------------------------------------------------------------------ ComfyUI
export async function comfyCheckpoints(url: string): Promise<string[]> {
  try {
    const j: any = await (await fetch(trim(url) + '/object_info/CheckpointLoaderSimple', { signal: AbortSignal.timeout(4000) })).json();
    return j?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] ?? [];
  } catch { return []; }
}

/** Default text-to-image graph (ComfyUI API format) for SD 1.5 / SDXL checkpoints. */
export function comfyTxt2ImgGraph(ckpt: string, r: ImageRequest) {
  const sdxl = /xl|sdxl|pony|illustrious/i.test(ckpt);
  return {
    '3': { class_type: 'KSampler', inputs: { seed: r.seed, steps: r.steps, cfg: sdxl ? 6 : 7, sampler_name: 'euler_ancestral', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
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

export async function comfyImage(url: string, r: ImageRequest, opts: { checkpoint?: string; workflowFile?: string; signal?: AbortSignal; onTick?: (s: number) => void }): Promise<MediaResult> {
  let graph: any;
  let label: string;
  if (opts.workflowFile) {
    graph = fillWorkflow(JSON.parse(fs.readFileSync(opts.workflowFile, 'utf8')), { prompt: r.prompt, negative: r.negative, seed: r.seed, width: r.width, height: r.height, steps: r.steps });
    label = 'ComfyUI · ' + path.basename(opts.workflowFile);
  } else {
    const ckpts = await comfyCheckpoints(url);
    const ckpt = opts.checkpoint && ckpts.includes(opts.checkpoint) ? opts.checkpoint : ckpts[0];
    if (!ckpt) throw new Error('ComfyUI has no checkpoints. Put a model (e.g. sd_xl_base_1.0.safetensors) in ComfyUI/models/checkpoints, or set a custom workflow in Settings → Media.');
    // SD 1.5-class checkpoints are trained at 512 px; SDXL/Flux at 1024 px.
    if (!/xl|sdxl|pony|illustrious|flux|sd3/i.test(ckpt) && r.width * r.height > 768 * 768) r = { ...r, ...sizeFor(aspectOf(r.width, r.height), 512) };
    graph = comfyTxt2ImgGraph(ckpt, r);
    label = 'ComfyUI · ' + ckpt.replace(/\.(safetensors|ckpt)$/i, '');
  }
  const o = await comfyRun(url, graph, 'image', 10 * 60_000, opts.signal, opts.onTick);
  return { ...o, engine: label, width: r.width, height: r.height };
}

export async function comfyVideo(url: string, r: VideoRequest, workflowFile: string, opts: { signal?: AbortSignal; onTick?: (s: number) => void }): Promise<MediaResult> {
  const fps = 8;
  const graph = fillWorkflow(JSON.parse(fs.readFileSync(workflowFile, 'utf8')), { prompt: r.prompt, negative: r.negative, seed: r.seed, seconds: r.seconds, frames: r.seconds * fps, width: 512, height: 512, steps: 20 });
  const o = await comfyRun(url, graph, 'video', 30 * 60_000, opts.signal, opts.onTick);
  return { ...o, engine: 'ComfyUI · ' + path.basename(workflowFile), seconds: r.seconds };
}

// ------------------------------------------------------------------ AUTOMATIC1111 / Forge
export async function a1111Image(url: string, r: ImageRequest, signal?: AbortSignal): Promise<MediaResult> {
  const res = await fetch(trim(url) + '/sdapi/v1/txt2img', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ prompt: r.prompt, negative_prompt: r.negative, steps: r.steps, width: r.width, height: r.height, cfg_scale: 7, sampler_name: 'Euler a', seed: r.seed, batch_size: 1, n_iter: 1 }),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok || !j.images?.[0]) throw new Error('Automatic1111 error: ' + JSON.stringify(j.detail ?? j.error ?? j).slice(0, 300));
  let model = '';
  try { model = JSON.parse(j.info ?? '{}').sd_model_name ?? ''; } catch { /* ignore */ }
  return { buf: Buffer.from(j.images[0].replace(/^data:[^,]+,/, ''), 'base64'), ext: 'png', engine: 'Automatic1111' + (model ? ' · ' + model : ''), width: r.width, height: r.height };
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

/** Shot list for a storyboard: the prompt seen from a few cinematic angles. */
export function storyboardShots(prompt: string, n: number): string[] {
  const beats = ['establishing wide shot', 'medium shot, main subject in focus', 'close-up detail', 'dramatic angle, golden light', 'final wide shot, atmospheric'];
  return Array.from({ length: n }, (_, i) => `${prompt}, ${beats[i % beats.length]}`);
}

/** Output frame size for an aspect ratio; `long` = length of the longer side. */
export function videoDims(aspect: VideoRequest['aspect'], long = 1280): { W: number; H: number } {
  const [a, b] = ({ '1:1': [1, 1], '16:9': [16, 9], '9:16': [9, 16], '4:3': [4, 3], '3:4': [3, 4] } as const)[aspect];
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
