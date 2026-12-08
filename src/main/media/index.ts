import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MediaItem, NetworkMode } from '../../shared/types';
import { loadSettings } from '../config';
import { Aspect, ASPECTS, aspectOf, sizeFor, composePrompt, saveMedia, resolveMediaFile, ImageRequest, VideoRequest, MediaResult } from './common';
import { Quality, QUALITIES, targetSize, baseSize, ratioOf, imageDims } from './quality';
import { comfyAvailable, a1111Available, comfyImage, comfyVideo, a1111Image, comfyUpscale, comfyImg2Img, lanczosResize, ffmpegPath, storyboardVideo, storyboardShots, offlineSketch } from './local';
import { cloudImage, cloudVideo, cloudKeys, freeImage, CloudImage, CloudVideo } from './cloud';
import { imageEngine } from './engine';
import { checkPrompt, SAFE_NEGATIVE, MATURE_NEGATIVE, ADULT_GUARD, refusalLine } from './safety';

export interface MediaEnv {
  mode: NetworkMode;
  internet: boolean;
  note: (t: string) => void;
  /** Free VRAM before a local diffusion job (unloads Ollama models on a 4 GB GPU). */
  freeGpu?: () => Promise<void>;
  signal?: AbortSignal;
  lang?: 'en' | 'bn';
}

export interface ImageArgs { prompt: string; negative_prompt?: string; style?: string; aspect?: Aspect; width?: number; height?: number; quality?: Quality; engine?: 'auto' | 'local' | 'cloud'; provider?: CloudImage; seed?: number }
export interface VideoArgs { prompt: string; negative_prompt?: string; style?: string; aspect?: Aspect; seconds?: number; engine?: 'auto' | 'local' | 'cloud'; provider?: CloudVideo; storyboard?: boolean; seed?: number }

/** Thrown when a prompt is refused by the content-safety gate (shown in character, not as a tool error). */
export class MediaRefusal extends Error { constructor(public say: string, public reason: string) { super('refused: ' + reason); } }

export async function localStatus() {
  const m = loadSettings().media;
  const [comfyui, a1111] = await Promise.all([comfyAvailable(m.comfyUrl), a1111Available(m.a1111Url)]);
  const inst = imageEngine.best();
  return { comfyui, a1111, ffmpeg: !!ffmpegPath(), installed: !!inst, engineKind: inst?.kind ?? null, engineDir: inst?.root ?? null, autoStart: m.autoStartLocal };
}

export type ImageStep = 'local' | 'local-start' | 'cloud' | 'free' | 'sketch';

/**
 * Order in which image engines are tried. Every plan ends with the offline sketch, so a request never dead-ends.
 * Offline mode never touches the network; a forced "local" never goes online; Online mode prefers the cloud.
 */
export function planImage(mode: NetworkMode, pref: 'auto' | 'local' | 'cloud', s: { localUp: boolean; localInstalled: boolean; autoStart: boolean; cloudReady: boolean; internet: boolean; freeOnline: boolean }): ImageStep[] {
  const net = mode !== 'offline' && s.internet;
  const local: ImageStep[] = s.localUp ? ['local'] : s.localInstalled && s.autoStart ? ['local-start'] : [];
  const cloud: ImageStep[] = net && s.cloudReady ? ['cloud'] : [];
  const free: ImageStep[] = net && s.freeOnline ? ['free'] : [];
  let plan: ImageStep[];
  if (mode === 'offline' || pref === 'local') plan = [...local];
  else if (pref === 'cloud' || mode === 'online') plan = [...cloud, ...free, ...local];
  else plan = s.localUp ? ['local', ...cloud, ...free] : [...cloud, ...local, ...free]; // hybrid + auto
  return [...plan, 'sketch'];
}

const randSeed = () => Math.floor(Math.random() * 2 ** 31);

/** What the user asked for vs. what the file really is (read from the image header, never assumed). */
export interface QualityReport {
  quality: Quality;
  requested: { width: number; height: number } | null;
  actual: { width: number; height: number } | null;
  method: 'native' | 'ai-upscale' | 'resampled';
  /** pixels the model painted before any upscaling */
  native?: { width: number; height: number };
  /** set when the delivered size differs from the request, with the exact reason */
  shortfall?: string;
}

