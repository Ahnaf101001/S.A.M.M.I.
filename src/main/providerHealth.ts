// v4.7: provider error classification + provider health. Turns raw HTTP errors into plain messages, never retries a
// quota error, and remembers "out of credits" so background features (speech) stop calling a provider that can't
// answer. Pure parts are unit-tested.
import type { ProviderId } from '../shared/types';

export type ErrorKind = 'quota' | 'rate-limit' | 'auth' | 'model-unavailable' | 'bad-request' | 'server' | 'network' | 'unknown';
export interface ClassifiedError { kind: ErrorKind; status?: number; message: string; link?: string; model?: string; suggestedModel?: string; retryable: boolean }

const LABEL: Record<string, string> = { openai: 'OpenAI', gemini: 'Google Gemini', anthropic: 'Anthropic', llamacpp: 'llama.cpp', ollama: 'Ollama', elevenlabs: 'ElevenLabs' };
export const BILLING: Record<string, string> = {
  openai: 'https://platform.openai.com/settings/organization/billing',
  gemini: 'https://aistudio.google.com/',
  anthropic: 'https://console.anthropic.com/settings/billing',
};

/** "OpenAI error 429: {...}" / "Gemini error 404: {...}" → status + body. */
export function parseErrorText(text: string): { status?: number; body: string } {
  const m = /\berror (\d{3})\b:?\s*([\s\S]*)$/i.exec(text) ?? /\b(\d{3})\b:?\s*(\{[\s\S]*)$/.exec(text);
  return m ? { status: +m[1], body: m[2] ?? '' } : { body: text };
}

export function classifyProviderError(provider: string, status: number | undefined, body: string, model = ''): ClassifiedError {
  const p = LABEL[provider] ?? provider;
  const b = body || '';
  const low = b.toLowerCase();
  // the official message sometimes names the replacement model (Gemini: "…use models/gemini-x-y for …")
  const suggested = /use (?:models\/)?([a-z0-9][a-z0-9.\-]+[a-z0-9])\b/i.exec(b)?.[1];
  if (/insufficient_quota|credit_balance_exhausted|credit balance is too low|no credits remaining|insufficient (credits|funds)|billing|exceeded your current quota|quota exceeded|resource_exhausted.*(quota|billing)/i.test(b)) {
    return { kind: 'quota', status, retryable: false, link: BILLING[provider],
      message: `Your ${p} account has insufficient available credits or quota. Add credits${BILLING[provider] ? ` (${BILLING[provider]})` : ''} or choose another configured provider.` };
  }
  if (status === 429 || /rate.?limit|resource_exhausted|too many requests/i.test(low)) {
    return { kind: 'rate-limit', status, retryable: true, message: `${p} is limiting requests right now (rate limit). Wait a minute and ask again, or choose another provider.` };
  }
  if (status === 401 || status === 403 || /invalid.?api.?key|api key not valid|permission_denied|unauthenticated|authentication_error/i.test(low)) {
    return { kind: 'auth', status, retryable: false, message: `${p} rejected the API key. Check it in Settings → AI & Network (Test button), or choose another provider.` };
  }
  if (status === 404 || /no longer available|not found for api version|model_not_found|does not exist|is not supported|deprecated|decommissioned/i.test(low)) {
    return { kind: 'model-unavailable', status, retryable: false, model, suggestedModel: suggested,
      message: `${p} no longer offers the model${model ? ` "${model}"` : ''} on your key${suggested ? ` (it suggests ${suggested})` : ''}. Pick another model in Settings → AI & Network.` };
  }
  if ((status === 503 || status === 529) && /high demand|overloaded|unavailable/i.test(low)) return { kind: 'server', status, retryable: true, message: `${p}${model ? ` (${model})` : ''} is overloaded right now (${status}). Try again in a minute, or pick another model or provider.` };
  if (status && status >= 500) return { kind: 'server', status, retryable: true, message: `${p} had a server problem (${status}). Try again in a moment.` };
  if (status === 400) return { kind: 'bad-request', status, retryable: false, message: `${p} could not handle that request (400): ${b.replace(/\s+/g, ' ').slice(0, 160)}` };
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network|timed? ?out/i.test(b)) return { kind: 'network', status, retryable: true, message: `Could not reach ${p}. Check your internet connection.` };
  return { kind: 'unknown', status, retryable: false, message: `${p}: ${b.replace(/\s+/g, ' ').slice(0, 200)}` };
}

