import type { Lang } from '../shared/types';
import { NAME } from './persona';

const BANGLISH = new Set(['ami', 'amar', 'amake', 'tumi', 'tomar', 'apni', 'apnar', 'koro', 'koren', 'kor', 'kholo', 'khulo', 'kholen', 'bondho', 'bondo', 'ki', 'kি', 'koto', 'ache', 'achhe', 'nai', 'bolo', 'bolen', 'dao', 'den', 'kemon', 'ajke', 'aj', 'kal', 'barao', 'komao', 'dekhao', 'dekho', 'khujo', 'khoj', 'lagbe', 'chai', 'kintu', 'ekhon', 'keno', 'kothay', 'kon', 'eta', 'oita', 'ekta', 'mone', 'rakho', 'koriye', 'dio', 'baje', 'koyta', 'shob', 'sob', 'hobe', 'hoyeche', 'hoise', 'korte', 'parba', 'paro', 'bhai', 'chalu', 'nibhao', 'beshi', 'kom', 'theke', 'jonno', 'diye', 'niye', 'likhe', 'pathao', 'shuno', 'haan', 'ha', 'na', 'thik', 'ache?', 'acho', 'kemne']);

/** Detect English vs Bangla (Bangla script or Banglish romanised Bangla). */
export function detectLang(text: string): Lang {
  if (/[ঀ-৿]/.test(text)) return 'bn';
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  if (!words.length) return 'en';
  const hits = words.filter((w) => BANGLISH.has(w)).length;
  return hits >= 2 || (hits >= 1 && words.length <= 3) ? 'bn' : 'en';
}

export function isBanglaScript(text: string) { return /[ঀ-৿]/.test(text); }

const YES = /^(yes|yeah|yep|yup|sure|ok(ay)?|approve[d]?|confirm(ed)?|do it|go ahead|proceed|affirmative|haan|ha|hya|ji|jee|thik ache|koro|kor|হ্যাঁ|হা|জি|ঠিক আছে|করো|অনুমোদন)(?=$|[\s,.!?।])/i;
const NO = /^(no|nope|nah|cancel|deny|denied|stop|abort|don'?t|never|reject|na|naa|nah|kore na|korbe na|না|বাতিল|থামো)(?=$|[\s,.!?।])/i;

export function parseConfirmation(text: string): 'yes' | 'no' | null {
  const t = text.trim().toLowerCase().replace(new RegExp(`^(hey\\s+)?${NAME}[,!.\\s]*`, 'i'), '').replace(/[.!?।]+$/, '').trim();
  if (NO.test(t)) return 'no';
  if (YES.test(t)) return 'yes';
  return null;
}

const WAKE = new RegExp(`^\\s*(hey|hi|okay|ok|hello|yo|এই|হেই|হে)?[\\s,]*(?:${NAME}|semi)(?=$|[\\s,.!?।])[\\s,.!?।]*`, 'i');

/** Returns the command after the wake word, '' if only the wake word, or null if no wake word. */
export function stripWakeWord(text: string): string | null {
  const m = text.match(WAKE);
  if (!m) return null;
  return text.slice(m[0].length).trim();
}
