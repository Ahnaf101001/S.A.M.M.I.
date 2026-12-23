import { Provider, ChatOptions, ChatResult, ToolsUnsupportedError, splitDataUrl, readLines, ToolCall } from './types';
import { loadSettings, ollamaFallbackModel } from '../config';
import { ollamaPolicy, contextTier } from '../thermal';

const base = () => loadSettings().ollamaUrl.replace(/\/$/, '');
const policy = () => { const s = loadSettings(); return ollamaPolicy(s.thermalMode, s); };
/** Largest context used per model since it was loaded — avoids reload thrash when prompt sizes vary. */
const stickyCtx = new Map<string, number>();
export function resetStickyCtx() { stickyCtx.clear(); }
/** v4.7: true while a heat hold is active and the GPU is still hot → requests run on the CPU (num_gpu 0). */
let cpuOnly: () => boolean = () => false;
export function setOllamaCpuOnly(f: () => boolean) { cpuOnly = f; }
const gpuOpt = () => (cpuOnly() ? { num_gpu: 0 } : {});

/**
 * Custom "sammi-…" models fall back to their stock base model when they are not installed (fresh install before
 * `ollama create`, or the user removed it). Remembered so the 404 is paid once per session, not per request.
 */
const missingCustom = new Set<string>();
export function effectiveModel(model: string): string {
  const stock = ollamaFallbackModel(model);
  return stock && missingCustom.has(model) ? stock : model;
}
export function resetModelFallback() { missingCustom.clear(); }

export interface LoadedModel { name: string; sizeMB: number; vramMB: number; expiresAt: string }

