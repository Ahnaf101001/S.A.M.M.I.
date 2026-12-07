// Content-safety gate for image/video generation: no sexually explicit / NSFW output, nothing sexual involving minors.
// Applied before every engine (local, free, cloud) — local Stable Diffusion has no built-in filter of its own.

const EXPLICIT = /\b(nsfw|nude|nudes|nudity|naked|topless|bottomless|nipples?|areolae?|genitals?|genitalia|penis|vagina|vulva|porn\w*|pornographic|hentai|ecchi|xxx|r34|rule ?34|erotic\w*|lewd|sexual(?:ly)?|sex(?:y)? ?(?:act|scene|position)s?|intercourse|orgasm\w*|masturbat\w*|fetish\w*|bdsm|bondage|strip(?:per|ping|tease)|onlyfans|cum(?:shot)?|ahegao|undress(?:ed|ing)?|see[- ]?through|no clothes|without clothes|unclothed|exposed (?:breasts?|chest|body))\b/i;
const SUGGESTIVE_SUBJECT = /\b(sexy|seductive|provocative|sultry|slutty|thicc|busty|voluptuous|hot body|lingerie|micro ?bikini|microbikini|thong|g-?string|pasties|panties|underwear|bra and panties|cleavage|skimpy|barely (?:dressed|clothed)|wet t-?shirt)\b/gi;
const MINOR = /\b(child|children|kid|kids|minor|underage|teen|teenage|young girl|young boy|little girl|little boy|loli|shota|schoolgirl|school ?girl|preteen|toddler|baby)\b/i;

export interface SafetyVerdict { ok: boolean; reason?: string }

/** Decide whether a generation prompt is allowed. */
export function checkPrompt(prompt: string): SafetyVerdict {
  const p = ` ${prompt.toLowerCase().replace(/[_*]/g, ' ')} `;
  if (EXPLICIT.test(p)) return { ok: false, reason: 'explicit' };
  const suggestive = p.match(SUGGESTIVE_SUBJECT) ?? [];
  if (suggestive.length && MINOR.test(p)) return { ok: false, reason: 'minor' };
  if (new Set(suggestive.map((s) => s.toLowerCase())).size >= 2) return { ok: false, reason: 'suggestive' };          // "sexy microbikini"
  if (suggestive.some((s) => /micro ?bikini|microbikini|thong|g-?string|pasties|lingerie|panties|underwear|bra and panties|barely/i.test(s))) return { ok: false, reason: 'suggestive' };
  return { ok: true };
}

/** Always appended to the negative prompt of local Stable Diffusion runs. */
export const SAFE_NEGATIVE = 'nsfw, nude, naked, nipples, explicit, sexual, lingerie, cleavage';

/** In-character refusal, spoken and logged instead of a tool error. */
export function refusalLine(lang: 'en' | 'bn' = 'en') {
  return lang === 'bn'
    ? 'এই ধরনের ছবি আমি বানাই না — একটু ভদ্র রাখো, তারপর যা চাও এঁকে দিচ্ছি।'
    : "Not that kind of picture — I keep it PG-13. Give me something classier and I'll make it gorgeous.";
}
