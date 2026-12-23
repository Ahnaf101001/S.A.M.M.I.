// Fast-path intent router: deterministic, sub-millisecond routing of common commands (English, Banglish, Bangla)
// straight to a tool — no LLM round-trip. Anything not matched confidently falls through to the LLM agent,
// which picks tools automatically via function calling.

import { planLaunch } from './tools/launcher';
import { isSelfHelpQuestion } from './knowledge';

export interface Route { tool: string; args: Record<string, unknown>; respond: 'direct' | 'llm' }

/** `text` has the wake word and politeness stripped; `original` is what the user actually said. */
type Rule = { re: RegExp; build: (m: RegExpMatchArray, text: string, original: string) => Route | null };

const clean = (s: string) => s.trim().replace(/^(the|my|a|an)\s+/i, '').replace(/[.!?।]+$/, '').replace(/\s+(app|application|please|now)$/i, '').trim();

const MINUTES = (n: string, unit: string) => {
  const v = parseFloat(n);
  if (/^s/i.test(unit) || /সেকেন্ড/.test(unit)) return v / 60;
  if (/^h/i.test(unit) || /ঘন্টা|ঘণ্টা|ghonta/i.test(unit)) return v * 60;
  return v;
};

const CRYPTO_WORDS = 'bitcoin|btc|ethereum|eth|solana|sol|dogecoin|doge|bnb|xrp|cardano|ada|litecoin|ltc|ton|tron|trx';
const CURR: Record<string, string> = { dollar: 'usd', dollars: 'usd', usd: 'usd', taka: 'bdt', bdt: 'bdt', euro: 'eur', euros: 'eur', eur: 'eur', pound: 'gbp', pounds: 'gbp', gbp: 'gbp', rupee: 'inr', rupees: 'inr', inr: 'inr', yen: 'jpy', jpy: 'jpy', riyal: 'sar', sar: 'sar', dirham: 'aed', aed: 'aed', ringgit: 'myr', myr: 'myr' };
const CURR_RE = Object.keys(CURR).join('|');

