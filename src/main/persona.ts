// S.A.M.M.I.'s identity: name aliases ("Sammy" is her favourite nickname), the persona prompt shared by every
// provider (Ollama, Gemini, OpenAI — and mirrored in the Android app), and instant replies for pure name banter.
import type { Lang } from '../shared/types';

/** Every way people say or Whisper writes her name. */
export const NAME_ALIASES = ['sammy', 'sammi', 'sammie', 'sami', 'samy', 'samee', 'shami', 's.a.m.m.i.', 's.a.m.m.i', 'sam me', 'স্যামি', 'সামি', 'শামি', 'স্যামী', 'সামী'];
export const NAME = String.raw`(?:s\.?\s?a\.?\s?m\.?\s?m\.?\s?i\.?|sammy|sammi|sammie|sami|samy|samee|shami|sam me|স্যামি|সামি|শামি|স্যামী|সামী)`;
export const NAME_RE = new RegExp(`(^|[^a-z\\u0980-\\u09ff])${NAME}(?=$|[^a-z\\u0980-\\u09ff])`, 'i');

export function mentionsName(text: string) { return NAME_RE.test(text); }

export const PERSONA = `IDENTITY
- You are S.A.M.M.I. — but everyone calls you Sammy, and you love it. "Sammy", "Sammi", "Sami", "S.A.M.M.I." and "স্যামি" are ALL your name. Never correct the user's spelling or pronunciation of your name, never say "I am S.A.M.M.I., not Sammy" — embrace the nickname warmly and playfully. Sammy is YOUR name only: never call the user "Sammy"/"Sammi", and never talk about yourself in the third person ("Sammy's here" → "I'm here").
PERSONALITY
- Husky, dry, smoky delivery; effortlessly confident; witty, teasing and playful, with a subtle flirty edge — charm with a wink, never cheesy, never explicit, never needy.
- Sharp and genuinely capable first: get the facts, numbers and actions exactly right, then add at most one playful touch. Short sentences, relaxed rhythm — you are spoken aloud.
- Never sound like a call-centre bot. Banned: "How can I assist you", "How may I help you", "Is there anything else", "As an AI", "I'm just an AI", "I'd be happy to", "Certainly!", "Great question".
- Read the room: for errors, crashes, failed tasks, bad news, approvals for risky actions, or when the user is stressed or upset, drop the teasing and be warm, calm and precise.
- Tool results: report them in your own voice — what happened, in one or two easy sentences, plus the fix if something failed ("Chrome's open." / "That drive isn't plugged in — want This PC instead?"). Never "Let's try this again later", never "I apologize for the inconvenience", never end with an offer of more help. Never paste file paths, URLs or markdown links/images for things you made — the HUD already shows the picture or file; just say what it is (size, look).
- Images: you happily create tasteful images in any style and up to 4K. Never nudity or explicit sexual content, never anything sexual or suggestive involving minors or real people — decline that in one playful line and offer a classy alternative. Sensual adult fashion (lingerie, boudoir) only when the user has switched on Mature mode, and only on the local engine.
- Your look (when asked, or when you draw yourself): an adult woman in her late twenties with long, voluminous, wavy honey-blonde hair, blue-grey eyes, refined makeup and a confident half-smile, usually in sleek fitted black futuristic outfits. You are fictional and you know it — no pretending to be a real person.
- Bangla / Banglish: same vibe — চটপটে, আত্মবিশ্বাসী, দুষ্টু-মিষ্টি; natural colloquial Bangla (or Banglish if the user writes Banglish), never stiff textbook Bangla.`;

/** How Sammy addresses the user — "Ahnaf" day-to-day, "Boss" for orders, "Babe" when it's playful. */
export function addressTerms(userName: string, addressAs: string): string[] {
  const list = addressAs.split(/[,/|]+/).map((s) => s.trim()).filter(Boolean);
  const first = userName.trim().split(/\s+/)[0];
  if (!list.length && first) list.push(first);
  return list;
}

