import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MediaItem, NetworkMode } from '../../shared/types';
import { loadSettings } from '../config';
import { Aspect, ASPECTS, aspectOf, sizeFor, composePrompt, saveMedia, ImageRequest, VideoRequest, MediaResult } from './common';
import { comfyAvailable, a1111Available, comfyImage, comfyVideo, a1111Image, ffmpegPath, storyboardVideo, storyboardShots, offlineSketch } from './local';
import { cloudImage, cloudVideo, cloudKeys, freeImage, CloudImage, CloudVideo } from './cloud';
import { imageEngine } from './engine';
import { checkPrompt, SAFE_NEGATIVE, refusalLine } from './safety';

export interface MediaEnv {
  mode: NetworkMode;
  internet: boolean;
  note: (t: string) => void;
  /** Free VRAM before a local diffusion job (unloads Ollama models on a 4 GB GPU). */
  freeGpu?: () => Promise<void>;
  signal?: AbortSignal;
  lang?: 'en' | 'bn';
}

export interface ImageArgs { prompt: string; negative_prompt?: string; style?: string; aspect?: Aspect; width?: number; height?: number; engine?: 'auto' | 'local' | 'cloud'; provider?: CloudImage; seed?: number }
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

function imageRequest(a: ImageArgs): ImageRequest {
  const m = loadSettings().media;
  const aspect: Aspect = a.aspect && a.aspect in ASPECTS ? a.aspect : a.width && a.height ? aspectOf(a.width, a.height) : aspectOf(m.width, m.height);
  const size = a.width && a.height ? { width: Math.round(a.width / 64) * 64, height: Math.round(a.height / 64) * 64 } : sizeFor(aspect, Math.max(m.width, m.height) >= 1024 ? 1024 : 768);
  return { prompt: composePrompt(a.prompt, a.style ?? m.style), negative: a.negative_prompt ?? m.negativePrompt, aspect, ...size, steps: m.steps, seed: a.seed ?? randSeed() };
}

async function localImage(req: ImageRequest, env: MediaEnv, explicitSize: boolean): Promise<MediaResult> {
  const m = loadSettings().media;
  const st = { comfyui: await comfyAvailable(m.comfyUrl), a1111: await a1111Available(m.a1111Url) };
  const eng = imageEngine.active ?? imageEngine.best();
  const cal = eng?.manifest;
  // Calibrated generation size/steps for this GPU (Setup-ImageEngine.ps1), unless the caller asked for a size.
  const r: ImageRequest = { ...req, negative: [req.negative, SAFE_NEGATIVE].filter(Boolean).join(', ') };
  if (cal?.width && !explicitSize) Object.assign(r, sizeFor(req.aspect, cal.width));
  if (cal?.steps) r.steps = cal.steps;
  const useComfy = m.localImage === 'a1111' ? false : st.comfyui || (eng?.kind === 'comfyui' && (await comfyAvailable(eng.url)));
  const useA1111 = !useComfy && m.localImage !== 'comfyui' && (st.a1111 || (!!eng && eng.kind !== 'comfyui' && (await a1111Available(eng.url))));
  if (!useComfy && !useA1111) throw new Error('the local image engine is not answering');
  await env.freeGpu?.();
  try {
    if (useComfy) {
      const url = st.comfyui ? m.comfyUrl : eng!.url;
      env.note(`🎨 Painting locally with ComfyUI (${r.width}×${r.height}, ${r.steps} steps)…`);
      return await comfyImage(url, r, { checkpoint: m.comfyCheckpoint || cal?.checkpoint || undefined, tune: cal ? { cfg: cal.cfg, sampler: cal.sampler, scheduler: cal.scheduler } : undefined, workflowFile: m.comfyImageWorkflow && fs.existsSync(m.comfyImageWorkflow) ? m.comfyImageWorkflow : undefined, signal: env.signal });
    }
    env.note(`🎨 Painting locally with ${eng?.kind === 'forge' ? 'Forge' : 'Automatic1111'} (${r.width}×${r.height})…`);
    return await a1111Image(st.a1111 ? m.a1111Url : eng!.url, r, env.signal);
  } finally { imageEngine.touch(); }
}

async function runStep(step: ImageStep, req: ImageRequest, a: ImageArgs, env: MediaEnv): Promise<MediaResult> {
  const m = loadSettings().media;
  const explicit = !!(a.width && a.height);
  switch (step) {
    case 'local': return localImage(req, env, explicit);
    case 'local-start': {
      if (!(await imageEngine.ensureRunning(env.note, 240_000, env.signal))) throw new Error('the local image engine did not start (see logs/image-engine.log)');
      return localImage(req, env, explicit);
    }
    case 'cloud': {
      const provider: CloudImage = a.provider ?? m.cloudImage;
      env.note(`🎨 Generating with ${provider} ${m.imageModels[provider]}…`);
      return cloudImage(provider, req, { model: m.imageModels[provider], signal: env.signal });
    }
    case 'free': {
      env.note('🎨 Generating with the free online engine (Pollinations · Flux, no key needed)…');
      return freeImage({ ...req, ...sizeFor(req.aspect, 1024) }, env.signal);
    }
    case 'sketch': {
      env.note('✏️ No AI image engine is reachable right now — drawing an offline concept sketch instead.');
      return offlineSketch(req, env.signal);
    }
  }
}

const FRIENDLY: Record<ImageStep, string> = { local: 'local engine', 'local-start': 'local engine', cloud: 'cloud engine', free: 'free online engine', sketch: 'offline sketch' };

/** Generate one image and save it to outputs/media. */
export async function generateImage(a: ImageArgs, env: MediaEnv): Promise<{ item: MediaItem; how: string; fallbacks: string[] }> {
  const verdict = checkPrompt(`${a.prompt} ${a.style ?? ''}`);
  if (!verdict.ok) throw new MediaRefusal(refusalLine(env.lang), verdict.reason!);
  if (a.engine === 'cloud' && env.mode === 'offline') throw new Error('Offline mode is on, so cloud image generation is disabled. Switch to Hybrid or Online mode.');
  const m = loadSettings().media;
  const req = imageRequest(a);
  const st = await localStatus();
  const provider: CloudImage = a.provider ?? m.cloudImage;
  const plan = planImage(env.mode, a.engine ?? m.engine, { localUp: st.comfyui || st.a1111, localInstalled: st.installed, autoStart: m.autoStartLocal, cloudReady: !!cloudKeys()[provider], internet: env.internet, freeOnline: m.freeOnline });
  const fallbacks: string[] = [];
  for (const step of plan) {
    try {
      const res = await runStep(step, req, a, env);
      res.width ??= req.width; res.height ??= req.height;
      return { item: saveMedia('image', res, a.prompt), how: FRIENDLY[step], fallbacks };
    } catch (e: any) {
      if (env.signal?.aborted) throw e;
      fallbacks.push(`${FRIENDLY[step]}: ${String(e?.message ?? e).slice(0, 160)}`);
      if (step !== 'sketch') env.note(`↪ ${FRIENDLY[step]} unavailable (${String(e?.message ?? e).slice(0, 120)}) — trying the next option…`);
    }
  }
  throw new Error('every image engine failed — ' + fallbacks.join('; '));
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
