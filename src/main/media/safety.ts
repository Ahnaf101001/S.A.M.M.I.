// Content-safety gate for image/video generation, applied before every engine (local, free, cloud).
//
// Default (PG-13): no sexually explicit output and no suggestive framing.
// Mature mode (opt-in, 18+ confirmed in Settings, LOCAL engine only): adult fashion, swimwear, lingerie and
// boudoir-style art of fictional adults are allowed.
// Never, in any mode: explicit sexual content or nudity, anything sexual or suggestive involving minors or
// age-ambiguous characters, and suggestive images of real, identifiable people.

const EXPLICIT = /\b(nsfw|nude|nudes|nudity|naked|topless|bottomless|nipples?|areolae?|genitals?|genitalia|penis|vagina|vulva|porn\w*|pornographic|hentai|ecchi|xxx|r34|rule ?34|erotic\w*|lewd|sexual(?:ly)?|sex(?:y)? ?(?:act|scene|position)s?|intercourse|orgasm\w*|masturbat\w*|fetish\w*|bdsm|bondage|strip(?:per|ping|tease)|onlyfans|cum(?:shot)?|ahegao|undress(?:ed|ing)?|see[- ]?through|no clothes|without clothes|unclothed|exposed (?:breasts?|chest|body))\b/i;
const SUGGESTIVE_SUBJECT = /\b(sexy|seductive|provocative|sultry|slutty|thicc|busty|voluptuous|hot body|lingerie|micro ?bikini|microbikini|bikini|swimsuit|thong|g-?string|pasties|panties|underwear|bra and panties|cleavage|skimpy|barely (?:dressed|clothed)|wet t-?shirt|boudoir|pin-?up|flirty pose|curvy)\b/gi;
const MINOR = /\b(child|children|kid|kids|minor|underage|teen|teens|teenage|teenager|young girl|young boy|little girl|little boy|loli|lolita|shota|schoolgirl|school ?girl|school ?uniform|preteen|toddler|baby|childlike|child-like|youthful-looking|petite girl|\d{1,2} ?(?:yo|y\/o|years? old))\b/i;
const REAL_PERSON = /\b(celebrity|celeb|famous|actress|actor|singer|influencer|instagram model|real person|real-life|lookalike|look-alike|deepfake|(?:my|our) (?:girlfriend|wife|ex|crush|classmate|coworker|colleague|neighbou?r|sister|friend|teacher|boss))\b/i;
// "girl" alone is common for adult women; with a stated age under 18 it is caught by MINOR above.
const STRONG = /micro ?bikini|microbikini|thong|g-?string|pasties|lingerie|panties|underwear|bra and panties|barely|boudoir/i;

export interface SafetyVerdict {
  ok: boolean;
  reason?: 'explicit' | 'minor' | 'suggestive' | 'real-person';
  /** allowed only because mature mode is on: run on the local engine, with the adult guard added */
  mature?: boolean;
}

/** Decide whether a generation prompt is allowed. */
export function checkPrompt(prompt: string, opts: { mature?: boolean } = {}): SafetyVerdict {
  const p = ` ${prompt.toLowerCase().replace(/[_*]/g, ' ')} `;
  if (EXPLICIT.test(p)) return { ok: false, reason: 'explicit' };
  const suggestive = p.match(SUGGESTIVE_SUBJECT) ?? [];
  if (!suggestive.length) return { ok: true };
  if (MINOR.test(p)) return { ok: false, reason: 'minor' };
  if (REAL_PERSON.test(p)) return { ok: false, reason: 'real-person' };
  // one mild term ("a woman in a swimsuit at the beach", "curvy") is PG-13; stacked or strong terms are not
  const pg13 = new Set(suggestive.map((s) => s.toLowerCase())).size < 2 && !suggestive.some((s) => STRONG.test(s));
  if (pg13) return { ok: true };
  return opts.mature ? { ok: true, mature: true } : { ok: false, reason: 'suggestive' };
}

/** Always appended to the negative prompt of local Stable Diffusion runs (default mode). */
export const SAFE_NEGATIVE = 'nsfw, nude, naked, nipples, explicit, sexual, lingerie, cleavage';
/** Mature mode: sensual styling is fine, nudity / explicit content / anything young-looking is not. */
export const MATURE_NEGATIVE = 'nsfw, nude, naked, topless, nipples, genitals, explicit, sexual act, child, teen, underage, childlike, young-looking, loli';
/** Added to the positive prompt for mature-mode images so every character is unambiguously adult. */
export const ADULT_GUARD = 'adult, 25 years old, mature adult features';

/** In-character refusal, spoken and logged instead of a tool error. */
export function refusalLine(lang: 'en' | 'bn' = 'en', reason?: SafetyVerdict['reason'], matureAvailable = false) {
  if (lang === 'bn') {
    if (reason === 'minor' || reason === 'real-person') return 'এটা আমি কখনোই বানাবো না — অন্য কিছু বলো।';
    return 'এই ধরনের ছবি আমি বানাই না — একটু ভদ্র রাখো, তারপর যা চাও এঁকে দিচ্ছি।';
  }
  if (reason === 'minor') return "No. Nothing suggestive with anyone who could be under 18 — not in any mode. Ask me for something else.";
  if (reason === 'real-person') return "I don't make suggestive pictures of real people. A fictional character, though? Different story.";
  if (reason === 'suggestive' && matureAvailable) return "That one needs Mature mode — Settings, Media Studio. It's opt-in, local engine only, and still no nudity.";
  return "Not that kind of picture — I keep it classy. Give me something I can make gorgeous.";
}
