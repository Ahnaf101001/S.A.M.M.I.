import * as fs from 'fs';
import type { MediaItem, NetworkMode } from '../../shared/types';
import { loadSettings } from '../config';
import { resolveMediaEngine } from '../modes';
import { Aspect, ASPECTS, aspectOf, sizeFor, composePrompt, saveMedia, ImageRequest, VideoRequest, MediaResult } from './common';
import { comfyAvailable, a1111Available, comfyImage, comfyVideo, a1111Image, ffmpegPath, storyboardVideo, titleCardStills, storyboardShots } from './local';
import { cloudImage, cloudVideo, cloudKeys, CloudImage, CloudVideo } from './cloud';

export interface MediaEnv {
  mode: NetworkMode;
  internet: boolean;
  note: (t: string) => void;
  /** Free VRAM before a local diffusion job (unloads Ollama models on a 4 GB GPU). */
  freeGpu?: () => Promise<void>;
  signal?: AbortSignal;
}

export interface ImageArgs { prompt: string; negative_prompt?: string; style?: string; aspect?: Aspect; width?: number; height?: number; engine?: 'auto' | 'local' | 'cloud'; provider?: CloudImage; seed?: number }
export interface VideoArgs { prompt: string; negative_prompt?: string; style?: string; aspect?: Aspect; seconds?: number; engine?: 'auto' | 'local' | 'cloud'; provider?: CloudVideo; storyboard?: boolean; seed?: number }

export async function localStatus() {
  const m = loadSettings().media;
  const [comfyui, a1111] = await Promise.all([comfyAvailable(m.comfyUrl), a1111Available(m.a1111Url)]);
  return { comfyui, a1111, ffmpeg: !!ffmpegPath() };
}

const randSeed = () => Math.floor(Math.random() * 2 ** 31);

function imageRequest(a: ImageArgs): ImageRequest {
  const m = loadSettings().media;
  const aspect: Aspect = a.aspect && a.aspect in ASPECTS ? a.aspect : a.width && a.height ? aspectOf(a.width, a.height) : aspectOf(m.width, m.height);
  const size = a.width && a.height ? { width: Math.round(a.width / 64) * 64, height: Math.round(a.height / 64) * 64 } : sizeFor(aspect, Math.max(m.width, m.height) >= 1024 ? 1024 : 768);
  return { prompt: composePrompt(a.prompt, a.style ?? m.style), negative: a.negative_prompt ?? m.negativePrompt, aspect, ...size, steps: m.steps, seed: a.seed ?? randSeed() };
}

async function localImage(req: ImageRequest, env: MediaEnv, st: { comfyui: boolean; a1111: boolean }): Promise<MediaResult> {
  const m = loadSettings().media;
  const useComfy = m.localImage === 'comfyui' ? st.comfyui : m.localImage === 'a1111' ? false : st.comfyui;
  const useA1111 = m.localImage === 'a1111' ? st.a1111 : m.localImage === 'comfyui' ? false : !st.comfyui && st.a1111;
  if (!useComfy && !useA1111) {
    throw new Error(`No local image engine is running. Start ComfyUI (${m.comfyUrl}) or Automatic1111/Forge with --api (${m.a1111Url}), or switch Settings → Media to Cloud.`);
  }
  await env.freeGpu?.();
  if (useComfy) {
    env.note(`🎨 Generating with ComfyUI (${req.width}×${req.height})…`);
    return comfyImage(m.comfyUrl, req, { checkpoint: m.comfyCheckpoint || undefined, workflowFile: m.comfyImageWorkflow && fs.existsSync(m.comfyImageWorkflow) ? m.comfyImageWorkflow : undefined, signal: env.signal });
  }
  env.note(`🎨 Generating with Automatic1111 (${req.width}×${req.height})…`);
  return a1111Image(m.a1111Url, req, env.signal);
}

/** Generate one image and save it to outputs/media. */
export async function generateImage(a: ImageArgs, env: MediaEnv): Promise<{ item: MediaItem; how: string }> {
  const m = loadSettings().media;
  const req = imageRequest(a);
  const st = await localStatus();
  const provider: CloudImage = a.provider ?? m.cloudImage;
  const cloudReady = env.mode !== 'offline' && env.internet && !!cloudKeys()[provider];
  const pick = resolveMediaEngine(env.mode, a.engine ?? m.engine, st.comfyui || st.a1111, cloudReady);
  if (a.engine === 'cloud' && env.mode === 'offline') throw new Error('Offline mode is on, so cloud image generation is disabled. Switch to Hybrid or Online mode.');
  let res: MediaResult;
  if (pick.engine === 'cloud') {
    env.note(`🎨 Generating with ${provider} ${m.imageModels[provider]}…`);
    res = await cloudImage(provider, req, { model: m.imageModels[provider], signal: env.signal });
  } else if (pick.engine === 'local') {
    res = await localImage(req, env, st);
  } else throw new Error(pick.reason);
  res.width ??= req.width; res.height ??= req.height;
  return { item: saveMedia('image', res, a.prompt), how: pick.reason };
}