function imageRequest(a: ImageArgs): { req: ImageRequest; quality: Quality } {
  const m = loadSettings().media;
  const quality: Quality = a.quality && QUALITIES.includes(a.quality) ? a.quality : QUALITIES.includes(m.quality) ? m.quality : 'standard';
  const aspect: Aspect = a.aspect && ratioOf(a.aspect) ? a.aspect : a.width && a.height ? `${a.width}:${a.height}` : m.aspect || aspectOf(m.width, m.height);
  // explicit pixel size (custom) beats the preset; rounded to multiples of 8, capped at 8K on the long side
  const target = a.width && a.height
    ? (() => { const k = Math.min(1, 7680 / Math.max(a.width, a.height)); return { width: Math.max(64, Math.round((a.width * k) / 8) * 8), height: Math.max(64, Math.round((a.height * k) / 8) * 8) }; })()
    : quality === 'draft' ? undefined : targetSize(quality, ratioOf(aspect));
  const gen = target ?? baseSize(512, ratioOf(aspect));
  const req: ImageRequest = { prompt: composePrompt(a.prompt, a.style ?? m.style), negative: a.negative_prompt ?? m.negativePrompt, aspect, width: gen.width, height: gen.height, steps: m.steps, seed: a.seed ?? randSeed(), target };
  return { req, quality };
}

async function localImage(req: ImageRequest, env: MediaEnv): Promise<MediaResult> {
  const m = loadSettings().media;
  const st = { comfyui: await comfyAvailable(m.comfyUrl), a1111: await a1111Available(m.a1111Url) };
  const eng = imageEngine.active ?? imageEngine.best();
  const cal = eng?.manifest;
  const r: ImageRequest = { ...req };
  if (cal?.steps) r.steps = cal.steps;
  // draft = the calibrated native size for this GPU
  if (!r.target && cal?.width) Object.assign(r, baseSize(cal.width, ratioOf(r.aspect)));
  const lowMemory = !cal || ['lowvram', 'novram', 'cpu'].includes(cal.profile ?? '');
  const useComfy = m.localImage === 'a1111' ? false : st.comfyui || (eng?.kind === 'comfyui' && (await comfyAvailable(eng.url)));
  const useA1111 = !useComfy && m.localImage !== 'comfyui' && (st.a1111 || (!!eng && eng.kind !== 'comfyui' && (await a1111Available(eng.url))));
  if (!useComfy && !useA1111) throw new Error('the local image engine is not answering');
  await env.freeGpu?.();
  const t = r.target ?? { width: r.width, height: r.height };
  try {
    if (useComfy) {
      const url = st.comfyui ? m.comfyUrl : eng!.url;
      return await comfyImage(url, r, {
        checkpoint: m.comfyCheckpoint || cal?.checkpoint || undefined, lowMemory, baseOverride: cal?.width,
        tune: cal ? { cfg: cal.cfg, sampler: cal.sampler, scheduler: cal.scheduler } : undefined,
        workflowFile: m.comfyImageWorkflow && fs.existsSync(m.comfyImageWorkflow) ? m.comfyImageWorkflow : undefined,
        signal: env.signal,
        onPlan: (p, ckpt, up) => env.note(`🎨 Painting locally with ComfyUI · ${ckpt.replace(/\.(safetensors|ckpt)$/i, '')}: ${p.base.width}×${p.base.height}${p.hires > 1 ? ` → hires ${p.decoded.width}×${p.decoded.height}` : ''}${p.upscale === 'model' ? ` → AI upscale (${up})` : ''}${p.upscale !== 'none' ? ` → ${t.width}×${t.height}` : ''}…`),
      });
    }
    env.note(`🎨 Painting locally with ${eng?.kind === 'forge' ? 'Forge' : 'Automatic1111'} → ${t.width}×${t.height}…`);
    return await a1111Image(st.a1111 ? m.a1111Url : eng!.url, r, { signal: env.signal, lowMemory, baseOverride: cal?.width });
  } finally { imageEngine.touch(); }
}

