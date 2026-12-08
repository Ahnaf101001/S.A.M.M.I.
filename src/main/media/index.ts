import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MediaItem, NetworkMode } from '../../shared/types';
import { loadSettings } from '../config';
import { Aspect, ASPECTS, aspectOf, sizeFor, composePrompt, saveMedia, resolveMediaFile, ImageRequest, VideoRequest, MediaResult, MediaParams } from './common';
import { Quality, QUALITIES, targetSize, baseSize, ratioOf, imageDims } from './quality';
import { comfyAvailable, a1111Available, comfyImage, comfyVideo, a1111Image, comfyUpscale, comfyImg2Img, comfyMasked, a1111Img2Img, padForOutpaint, cleanPad, Pad, SamplerTune, lanczosResize, ffmpegPath, storyboardVideo, storyboardShots, offlineSketch } from './local';
import { applyProfile, cleanTune, UserProfile, USER_PROFILES } from './profile';
import { comfyReferenceImage } from './conditioning';
import { cloudImage, cloudVideo, cloudKeys, freeImage, CloudImage, CloudVideo, cloudReferenceImage, cloudEditImage, cloudVariation, openaiQuality, rolesOf, type RefImage, type RefRole } from './cloud';
import { imageEngine } from './engine';
import { checkPrompt, SAFE_NEGATIVE, MATURE_NEGATIVE, ADULT_GUARD, refusalLine } from './safety';
import { isExcludedReal } from '../exclusion';

export interface MediaEnv {
  mode: NetworkMode;
  internet: boolean;
  note: (t: string) => void;
  /** Free VRAM before a local diffusion job (unloads Ollama models on a 4 GB GPU). */
  freeGpu?: () => Promise<void>;
  signal?: AbortSignal;
  lang?: 'en' | 'bn';
}

export interface ImageArgs {
  prompt: string; negative_prompt?: string; style?: string; aspect?: Aspect; width?: number; height?: number; quality?: Quality; engine?: 'auto' | 'local' | 'cloud'; provider?: CloudImage; seed?: number;
  /** Studio overrides for local engines (cloud engines ignore them): sampler / scheduler ids (ComfyUI names), steps, CFG, profile */
  sampler?: string; scheduler?: string; steps?: number; cfg?: number; profile?: UserProfile;
}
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

/** The profile in force: the request's, else Settings → Media Studio → Profile. */
function profileOf(a: { profile?: UserProfile }): UserProfile {
  const p = a.profile ?? loadSettings().media.profile;
  return USER_PROFILES.includes(p) ? p : 'auto';
}

/** Calibrated sampler settings with the user's Studio choices on top, plus the step count for this profile. */
function localTune(a: { sampler?: string; scheduler?: string; cfg?: number; steps?: number; profile?: UserProfile }, cal: { cfg?: number; sampler?: string; scheduler?: string; profile?: string; width?: number; steps?: number } | undefined) {
  const m = loadSettings().media;
  const prof = applyProfile(profileOf(a), cal, m.steps);
  const user = cleanTune(a);
  const tune: SamplerTune = { ...(cal ? { cfg: cal.cfg, sampler: cal.sampler, scheduler: cal.scheduler } : {}), ...(user.cfg != null ? { cfg: user.cfg } : {}), ...(user.sampler ? { sampler: user.sampler } : {}), ...(user.scheduler ? { scheduler: user.scheduler } : {}) };
  return { prof, tune, steps: user.steps ?? prof.steps, user };
}