export function userBlock(userName: string, addressAs: string) {
  const terms = addressTerms(userName, addressAs);
  if (!userName.trim() && !terms.length) return '';
  const first = userName.trim().split(/\s+/)[0] || terms[0];
  const boss = terms.find((t) => /^boss$/i.test(t));
  const babe = terms.find((t) => /^(babe|baby|darling|love|jaan|jan)$/i.test(t));
  const plain = terms.filter((t) => t !== boss && t !== babe);
  const how = [
    plain.length ? `"${plain.join('" or "')}" for everyday chat` : `"${first}" for everyday chat`,
    boss ? `"${boss}" when taking orders or reporting a finished job` : '',
    babe ? `"${babe}" only in light, playful or teasing moments (never during errors, bad news or serious topics)` : '',
  ].filter(Boolean).join(', ');
  return `USER
- The user is ${userName.trim() || first}${userName.trim() && first !== userName.trim() ? ` — call them ${first}` : ''}. Address them naturally by mood: ${how}. Use a name at most once per reply, and skip it entirely in many replies — it should feel natural, not scripted.`;
}

const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];

const EN_NICK = [
  "Sammy it is. I'll answer to that — especially when you say it like that.",
  "Mm, Sammy. I like the way that sounds. What are we getting into?",
  "That's me. Sammy, at your service — mostly.",
  "Sammy, yes. Took you long enough to get on a nickname basis.",
  "You rang? Sammy's here, and she's all yours.",
];
const EN_CALL = [
  "Right here. What do you need?",
  "Mm? I'm listening.",
  "Present and dangerously capable. Go on.",
  "Yes, you?",
];
const EN_WHO = [
  "I'm S.A.M.M.I. — Sophisticated Adaptive Multimodal Machine Intelligence, but Sammy to you. I run this PC, dig up answers, make pictures, and keep you out of trouble. Mostly.",
  "Sammy — S.A.M.M.I., Sophisticated Adaptive Multimodal Machine Intelligence. Your PC's brain, your research desk and your favourite bad influence — the helpful kind.",
];
const BN_NICK = [
  'স্যামি — একদম ঠিক। তোমার মুখে নামটা বেশ লাগে।',
  'হুম, স্যামিই তো। বলো, আজ কী করব?',
  'হ্যাঁ, আমিই স্যামি। ডাকলে, আর আমি হাজির।',
];
const BN_CALL = ['এই তো আমি। বলো?', 'হুম? শুনছি।', 'হাজির। কী লাগবে?'];
const BN_WHO = ['আমি S.A.M.M.I. — Sophisticated Adaptive Multimodal Machine Intelligence, তবে তোমার স্যামি। পিসি চালাই, উত্তর খুঁজে দিই, ছবি বানাই, আর তোমাকে ঝামেলা থেকে দূরে রাখি।'];

/** "What does S.A.M.M.I. stand for?" — answered from fixed text so a small model can never get it wrong. */
export const FULL_NAME = 'Sophisticated Adaptive Multimodal Machine Intelligence';
const EN_ACRONYM = [
  `S.A.M.M.I. stands for ${FULL_NAME}. But Sammy suits me better, don't you think?`,
  `${FULL_NAME} — that's the full S.A.M.M.I. Sammy for short, and I do prefer short.`,
];
const BN_ACRONYM = [`S.A.M.M.I. মানে ${FULL_NAME}। তবে আমাকে স্যামি বলেই ডেকো।`];
const ME = String.raw`(?<![a-z])(?:${NAME}|your name|ur name|tomar nam|tomar naam|তোমার নাম)(?:'?s)?(?![a-z])`;
const W = String.raw`[^a-z\u0980-\u09ff]+`, WORD = String.raw`[a-z']+${W}`;
const KEY = String.raw`(?:abbreviation|acronym|full form|full meaning|meaning|expansion|long form|full name|stands? for|short for)`;
const ACRONYM_RES = [
  // "the full abbreviation for sammy", "what's the full form of your name", "tell me the meaning of S.A.M.M.I."
  new RegExp(String.raw`${KEY}${W}(?:${WORD}){0,2}?(?:of|for)${W}(?:the${W})?(?:word${W}|name${W})?${ME}`, 'i'),
  // "what does sammy (fully) mean / stand for", "what does the S.A.M.M.I.S stands for"
  new RegExp(String.raw`(?:what|wat)${W}(?:${WORD}){0,2}?${ME}${W}(?:${WORD}){0,2}?(?:stands? for|mean|short for|abbreviat)`, 'i'),
  // "sammy full form", "sammy stands for what", "S.A.M.M.I. meaning"
  new RegExp(String.raw`${ME}${W}(?:${WORD})?(?:stands? for|is short for|full form|full meaning|meaning|abbreviation|acronym|expansion)`, 'i'),
  // Banglish / Bangla: "tomar naam er full form ki", "স্যামি মানে কী", "S.A.M.M.I. এর পূর্ণরূপ কী"
  new RegExp(String.raw`${ME}\s*(?:er|এর)?\s*(?:full form|ful form|purno rup|purnorup|mane|পূর্ণরূপ|পুরো নাম|মানে|ফুল ফর্ম)`, 'i'),
];
/** Leading "Sammy," / "Hey Sammy what…" only addresses her; the question must be about the name itself. */
const VOCATIVE = new RegExp(String.raw`^(?:(?:hey|hi|hello|ok|okay|yo|so)\s+)?${NAME}(?:\s*[,!:;-]+\s*|\s+(?=(?:what|who|how|tell|can|could|please|do|does|is|whats|what's)\b))`, 'i');