async function runStep(step: ImageStep, req: ImageRequest, a: ImageArgs, env: MediaEnv): Promise<MediaResult> {
  const m = loadSettings().media;
  switch (step) {
    case 'local': return localImage(req, env);
    case 'local-start': {
      if (!(await imageEngine.ensureRunning(env.note, 240_000, env.signal))) throw new Error('the local image engine did not start (see logs/image-engine.log)');
      return localImage(req, env);
    }
    case 'cloud': {
      const provider: CloudImage = a.provider ?? m.cloudImage;
      env.note(`🎨 Generating with ${provider} ${m.imageModels[provider]}…`);
      return cloudImage(provider, req, { model: m.imageModels[provider], signal: env.signal });
    }
    case 'free': {
      env.note('🎨 Generating with the free online engine (Pollinations · Flux, no key needed)…');
      return freeImage(req, env.signal);
    }
    case 'sketch': {
      env.note('✏️ No AI image engine is reachable right now — drawing an offline concept sketch instead.');
      const t = req.target ?? { width: req.width, height: req.height };
      const k = Math.min(1, 1920 / Math.max(t.width, t.height));
      return offlineSketch({ ...req, width: Math.round((t.width * k) / 2) * 2, height: Math.round((t.height * k) / 2) * 2 }, env.signal);
    }
  }
}

/**
 * Bring any engine's output to the exact delivered size: AI upscaler through the local ComfyUI when it is
 * running (or installed + auto-start), otherwise a clearly-labelled Lanczos resample. Reads back the real size.
 */
async function fitToTarget(res: MediaResult, target: { width: number; height: number } | undefined, quality: Quality, env: MediaEnv, step: ImageStep): Promise<{ res: MediaResult; report: QualityReport }> {
  const got = imageDims(res.buf);
  const native = res.native ?? got ?? undefined;
  const report: QualityReport = { quality, requested: target ?? null, actual: got, method: res.method ?? 'native', native };
  if (!target || !got) return { res: { ...res, width: got?.width ?? res.width, height: got?.height ?? res.height }, report };
  if (got.width === target.width && got.height === target.height) return { res: { ...res, width: got.width, height: got.height }, report };
  const bigger = target.width * target.height > got.width * got.height * 1.05;
  let out = res;
  let method: QualityReport['method'] = 'resampled';
  if (bigger && step !== 'sketch') {
    const m = loadSettings().media;
    let url = (await comfyAvailable(m.comfyUrl)) ? m.comfyUrl : null;
    if (!url && imageEngine.best() && m.autoStartLocal) {
      if (await imageEngine.ensureRunning(env.note, 240_000, env.signal)) url = imageEngine.active?.url ?? m.comfyUrl;
    }
    if (url) {
      try {
        env.note(`🔍 Upscaling ${got.width}×${got.height} → ${target.width}×${target.height} with the local AI upscaler…`);
        const up = await comfyUpscale(url, res, target, env.signal);
        out = { ...res, buf: up.buf, ext: up.ext, engine: `${res.engine} · ${up.upscaler ? 'AI-upscaled' : 'resampled'}` };
        method = up.upscaler ? 'ai-upscale' : 'resampled';
      } catch (e: any) { if (env.signal?.aborted) throw e; env.note(`↪ AI upscaler unavailable (${String(e?.message ?? e).slice(0, 100)}) — using a Lanczos resample.`); out = res; }
      finally { imageEngine.touch(); }
    }
  }
  if (out === res) {
    out = { ...res, buf: await lanczosResize(res, target, env.signal), ext: 'png', engine: `${res.engine} · ${bigger ? 'Lanczos-resampled' : 'resized'}` };
    method = 'resampled';
  }
  const actual = imageDims(out.buf);
  report.actual = actual; report.method = method; report.native = got;
  if (!actual || actual.width !== target.width || actual.height !== target.height) report.shortfall = `the file came out ${actual ? `${actual.width}×${actual.height}` : 'with an unreadable size'} instead of ${target.width}×${target.height}`;
  else if (bigger && method === 'resampled') report.shortfall = `${step === 'sketch' ? 'this is an offline sketch, ' : ''}the engine painted ${got.width}×${got.height} and no AI upscaler was available, so it was enlarged with Lanczos (sharp, but no new detail) — install the local image engine for true AI upscaling`;
  return { res: { ...out, width: actual?.width, height: actual?.height }, report };
}

const FRIENDLY: Record<ImageStep, string> = { local: 'local engine', 'local-start': 'local engine', cloud: 'cloud engine', free: 'free online engine', sketch: 'offline sketch' };