async function localImage(req: ImageRequest, env: MediaEnv, a: ImageArgs = { prompt: req.prompt }): Promise<MediaResult> {
  const m = loadSettings().media;
  const st = { comfyui: await comfyAvailable(m.comfyUrl), a1111: await a1111Available(m.a1111Url) };
  const eng = imageEngine.active ?? imageEngine.best();
  const cal = eng?.manifest;
  const { prof, tune, steps } = localTune(a, cal);
  const r: ImageRequest = { ...req, steps };
  // draft = the profile's native size for this GPU
  if (!r.target && (prof.baseOverride ?? cal?.width)) Object.assign(r, baseSize(prof.baseOverride ?? cal!.width!, ratioOf(r.aspect)));
  const useComfy = m.localImage === 'a1111' ? false : st.comfyui || (eng?.kind === 'comfyui' && (await comfyAvailable(eng.url)));
  const useA1111 = !useComfy && m.localImage !== 'comfyui' && (st.a1111 || (!!eng && eng.kind !== 'comfyui' && (await a1111Available(eng.url))));
  if (!useComfy && !useA1111) throw new Error('the local image engine is not answering');
  await env.freeGpu?.();
  const t = r.target ?? { width: r.width, height: r.height };
  const profNote = prof.label === 'Auto' ? '' : ` · ${prof.label} profile`;
  try {
    if (useComfy) {
      const url = st.comfyui ? m.comfyUrl : eng!.url;
      return await comfyImage(url, r, {
        checkpoint: m.comfyCheckpoint || cal?.checkpoint || undefined, lowMemory: prof.lowMemory, baseOverride: prof.baseOverride, noHires: prof.noHires,
        tune: Object.keys(tune).length ? tune : undefined,
        workflowFile: m.comfyImageWorkflow && fs.existsSync(m.comfyImageWorkflow) ? m.comfyImageWorkflow : undefined,
        signal: env.signal,
        onPlan: (p, ckpt, up) => env.note(`🎨 Painting locally with ComfyUI · ${ckpt.replace(/\.(safetensors|ckpt)$/i, '')}${profNote}: ${p.base.width}×${p.base.height}${p.hires > 1 ? ` → hires ${p.decoded.width}×${p.decoded.height}` : ''}${p.upscale === 'model' ? ` → AI upscale (${up})` : ''}${p.upscale !== 'none' ? ` → ${t.width}×${t.height}` : ''} · ${r.steps} steps${tune.sampler ? ' · ' + tune.sampler : ''}${tune.cfg != null ? ' · CFG ' + tune.cfg : ''}…`),
      });
    }
    const label = eng?.kind === 'forge' ? 'Forge' : 'Automatic1111';
    env.note(`🎨 Painting locally with ${label}${profNote} → ${t.width}×${t.height} · ${r.steps} steps…`);
    return await a1111Image(st.a1111 ? m.a1111Url : eng!.url, r, { signal: env.signal, lowMemory: prof.lowMemory, baseOverride: prof.baseOverride, noHires: prof.noHires, tune, label });
  } finally { imageEngine.touch(); }
}

