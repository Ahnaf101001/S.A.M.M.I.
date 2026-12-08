import * as fs from 'fs';
import * as path from 'path';

/**
 * Backend-enforced path exclusion.
 *
 * Folders listed here are never opened, listed, read, indexed, hashed, thumbnailed or uploaded by S.A.M.M.I.
 * The check is a pure string comparison on the normalized path. It never touches the excluded folder:
 * no stat and no readdir. Walkers call `isExcluded(child)` before they descend, so a scan of a parent folder
 * skips the excluded folder without entering it.
 *
 * BUILTIN entries always apply. Settings can add more paths (privacy.excludedPaths) but cannot remove these.
 */
export const BUILTIN_EXCLUSIONS: readonly string[] = ['H:\\IMG\\AI Made'];

/** Lower-case, backslash, absolute, no trailing separator, no \\?\ prefix. Pure: no filesystem access. */
export function normalizeForCompare(p: string): string {
  let s = String(p ?? '').trim().replace(/^["']|["']$/g, '').replace(/\//g, '\\');
  s = s.replace(/^\\\\\?\\(UNC\\)?/i, (_m, unc) => (unc ? '\\\\' : ''));
  if (/^[a-z]:$/i.test(s)) s += '\\';
  if (/^[a-z]:\\/i.test(s) || s.startsWith('\\\\')) s = path.win32.normalize(s);
  else s = path.win32.resolve(s);
  if (!/^[a-z]:\\$/i.test(s)) s = s.replace(/[\\ .]+$/, ''); // Windows ignores trailing dots and spaces
  return s.toLowerCase();
}

let configured: string[] = [];
/** Extra user-configured exclusions (privacy.excludedPaths). The BUILTIN list is always added. */
export function setExcludedPaths(list: string[] | undefined) { configured = (list ?? []).filter((x) => typeof x === 'string' && x.trim()); }

export function excludedPaths(): string[] {
  return [...new Set([...BUILTIN_EXCLUSIONS, ...configured].map(normalizeForCompare))];
}

/** True when p is an excluded folder or anything inside one. String comparison only. */
export function isExcluded(p: string, list = excludedPaths()): boolean {
  if (!p) return false;
  const n = normalizeForCompare(p);
  return list.some((e) => n === e || n.startsWith(e.endsWith('\\') ? e : e + '\\'));
}

/**
 * True when p, or the real target of p, is inside an excluded folder. The string check runs first, so an excluded
 * path is refused before any filesystem call. Only then, for a path that is not excluded by name, the real path is
 * resolved, which catches junctions, symlinks and 8.3 short names (e.g. H:\IMG\AIMADE~1) that lead into an excluded folder.
 */
export function isExcludedReal(p: string, list = excludedPaths()): boolean {
  if (isExcluded(p, list)) return true;
  try { return isExcluded(fs.realpathSync.native(p), list); } catch { return false; }
}

/** True when any excluded folder lies inside dir. A recursive scan of dir must prune it. */
export function containsExcluded(dir: string, list = excludedPaths()): boolean {
  const n = normalizeForCompare(dir);
  const pre = n.endsWith('\\') ? n : n + '\\';
  return list.some((e) => e.startsWith(pre));
}

/** Every string inside a tool's arguments (deep), for the dispatcher gate. */
function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6) return out;
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out, depth + 1));
  else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach((x) => strings(x, out, depth + 1));
  return out;
}

/** Comparable form of free text: lower-case, forward slashes to backslashes, repeated separators collapsed, quotes dropped. */
function textForm(s: string) { return s.toLowerCase().replace(/\//g, '\\').replace(/\\{2,}/g, '\\').replace(/["'`]/g, ''); }

/**
 * Dispatcher gate. Refuses a tool call if any argument names an excluded folder, either as a path or inside a
 * command line such as run_shell "dir H:\IMG\AI Made". Returns the matched folder, or null when the call is allowed.
 */
export function argsTouchExcluded(args: unknown, list = excludedPaths()): string | null {
  for (const s of strings(args)) {
    const t = textForm(s);
    for (const e of list) {
      if (t.includes(e)) return e;
    }
    const abs = /^\s*["']?([a-z]:[\\/]|\\\\)/i.test(s);
    if (abs && isExcludedReal(s.trim().replace(/^["']|["']$/g, ''), list)) return 'an excluded folder (reached through an alias)';
  }
  return null;
}

export const EXCLUSION_REFUSAL = 'Refused: that folder is on S.A.M.M.I.\'s privacy exclusion list. It is never opened, listed, read, indexed or uploaded.';