/** Generate one image at the requested quality, verify its real size, and save it to outputs/media. */
export async function generateImage(a: ImageArgs, env: MediaEnv): Promise<{ item: MediaItem; how: string; fallbacks: string[]; quality: QualityReport }> {
  const m = loadSettings().media;
  const verdict = checkPrompt(`${a.prompt} ${a.style ?? ''}`, { mature: m.mature });
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang, verdict.reason, !m.mature), verdict.reason!);
  if (a.engine === 'cloud' && env.mode === 'offline') throw new Error('Offline mode is on, so cloud image generation is disabled. Switch to Hybrid or Online mode.');
  const { req, quality } = imageRequest(a);
  // negative prompt guard for local Stable Diffusion; mature prompts get the adult guard too
  req.negative = [req.negative, verdict.mature || m.mature ? MATURE_NEGATIVE : SAFE_NEGATIVE].filter(Boolean).join(', ');
  if (verdict.mature) req.prompt = `${req.prompt}, ${ADULT_GUARD}`;
  const st = await localStatus();
  const provider: CloudImage = a.provider ?? m.cloudImage;
  let plan = planImage(env.mode, a.engine ?? m.engine, { localUp: st.comfyui || st.a1111, localInstalled: st.installed, autoStart: m.autoStartLocal, cloudReady: !!cloudKeys()[provider], internet: env.internet, freeOnline: m.freeOnline });
  if (verdict.mature) {
    // mature-mode content never leaves the PC: cloud providers have their own rules, and the free engine forces safe mode
    plan = plan.filter((s) => s === 'local' || s === 'local-start');
    if (!plan.length) throw new MediaRefusal(env.lang === 'bn' ? 'Mature ছবি শুধু লোকাল ইঞ্জিনে হয় — আগে Settings → Media Studio থেকে ইনস্টল করো।' : "Mature-mode pictures only run on your local engine, and it isn't installed yet — Settings, Media Studio, Install & Calibrate.", 'mature-needs-local');
  }
  const fallbacks: string[] = [];
  for (const step of plan) {
    try {
      const raw = await runStep(step, req, a, env);
      const { res, report } = await fitToTarget(raw, req.target, quality, env, step);
      return { item: saveMedia('image', res, a.prompt), how: FRIENDLY[step], fallbacks, quality: report };
    } catch (e: any) {
      if (env.signal?.aborted) throw e;
      fallbacks.push(`${FRIENDLY[step]}: ${String(e?.message ?? e).slice(0, 160)}`);
      if (step !== 'sketch') env.note(`↪ ${FRIENDLY[step]} unavailable (${String(e?.message ?? e).slice(0, 120)}) — trying the next option…`);
    }
  }
  throw new Error('every image engine failed — ' + fallbacks.join('; '));
}

/** Upscale an existing gallery image to a quality preset or exact size (AI upscaler when available). */
export async function upscaleImage(file: string, a: { quality?: Quality; width?: number; height?: number }, env: MediaEnv): Promise<{ item: MediaItem; quality: QualityReport }> {
  const full = resolveMediaFile(file) ?? (fs.existsSync(file) ? file : null);
  if (!full) throw new Error(`I can't find "${file}" in the media folder.`);
  const buf = fs.readFileSync(full);
  const dims = imageDims(buf);
  if (!dims) throw new Error('That file is not a PNG, JPEG, WebP or GIF image.');
  const quality: Quality = a.quality ?? 'ultra';
  const target = a.width && a.height ? { width: Math.round(a.width / 8) * 8, height: Math.round(a.height / 8) * 8 } : targetSize(quality === 'draft' ? 'standard' : quality, dims.width / dims.height);
  const src: MediaResult = { buf, ext: path.extname(full).slice(1).toLowerCase() || 'png', engine: 'Upscale' };
  const { res, report } = await fitToTarget(src, target, quality, env, 'local');
  const prompt = path.basename(full).replace(/^\d{8}-\d{6}_/, '').replace(/\.\w+$/, '').replace(/-/g, ' ') + ' upscaled';
  return { item: saveMedia('image', res, prompt), quality: report };
}