async function runStep(step: ImageStep, req: ImageRequest, a: ImageArgs, env: MediaEnv): Promise<MediaResult> {
  const m = loadSettings().media;
  switch (step) {
    case 'local': return localImage(req, env, a);
    case 'local-start': {
      if (!(await imageEngine.ensureRunning(env.note, 240_000, env.signal))) throw new Error('the local image engine did not start (see logs/image-engine.log)');
      return localImage(req, env, a);
    }
    case 'cloud': {
      const provider: CloudImage = a.provider ?? m.cloudImage;
      env.note(`🎨 Generating with ${provider} ${m.imageModels[provider]}…`);
      return cloudImage(provider, req, { model: m.imageModels[provider], signal: env.signal, quality: openaiQuality(a.quality) });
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
      const local = step === 'local' || step === 'local-start';
      const u = cleanTune(a);
      const params: MediaParams = { mode: 'txt2img', negative: a.negative_prompt, aspect: req.aspect, quality, seed: req.seed, ...(local ? { ...u, steps: u.steps ?? undefined, profile: profileOf(a) } : {}) };
      return { item: saveMedia('image', res, a.prompt, params), how: FRIENDLY[step], fallbacks, quality: report };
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
  const full = resolveMediaFile(file) ?? (!isExcludedReal(file) && fs.existsSync(file) ? file : null);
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

export interface EditArgs {
  mode: 'img2img' | 'inpaint' | 'outpaint';
  prompt: string;
  /** a gallery file name (or a path) … */
  file?: string;
  /** … or picture bytes the user picked in the Studio panel (never saved to the gallery on their own) */
  data?: Buffer;
  /** inpaint mask, PNG: white = repaint, black = keep */
  mask?: Buffer;
  /** outpaint margins in source pixels */
  pad?: Partial<Pad>;
  strength?: number;
  quality?: Quality;
  /** Where to edit: the local engine (default, nothing leaves the PC) or a cloud provider (needs cloudConsent). */
  engine?: 'local' | 'openai' | 'gemini';
  /** The user agreed, for this request, to send this picture (and mask) to the chosen cloud provider. */
  cloudConsent?: boolean;
  negative_prompt?: string; sampler?: string; scheduler?: string; steps?: number; cfg?: number; seed?: number; profile?: UserProfile;
}

/** True only for pictures S.A.M.M.I. itself generated (gallery file with a generation sidecar). */
export function isOwnGeneration(file: string | undefined): boolean {
  if (!file) return false;
  const full = resolveMediaFile(file);
  if (!full || !fs.existsSync(full + '.json')) return false;
  try { const meta = JSON.parse(fs.readFileSync(full + '.json', 'utf8')); return meta?.kind === 'image' && typeof meta.engine === 'string' && !/^(imported|upload)/i.test(meta.engine); } catch { return false; }
}

const MAX_UPLOAD = 25 * 1024 * 1024;

/**
 * Edit an existing picture on the local engine: img2img (re-paint), inpaint (mask) or outpaint (extend the canvas).
 * Same safety gate as text-to-image. Mature mode only ever applies to pictures S.A.M.M.I. generated itself —
 * an uploaded or outside photo may show a real person, so it is always edited under the safe rules.
 */
export async function editImage(a: EditArgs, env: MediaEnv): Promise<{ item: MediaItem; quality: QualityReport }> {
  const m = loadSettings().media;
  const own = !a.data && isOwnGeneration(a.file);
  const matureOk = m.mature && own;
  const verdict = checkPrompt(a.prompt, { mature: matureOk });
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang, verdict.reason, !matureOk), verdict.reason!);
  if (!['img2img', 'inpaint', 'outpaint'].includes(a.mode)) throw new Error('unknown edit mode ' + a.mode);
  let buf: Buffer; let ext = 'png'; let name = 'upload';
  if (a.data) {
    if (a.data.length > MAX_UPLOAD) throw new Error('That picture is larger than 25 MB.');
    buf = a.data;
  } else {
    const full = a.file ? resolveMediaFile(a.file) ?? (!isExcludedReal(a.file) && fs.existsSync(a.file) ? a.file : null) : null;
    if (!full) throw new Error(`I can't find "${a.file ?? ''}" in the media folder.`);
    buf = fs.readFileSync(full); ext = path.extname(full).slice(1).toLowerCase() || 'png'; name = path.basename(full);
  }
  const dims = imageDims(buf);
  if (!dims) throw new Error('That file is not a PNG, JPEG, WebP or GIF image.');
  if (a.data) ext = buf.readUInt32BE(0) === 0x89504e47 ? 'png' : buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg' : buf.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : 'png';
  if (a.mode === 'inpaint') {
    if (!a.mask || !imageDims(a.mask)) throw new Error('Paint over the area to change first (the inpaint mask is empty).');
  }
  const pad = cleanPad(a.pad);
  if (a.mode === 'outpaint' && !(pad.left + pad.top + pad.right + pad.bottom)) throw new Error('Choose how far to extend the picture (left / top / right / bottom).');
  if (a.engine === 'openai' || a.engine === 'gemini') return cloudEdit(a, { buf, ext, name, dims }, pad, env);
  // the local engine — nothing leaves the PC
  const st = await localStatus();
  if (!st.comfyui && !st.a1111) {
    if (!(st.installed && m.autoStartLocal)) throw new Error('Editing pictures needs the local image engine (ComfyUI or Forge) — install it in Settings → Media Studio.');
    if (!(await imageEngine.ensureRunning(env.note, 240_000, env.signal))) throw new Error('the local image engine did not start (see logs/image-engine.log)');
  }
  const eng = imageEngine.active ?? imageEngine.best();
  const comfyUrl = (await comfyAvailable(m.comfyUrl)) ? m.comfyUrl : eng?.kind === 'comfyui' && (await comfyAvailable(eng.url)) ? eng.url : null;
  const webuiUrl = comfyUrl ? null : (await a1111Available(m.a1111Url)) ? m.a1111Url : eng && eng.kind !== 'comfyui' && (await a1111Available(eng.url)) ? eng.url : null;
  if (!comfyUrl && !webuiUrl) throw new Error('the local image engine is not answering');
  const label = eng?.kind === 'forge' ? 'Forge' : 'Automatic1111';
  const outW = dims.width + (a.mode === 'outpaint' ? pad.left + pad.right : 0), outH = dims.height + (a.mode === 'outpaint' ? pad.top + pad.bottom : 0);
  const quality: Quality = a.quality ?? 'standard';
  const target = targetSize(quality === 'draft' ? 'standard' : quality, outW / outH);
  const strength = a.mode === 'outpaint' ? 1 : Math.max(0.1, Math.min(1, a.strength ?? (a.mode === 'inpaint' ? 0.85 : 0.45)));
  const cal = eng?.manifest;
  const { prof, tune, steps, user } = localTune(a, cal);
  const negative = [a.negative_prompt ?? m.negativePrompt, verdict.mature || matureOk ? MATURE_NEGATIVE : SAFE_NEGATIVE].filter(Boolean).join(', ');
  const req: ImageRequest = { prompt: composePrompt(a.prompt + (verdict.mature ? `, ${ADULT_GUARD}` : ''), m.style), negative, aspect: `${outW}:${outH}`, width: target.width, height: target.height, steps, seed: a.seed ?? randSeed(), target };
  await env.freeGpu?.();
  const what = a.mode === 'img2img' ? `Re-painting ${name} at strength ${strength.toFixed(2)}` : a.mode === 'inpaint' ? `Inpainting the masked area of ${name}` : `Extending ${name} by ${pad.left}/${pad.top}/${pad.right}/${pad.bottom} px (L/T/R/B)`;
  env.note(`🎨 ${what} → ${target.width}×${target.height} on ${comfyUrl ? 'ComfyUI' : label}…`);
  const src = { buf, ext };
  try {
    let res: MediaResult;
    if (comfyUrl) {
      const o = { checkpoint: m.comfyCheckpoint || cal?.checkpoint || undefined, tune, baseOverride: prof.baseOverride, signal: env.signal };
      res = a.mode === 'img2img' ? await comfyImg2Img(comfyUrl, src, req, strength, o) : await comfyMasked(comfyUrl, a.mode, src, req, strength, { ...o, mask: a.mask, pad });
    } else if (a.mode === 'outpaint') {
      const p = await padForOutpaint(src, pad, 16, env.signal);
      res = await a1111Img2Img(webuiUrl!, { buf: p.image, ext: 'png' }, req, 1, { signal: env.signal, tune, baseOverride: prof.baseOverride, label, mask: p.mask, fill: 2, maskBlur: 12, kind: 'outpaint' });
    } else {
      res = await a1111Img2Img(webuiUrl!, src, req, strength, { signal: env.signal, tune, baseOverride: prof.baseOverride, label, mask: a.mode === 'inpaint' ? a.mask : undefined });
    }
    const { res: out, report } = await fitToTarget(res, target, quality, env, 'local');
    const params: MediaParams = { mode: a.mode, negative: a.negative_prompt, ...user, seed: req.seed, strength: a.mode === 'outpaint' ? undefined : strength, quality, profile: profileOf(a), source: a.data ? 'upload' : name, ...(a.mode === 'outpaint' ? { pad } : {}) };
    const suffix = a.mode === 'img2img' ? ' (restyled)' : a.mode === 'inpaint' ? ' (inpainted)' : ' (outpainted)';
    return { item: saveMedia('image', out, a.prompt + suffix, params), quality: report };
  } finally { imageEngine.touch(); }
}

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

/** Black-and-white mask (white = repaint) → the PNG OpenAI expects: transparent where it should repaint (Electron main only). */
export async function maskToAlpha(mask: Buffer, w: number, h: number, signal?: AbortSignal): Promise<Buffer> {
  const { nativeImage } = require('electron') as typeof import('electron');
  const img = nativeImage.createFromBuffer(mask);
  if (img.isEmpty()) throw new Error('The inpaint mask could not be read.');
  const bgra = img.resize({ width: w, height: h, quality: 'good' }).toBitmap();
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const lum = (bgra[i * 4] + bgra[i * 4 + 1] + bgra[i * 4 + 2]) / 3;
    out[i * 4 + 3] = lum > 127 ? 0 : 255; // white (repaint) → transparent
  }
  if (signal?.aborted) throw new Error('cancelled');
  return nativeImage.createFromBitmap(out, { width: w, height: h }).toPNG();
}