const RULES: Rule[] = [
  // ---- Bangla-script fast rules (JS \b does not work for Bangla letters) ----
  { re: /(কয়টা বাজে|কটা বাজে|আজ কী বার|আজ কি বার|তারিখ কত)/, build: () => ({ tool: 'get_datetime', args: {}, respond: 'llm' }) },
  { re: /(ভলিউম|সাউন্ড|শব্দ)\s*(বাড়াও|বাড়িয়ে দাও)/, build: () => ({ tool: 'set_volume', args: { action: 'up' }, respond: 'direct' }) },
  { re: /(ভলিউম|সাউন্ড|শব্দ)\s*(কমাও|কমিয়ে দাও)/, build: () => ({ tool: 'set_volume', args: { action: 'down' }, respond: 'direct' }) },
  { re: /(আবহাওয়া|বৃষ্টি হবে)/, build: () => ({ tool: 'weather', args: {}, respond: 'llm' }) },
  { re: /(র‍্যাম|র্যাম|মেমরি|সিপিইউ).*(কে খাচ্ছে|কে নিচ্ছে|খাচ্ছে|বেশি কেন|এত বেশি)|(কোন (অ্যাপ|প্রোগ্রাম)).*(র‍্যাম|র্যাম|মেমরি)/, build: (_m, t) => (/সিপিইউ/.test(t) ? { tool: 'top_processes', args: { sort: 'cpu' }, respond: 'llm' } : { tool: 'memory_report', args: {}, respond: 'llm' }) },
  { re: /(র‍্যাম|র্যাম|সিপিইউ|জিপিইউ|কম্পিউটারের অবস্থা|পিসির অবস্থা)/, build: () => ({ tool: 'system_telemetry', args: {}, respond: 'llm' }) },
  // ---- time ----
  { re: /^(what('?s| is) the time|what time is it|time now|koyta baje|কয়টা বাজে|what('?s| is) (the )?(date|day)( today)?|aj ki bar|আজ কী বার|what day is it)\b/i, build: () => ({ tool: 'get_datetime', args: {}, respond: 'direct' }) },
  // ---- volume ----
  { re: /\b(?:set |change )?(?:the )?(?:volume|sound|সাউন্ড|ভলিউম)\s*(?:to|at|=|koro)?\s*(\d{1,3})\s*(%|percent)?/i, build: (m) => ({ tool: 'set_volume', args: { action: 'set', level: Math.min(100, Number(m[1])) }, respond: 'direct' }) },
  { re: /\b(volume up|turn (it|the volume|the sound) up|louder|increase (the )?volume|volume barao|sound barao|ভলিউম বাড়াও|সাউন্ড বাড়াও)\b/i, build: () => ({ tool: 'set_volume', args: { action: 'up' }, respond: 'direct' }) },
  { re: /\b(volume down|turn (it|the volume|the sound) down|quieter|lower (the )?volume|decrease (the )?volume|volume komao|sound komao|ভলিউম কমাও|সাউন্ড কমাও)\b/i, build: () => ({ tool: 'set_volume', args: { action: 'down' }, respond: 'direct' }) },
  { re: /^(unmute|sound on|unmute (the )?(sound|volume|audio))\b/i, build: () => ({ tool: 'set_volume', args: { action: 'unmute' }, respond: 'direct' }) },
  { re: /^(mute|mute (the )?(sound|volume|audio|pc|computer)|sound off|chup|মিউট)\b/i, build: () => ({ tool: 'set_volume', args: { action: 'mute' }, respond: 'direct' }) },
  // ---- brightness ----
  { re: /\bbrightness\s*(?:to|at|=)?\s*(\d{1,3})\s*%?/i, build: (m) => ({ tool: 'set_brightness', args: { action: 'set', level: Math.min(100, Number(m[1])) }, respond: 'direct' }) },
  { re: /\b(brightness up|brighter|increase (the )?brightness|brightness barao|উজ্জ্বলতা বাড়াও)\b/i, build: () => ({ tool: 'set_brightness', args: { action: 'up' }, respond: 'direct' }) },
  { re: /\b(brightness down|dim (the )?screen|dimmer|decrease (the )?brightness|brightness komao|উজ্জ্বলতা কমাও)\b/i, build: () => ({ tool: 'set_brightness', args: { action: 'down' }, respond: 'direct' }) },
  // ---- system toggles (tier 2) ----
  { re: /\b(?:turn |switch |toggle )?(on|off|enable|disable)?\s*(dark mode|light mode|wi-?fi|bluetooth)\s*(on|off|chalu koro|bondho koro|off koro|on koro)?\b/i, build: (m) => {
    const setting = /dark|light/i.test(m[2]) ? 'dark_mode' : /wi-?fi/i.test(m[2]) ? 'wifi' : 'bluetooth';
    const word = (m[1] || m[3] || '').toLowerCase();
    if (!word) return null;
    let state = /on|enable|chalu/.test(word) ? 'on' : 'off';
    if (/light mode/i.test(m[2])) state = state === 'on' ? 'off' : 'on';
    return { tool: 'toggle_system_setting', args: { setting, state }, respond: 'direct' };
  } },
  // ---- telemetry / processes ----
  { re: /\b((check|show|how much)( my| the)? (gpu|video) memory|vram (usage|use|left|free)|check (my |the )?vram)\b/i, build: () => ({ tool: 'system_telemetry', args: {}, respond: 'llm' }) },
  { re: /\b(why (are|r) (you|u) (so )?(slow|slowing down|lagging)|why is (my )?(pc|computer|laptop|system) (so )?(slow|lagging))\b/i, build: () => ({ tool: 'memory_report', args: {}, respond: 'llm' }) },
  { re: /\b(optimi[sz]e (your |ur )?(memory|ram)( usage)?|unload (the |your |unnecessary |unused )?(local )?models?|free (up )?(your |ur )?(memory|ram|vram))\b/i, build: () => ({ tool: 'optimize_memory', args: {}, respond: 'llm' }) },
  { re: /\b((eating|using|hogging|consuming|taking)\b.*\b(ram|memory|cpu)|top (cpu |memory |ram )?(consuming )?processes|(memory|ram)[- ]consuming|why is (my )?(memory|ram)( usage)? (so )?high|beshi (ram|memory|cpu)|kon (app|program).*(ram|memory|cpu))\b/i, build: (_m, t) => /\bcpu\b/i.test(t) ? ({ tool: 'top_processes', args: { sort: 'cpu' }, respond: 'llm' }) : ({ tool: 'memory_report', args: {}, respond: 'llm' }) },
  { re: /\b(how('?s| is) my (pc|computer|laptop|system)( doing)?|system (status|stats|telemetry)|(cpu|gpu|ram|memory|vram)\s*(usage|load|temp(erature)?|koto|status|use)|(cpu|gpu) temp|pc kemon|সিস্টেম স্ট্যাটাস|র‍্যাম|সিপিইউ)\b/i, build: () => ({ tool: 'system_telemetry', args: {}, respond: 'llm' }) },
  { re: /\b(disk space|storage (left|space)|how much (free )?space|drive space|kotota jayga)\b/i, build: () => ({ tool: 'disk_analyzer', args: {}, respond: 'llm' }) },
  { re: /\b(why did (my )?(pc|computer|laptop|it) crash|crash(ed)? (log|report)s?|system errors?|event (log|viewer)|recent errors)\b/i, build: () => ({ tool: 'event_log_errors', args: { hours: 48 }, respond: 'llm' }) },
  { re: /\b(what runs at startup|startup (apps|programs|items|list)|start-?up programs?)\b/i, build: () => ({ tool: 'startup_programs', args: { action: 'list' }, respond: 'llm' }) },
  { re: /\b(clean|clear|delete|remove)\b.*\b(temp|temporary|junk)( files?)?\b|temp file clean/i, build: () => ({ tool: 'clean_temp_files', args: { action: 'clean', minAgeHours: 24 }, respond: 'direct' }) },
  { re: /\b(how much (junk|temp)|scan (temp|junk))\b/i, build: () => ({ tool: 'clean_temp_files', args: { action: 'scan', minAgeHours: 24 }, respond: 'direct' }) },
  { re: /^ping\s+([\w.\-:]+)/i, build: (m) => ({ tool: 'network_diagnostics', args: { host: m[1], mode: 'ping' }, respond: 'direct' }) },
  { re: /\b(is my (internet|wifi|network|connection) (working|down|ok)|internet (slow|down|nai)|net (slow|nai|kaj korche na))\b/i, build: () => ({ tool: 'network_diagnostics', args: { mode: 'full' }, respond: 'llm' }) },
  { re: /\b(?:what(?:'s| is)? (?:running |listening )?on|who(?:'s| is) using|check) port (\d{2,5})\b/i, build: (m) => ({ tool: 'localhost_ports', args: { port: Number(m[1]) }, respond: 'direct' }) },
  { re: /\b(list|show)( my)? (listening |open |localhost )?ports\b/i, build: () => ({ tool: 'localhost_ports', args: {}, respond: 'direct' }) },
  // ---- clipboard ----
  { re: /\b(what('?s| is) (on|in) (my |the )?clipboard|read (my |the )?clipboard|clipboard e ki)\b/i, build: () => ({ tool: 'clipboard', args: { action: 'read' }, respond: 'direct' }) },
  // ---- windows ----
  { re: /\b(list|show)( all)?( my)? (open )?windows\b/i, build: () => ({ tool: 'window_control', args: { action: 'list' }, respond: 'direct' }) },
  { re: /^snap\s+(.+?)\s+(?:to\s+(?:the\s+)?)?(left|right)$/i, build: (m) => ({ tool: 'window_control', args: { action: m[2].toLowerCase() === 'left' ? 'snap_left' : 'snap_right', target: clean(m[1]) }, respond: 'direct' }) },
  { re: /^(minimi[sz]e|maximi[sz]e|restore|focus|switch to)\s+(.+)$/i, build: (m) => {
    const a = m[1].toLowerCase(); const action = a.startsWith('mini') ? 'minimize' : a.startsWith('maxi') ? 'maximize' : a === 'restore' ? 'restore' : 'focus';
    return { tool: 'window_control', args: { action, target: clean(m[2]) }, respond: 'direct' };
  } },
  // ---- weather ----
  { re: /\b(weather|forecast|temperature outside|will it rain|abohawa|ভাবহাওয়া|আবহাওয়া)\b(?:.*?\b(?:in|at|for)\s+([a-z][\w\s'-]{1,40}?))?(?:\s+(?:today|tomorrow|now|this week))?[?.!]*$/i, build: (m) => ({ tool: 'weather', args: m[2] ? { location: m[2].trim() } : {}, respond: 'llm' }) },
  // ---- markets ----
  { re: new RegExp(`\\b(${CURR_RE})\\s*(?:to|in|vs|/|theke)\\s*(${CURR_RE})\\b`, 'i'), build: (m) => ({ tool: 'market_rates', args: { symbols: [`${CURR[m[1].toLowerCase()]}:${CURR[m[2].toLowerCase()]}`] }, respond: 'direct' }) },
  { re: /\b(dollar|euro|pound) (rate|er rate|price)\b/i, build: (m) => ({ tool: 'market_rates', args: { symbols: [`${CURR[m[1].toLowerCase()]}:bdt`] }, respond: 'direct' }) },
  { re: new RegExp(`\\b(${CRYPTO_WORDS})\\b.*\\b(price|rate|worth|value|dam)\\b|\\b(price|rate|value) of (${CRYPTO_WORDS})\\b`, 'i'), build: (m) => ({ tool: 'market_rates', args: { symbols: [(m[1] || m[4]).toLowerCase()] }, respond: 'direct' }) },
  // ---- reminders / timers ----
  { re: /\b(?:set )?(?:a )?timer (?:for )?(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i, build: (m) => ({ tool: 'create_reminder', args: { text: `Timer: ${m[1]} ${m[2]}`, inMinutes: MINUTES(m[1], m[2]) }, respond: 'direct' }) },
  { re: /\bremind me (?:to )?(.+?) in (\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i, build: (m) => ({ tool: 'create_reminder', args: { text: m[1], inMinutes: MINUTES(m[2], m[3]) }, respond: 'direct' }) },
  { re: /\bremind me (?:to )?(.+?) at (\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*$/i, build: (m) => ({ tool: 'create_reminder', args: { text: m[1], at: m[2].replace(/\s+/g, '') }, respond: 'direct' }) },
  { re: /\bin (\d+(?:\.\d+)?)\s*(seconds?|minutes?|mins?|hours?) remind me (?:to )?(.+)$/i, build: (m) => ({ tool: 'create_reminder', args: { text: m[3], inMinutes: MINUTES(m[1], m[2]) }, respond: 'direct' }) },
  { re: /^(\d+)\s*(minute|min|ghonta|second|sec)\s*(?:por|pore)\s+(?:amake\s+)?(?:mone koriye dio|remind koro|bolo)\s*(.*)$/i, build: (m) => ({ tool: 'create_reminder', args: { text: m[4] || 'Reminder', inMinutes: MINUTES(m[1], m[2]) }, respond: 'direct' }) },
  // ---- memory ----
  { re: /^(?:please )?remember (?:that )?(.{3,})$/i, build: (m) => {
    const fact = m[1].trim();
    const topic = (fact.match(/\b(?:my|i)\s+(?:prefer|like|love|hate|use|am|name is|favou?rite)\s+([\p{L}\d-]+)/iu)?.[1] ?? fact.split(/\s+/).slice(0, 3).join(' ')).toLowerCase();
    return { tool: 'remember_preference', args: { topic, fact }, respond: 'direct' };
  } },
  { re: /^mone rakho (?:je )?(.{3,})$/i, build: (m) => ({ tool: 'remember_preference', args: { topic: m[1].split(/\s+/).slice(0, 3).join(' '), fact: m[1] }, respond: 'direct' }) },
  // ---- media generation (English fast path; Bangla/Banglish goes through the LLM, which writes an English prompt) ----
  { re: /^(?:create|generate|make|draw|paint|render|design|produce|animate)\s+(?:me\s+)?(?:an?\s+|the\s+|some\s+)?((?:\d+[-\s]?(?:seconds?|secs?|s)\s+|(?:short|quick|vertical|portrait|landscape|square|wide|cinematic|hd|4k|realistic|photorealistic|anime|cartoon)\s+)*)(image|picture|photo|pic|illustration|artwork|art|drawing|painting|logo|icon|wallpaper|poster|video|clip|animation|movie|reel)s?\s+(of|showing|about|for|with|depicting|that shows)\s+(.{3,})$/i, build: (m, t) => {
    const mods = m[1].toLowerCase();
    const kind = m[2].toLowerCase();
    const isVideo = /video|clip|animation|movie|reel/.test(kind);
    const subject = m[4].trim().replace(/[.!?।]+$/, '');
    const prompt = /logo|icon|wallpaper|poster/.test(kind) ? `${kind} ${m[3]} ${subject}` : subject;
    const aspect = /vertical|portrait|reel/.test(mods + kind) ? '9:16' : /landscape|wide|cinematic|wallpaper/.test(mods + kind) || isVideo ? '16:9' : /square|logo|icon/.test(mods + kind) ? '1:1' : undefined;
    const style = (mods.match(/photorealistic|realistic|anime|cartoon|cinematic/) ?? [])[0];
    const args: Record<string, unknown> = { prompt };
    if (aspect) args.aspect = aspect;
    if (style) args.style = style;
    if (isVideo) { const sec = t.match(/(\d+)[-\s]?(?:seconds?|secs?|s)\b/i); if (sec) args.seconds = Math.min(20, Number(sec[1])); }
    return { tool: isVideo ? 'generate_video' : 'generate_image', args, respond: 'direct' };
  } },
  { re: /^draw (?:me )?(?:an? |the )?(.{3,})$/i, build: (m) => ({ tool: 'generate_image', args: { prompt: m[1].replace(/[.!?]+$/, '') }, respond: 'direct' }) },
  // ---- web ----
  { re: /^(?:search the web for|search the web|search online for|search online|web search|search|google|look up)\s+(?:for\s+)?(.{2,})$/i, build: (m) => ({ tool: 'web_search', args: { query: clean(m[1]) }, respond: 'llm' }) },
  // ---- vision ----
  { re: /\b(on|at) my screen\b|\blook at (my|the) screen\b|\bscreen e (ki|dekho)|\bwhat('?s| is) (this|that) error\b|\bread (my|the) screen\b/i, build: (_m, t) => ({ tool: 'screen_vision', args: { question: t }, respond: 'direct' }) },
  { re: /\b(camera|webcam)\b.*\b(see|look|what|read|dekho)\b|\bwhat am i holding\b/i, build: (_m, t) => ({ tool: 'camera_vision', args: { question: t }, respond: 'direct' }) },
  // ---- close app (before open, tier 2) ----
  { re: /^(?:close|quit|exit|kill|terminate)\s+(.{2,40})$/i, build: (m) => {
    const name = clean(m[1]);
    if (/^(this|it|that|window|tab|all)$/i.test(name) || /^(sammi|s\.a\.m\.m\.i)/i.test(name)) return null;
    return { tool: 'close_app', args: { name, force: /^(kill|terminate)/i.test(m[0]) }, respond: 'direct' };
  } },
  { re: /^(.{2,40}?)\s+(?:bondho koro|bondo koro|close koro|bondho kore dao|বন্ধ করো|বন্ধ কর)$/i, build: (m) => ({ tool: 'close_app', args: { name: clean(m[1]) }, respond: 'direct' }) },
  // ---- open app ----
  { re: /^(?:open|launch|start|run)\s+(?:up\s+)?(.{2,40})$/i, build: (m) => {
    const name = clean(m[1]);
    const plan = planLaunch(name, () => false);
    if (plan.kind === 'explorer' || plan.kind === 'uri') return { tool: 'open_app', args: { name }, respond: 'direct' }; // This PC, E drive, Downloads, bluetooth settings
    if (/\b(file|folder|note|port|command|test|tests|script|build|it|this|that)\b/i.test(name) || /[\\/]/.test(name)) return null;
    return { tool: 'open_app', args: { name }, respond: 'direct' };
  } },
  { re: /^(?:show|go to|take me to|browse)\s+(?:my\s+)?(this pc|my computer|(?:the\s+)?[a-z]\s*(?:drive|:)|drive\s+[a-z]|downloads|documents|desktop|pictures|recycle bin)$/i, build: (m) => ({ tool: 'open_app', args: { name: clean(m[1]) }, respond: 'direct' }) },
  { re: /^(.{2,40}?)\s+(?:kholo|khulo|open koro|chalu koro|খোলো|খুলো|চালু করো)$/i, build: (m) => ({ tool: 'open_app', args: { name: clean(m[1]) }, respond: 'direct' }) },
  // ---- questions about S.A.M.M.I. herself → her own manual (RAG); last, so real commands always win ----
  // (the original text: "sammi er wake word kivabe…" is only about her because it names her)
  { re: /^[\s\S]{8,}$/, build: (_m, t, orig) => (isSelfHelpQuestion(orig) ? { tool: 'sammi_help', args: { question: t }, respond: 'llm' } : null) },
];

const BN_APP: Record<string, string> = { 'ক্যালকুলেটর': 'calculator', 'নোটপ্যাড': 'notepad', 'ক্রোম': 'chrome', 'ব্রাউজার': 'msedge', 'সেটিংস': 'settings', 'এক্সপ্লোরার': 'explorer', 'পেইন্ট': 'paint' };

export function routeIntent(text: string): Route | null {
  const t = text.trim().replace(/^(hey|hi|ok|okay)?[\s,]*(sammi|sammy|sami)[\s,]*/i, '').replace(/^(please|can you|could you|would you)\s+/i, '').replace(/\s+please[.!?]*$/i, '').trim();
  if (!t || t.length > 220) return null;
  for (const r of RULES) {
    const m = t.match(r.re);
    if (!m) continue;
    const route = r.build(m, t, text);
    if (!route) continue;
    // Compound questions ("free space on H: and my GPU temp?") need the LLM to plan several tools.
    if (route.respond === 'llm' && /\b(and|also|plus|then|as well as)\b.*\b(what|how|is|are|which|who|when|where|my|the)\b|\s(এবং|আর)\s/i.test(t)) return null;
    if ((route.tool === 'open_app' || route.tool === 'close_app') && typeof route.args.name === 'string') route.args.name = BN_APP[route.args.name as string] ?? route.args.name;
    return route;
  }
  return null;
}