/** Generate a short video (cloud model, ComfyUI video workflow, or a storyboard of AI stills) and save it. */
export async function generateVideo(a: VideoArgs, env: MediaEnv): Promise<{ item: MediaItem; how: string }> {
  const verdict = checkPrompt(`${a.prompt} ${a.style ?? ''}`);
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang), verdict.reason!);
  const m = loadSettings().media;
  const seconds = Math.max(2, Math.min(20, Math.round(a.seconds ?? m.videoSeconds)));
  const aspect: Aspect = a.aspect && a.aspect in ASPECTS ? a.aspect : '16:9';
  const req: VideoRequest = { prompt: composePrompt(a.prompt, a.style ?? m.style), negative: a.negative_prompt ?? m.negativePrompt, aspect, seconds, seed: a.seed ?? randSeed() };
  const st = await localStatus();
  const comfyVideoReady = st.comfyui && !!m.comfyVideoWorkflow && fs.existsSync(m.comfyVideoWorkflow);
  const provider: CloudVideo = a.provider ?? m.cloudVideo;
  const net = env.mode !== 'offline' && env.internet;
  const cloudReady = net && !!cloudKeys()[provider === 'runway' ? 'runway' : provider];
  if (a.engine === 'cloud' && env.mode === 'offline') throw new Error('Offline mode is on, so cloud video generation is disabled. Switch to Hybrid or Online mode.');
  const wantCloud = !a.storyboard && a.engine !== 'local' && cloudReady && (env.mode === 'online' || a.engine === 'cloud' || !comfyVideoReady);
  if (wantCloud) {
    try {
      env.note(`🎬 Generating video with ${provider} ${m.videoModels[provider]} — this can take a few minutes…`);
      const res = await cloudVideo(provider, req, {
        model: m.videoModels[provider], signal: env.signal,
        firstFrame: async () => {
          const img = cloudKeys()[m.cloudImage] ? await cloudImage(m.cloudImage, { prompt: req.prompt, negative: req.negative, aspect, width: 1280, height: 720, steps: m.steps, seed: req.seed }, { model: m.imageModels[m.cloudImage], signal: env.signal })
            : await freeImage({ prompt: req.prompt, negative: req.negative, aspect, width: 1280, height: 720, steps: m.steps, seed: req.seed }, env.signal);
          return `data:image/${img.ext === 'jpg' ? 'jpeg' : img.ext};base64,` + img.buf.toString('base64');
        },
      });
      return { item: saveMedia('video', res, a.prompt), how: 'cloud engine' };
    } catch (e: any) {
      if (env.signal?.aborted) throw e;
      env.note(`↪ cloud video unavailable (${String(e?.message ?? e).slice(0, 120)}) — building a storyboard video instead…`);
    }
  }
  if (comfyVideoReady && !a.storyboard) {
    await env.freeGpu?.();
    env.note('🎬 Generating video with your ComfyUI video workflow…');
    try { return { item: saveMedia('video', await comfyVideo(m.comfyUrl, req, m.comfyVideoWorkflow, { signal: env.signal }), a.prompt), how: 'local engine' }; }
    finally { imageEngine.touch(); }
  }
  const res = await storyboard(req, env, st, net);
  return { item: saveMedia('video', res, a.prompt), how: 'storyboard' };
}