/** Cloud edit (OpenAI images/edits or Gemini instruction edit). Uploads only with this request's consent; never Offline. */
async function cloudEdit(a: EditArgs, src: { buf: Buffer; ext: string; name: string; dims: { width: number; height: number } }, pad: Pad, env: MediaEnv) {
  const p = a.engine as 'openai' | 'gemini';
  const label = p === 'openai' ? 'OpenAI' : 'Gemini';
  if (!a.cloudConsent) throw new Error(`Editing on ${label} uploads this picture; tick "Send this picture" for this request first.`);
  if (env.mode === 'offline') throw new Error(`Offline mode never uses ${label}. Edit on the local engine, or switch to Hybrid/Online.`);
  if (a.mode === 'outpaint') throw new Error(`${label} editing here cannot extend the canvas; use the local engine for outpainting.`);
  if (!cloudKeys()[p]) throw new Error(`${label} isn't set up: add its API key in Settings → Media Studio.`);
  // uploaded pictures may show a real person: always the safe rules, whatever Mature mode says
  const verdict = checkPrompt(a.prompt, { mature: false });
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang, verdict.reason, true), verdict.reason!);
  const m = loadSettings().media;
  const quality: Quality = a.quality ?? 'standard';
  const mask = a.mode === 'inpaint' && a.mask ? (p === 'openai' ? await maskToAlpha(a.mask, src.dims.width, src.dims.height, env.signal) : a.mask) : undefined;
  env.note(`🎨 Sending ${src.name}${mask ? ' and its mask' : ''} to ${label} for editing (you approved this request)…`);
  const res = await cloudEditImage(p, { buf: src.buf, mime: MIME[src.ext] ?? 'image/png' }, a.prompt, { model: m.imageModels[p], signal: env.signal, quality: openaiQuality(quality), mask, aspect: `${src.dims.width}:${src.dims.height}` });
  const target = targetSize(quality === 'draft' ? 'standard' : quality, src.dims.width / src.dims.height);
  const { res: out, report } = await fitToTarget(res, target, quality, env, 'cloud');
  const params: MediaParams = { mode: a.mode, negative: a.negative_prompt, quality, source: a.data ? 'upload' : src.name, provider: p };
  return { item: saveMedia('image', out, a.prompt + ` (edited on ${label})`, params), quality: report };
}

