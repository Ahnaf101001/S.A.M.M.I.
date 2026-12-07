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
