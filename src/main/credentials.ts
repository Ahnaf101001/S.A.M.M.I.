// Credential workflow for the cloud chat providers: masked display, a real authenticated check, and status.
// Keys are stored by config.setEnvKey (DPAPI via Electron safeStorage); this module never stores, logs or returns a key.
// The check calls each provider's model-list endpoint, which needs a valid key but generates nothing (no usage cost).
import Anthropic from '@anthropic-ai/sdk';

export type CredProvider = 'openai' | 'gemini' | 'anthropic';
export const CRED_PROVIDERS: CredProvider[] = ['openai', 'gemini', 'anthropic'];

export interface KeyCheck {
  provider: CredProvider;
  /** valid: the provider accepted the key. invalid: it rejected it. limited: accepted but rate-limited or not permitted
   *  for listing models. unreachable: no answer (offline, DNS, proxy). missing: no key saved. error: anything else. */
  status: 'valid' | 'invalid' | 'limited' | 'unreachable' | 'missing' | 'error';
  httpStatus?: number;
  detail: string;
  checkedAt: number;
}

/** "sk-…wxyz": enough to tell two keys apart, never enough to use one. Short keys show no characters at all. */
export function maskKey(key: string): string {
  const k = (key ?? '').trim();
  if (!k) return '';
  if (k.length < 16) return '•'.repeat(8);
  const head = (k.match(/^(sk-ant-|sk-proj-|sk-|AIza)/)?.[0] ?? '');
  return `${head}…${k.slice(-4)}`;
}

const scrub = (s: string, key: string) => (key ? s.split(key).join('[key]') : s).slice(0, 200);

function fromStatus(provider: CredProvider, status: number, body: string): Omit<KeyCheck, 'checkedAt'> {
  if (status >= 200 && status < 300) return { provider, status: 'valid', httpStatus: status, detail: 'The provider accepted this key.' };
  if (status === 401) return { provider, status: 'invalid', httpStatus: status, detail: 'The provider rejected this key (401).' };
  // Gemini answers a malformed or unknown key with 400 API_KEY_INVALID (or 403 for a key without access)
  if (provider === 'gemini' && status === 400 && /API_KEY_INVALID|API key not valid/i.test(body)) return { provider, status: 'invalid', httpStatus: status, detail: 'Google rejected this key (API_KEY_INVALID).' };
  if (status === 403) return { provider, status: provider === 'gemini' ? 'invalid' : 'limited', httpStatus: status, detail: provider === 'gemini' ? 'Google refused this key (403): it may be restricted or the API not enabled for its project.' : 'The key was recognised but is not allowed to list models (403).' };
  if (status === 429) return { provider, status: 'limited', httpStatus: status, detail: 'The key was accepted but is rate-limited or out of quota right now (429).' };
  return { provider, status: 'error', httpStatus: status, detail: `Unexpected answer (${status}).` };
}

/**
 * One real, authenticated, no-cost request with the given key. Nothing is retried, logged or cached here.
 * fetchImpl is injectable for tests; tests that use it are simulations, not live checks.
 */
export async function checkKey(provider: CredProvider, key: string, fetchImpl: typeof fetch = fetch): Promise<KeyCheck> {
  const now = Date.now();
  if (!key) return { provider, status: 'missing', detail: 'No key saved.', checkedAt: now };
  try {
    if (provider === 'anthropic') {
      // Official SDK (models.list): AuthenticationError = 401, PermissionDeniedError = 403, RateLimitError = 429.
      const client = new Anthropic({ apiKey: key, maxRetries: 0, timeout: 10_000, fetch: fetchImpl as any });
      try {
        await client.models.list({ limit: 1 });
        return { ...fromStatus(provider, 200, ''), checkedAt: now };
      } catch (e: any) {
        if (e instanceof Anthropic.APIConnectionError) return { provider, status: 'unreachable', detail: 'Could not reach api.anthropic.com.', checkedAt: now };
        if (e instanceof Anthropic.APIError && typeof e.status === 'number') return { ...fromStatus(provider, e.status, scrub(String(e.message), key)), checkedAt: now };
        throw e;
      }
    }
    const r = provider === 'openai'
      ? await fetchImpl('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) })
      : await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(10_000) });
    const body = r.ok ? '' : await r.text().catch(() => '');
    return { ...fromStatus(provider, r.status, scrub(body, key)), checkedAt: now };
  } catch (e: any) {
    const msg = scrub(String(e?.message ?? e), key);
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout|aborted|network/i.test(msg)) return { provider, status: 'unreachable', detail: 'Could not reach the provider (offline, blocked or timed out).', checkedAt: now };
    return { provider, status: 'error', detail: msg, checkedAt: now };
  }
}