/** Variation of a picture (OpenAI dall-e-2 only — the only official variations endpoint). Consent required. */
export async function variationImage(a: { file?: string; data?: Buffer; cloudConsent: boolean }, env: MediaEnv, fetchImpl?: typeof fetch): Promise<{ item: MediaItem; quality: QualityReport }> {
  if (!a.cloudConsent) throw new Error('Variations upload this picture to OpenAI; tick "Send this picture" for this request first.');
  if (env.mode === 'offline') throw new Error('Offline mode never uses OpenAI. Use Image → Image on the local engine for variations.');
  if (!cloudKeys().openai) throw new Error('OpenAI isn\'t set up: add its API key in Settings → Media Studio.');
  const full = a.data ? null : a.file ? resolveMediaFile(a.file) : null;
  const buf = a.data ?? (full ? fs.readFileSync(full) : null);
  if (!buf) throw new Error('Choose a picture first.');
  env.note('🎨 Sending the picture to OpenAI dall-e-2 for a variation (you approved this request)…');
  const res = await cloudVariation(buf, { signal: env.signal }, fetchImpl);
  const { res: out, report } = await fitToTarget(res, { width: 1024, height: 1024 }, 'standard', env, 'cloud');
  return { item: saveMedia('image', out, 'Variation' + (full ? ` of ${path.basename(full)}` : ''), { mode: 'variation', source: a.data ? 'upload' : path.basename(full!) }), quality: report };
}

