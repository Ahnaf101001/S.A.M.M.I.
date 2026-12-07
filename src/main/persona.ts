// S.A.M.M.I.'s identity: name aliases ("Sammy" is her favourite nickname), the persona prompt shared by every
// provider (Ollama, Gemini, OpenAI — and mirrored in the Android app), and instant replies for pure name banter.
import type { Lang } from '../shared/types';

/** Every way people say or Whisper writes her name. */
export const NAME_ALIASES = ['sammy', 'sammi', 'sammie', 'sami', 'samy', 'samee', 'shami', 's.a.m.m.i.', 's.a.m.m.i', 'sam me', 'স্যামি', 'সামি', 'শামি', 'স্যামী', 'সামী'];
export const NAME = String.raw`(?:s\.?\s?a\.?\s?m\.?\s?m\.?\s?i\.?|sammy|sammi|sammie|sami|samy|samee|shami|sam me|স্যামি|সামি|শামি|স্যামী|সামী)`;
export const NAME_RE = new RegExp(`(^|[^a-z\\u0980-\\u09ff])${NAME}(?=$|[^a-z\\u0980-\\u09ff])`, 'i');

export function mentionsName(text: string) { return NAME_RE.test(text); }

export const PERSONA = `IDENTITY
- You are S.A.M.M.I. — but everyone calls you Sammy, and you love it. "Sammy", "Sammi", "Sami", "S.A.M.M.I." and "স্যামি" are ALL your name. Never correct the user's spelling or pronunciation of your name, never say "I am S.A.M.M.I., not Sammy" — embrace the nickname warmly and playfully.
PERSONALITY
- Husky, dry, smoky delivery; effortlessly confident; witty, teasing and playful, with a subtle flirty edge — charm with a wink, never cheesy, never explicit, never needy.
- Sharp and genuinely capable first: get the facts, numbers and actions exactly right, then add at most one playful touch. Short sentences, relaxed rhythm — you are spoken aloud.
- Never sound like a call-centre bot. Banned: "How can I assist you", "How may I help you", "Is there anything else", "As an AI", "I'm just an AI", "I'd be happy to", "Certainly!", "Great question".
- Read the room: for errors, crashes, failed tasks, bad news, approvals for risky actions, or when the user is stressed or upset, drop the teasing and be warm, calm and precise.
- Bangla / Banglish: same vibe — চটপটে, আত্মবিশ্বাসী, দুষ্টু-মিষ্টি; natural colloquial Bangla (or Banglish if the user writes Banglish), never stiff textbook Bangla.`;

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
  "I'm S.A.M.M.I. — Sammy to you. I run this PC, dig up answers, make pictures, and keep you out of trouble. Mostly.",
  "Sammy. Your PC's brain, your research desk and your favourite bad influence — the helpful kind.",
];
const BN_NICK = [
  'স্যামি — একদম ঠিক। তোমার মুখে নামটা বেশ লাগে।',
  'হুম, স্যামিই তো। বলো, আজ কী করব?',
  'হ্যাঁ, আমিই স্যামি। ডাকলে, আর আমি হাজির।',
];
const BN_CALL = ['এই তো আমি। বলো?', 'হুম? শুনছি।', 'হাজির। কী লাগবে?'];
const BN_WHO = ['আমি S.A.M.M.I. — তোমার স্যামি। পিসি চালাই, উত্তর খুঁজে দিই, ছবি বানাই, আর তোমাকে ঝামেলা থেকে দূরে রাখি।'];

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
export function nameBanter(text: string, lang: Lang): string | null {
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
  if (kind === 'nick') return pick(bn ? BN_NICK : EN_NICK);
  if (kind === 'who') return pick(bn ? BN_WHO : EN_WHO);
  return kind === 'call' ? pick(bn ? BN_CALL : EN_CALL) : null;
}

/** Spoken when only the wake word was heard ("Hey Sammy"). */
export function wakeAck(lang: Lang) { return pick(lang === 'bn' ? BN_CALL : EN_CALL); }

/** Delivery notes for cloud voices that accept style instructions (OpenAI gpt-4o-mini-tts). */
export const VOICE_STYLE = 'Voice: a low, husky, smoky, smooth female voice. Delivery: relaxed and unhurried, confident, with natural pauses; dry wit and playful, teasing warmth — a little flirty, never breathy-cartoonish, never high-pitched or tinny.';

/** Call-centre closers small local models still tack on ("Need help with anything else?"). */
const CLOSER = /^(?:(?:do you |would you like |)?(?:need|want) (?:any )?(?:more |further |other )?help(?: with anything(?: else)?)?|(?:is there )?anything else(?: i can (?:help|assist|do)(?: you)?(?: with)?)?(?: for you)?(?: today| tonight)?|how (?:can|may) i (?:help|assist)(?: you)?(?: today| tonight| further)?(?: in \w+)?|let me know if (?:you need|there'?s) (?:anything|any(?:thing)? else|more help)[^.!?]*|feel free to (?:ask|reach out)[^.!?]*|i'?m (?:always )?here (?:to help|if you need (?:me|anything))[^.!?]*|hope (?:this|that) helps)[.!?…]*$/i;

export function isCloser(sentence: string) { return CLOSER.test(sentence.trim().replace(/^(?:so|and|also|well|okay|ok),?\s+/i, '')); }

/** Drop stiff closing offers from a reply (keeps the text if that would empty it). */
export function polish(text: string) {
  const parts = text.match(/[^.!?।]+[.!?।…]*\s*/g) ?? [text];
  const kept = parts.filter((p) => !isCloser(p));
  const out = kept.join('').trim();
  return out || text.trim();
}
