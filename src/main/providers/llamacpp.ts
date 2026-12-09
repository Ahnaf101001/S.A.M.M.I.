// llama.cpp `llama-server` provider (OpenAI-compatible /v1/chat/completions, /v1/models, /health).
// Local only: a non-loopback URL is refused, so Offline mode can never reach the network through it.
// S.A.M.M.I. does not install or start llama-server; the user runs it (tool calls need `--jinja`).
import { Provider, ChatOptions, ChatResult, ToolsUnsupportedError } from './types';
import { chatCompletions } from './openai';
import { loadSettings } from '../config';

export const LLAMACPP_DEFAULT_URL = 'http://127.0.0.1:8080';

export function isLoopbackUrl(u: string): boolean {
  try {
    const h = new URL(u).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
  } catch { return false; }
}

export interface LlamaCppOptions { url?: () => string; fetch?: typeof fetch }

export function createLlamaCppProvider(opt: LlamaCppOptions = {}): Provider {
  const base = () => (opt.url?.() ?? (loadSettings() as any).llamacppUrl ?? LLAMACPP_DEFAULT_URL).replace(/\/+$/, '');
  const f = () => opt.fetch ?? fetch;
  const guard = () => { if (!isLoopbackUrl(base())) throw new Error(`llama.cpp URL ${base()} is not on this computer; only localhost / 127.0.0.1 is allowed.`); };
  return {
    id: 'llamacpp',
    /** True only when llama-server answers /health with status ok (a loading model returns 503). */
    async available() {
      if (!isLoopbackUrl(base())) return false;
      try { const r = await f()(base() + '/health', { signal: AbortSignal.timeout(1500) }); if (!r.ok) return false; const j: any = await r.json().catch(() => ({})); return !j.status || j.status === 'ok'; }
      catch { return false; }
    },
    async listModels() {
      if (!isLoopbackUrl(base())) return [];
      try { const r = await f()(base() + '/v1/models', { signal: AbortSignal.timeout(3000) }); const j: any = await r.json(); return (j.data ?? []).map((m: any) => String(m.id)); }
      catch { return []; }
    },
    async chat(o: ChatOptions): Promise<ChatResult> {
      guard();
      try {
        return await chatCompletions(base() + '/v1/chat/completions', { 'Content-Type': 'application/json' }, o, 'llama.cpp', {
          fetchImpl: opt.fetch,
          onHttpError: (status, text) => { if (o.tools?.length && status >= 400 && /tool|jinja/i.test(text)) throw new ToolsUnsupportedError(text); },
        });
      } catch (e: any) {
        if (o.signal?.aborted || e instanceof ToolsUnsupportedError) throw e;
        if (/fetch failed|ECONNREFUSED|ECONNRESET/i.test(String(e?.message ?? e) + String(e?.cause?.code ?? ''))) throw new Error(`llama.cpp (llama-server) is not answering at ${base()}. Start it, or pick another provider in Settings.`);
        throw e;
      }
    },
  };
}

export const llamacpp = createLlamaCppProvider();
