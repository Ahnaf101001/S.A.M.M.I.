// Image-engine capability registry and router (pure, unit-tested).
// One table says what each engine can do; routeImage() picks one for a request and explains why, or explains
// why none fits. It never silently switches provider, never sends pictures to a cloud engine without consent for
// this request, never uses the network in Offline mode, and reports when the result will be upscaled.
import type { NetworkMode } from '../../shared/types';

export type ImageOp = 'txt2img' | 'img2img' | 'inpaint' | 'outpaint' | 'upscale' | 'references' | 'edit' | 'variation';
export type EngineId = 'comfyui' | 'forge' | 'openai' | 'gemini' | 'stability' | 'fal' | 'replicate' | 'luma' | 'pollinations' | 'sketch';

export interface EngineCaps {
  id: EngineId;
  label: string;
  location: 'local' | 'cloud';
  ops: ImageOp[];
  /** Most reference pictures one request can take (0 = none). */
  maxRefs: number;
  /** Takes a painted mask for inpainting. */
  mask: boolean;
  /** Longest side the engine paints natively, before any upscale (local depends on VRAM, see nativeLongSide). */
  nativeLongSide: number;
  cost: 'free' | 'paid';
  /** What leaves the PC: nothing, the prompt only, or the prompt and pictures. */
  sends: 'nothing' | 'prompt' | 'prompt+images';
  notes: string;
}

export const ENGINE_CAPS: Record<EngineId, EngineCaps> = {
  comfyui: { id: 'comfyui', label: 'ComfyUI (local)', location: 'local', ops: ['txt2img', 'img2img', 'inpaint', 'outpaint', 'upscale', 'references'], maxRefs: 4, mask: true, nativeLongSide: 768, cost: 'free', sends: 'nothing', notes: 'Reference pictures need IP-Adapter nodes and models installed; otherwise only img2img from one picture.' },
  forge: { id: 'forge', label: 'Forge / A1111 (local)', location: 'local', ops: ['txt2img', 'img2img', 'inpaint', 'outpaint', 'upscale'], maxRefs: 0, mask: true, nativeLongSide: 768, cost: 'free', sends: 'nothing', notes: 'Same checkpoints as ComfyUI; no multi-reference workflow here.' },
  openai: { id: 'openai', label: 'OpenAI Images (gpt-image)', location: 'cloud', ops: ['txt2img', 'edit', 'inpaint', 'references', 'variation'], maxRefs: 4, mask: true, nativeLongSide: 1536, cost: 'paid', sends: 'prompt+images', notes: 'Edits and references via /v1/images/edits (mask = PNG alpha). Variations only with dall-e-2.' },
  gemini: { id: 'gemini', label: 'Google Gemini image', location: 'cloud', ops: ['txt2img', 'edit', 'references'], maxRefs: 4, mask: false, nativeLongSide: 1024, cost: 'paid', sends: 'prompt+images', notes: 'Instruction-based editing with input pictures; no painted mask. Imagen models do text-to-image only.' },
  stability: { id: 'stability', label: 'Stability AI', location: 'cloud', ops: ['txt2img'], maxRefs: 0, mask: false, nativeLongSide: 1536, cost: 'paid', sends: 'prompt', notes: 'Text-to-image only here.' },
  fal: { id: 'fal', label: 'fal.ai (Flux)', location: 'cloud', ops: ['txt2img'], maxRefs: 0, mask: false, nativeLongSide: 1024, cost: 'paid', sends: 'prompt', notes: 'Text-to-image only here.' },
  replicate: { id: 'replicate', label: 'Replicate (Flux)', location: 'cloud', ops: ['txt2img'], maxRefs: 0, mask: false, nativeLongSide: 1024, cost: 'paid', sends: 'prompt', notes: 'Text-to-image only here.' },
  luma: { id: 'luma', label: 'Luma Photon', location: 'cloud', ops: ['txt2img'], maxRefs: 0, mask: false, nativeLongSide: 1024, cost: 'paid', sends: 'prompt', notes: 'Text-to-image only here.' },
  pollinations: { id: 'pollinations', label: 'Pollinations (free, no key)', location: 'cloud', ops: ['txt2img'], maxRefs: 0, mask: false, nativeLongSide: 1440, cost: 'free', sends: 'prompt', notes: 'Public service; the prompt is sent without an account.' },
  sketch: { id: 'sketch', label: 'Offline sketch', location: 'local', ops: ['txt2img'], maxRefs: 0, mask: false, nativeLongSide: 4096, cost: 'free', sends: 'nothing', notes: 'Abstract placeholder art, not a real generation.' },
};

/** Native long side of a local SD engine for the card's VRAM (SD1.5 on ≤6 GB; SDXL-class from 8 GB). */
export function nativeLongSide(id: EngineId, vramMB: number): number {
  if (ENGINE_CAPS[id].location !== 'local' || id === 'sketch') return ENGINE_CAPS[id].nativeLongSide;
  if (vramMB >= 8000) return 1024;
  if (vramMB >= 3500) return 768;
  return 512;
}

export interface EngineState { available: boolean; detail?: string; refsSupported?: boolean; /** local engine already running (vs. installed, starts on demand) */ running?: boolean }
export type EngineStates = Partial<Record<EngineId, EngineState>>;