/** Storyboard video: AI stills (local engine → free online → offline sketches) → Ken-Burns + cross-fade MP4. */
async function storyboard(req: VideoRequest, env: MediaEnv, st: Awaited<ReturnType<typeof localStatus>>, net: boolean): Promise<MediaResult> {
  if (!st.ffmpeg) throw new Error('FFmpeg is missing — run npm install in the S.A.M.M.I. folder.');
  const m = loadSettings().media;
  const n = Math.max(2, Math.min(5, Math.round(req.seconds / 2.5)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-stills-'));
  const shots = storyboardShots(req.prompt, n);
  const size = sizeFor(req.aspect, 768);
  let source = 'offline sketches';
  try {
    const steps: ImageStep[] = [];
    if (st.comfyui || st.a1111) steps.push('local'); else if (st.installed && m.autoStartLocal) steps.push('local-start');
    if (net && m.freeOnline) steps.push('free');
    steps.push('sketch');
    const files: string[] = [];
    let used: ImageStep = 'sketch';
    for (const step of steps) {
      try {
        files.length = 0;
        for (let i = 0; i < n; i++) {
          env.note(`🎬 Storyboard frame ${i + 1}/${n} (${FRIENDLY[step]})…`);
          const r = await runStep(step === 'local-start' && i > 0 ? 'local' : step, { prompt: shots[i], negative: req.negative, aspect: req.aspect, ...size, steps: m.steps, seed: req.seed + i }, { prompt: shots[i] }, { ...env, note: i === 0 ? env.note : () => {} });
          const f = path.join(dir, `still${i}.${r.ext}`); fs.writeFileSync(f, r.buf); files.push(f);
        }
        used = step; break;
      } catch (e: any) { if (env.signal?.aborted) throw e; env.note(`↪ ${FRIENDLY[step]} unavailable for frames — trying the next option…`); }
    }
    source = used === 'local' || used === 'local-start' ? 'local AI stills' : used === 'free' ? 'free online AI stills' : 'offline sketches';
    env.note('🎬 Assembling video (Ken-Burns motion + cross-fades)…');
    const out = await storyboardVideo(files, req, env.signal);
    return { ...out, engine: `Storyboard · ${source}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export { listMedia, resolveMediaFile, mediaUrl } from './common';
export { cloudKeys } from './cloud';
export { imageEngine } from './engine';
export type { Quality } from './quality';

/** Image-to-image: re-paint an existing picture with a prompt on the local engine (strength 0.2 = touch-up … 0.8 = reimagine). */
export async function restyleImage(file: string, a: { prompt: string; strength?: number; quality?: Quality }, env: MediaEnv): Promise<{ item: MediaItem; quality: QualityReport }> {
  const m = loadSettings().media;
  const verdict = checkPrompt(a.prompt, { mature: m.mature });
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang, verdict.reason, !m.mature), verdict.reason!);
  const full = resolveMediaFile(file) ?? (fs.existsSync(file) ? file : null);
  if (!full) throw new Error(`I can't find "${file}" in the media folder.`);
  const buf = fs.readFileSync(full);
  const dims = imageDims(buf);
  if (!dims) throw new Error('That file is not a PNG, JPEG, WebP or GIF image.');
  const st = await localStatus();
  if (!st.comfyui) {
    if (!(st.installed && m.autoStartLocal)) throw new Error('Image-to-image needs the local engine (ComfyUI) — install it in Settings → Media Studio.');
    if (!(await imageEngine.ensureRunning(env.note, 240_000, env.signal))) throw new Error('the local image engine did not start (see logs/image-engine.log)');
  }
  const url = (await comfyAvailable(m.comfyUrl)) ? m.comfyUrl : imageEngine.active?.url ?? m.comfyUrl;
  const quality: Quality = a.quality ?? 'standard';
  const target = targetSize(quality === 'draft' ? 'standard' : quality, dims.width / dims.height);
  const strength = Math.max(0.1, Math.min(0.9, a.strength ?? 0.45));
  const eng = imageEngine.active ?? imageEngine.best();
  const cal = eng?.manifest;
  const req: ImageRequest = { prompt: composePrompt(a.prompt + (verdict.mature ? `, ${ADULT_GUARD}` : ''), m.style), negative: [m.negativePrompt, verdict.mature || m.mature ? MATURE_NEGATIVE : SAFE_NEGATIVE].filter(Boolean).join(', '), aspect: `${dims.width}:${dims.height}`, width: target.width, height: target.height, steps: cal?.steps ?? m.steps, seed: randSeed(), target };
  await env.freeGpu?.();
  env.note(`🎨 Re-painting ${path.basename(full)} at strength ${strength.toFixed(2)} → ${target.width}×${target.height}…`);
  try {
    const res = await comfyImg2Img(url, { buf, ext: path.extname(full).slice(1).toLowerCase() || 'png' }, req, strength, { checkpoint: m.comfyCheckpoint || cal?.checkpoint || undefined, tune: cal ? { cfg: cal.cfg, sampler: cal.sampler, scheduler: cal.scheduler } : undefined, baseOverride: cal?.width, signal: env.signal });
    const { res: out, report } = await fitToTarget(res, target, quality, env, 'local');
    return { item: saveMedia('image', out, a.prompt + ' (restyled)'), quality: report };
  } finally { imageEngine.touch(); }
}
