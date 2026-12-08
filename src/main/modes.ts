// Offline / Online / Hybrid-Auto routing policy (pure functions — unit-tested).
import type { NetworkMode, ProviderId } from '../shared/types';
import { isLocalProvider } from '../shared/types';

export interface Availability { ollama: boolean; gemini: boolean; openai: boolean; anthropic?: boolean; llamacpp?: boolean; internet: boolean }
export type Intent = 'system' | 'web' | 'media' | 'chat';

const WEB_RE = /\b(news|latest|today'?s|tonight|this week|current(ly)?|right now|price|prices|rate|stock|score|weather|forecast|who won|release[sd]?|update[sd]?|search|google|look up|online|internet|website|link|url|trending|2025|2026|2027)\b|খবর|আজকের|দাম|আবহাওয়া|aj(ke)?r? (khobor|dam)/i;
const MEDIA_RE = /\b(create|generate|make|draw|paint|render|design|produce|animate)\b.{0,40}\b(image|picture|photo|pic|art|artwork|illustration|logo|wallpaper|poster|drawing|painting|video|clip|animation|movie|reel|gif)\b|\b(image|picture|video) (of|showing)\b|ছবি (বানাও|আঁকো)|ভিডিও বানাও|chobi (banao|ako)|video banao/i;
const SYSTEM_RE = /\b(cpu|ram|memory|gpu|vram|temp(erature)?|disk|drive|storage|space|process(es)?|task manager|startup|service|volume|brightness|wi-?fi|bluetooth|airplane|night light|dark mode|clipboard|window|minimi[sz]e|maximi[sz]e|snap|open|close|launch|kill|app|file|folder|desktop|downloads|screenshot|shutdown|restart|battery|network|ping|port|git|terminal|powershell|command|script|log|event log|reminder|timer|alarm|note|vault|remember)\b/i;

/** Rough intent of a request, used by Hybrid mode to pick local vs cloud. */
export function classifyIntent(text: string): Intent {
  if (MEDIA_RE.test(text)) return 'media';
  if (WEB_RE.test(text)) return 'web';
  if (SYSTEM_RE.test(text)) return 'system';
  return 'chat';
}

const cloudOk = (p: ProviderId, a: Availability) => !isLocalProvider(p) && a.internet && !!a[p];
const localOk = (p: ProviderId, a: Availability) => isLocalProvider(p) && !!a[p];

/**
 * Decide which LLM provider handles a request.
 * - offline: only a local engine (Ollama or llama.cpp on localhost), never the network.
 * - online:  cloud LLM (preferred cloud provider first); falls back to local only when no key / no internet.
 * - hybrid:  local for OS/system work (fast, private); cloud for web/time-sensitive questions when internet + key exist;
 *            otherwise the user's preferred provider, falling back to whatever is available.
 */
export function resolveProvider(mode: NetworkMode, preferred: ProviderId, a: Availability, intent: Intent = 'chat'): { provider: ProviderId | null; reason: string } {
  const clouds = [...new Set<ProviderId>([isLocalProvider(preferred) ? 'gemini' : preferred, 'gemini', 'openai', 'anthropic'])].filter((p) => !isLocalProvider(p));
  const locals = [...new Set<ProviderId>([isLocalProvider(preferred) ? preferred : 'ollama', 'ollama', 'llamacpp'])];
  const firstCloud = clouds.find((p) => cloudOk(p, a)) ?? null;
  const firstLocal = locals.find((p) => localOk(p, a)) ?? null;
  const lname = (p: ProviderId) => (p === 'llamacpp' ? 'llama.cpp' : 'local model');
  if (mode === 'offline') return firstLocal ? { provider: firstLocal, reason: `offline mode → ${lname(firstLocal)}` } : { provider: null, reason: 'Offline mode needs a local model (Ollama, or llama.cpp llama-server on this PC), and none is running. Start one, or switch to Hybrid/Online mode.' };
  if (mode === 'online') {
    if (firstCloud) return { provider: firstCloud, reason: 'online mode → cloud model' };
    if (firstLocal) return { provider: firstLocal, reason: a.internet ? 'online mode but no cloud API key → local model' : 'online mode but no internet → local model' };
    return { provider: null, reason: 'Online mode needs internet and a Gemini, OpenAI or Anthropic key (Settings), and no local model is available either.' };
  }
  // hybrid
  if (intent === 'system' || intent === 'media') {
    if (firstLocal) return { provider: firstLocal, reason: `hybrid → ${lname(firstLocal)} for system task` };
    if (firstCloud) return { provider: firstCloud, reason: 'hybrid → local model offline, using cloud' };
  } else if (intent === 'web') {
    if (cloudOk(preferred, a)) return { provider: preferred, reason: 'hybrid → preferred cloud model for live info' };
    if (firstCloud) return { provider: firstCloud, reason: 'hybrid → cloud model for live info' };
    if (firstLocal) return { provider: firstLocal, reason: 'hybrid → local model + web tools' };
  } else {
    if (localOk(preferred, a)) return { provider: preferred, reason: `hybrid → ${lname(preferred)}` };
    if (cloudOk(preferred, a)) return { provider: preferred, reason: 'hybrid → preferred cloud model' };
    if (firstLocal) return { provider: firstLocal, reason: 'hybrid → local model (preferred provider unavailable)' };
    if (firstCloud) return { provider: firstCloud, reason: 'hybrid → cloud model (local offline)' };
  }
  return { provider: null, reason: 'No AI model is reachable: start Ollama (or llama.cpp) for local AI, or add a Gemini/OpenAI/Anthropic key and connect to the internet.' };
}

/** Tool domains that need the internet; disabled in Offline mode (and when there's no connection). */
export function toolAllowed(domain: string, mode: NetworkMode, internet: boolean): { ok: boolean; reason?: string } {
  if (domain === 'web' && mode === 'offline') return { ok: false, reason: 'Offline mode is on, so web search and live online data are disabled. Switch to Hybrid or Online mode to use them.' };
  if (domain === 'web' && !internet) return { ok: false, reason: 'There is no internet connection right now, so live web data is unavailable.' };
  return { ok: true };
}

/** Pick local vs cloud media generation. */
export function resolveMediaEngine(mode: NetworkMode, pref: 'auto' | 'local' | 'cloud', localUp: boolean, cloudReady: boolean): { engine: 'local' | 'cloud' | null; reason: string } {
  if (mode === 'offline' || pref === 'local') return localUp || mode === 'offline' || pref === 'local' ? { engine: 'local', reason: mode === 'offline' ? 'offline mode → local engine' : 'local engine selected' } : { engine: null, reason: 'no local engine' };
  if (mode === 'online' || pref === 'cloud') return cloudReady ? { engine: 'cloud', reason: 'cloud engine' } : localUp ? { engine: 'local', reason: 'no cloud key/internet → local engine' } : { engine: null, reason: 'No cloud media key (Settings → Media) and no local engine running.' };
  // hybrid + auto
  if (localUp) return { engine: 'local', reason: 'local engine is running' };
  if (cloudReady) return { engine: 'cloud', reason: 'no local engine → cloud' };
  return { engine: 'local', reason: 'no engine detected → local fallback' };
}

let lastNet = { ok: true, ts: 0 };
/** Cheap connectivity probe (cached 20 s). */
export async function checkInternet(force = false): Promise<boolean> {
  if (!force && Date.now() - lastNet.ts < 20000) return lastNet.ok;
  const probe = async (url: string) => { const r = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(3000) }); return r.status < 500; };
  let ok = false;
  try { ok = await probe('https://www.gstatic.com/generate_204'); } catch { try { ok = await probe('https://1.1.1.1/cdn-cgi/trace'); } catch { ok = false; } }
  lastNet = { ok, ts: Date.now() };
  return ok;
}