/** Generate a short video (cloud model, ComfyUI video workflow, or FFmpeg storyboard) and save it. */
export async function generateVideo(a: VideoArgs, env: MediaEnv): Promise<{ item: MediaItem; how: string }> {
  const m = loadSettings().media;
  const seconds = Math.max(2, Math.min(20, Math.round(a.seconds ?? m.videoSeconds)));
  const aspect: Aspect = a.aspect && a.aspect in ASPECTS ? a.aspect : '16:9';
  const req: VideoRequest = { prompt: composePrompt(a.prompt, a.style ?? m.style), negative: a.negative_prompt ?? m.negativePrompt, aspect, seconds, seed: a.seed ?? randSeed() };
  const st = await localStatus();
  const comfyVideoReady = st.comfyui && !!m.comfyVideoWorkflow && fs.existsSync(m.comfyVideoWorkflow);
  const provider: CloudVideo = a.provider ?? m.cloudVideo;
  const cloudReady = env.mode !== 'offline' && env.internet && !!cloudKeys()[provider === 'runway' ? 'runway' : provider];
  if (a.engine === 'cloud' && env.mode === 'offline') throw new Error('Offline mode is on, so cloud video generation is disabled. Switch to Hybrid or Online mode.');
  const pick = a.storyboard ? { engine: 'local' as const, reason: 'storyboard requested' } : resolveMediaEngine(env.mode, a.engine ?? m.engine, comfyVideoReady, cloudReady);
  let res: MediaResult;
  if (pick.engine === 'cloud') {
    env.note(`🎬 Generating video with ${provider} ${m.videoModels[provider]} — this can take a few minutes…`);
    res = await cloudVideo(provider, req, {
      model: m.videoModels[provider], signal: env.signal,
      firstFrame: async () => {
        const img = await cloudImage(m.cloudImage, { prompt: req.prompt, negative: req.negative, aspect, width: 1280, height: 720, steps: m.steps, seed: req.seed }, { model: m.imageModels[m.cloudImage], signal: env.signal });
        return `data:image/${img.ext === 'jpg' ? 'jpeg' : img.ext};base64,` + img.buf.toString('base64');
      },
    });
  } else if (pick.engine === 'local' && comfyVideoReady && !a.storyboard) {
    await env.freeGpu?.();
    env.note('🎬 Generating video with your ComfyUI video workflow…');
    res = await comfyVideo(m.comfyUrl, req, m.comfyVideoWorkflow, { signal: env.signal });
  } else if (pick.engine === 'local') {
    res = await storyboard(req, env, st);
  } else throw new Error(pick.reason);
  return { item: saveMedia('video', res, a.prompt), how: res.engine.startsWith('FFmpeg') ? 'storyboard' : pick.reason };
}

/** Offline fallback: stills from the local image engine (or title cards) → Ken-Burns + cross-fade MP4. */
async function storyboard(req: VideoRequest, env: MediaEnv, st: { comfyui: boolean; a1111: boolean; ffmpeg: boolean }): Promise<MediaResult> {
  if (!st.ffmpeg) throw new Error('FFmpeg is missing — run npm install in the S.A.M.M.I. folder.');
  const n = Math.max(2, Math.min(5, Math.round(req.seconds / 2.5)));
  const tmp: string[] = [];
  let source = 'title cards';
  const os = await import('os'); const path = await import('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-stills-'));
  try {
    if (st.comfyui || st.a1111) {
      source = st.comfyui ? 'ComfyUI stills' : 'Automatic1111 stills';
      const shots = storyboardShots(req.prompt, n);
      const size = sizeFor(req.aspect, 768);
      for (let i = 0; i < n; i++) {
        env.note(`🎬 Storyboard frame ${i + 1}/${n}…`);
        const r = await localImage({ prompt: shots[i], negative: req.negative, aspect: req.aspect, ...size, steps: loadSettings().media.steps, seed: req.seed + i }, { ...env, note: () => {} }, st);
        const f = path.join(dir, `still${i}.${r.ext}`); fs.writeFileSync(f, r.buf); tmp.push(f);
      }
    } else {
      env.note('🎬 No local image/video model detected — building a title-card storyboard with FFmpeg…');
      const cards = await titleCardStills(req.prompt, n, req.aspect, env.signal);
      tmp.push(...cards.files);
    }
    env.note('🎬 Assembling video (Ken-Burns motion + cross-fades)…');
    const out = await storyboardVideo(tmp, req, env.signal);
    return { ...out, engine: `FFmpeg storyboard · ${source}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const f of tmp) { try { if (f.includes('sammi-cards-')) fs.rmSync(path.dirname(f), { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

export { listMedia, resolveMediaFile, mediaUrl } from './common';
export { cloudKeys } from './cloud';