export const ollama: Provider & {
  embed(texts: string[], model: string): Promise<number[][] | null>;
  warm(model: string): Promise<{ ok: boolean; ms: number }>;
  modelSizes(): Promise<Record<string, number>>;
  loaded(): Promise<LoadedModel[]>;
  unloadAll(): Promise<string[]>;
  unload(name: string): Promise<boolean>;
} = {
  id: 'ollama',

  async available() {
    try { const r = await fetch(base() + '/api/version', { signal: AbortSignal.timeout(4000) }); return r.ok; } catch { return false; }
  },

  async listModels() {
    try {
      const r = await fetch(base() + '/api/tags', { signal: AbortSignal.timeout(3000) });
      const j: any = await r.json();
      return (j.models ?? []).map((m: any) => m.name as string);
    } catch { return []; }
  },

  /** On-disk size of each installed model in bytes (used to check that a pre-load fits in free RAM). */
  async modelSizes(): Promise<Record<string, number>> {
    try {
      const r = await fetch(base() + '/api/tags', { signal: AbortSignal.timeout(3000) });
      const j: any = await r.json();
      return Object.fromEntries((j.models ?? []).map((m: any) => [m.name as string, Number(m.size) || 0]));
    } catch { return {}; }
  },

  /** Load the model into (V)RAM ahead of the first question so the first reply is instant. */
  async warm(model: string) {
    const t0 = Date.now();
    model = effectiveModel(model);
    const p = policy();
    const ctx = contextTier(p.numCtx, 9000, stickyCtx.get(model)); // typical tool-calling prompt size
    stickyCtx.set(model, ctx);
    const r = await fetch(base() + '/api/chat', { method: 'POST', body: JSON.stringify({ model, messages: [], keep_alive: p.keepAlive, options: { num_ctx: ctx, ...gpuOpt() } }), signal: AbortSignal.timeout(300000) });
    await r.text();
    const stock = ollamaFallbackModel(model);
    if (r.status === 404 && stock) { missingCustom.add(model); return this.warm(stock).then((w) => ({ ...w, ms: Date.now() - t0 })); }
    return { ok: r.ok, ms: Date.now() - t0 };
  },

  /** Models currently resident in (V)RAM. */
  async loaded() {
    try {
      const j: any = await (await fetch(base() + '/api/ps', { signal: AbortSignal.timeout(3000) })).json();
      return (j.models ?? []).map((m: any) => ({ name: m.name, sizeMB: Math.round((m.size ?? 0) / 1048576), vramMB: Math.round((m.size_vram ?? 0) / 1048576), expiresAt: m.expires_at ?? '' }));
    } catch { return []; }
  },

  /** Free VRAM immediately (keep_alive: 0). Returns the names unloaded. */
  async unloadAll() {
    const names = (await this.loaded()).map((m) => m.name);
    await Promise.all(names.map((model) => fetch(base() + '/api/generate', { method: 'POST', body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(10000) }).then((r) => r.text()).catch(() => '')));
    resetStickyCtx();
    return names;
  },

  /** Unload one model only (other Ollama work is left alone). Returns true if it was loaded. */
  async unload(name: string) {
    const loaded = (await this.loaded()).map((m) => m.name);
    const hit = loaded.find((n) => n === name || n === name + ':latest');
    if (!hit) return false;
    await fetch(base() + '/api/generate', { method: 'POST', body: JSON.stringify({ model: hit, keep_alive: 0 }), signal: AbortSignal.timeout(10000) }).then((r) => r.text()).catch(() => '');
    stickyCtx.delete(hit);
    return true;
  },

  async embed(texts, model) {
    try {
      const r = await fetch(base() + '/api/embed', { method: 'POST', body: JSON.stringify({ model, input: texts, keep_alive: '1m' }), signal: AbortSignal.timeout(30000) });
      if (!r.ok) return null;
      return ((await r.json()) as any).embeddings ?? null;
    } catch { return null; }
  },

  async chat(o: ChatOptions): Promise<ChatResult> {
    if (effectiveModel(o.model) !== o.model) o = { ...o, model: effectiveModel(o.model) };
    const messages = o.messages.map((m) => {
      const out: any = { role: m.role, content: m.content ?? '' };
      if (m.images?.length) out.images = m.images.map((u) => splitDataUrl(u).data);
      if (m.toolCalls?.length) out.tool_calls = m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args } }));
      if (m.role === 'tool' && m.toolName) out.tool_name = m.toolName;
      return out;
    });
    const p = policy();
    const chars = JSON.stringify(messages).length + (o.tools?.length ? JSON.stringify(o.tools).length : 0);
    const numCtx = contextTier(p.numCtx, chars, stickyCtx.get(o.model));
    stickyCtx.set(o.model, numCtx);
    const body: any = { model: o.model, messages, stream: true, keep_alive: p.keepAlive, options: { temperature: o.temperature ?? 0.4, num_ctx: numCtx, ...gpuOpt() } };
    if (o.tools?.length) body.tools = o.tools.map((t) => ({ type: 'function', function: t }));
    const r = await fetch(base() + '/api/chat', { method: 'POST', body: JSON.stringify(body), signal: o.signal });
    if (!r.ok) {
      const t = await r.text();
      if (/does not support tools/i.test(t)) throw new ToolsUnsupportedError(t);
      const stock = ollamaFallbackModel(o.model);
      if (r.status === 404 && stock) { missingCustom.add(o.model); console.warn(`[ollama] ${o.model} is not installed — using ${stock} (create it with: ollama create ${o.model} -f ollama/Modelfile)`); return this.chat({ ...o, model: stock }); }
      if (r.status === 404) throw new Error(`Ollama model "${o.model}" is not installed. Run: ollama pull ${o.model}`);
      throw new Error(`Ollama error ${r.status}: ${t.slice(0, 300)}`);
    }
    let content = '';
    const toolCalls: ToolCall[] = [];
    for await (const line of readLines(r.body)) {
      let j: any; try { j = JSON.parse(line); } catch { continue; }
      if (j.error) throw new Error('Ollama: ' + j.error);
      const msg = j.message;
      if (msg?.content) { content += msg.content; o.onToken?.(msg.content); }
      for (const tc of msg?.tool_calls ?? []) {
        let args = tc.function?.arguments ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        toolCalls.push({ id: 'call_' + toolCalls.length + '_' + Date.now(), name: tc.function?.name, args });
      }
      if (j.done) break;
    }
    return { content, toolCalls };
  },
};