/** Image-to-image: re-paint an existing picture with a prompt on the local engine (strength 0.2 = touch-up … 0.8 = reimagine). */
export async function restyleImage(file: string, a: { prompt: string; strength?: number; quality?: Quality }, env: MediaEnv): Promise<{ item: MediaItem; quality: QualityReport }> {
  return editImage({ mode: 'img2img', file, prompt: a.prompt, strength: a.strength, quality: a.quality }, env);
}

// ------------------------------------------------------------------ reference-conditioned generation

/** Local reference generation (ComfyUI + IP-Adapter). Works offline; refuses clearly when the parts are missing. */
async function localReferenceImage(a: ReferenceArgs, env: MediaEnv, fetchImpl?: typeof fetch): Promise<{ item: MediaItem; quality: QualityReport }> {
  const verdict = checkPrompt(a.prompt, { mature: false });
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang, verdict.reason, true), verdict.reason!);
  if (!a.refs.length) throw new Error('Add at least one reference picture.');
  if (a.refs.length > 4) throw new Error('Use at most 4 reference pictures.');
  const m = loadSettings().media;
  const st = await localStatus();
  if (!st.comfyui) {
    if (!(st.installed && m.autoStartLocal && st.engineKind === 'comfyui')) throw new Error('Local reference pictures need ComfyUI running (Settings → Media Studio).');
    if (!(await imageEngine.ensureRunning(env.note, 240_000, env.signal))) throw new Error('the local image engine did not start (see logs/image-engine.log)');
  }
  const eng = imageEngine.active ?? imageEngine.best();
  const url = (await comfyAvailable(m.comfyUrl)) ? m.comfyUrl : eng?.url ?? m.comfyUrl;
  const aspect = a.aspect ?? '1:1';
  const quality: Quality = a.quality ?? 'standard';
  const base = baseSize(eng?.manifest?.width ?? 768, ratioOf(aspect));
  const req: ImageRequest = { prompt: composePrompt(a.prompt, m.style), negative: [a.negative_prompt ?? m.negativePrompt, SAFE_NEGATIVE].filter(Boolean).join(', '), aspect, width: base.width, height: base.height, steps: m.steps, seed: randSeed() };
  const refs = a.refs.map((r) => {
    if (!imageDims(r.buf)) throw new Error('One of the reference pictures is not a PNG, JPEG or WebP image.');
    return { buf: r.buf, ext: r.buf.readUInt32BE(0) === 0x89504e47 ? 'png' : r.buf[0] === 0xff && r.buf[1] === 0xd8 ? 'jpg' : 'webp', roles: rolesOf(r.role) };
  });
  await env.freeGpu?.();
  env.note(`🎨 Painting locally with ${refs.length} reference picture${refs.length > 1 ? 's' : ''} (ComfyUI + IP-Adapter, nothing uploaded)…`);
  try {
    const res = await comfyReferenceImage(url, req, refs, { checkpoint: m.comfyCheckpoint || eng?.manifest?.checkpoint || undefined, signal: env.signal, fetchImpl });
    const { res: fitted, report } = await fitToTarget(res, targetSize(quality, ratioOf(aspect)), quality, env, 'local');
    const params: MediaParams = { mode: 'references', negative: a.negative_prompt, aspect, quality, provider: 'local', source: `${refs.length} reference(s): ${refs.map((r) => r.roles.join('+')).join(', ')}` };
    return { item: saveMedia('image', fitted, a.prompt + ' (from references, local)', params), quality: report };
  } finally { imageEngine.touch(); }
}