export interface RouteRequest {
  op: ImageOp;
  refs?: number;
  mask?: boolean;
  width?: number; height?: number;
  mode: NetworkMode;
  internet: boolean;
  /** 'auto' lets the router choose; anything else is honoured or refused, never swapped. */
  preferred?: EngineId | 'auto';
  /** The user agreed, for this request, to send its pictures to a cloud service. */
  cloudConsent?: boolean;
  vramMB?: number;
}

export interface RouteDecision {
  engine: EngineId | null;
  reason: string;
  /** Every engine considered and why it was or was not usable (shown in Studio). */
  considered: { id: EngineId; ok: boolean; why: string }[];
  /** The engine paints smaller than the target: the result will be AI-upscaled or resized, and labelled so. */
  upscale: boolean;
  native: number;
}

const SENDS_IMAGES: ImageOp[] = ['img2img', 'inpaint', 'outpaint', 'upscale', 'references', 'edit', 'variation'];
const LOCAL_ORDER: EngineId[] = ['comfyui', 'forge'];
const CLOUD_ORDER: EngineId[] = ['openai', 'gemini', 'stability', 'fal', 'replicate', 'luma'];
/**
 * Auto order, matching planImage(): Offline → local only; Online → cloud, free service, then local;
 * Hybrid → local first when one is already running, otherwise cloud first, then local, then the free service.
 * The offline sketch always comes last for text-to-image.
 */
export function autoOrder(mode: NetworkMode, states: EngineStates): EngineId[] {
  const localRunning = LOCAL_ORDER.some((id) => states[id]?.running);
  if (mode === 'offline') return [...LOCAL_ORDER, 'sketch'];
  if (mode === 'online') return [...CLOUD_ORDER, 'pollinations', ...LOCAL_ORDER, 'sketch'];
  return localRunning ? [...LOCAL_ORDER, ...CLOUD_ORDER, 'pollinations', 'sketch'] : [...CLOUD_ORDER, ...LOCAL_ORDER, 'pollinations', 'sketch'];
}

function check(id: EngineId, r: RouteRequest, st: EngineState | undefined): { ok: boolean; why: string } {
  const c = ENGINE_CAPS[id];
  if (!c.ops.includes(r.op)) return { ok: false, why: `${c.label} cannot do ${r.op}` };
  if ((r.refs ?? 0) > c.maxRefs) return { ok: false, why: `${c.label} takes at most ${c.maxRefs} reference picture(s)` };
  if (r.op === 'references' && id === 'comfyui' && st && st.refsSupported === false) return { ok: false, why: 'ComfyUI has no IP-Adapter nodes/models installed for reference pictures' };
  if (r.mask && !c.mask) return { ok: false, why: `${c.label} cannot use a painted mask` };
  if (c.location === 'cloud') {
    if (r.mode === 'offline') return { ok: false, why: 'Offline mode: cloud engines are never used' };
    if (!r.internet) return { ok: false, why: 'no internet connection' };
    if (SENDS_IMAGES.includes(r.op) && !r.cloudConsent) return { ok: false, why: `would upload your picture(s) to ${c.label}; needs your OK for this request` };
  }
  if (!st?.available) return { ok: false, why: st?.detail ?? `${c.label} is not set up or not running` };
  return { ok: true, why: c.location === 'local' ? 'runs on this PC; nothing is uploaded' : c.sends === 'prompt' ? 'cloud: only the prompt is sent' : 'cloud: prompt and approved pictures are sent' };
}

export function routeImage(r: RouteRequest, states: EngineStates): RouteDecision {
  const target = Math.max(r.width ?? 1024, r.height ?? 1024);
  const considered: RouteDecision['considered'] = [];
  const finish = (id: EngineId | null, reason: string): RouteDecision => {
    const native = id ? nativeLongSide(id, r.vramMB ?? 0) : 0;
    return { engine: id, reason, considered, upscale: !!id && id !== 'sketch' && target > native, native };
  };
  if (r.preferred && r.preferred !== 'auto') {
    const c = check(r.preferred, r, states[r.preferred]);
    considered.push({ id: r.preferred, ...c });
    return c.ok ? finish(r.preferred, `${ENGINE_CAPS[r.preferred].label} (your choice): ${c.why}`) : finish(null, `${ENGINE_CAPS[r.preferred].label} was chosen but ${c.why}. Pick another engine; S.A.M.M.I. does not switch for you.`);
  }
  for (const id of autoOrder(r.mode, states)) {
    // the free public service and the sketch only stand in for plain text-to-image
    if ((id === 'pollinations' || id === 'sketch') && r.op !== 'txt2img') continue;
    const c = check(id, r, states[id]);
    considered.push({ id, ...c });
    if (c.ok) return finish(id, `${ENGINE_CAPS[id].label}: ${c.why}`);
  }
  const consentBlocked = considered.some((x) => /needs your OK/.test(x.why));
  return finish(null, consentBlocked ? 'No local engine can do this; a cloud engine could, but only after you approve sending the picture(s).' : r.mode === 'offline' ? `No local engine can do ${r.op} right now (Offline mode never uses the cloud).` : `No engine can do ${r.op} right now.`);
}
