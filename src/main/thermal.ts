// Thermal / performance modes: HUD frame budget, local-model memory policy and GPU auto-unload (pure parts unit-tested).
import type { PerfProfile, ThermalMode } from '../shared/types';

export const PERF: Record<ThermalMode, PerfProfile> = {
  cool:        { fps: 30, idleFps: 10, particles: 550,  maxDpr: 1 },
  balanced:    { fps: 45, idleFps: 15, particles: 850,  maxDpr: 1.5 },
  performance: { fps: 60, idleFps: 15, particles: 1100, maxDpr: 2 },
};

export interface OllamaPolicy { keepAlive: string; numCtx: number; warmOnStart: boolean; unloadAtC: number }

/** How long models stay in VRAM, context size, pre-loading and the auto-unload temperature for each mode. */
export function ollamaPolicy(mode: ThermalMode, s: { ollamaKeepAlive: string; ollamaNumCtx: number; gpuUnloadTempC: number }): OllamaPolicy {
  switch (mode) {
    case 'cool': return { keepAlive: '1m', numCtx: Math.min(s.ollamaNumCtx, 2048), warmOnStart: false, unloadAtC: s.gpuUnloadTempC - 5 };
    case 'performance': return { keepAlive: '30m', numCtx: Math.max(s.ollamaNumCtx, 4096), warmOnStart: true, unloadAtC: Math.max(s.gpuUnloadTempC, 87) };
    default: return { keepAlive: s.ollamaKeepAlive || '5m', numCtx: s.ollamaNumCtx || 2048, warmOnStart: true, unloadAtC: s.gpuUnloadTempC };
  }
}

/**
 * Context window for a request: the configured base (2048 by default) unless the prompt needs more,
 * stepping through fixed tiers so Ollama doesn't reload the model for every request size.
 */
export function contextTier(base: number, promptChars: number, sticky = 0): number {
  const needed = Math.ceil(promptChars / 3.2) + 768; // ≈ tokens + room for the answer
  const tiers = [base, 4096, 8192, 16384].filter((t) => t >= base);
  const pick = tiers.find((t) => t >= needed) ?? tiers[tiers.length - 1];
  return Math.max(pick, sticky);
}

/** Should the GPU guard unload local models now? (cool-down: 2 minutes between unloads) */
export function shouldUnload(gpuTemp: number | null | undefined, policy: OllamaPolicy, modelsLoaded: boolean, lastUnloadTs: number, now = Date.now()): boolean {
  if (gpuTemp == null || !modelsLoaded) return false;
  return gpuTemp >= policy.unloadAtC && now - lastUnloadTs > 120_000;
}

// ---------------------------------------------------------------- v4.7: unload hold with hysteresis
/**
 * After S.A.M.M.I. unloads its local model to protect the GPU (heat) or the PC (RAM), it must not load the model
 * straight back. A hold blocks automatic pre-loading until conditions are clearly safe again:
 *  - heat: the GPU stays at least `hysteresisC` below the unload limit for `stableMs`, and `minHoldMs` has passed;
 *  - RAM:  usage falls `ramMarginPct` below the alert level.
 * A question asked during a heat hold is still answered, on the CPU (Ollama num_gpu 0), so the GPU can cool.
 */
export interface UnloadHold { reason: '' | 'thermal' | 'ram'; since: number; coolSince: number }
export interface HoldPolicy { unloadAtC: number; hysteresisC: number; minHoldMs: number; stableMs: number; ramAlertPct: number; ramMarginPct: number }
export const NO_HOLD: UnloadHold = { reason: '', since: 0, coolSince: 0 };

export function holdPolicy(unloadAtC: number, ramAlertPct: number): HoldPolicy {
  return { unloadAtC, hysteresisC: 8, minHoldMs: 180_000, stableMs: 60_000, ramAlertPct, ramMarginPct: 5 };
}

export function startHold(reason: 'thermal' | 'ram', now = Date.now()): UnloadHold { return { reason, since: now, coolSince: 0 }; }

/** Advance the hold with a new reading. Returns the new hold and whether it was released by this reading. */
export function holdStep(h: UnloadHold, reading: { gpuTemp?: number | null; ramPct?: number | null }, p: HoldPolicy, now = Date.now()): { hold: UnloadHold; released: boolean } {
  if (!h.reason) return { hold: h, released: false };
  if (h.reason === 'thermal') {
    const t = reading.gpuTemp;
    if (t == null) return { hold: h, released: false };
    const cool = t <= p.unloadAtC - p.hysteresisC;
    const coolSince = cool ? (h.coolSince || now) : 0;
    if (cool && now - coolSince >= p.stableMs && now - h.since >= p.minHoldMs) return { hold: NO_HOLD, released: true };
    return { hold: { ...h, coolSince }, released: false };
  }
  const r = reading.ramPct;
  if (r != null && r < p.ramAlertPct - p.ramMarginPct && now - h.since >= 30_000) return { hold: NO_HOLD, released: true };
  return { hold: h, released: false };
}

/**
 * Pre-loading the local model ahead of the first question must not itself push RAM into the alert band (v4.7.1: after a RAM hold,
 * the warm-up put ~2 GB straight back and the alert fired again). Allowed only when usage plus the model's size stays
 * `marginPct` below the alert level; otherwise the model loads when the user actually asks something.
 */
export function preloadFits(ramPct: number | null | undefined, modelBytes: number, totalBytes: number, alertPct: number, marginPct = 5): boolean {
  if (ramPct == null || !totalBytes || !modelBytes) return true;
  return ramPct + (modelBytes / totalBytes) * 100 < alertPct - marginPct;
}

/** Automatic pre-loading (warm-up) is allowed only without a hold. */
export const canAutoWarm = (h: UnloadHold) => !h.reason;
/** On-demand questions during a heat hold run on the CPU while the GPU is still above the resume temperature. */
export const cpuOnlyNow = (h: UnloadHold, gpuTemp: number | null | undefined, p: HoldPolicy) => h.reason === 'thermal' && (gpuTemp == null || gpuTemp > p.unloadAtC - p.hysteresisC);