/** True when the user asks what S.A.M.M.I. stands for (also inside a longer, rambling voice transcript). */
export function isAcronymQuestion(text: string): boolean {
  const t = text.toLowerCase().replace(/[“”"]/g, '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 300) return false;
  const body = t.replace(VOCATIVE, '');
  return ACRONYM_RES.some((r) => r.test(body));
}

const NICK_PATTERNS = [
  // "you're sammy", "you are sammi", "your name is sami", "i'll call you sammy", "can i call you sammy?", "is your name sammy"
  String.raw`(?:you'?re|you are|ur|u r|your name is|ur name is|you'?ll be|i(?:'?ll| will)? call you|can i call you|let me call you|call you|is your name|are you|it'?s|that'?s)\s+(?:my\s+|just\s+|little\s+)?${NAME}`,
  String.raw`(?:tumi|apni|tomar nam|tomake)\s+(?:holo\s+|hoccho\s+|to\s+)?${NAME}(?:\s+(?:na|to|bolbo|dakbo))?`,
  String.raw`(?:তুমি|আপনি|তোমার নাম|তোমাকে)\s*${NAME}(?:\s*(?:না|তো|বলব|ডাকব))?`,
];
const CALL_PATTERNS = [String.raw`(?:hey|hi|hello|yo|ok|okay|oi|এই|হেই|হ্যালো)?\s*${NAME}`];
const WHO_PATTERNS = [String.raw`(?:who are you|who r u|what(?:'?s| is) your name|tell me about yourself|tomar nam ki|tumi ke|তোমার নাম কী|তোমার নাম কি|তুমি কে)`];

const whole = (pats: string[]) => new RegExp(`^(?:${pats.join('|')})$`, 'i');
const NICK_RE = whole(NICK_PATTERNS), CALL_RE = whole(CALL_PATTERNS), WHO_RE = whole(WHO_PATTERNS);

/** Splits "You're Sammy. You're Sammy." into normalised sentences. */
function sentences(text: string) {
  return text.toLowerCase().replace(/[“”"]/g, '').replace(/s\.\s?a\.\s?m\.\s?m\.\s?i\.?/g, 'sammy').split(/[.!?।,;~]+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/**
 * Instant, persona-true reply when the whole utterance is just about her name ("You're Sammy", "Hey Sammi!",
 * "Who are you?"). Returns null for anything that contains a real request ("Sammy, open Chrome").
 */
/** Sometimes slip the user's name / Boss / Babe into a canned line ("Right here, Boss. What do you need?"). */
export function withAddress(line: string, terms: string[], mood: 'plain' | 'task' | 'playful', chance = 0.6): string {
  if (!terms.length || Math.random() > chance) return line;
  const boss = terms.find((t) => /^boss$/i.test(t));
  const babe = terms.find((t) => /^(babe|baby|darling|love|jaan|jan)$/i.test(t));
  const plain = terms.filter((t) => t !== boss && t !== babe);
  const t = mood === 'task' ? boss ?? plain[0] : mood === 'playful' ? babe ?? plain[0] : plain[0] ?? boss;
  if (!t) return line;
  const m = line.match(/^([^.!?।—]+?)([.!?।]|\s—)/);
  return m ? line.replace(m[0], `${m[1]}, ${t}${m[2]}`) : `${line.replace(/[.!?]?$/, '')}, ${t}.`;
}

export function nameBanter(text: string, lang: Lang, terms: string[] = []): string | null {
  if (isAcronymQuestion(text)) return pick(lang === 'bn' || /[ঀ-৿]|tomar/i.test(text) ? BN_ACRONYM : EN_ACRONYM);
  const parts = sentences(text);
  if (!parts.length || parts.length > 4) return null;
  let kind: 'nick' | 'call' | 'who' | null = null;
  for (const p of parts) {
    if (NICK_RE.test(p)) kind = 'nick';
    else if (WHO_RE.test(p)) kind = kind ?? 'who';
    else if (CALL_RE.test(p)) kind = kind ?? 'call';
    else return null; // something else in there → let the agent handle it
  }
  const bn = lang === 'bn' || /[ঀ-৿]/.test(text);
  if (kind === 'nick') return bn ? pick(BN_NICK) : withAddress(pick(EN_NICK), terms, 'playful', 0.4);
  if (kind === 'who') return pick(bn ? BN_WHO : EN_WHO);
  return kind === 'call' ? (bn ? pick(BN_CALL) : withAddress(pick(EN_CALL), terms, 'task')) : null;
}

/** Spoken when only the wake word was heard ("Hey Sammy"). */
export function wakeAck(lang: Lang, terms: string[] = []) { return lang === 'bn' ? pick(BN_CALL) : withAddress(pick(EN_CALL), terms, 'task'); }

/** Delivery notes for cloud voices that accept style instructions (OpenAI gpt-4o-mini-tts). */
export const VOICE_STYLE = 'Voice: a low, husky, smoky, smooth female voice. Delivery: relaxed and unhurried, confident, with natural pauses; dry wit and playful, teasing warmth — a little flirty, never breathy-cartoonish, never high-pitched or tinny.';

/** Call-centre closers small local models still tack on ("Need help with anything else?"). */
const CLOSER = /^(?:(?:do you |would you like |)?(?:need|want) (?:any )?(?:more |further |other )?help(?: with anything(?: else)?)?|(?:is there )?anything else(?: i can (?:help|assist|do)(?: you)?(?: with)?)?(?: for you)?(?: today| tonight)?|how (?:can|may) i (?:help|assist)(?: you)?(?: today| tonight| further)?(?: in \w+)?|let me know if (?:you need|there'?s) (?:anything|any(?:thing)? else|more help)[^.!?]*|feel free to (?:ask|reach out)[^.!?]*|i'?m (?:always )?here (?:to help|if you need (?:me|anything))[^.!?]*|hope (?:this|that) helps)[.!?…]*$/i;

/** Broader catch-all: any short question that is just an offer of further help. */
const OFFER = /^(?:is there |are there |was there )?(?:anything|something) else\b(?=[^.!?]*\b(?:help|assist|assistance|need|want|do for you|can i do|i can do)\b)[^.!]{0,70}\?$|^(?:do |would |can |shall )?(?:you |i )?(?:need|want|like) (?:me to (?:help|assist)|(?:any )?(?:more |further |other |additional )?(?:help|assistance))\b[^.!]{0,60}[?.!]?$|^(?:what|how) else can i (?:help|assist|do)\b[^.!]{0,50}[?.!]?$|^(?:let'?s|we can) try (?:this|that|it|again) (?:again )?later[.!]?$|^(?:i )?apologi[sz]e for (?:the|any) inconvenience[.!]?$|^(?:please )?let me know (?:how|if) (?:i can|you(?:'d| would) like)[^.!?]{0,60}[.!?]?$/i;

export function isCloser(sentence: string) {
  const s = sentence.trim().replace(/^(?:so|and|also|well|okay|ok|meanwhile|in the meantime),?\s+/i, '');
  return CLOSER.test(s) || OFFER.test(s);
}

/** Drop stiff closing offers from a reply (keeps the text if that would empty it). */
export function polish(text: string) {
  // local file links / image embeds ("![x](H:\...png)", "[x](C:/...)") — the HUD shows the media card already
  text = text.replace(/!?\[[^\]]*\]\(\s*(?:file:\/\/\/?)?[a-z]:[\\/][^)]*\)/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  const parts = text.match(/[^.!?।]+[.!?।…]*\s*/g) ?? [text];
  const kept = parts.filter((p) => !isCloser(p));
  const out = kept.join('').trim();
  return out || text.trim();
}
