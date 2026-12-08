// Manual generation profiles (Settings → Media Studio / Studio panel): the user can override the GPU calibration.
//   auto      — exactly what Setup-ImageEngine.ps1 / calibrate() picked for this GPU
//   lowvram   — smallest memory footprint: capped base size, no hires pass (upscaler instead), ≤ 20 steps,
//               engine launched with its low-VRAM flag (ComfyUI --lowvram, Forge --always-offload-from-vram)
//   balanced  — calibrated size and steps, hires pass kept inside low-memory limits
//   quality   — model-native base size, full hires pass, ~1.4× steps (slow; may run out of memory on 4 GB cards)
import type { EngineKind } from './engine';

export type UserProfile = 'auto' | 'lowvram' | 'balanced' | 'quality';
export const USER_PROFILES: UserProfile[] = ['auto', 'lowvram', 'balanced', 'quality'];

export interface ProfilePlan {
  lowMemory: boolean;
  /** first-pass size override (px on the long side ≈ calibrated native) */
  baseOverride?: number;
  /** skip the hires-fix second pass */
  noHires: boolean;
  steps: number;
  label: string;
}

const LOW = ['lowvram', 'novram', 'cpu'];

/** How a profile changes one generation, given the calibration (may be missing) and the default step count. */
export function applyProfile(p: UserProfile | undefined, cal: { profile?: string; width?: number; steps?: number } | undefined, defaultSteps: number): ProfilePlan {
  const calLow = !cal || LOW.includes(cal.profile ?? '');
  const steps = cal?.steps ?? defaultSteps;
  const turbo = steps <= 8; // DreamShaper XL Turbo-style checkpoints want few steps
  switch (p) {
    case 'lowvram': {
      const w = cal?.width ?? 512;
      return { lowMemory: true, baseOverride: Math.min(w, w >= 1024 ? 832 : 512), noHires: true, steps: turbo ? steps : Math.min(steps, 20), label: 'Low-VRAM' };
    }
    case 'balanced': return { lowMemory: true, baseOverride: cal?.width, noHires: false, steps, label: 'Balanced' };
    case 'quality': return { lowMemory: false, baseOverride: undefined, noHires: false, steps: turbo ? steps + 2 : Math.min(40, Math.round(steps * 1.4)), label: 'Quality' };
    default: return { lowMemory: calLow, baseOverride: cal?.width, noHires: false, steps, label: 'Auto' };
  }
}

/** Extra launch flags a profile needs (applied the next time S.A.M.M.I. starts the engine). */
export function profileFlags(p: UserProfile | undefined, kind: EngineKind, current: string[]): string[] {
  if (p !== 'lowvram') return [];
  const want = kind === 'comfyui' ? ['--lowvram'] : kind === 'forge' ? ['--always-offload-from-vram'] : ['--lowvram'];
  // never stack conflicting memory modes (ComfyUI refuses --lowvram together with --novram / --cpu)
  if (current.some((f) => ['--novram', '--cpu', '--always-no-vram', '--always-cpu'].includes(f))) return [];
  return want.filter((f) => !current.includes(f));
}

// ------------------------------------------------------------------ sampler names
/** Sampler choices offered in the Studio panel (ComfyUI ids) and their Automatic1111 / Forge names. */
export const SAMPLERS: Record<string, string> = {
  euler: 'Euler', euler_ancestral: 'Euler a', dpmpp_2m: 'DPM++ 2M', dpmpp_2m_sde: 'DPM++ 2M SDE', dpmpp_sde: 'DPM++ SDE',
  dpmpp_3m_sde: 'DPM++ 3M SDE', ddim: 'DDIM', uni_pc: 'UniPC', lcm: 'LCM', heun: 'Heun',
};
export const SCHEDULERS: Record<string, string> = { normal: 'Automatic', karras: 'Karras', exponential: 'Exponential', sgm_uniform: 'SGM Uniform', simple: 'Simple' };

export function a1111Sampler(id: string | undefined): string | undefined { return id ? SAMPLERS[id] ?? undefined : undefined; }
export function a1111Scheduler(id: string | undefined): string | undefined { return id ? SCHEDULERS[id] ?? undefined : undefined; }

/** Clamp user-entered sampler settings to safe ranges; unknown names are dropped (the engine default is used). */
export function cleanTune(t: { sampler?: string; scheduler?: string; cfg?: number; steps?: number }): { sampler?: string; scheduler?: string; cfg?: number; steps?: number } {
  const out: { sampler?: string; scheduler?: string; cfg?: number; steps?: number } = {};
  if (t.sampler && t.sampler in SAMPLERS) out.sampler = t.sampler;
  if (t.scheduler && t.scheduler in SCHEDULERS) out.scheduler = t.scheduler;
  if (t.cfg != null && Number.isFinite(Number(t.cfg))) out.cfg = Math.max(1, Math.min(20, Math.round(Number(t.cfg) * 2) / 2));
  if (t.steps != null && Number.isFinite(Number(t.steps))) out.steps = Math.max(1, Math.min(80, Math.round(Number(t.steps))));
  return out;
}