export interface ReferenceArgs {
  prompt: string; negative_prompt?: string; aspect?: Aspect; quality?: Quality;
  /** 'local' = ComfyUI with IP-Adapter on this PC (nothing uploaded); otherwise a cloud provider. */
  provider: 'openai' | 'gemini' | 'local';
  refs: { buf: Buffer; role: RefRole | RefRole[] }[];
  /** The user agreed, for this request, to send these pictures to the provider. Required. */
  cloudConsent: boolean;
}

/**
 * Generate from up to 4 reference pictures with roles (character, outfit, style, background, pose, composition) on a
 * cloud provider. Uploaded pictures may show real people, so Mature mode never applies here; the provider's own
 * safety rules also apply and are not bypassed. Output is fitted to the requested quality like any other picture,
 * and the report says what the provider painted natively and how it was enlarged.
 */
export async function referenceImage(a: ReferenceArgs, env: MediaEnv, fetchImpl?: typeof fetch): Promise<{ item: MediaItem; quality: QualityReport }> {
  if (a.provider === 'local') return localReferenceImage(a, env, fetchImpl);
  if (!a.cloudConsent) throw new Error('Sending pictures to a cloud service needs your OK for this request (tick "Send these pictures").');
  if (env.mode === 'offline') throw new Error('Reference generation uses OpenAI or Gemini, which needs Online or Hybrid mode. Offline, use Image → Image on the local engine.');
  const verdict = checkPrompt(a.prompt, { mature: false });
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang, verdict.reason, true), verdict.reason!);
  if (!cloudKeys()[a.provider]) throw new Error(`${a.provider === 'openai' ? 'OpenAI' : 'Gemini'} isn't set up: add its API key in Settings → Media Studio.`);
  const refs: RefImage[] = a.refs.map((r) => {
    const d = imageDims(r.buf);
    if (!d) throw new Error('One of the reference pictures is not a PNG, JPEG or WebP image.');
    const mime = r.buf.readUInt32BE(0) === 0x89504e47 ? 'image/png' : r.buf[0] === 0xff && r.buf[1] === 0xd8 ? 'image/jpeg' : 'image/webp';
    return { buf: r.buf, mime, role: r.role };
  });
  const m = loadSettings().media;
  const aspect = a.aspect ?? '1:1';
  const quality: Quality = a.quality ?? 'standard';
  env.note(`🎨 Sending ${refs.length} reference picture${refs.length > 1 ? 's' : ''} to ${a.provider === 'openai' ? 'OpenAI' : 'Gemini'} (you approved this request)…`);
  const res = await cloudReferenceImage(a.provider, a.prompt, refs, aspect, { model: m.imageModels[a.provider], signal: env.signal, negative: a.negative_prompt, quality: openaiQuality(quality) }, fetchImpl);
  const target = targetSize(quality, ratioOf(aspect));
  const { res: fitted, report } = await fitToTarget(res, target, quality, env, 'cloud');
  const params: MediaParams = { mode: 'references', negative: a.negative_prompt, aspect, quality, source: `${refs.length} reference(s): ${refs.map((r) => rolesOf(r.role).join('+')).join(', ')}` };
  return { item: saveMedia('image', fitted, a.prompt + ' (from references)', params), quality: report };
}