/** Classify a thrown error from a provider call (SDK errors carry .status; fetch errors carry the text). */
export function classifyThrown(provider: string, e: any, model = ''): ClassifiedError {
  const text = String(e?.message ?? e);
  const parsed = parseErrorText(text);
  const status = typeof e?.status === 'number' ? e.status : parsed.status;
  const body = e?.error ? JSON.stringify(e.error) + ' ' + text : parsed.body || text;
  return classifyProviderError(provider, status, body, model);
}

// ---------------------------------------------------------------- health
export interface ProviderHealth {
  provider: string; status: 'unknown' | 'ok' | 'no-key' | 'quota' | 'auth' | 'rate-limited' | 'model-unavailable' | 'unreachable' | 'error';
  lastOk: number; lastError: string; lastErrorAt: number; latencyMs: number; models: number; detail: string;
}

export class ProviderHealthBook {
  private m = new Map<string, ProviderHealth>();
  /** Quota failures pause background (non-chat) use of a provider for this long. */
  quotaPauseMs = 15 * 60_000;

  get(p: string): ProviderHealth {
    let h = this.m.get(p);
    if (!h) { h = { provider: p, status: 'unknown', lastOk: 0, lastError: '', lastErrorAt: 0, latencyMs: 0, models: 0, detail: '' }; this.m.set(p, h); }
    return h;
  }
  ok(p: string, latencyMs = 0) { const h = this.get(p); h.status = 'ok'; h.lastOk = Date.now(); h.latencyMs = latencyMs; h.detail = ''; }
  fail(p: string, c: ClassifiedError) {
    const h = this.get(p);
    h.lastError = c.message; h.lastErrorAt = Date.now();
    h.status = c.kind === 'quota' ? 'quota' : c.kind === 'auth' ? 'auth' : c.kind === 'rate-limit' ? 'rate-limited' : c.kind === 'model-unavailable' ? 'model-unavailable' : c.kind === 'network' ? 'unreachable' : 'error';
  }
  setModels(p: string, n: number) { this.get(p).models = n; }
  setStatus(p: string, status: ProviderHealth['status'], detail = '') { const h = this.get(p); h.status = status; h.detail = detail; }
  /** Background features (TTS/STT) skip a provider that recently reported no credits. */
  pausedForBackground(p: string, now = Date.now()) { const h = this.m.get(p); return !!h && h.status === 'quota' && now - h.lastErrorAt < this.quotaPauseMs; }
  all(): ProviderHealth[] { return [...this.m.values()]; }
}

export const providerHealth = new ProviderHealthBook();

// ---------------------------------------------------------------- Gemini model registry
export interface GeminiModelInfo { name: string; methods: string[]; displayName?: string }

const ver = (n: string) => { const m = /gemini-(\d+)(?:\.(\d+))?/.exec(n); return m ? +m[1] * 100 + (+(m[2] ?? 0)) : 0; };
const family = (n: string) => (/flash-lite/.test(n) ? 'flash-lite' : /flash/.test(n) ? 'flash' : /pro/.test(n) ? 'pro' : 'other');
const isStableText = (n: string) => /^gemini-/.test(n) && !/(image|tts|audio|live|embedding|aqa|computer-use|robotics|thinking|exp|-preview|learnlm|native)/.test(n);

/**
 * Choose a supported Gemini model for chat. Keeps the configured one when the key can use it; otherwise the newest
 * stable model of the same family (flash-lite / flash / pro), then any newest stable text model. Only models the
 * live model list reports with generateContent are considered — nothing is invented.
 */
export function pickGeminiModel(configured: string, available: GeminiModelInfo[], unavailable: Set<string> = new Set(), suggested = ''): { model: string; changed: boolean; reason: string } {
  const usable = available.filter((m) => m.methods.includes('generateContent')).map((m) => m.name.replace(/^models\//, '')).filter((n) => !unavailable.has(n));
  if (configured && usable.includes(configured)) return { model: configured, changed: false, reason: 'configured model is available' };
  if (!usable.length) return { model: configured, changed: false, reason: 'no model list (no key, offline or listing failed)' };
  // Google's own error names the replacement ("use models/gemini-x instead"): prefer it while it is listed
  if (suggested && usable.includes(suggested)) return { model: suggested, changed: suggested !== configured, reason: `"${configured}" is retired; Google suggests ${suggested}` };
  const stable = usable.filter(isStableText);
  const fam = family(configured || 'flash');
  const byNewest = (a: string, b: string) => ver(b) - ver(a) || a.length - b.length;
  const pick = stable.filter((n) => family(n) === fam).sort(byNewest)[0] ?? stable.sort(byNewest)[0] ?? usable.sort(byNewest)[0];
  return { model: pick, changed: pick !== configured, reason: configured ? `"${configured}" is not available on this key` : 'no model configured' };
}
