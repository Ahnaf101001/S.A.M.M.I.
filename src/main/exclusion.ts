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

/** An 8.3 short-name component such as AIMADE~1. */
const SHORT_NAME = /~\d/;

export interface Canonical { path: string; excluded: boolean; reason?: 'name' | 'short-name' | 'link' | 'depth' }

/**
 * Resolve p one component at a time, checking the exclusion list before every filesystem call, so an excluded
 * folder is never opened, listed or stat'ed:
 *  - each prefix is string-checked before it is touched;
 *  - links and junctions are followed by reading the link itself (readlink), never by opening the target;
 *  - an 8.3 short-name component (AIMADE~1) whose parent is an excluded folder's ancestor is refused outright (fail closed),
 *    because expanding it would mean asking Windows about the excluded entry; elsewhere it is expanded with realpath,
 *    which is safe because that parent cannot contain an excluded folder.
 * Paths that don't exist are compared as written from the first missing component on.
 */
export function canonicalize(p: string, list = excludedPaths(), depth = 0): Canonical {
  const n = normalizeForCompare(p);
  if (isExcluded(n, list)) return { path: n, excluded: true, reason: 'name' };
  if (depth > 16) return { path: n, excluded: true, reason: 'depth' }; // link loop: fail closed
  const m = n.match(/^([a-z]:\\|\\\\[^\\]+\\[^\\]+\\?)(.*)$/i);
  if (!m) return { path: n, excluded: false };
  let cur = m[1].endsWith('\\') ? m[1] : m[1] + '\\';
  const parts = m[2].split('\\').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const comp = parts[i];
    const next = normalizeForCompare(path.win32.join(cur, comp));
    if (isExcluded(next, list)) return { path: next, excluded: true, reason: 'name' };
    if (SHORT_NAME.test(comp) && (containsExcluded(cur, list) || isExcluded(cur, list))) return { path: next, excluded: true, reason: 'short-name' };
    let st: fs.Stats;
    try { st = fs.lstatSync(next); } catch { // does not exist: the rest is compared as written
      const rest = normalizeForCompare(path.win32.join(next, ...parts.slice(i + 1)));
      return { path: rest, excluded: isExcluded(rest, list), reason: isExcluded(rest, list) ? 'name' : undefined };
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try { target = fs.readlinkSync(next); } catch { return { path: next, excluded: true, reason: 'link' }; } // unreadable link: fail closed
      const abs = path.win32.isAbsolute(target.replace(/^\\\\\?\\/, '')) ? target : path.win32.resolve(cur, target);
      const r = canonicalize(path.win32.join(abs.replace(/^\\\\\?\\/, ''), ...parts.slice(i + 1)), list, depth + 1);
      return r.excluded ? { ...r, reason: r.reason === 'name' ? 'link' : r.reason } : r;
    }
    if (SHORT_NAME.test(comp)) {
      try { cur = normalizeForCompare(fs.realpathSync.native(next)); } catch { cur = next; }
      if (isExcluded(cur, list)) return { path: cur, excluded: true, reason: 'short-name' };
    } else cur = next;
  }
  return { path: cur, excluded: isExcluded(cur, list) };
}

/**
 * True when p, or what p really points to, is inside an excluded folder (see canonicalize).
 * Use before any open, read, write, move or copy of a path that came from outside S.A.M.M.I.
 */
export function isExcludedReal(p: string, list = excludedPaths()): boolean {
  if (!p) return false;
  try { return canonicalize(p, list).excluded; } catch { return true; }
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

// ------------------------------------------------------------------ shell command policy

export interface ShellVerdict { ok: boolean; reason?: string }

/** Expand %VAR%, $env:VAR, ${env:VAR} and a leading ~ the way the shell would, so paths hidden in variables are checked too. */
export function expandShellVars(cmd: string, env: NodeJS.ProcessEnv = process.env, home = env.USERPROFILE ?? ''): string {
  const get = (k: string) => { const hit = Object.keys(env).find((x) => x.toLowerCase() === k.toLowerCase()); return hit ? env[hit] ?? '' : ''; };
  return cmd
    .replace(/%([A-Za-z_][\w()]*)%/g, (m, k) => get(k) || m)
    .replace(/\$\{env:([\w()]+)\}/gi, (_m, k) => get(k))
    .replace(/\$env:(\w+)/gi, (_m, k) => get(k))
    .replace(/(^|[\s"'=(])~(?=[\\/])/g, (_m, p) => p + home);
}

/** Path-like tokens: quoted strings and unquoted words that look like drive, UNC, relative, wildcard or short-name paths. */
function pathTokens(cmd: string): string[] {
  const out: string[] = [];
  for (const m of cmd.matchAll(/"([^"]*)"|'([^']*)'|([^\s"'|;&<>(),]+)/g)) {
    const t = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!t) continue;
    const v = t.replace(/^-\w+:/, '').replace(/^\/[a-z]+:/i, ''); // -Path:value and /dir:value options
    if (/^([a-z]:|\\\\|\.{1,2}([\\/]|$)|[\\/])/i.test(v) || /[*?]/.test(v) || /~\d/.test(v)) out.push(v);
  }
  return out;
}

/** Commands and switches that walk a folder tree. */
const RECURSIVE = /(^|[\s;|&(])(-r(ecurse)?\b|-depth\b|\/s\b|\/r\b|\/t\b|tree(\.com)?\b|robocopy\b|xcopy\b|forfiles\b|for\s+\/[rd]\b|-include\b|compress-archive\b|-filter\b|du\b|ls\s+-[a-z]*r)/i;
/** Constructs that build or hide a target the policy can't see: these are refused. */
const INDIRECT: [RegExp, string][] = [
  [/(^|\s)-e(nc|ncodedcommand|c)\b/i, 'encoded commands'],
  [/frombase64string|\[convert\]::/i, 'decoded command text'],
  [/\binvoke-expression\b|(^|[\s;|&(])iex\b|\[scriptblock\]::create/i, 'Invoke-Expression'],
  [/\[char\]|\[string\]::join|\s-join\b/i, 'strings assembled at run time'],
  [/\bnew-psdrive\b|(^|[\s;|&(])subst(\.exe)?\b|\bnet\s+use\b/i, 'new drive mappings'],
  [/\bmklink\b|-itemtype\s+["']?(junction|symboliclink|hardlink)|\bfsutil\s+(hardlink|reparsepoint)/i, 'creating links or junctions'],
  [/\bdir\b[^|;&]*\/x\b|%~s|getshortpathname/i, 'short-name (8.3) listings'],
  [/\binvoke-command\b|\bstart-job\b|\bstart-threadjob\b|\bwsl(\.exe)?\b|\bbash(\.exe)?\b|\bpowershell(\.exe)?\b|\bpwsh(\.exe)?\b|\bcmd(\.exe)?\s+\/[ck]\b/i, 'nested shells or jobs'],
];

/** Can wildcard pattern t (absolute, backslash form) reach excluded folder e: at its level or deeper, or by recursion from above. */
function globReaches(t: string, e: string, recursive: boolean): boolean {
  const T = t.split('\\').filter(Boolean), E = e.split('\\').filter(Boolean);
  const k = Math.min(T.length, E.length);
  for (let i = 0; i < k; i++) {
    const rx = new RegExp('^' + T[i].replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    if (rx.test(E[i])) continue;
    // Windows wildcards also match 8.3 short names (AIMADE~1), which can't be known without asking about the excluded entry.
    // Fail closed: a wildcard component could match unless it ends in a literal extension and the excluded name has none.
    if (/[*?]/.test(T[i]) && !(/\.[^*?.]+$/.test(T[i]) && !E[i].includes('.'))) continue;
    return false;
  }
  return T.length >= E.length || recursive;
}

/**
 * Static policy for run_shell. It is a guard, not an OS sandbox: Windows gives an ordinary user process no per-folder
 * containment unless the folder's own permissions are changed, which this app does not do. So anything the policy can't
 * see through is refused rather than allowed:
 *  - environment variables and ~ are expanded before checking;
 *  - every path-like token is canonicalized (links, junctions, short names);
 *  - wildcards that could match an excluded folder or anything below it are refused;
 *  - recursive commands are refused when they start at an ancestor of an excluded folder (by path, by drive, or from the working folder);
 *  - a recursive command whose target is a variable is refused, because its target is unknown;
 *  - encoded commands, Invoke-Expression, run-time string assembly, drive mappings, link creation, 8.3 listings
 *    and nested shells or jobs are refused.
 */
export function shellPolicy(command: string, cwd?: string, list = excludedPaths()): ShellVerdict {
  const cmd = expandShellVars(String(command ?? ''));
  const where = normalizeForCompare(cwd || process.cwd());
  if (cwd && isExcludedReal(cwd, list)) return { ok: false, reason: 'the working folder is excluded' };
  for (const [rx, what] of INDIRECT) if (rx.test(cmd)) return { ok: false, reason: `${what} can't be checked against the privacy exclusion list` };
  const t = textForm(cmd);
  for (const e of list) if (t.includes(e)) return { ok: false, reason: 'the command names an excluded folder' };
  const recursive = RECURSIVE.test(cmd);
  let sawPath = false;
  for (const raw of pathTokens(cmd)) {
    const tok = raw.replace(/[\\/]+$/, '') || raw;
    const drive = /^[a-z]:$/i.test(tok);
    const absolute = /^([a-z]:[\\/]|\\\\)/i.test(tok);
    if (drive || absolute || /^\.{1,2}([\\/]|$)/.test(tok)) sawPath = true;
    const abs = drive ? tok + '\\' : absolute ? tok : path.win32.resolve(where, tok);
    const norm = normalizeForCompare(abs);
    if (/[*?]/.test(tok)) {
      for (const e of list) if (globReaches(norm, e, recursive)) return { ok: false, reason: 'a wildcard in the command could match an excluded folder' };
      const cut = norm.search(/[^\\]*[*?]/);
      const stem = cut > 0 ? norm.slice(0, cut) : '';
      if (recursive && stem && containsExcluded(stem, list)) return { ok: false, reason: 'a recursive wildcard starts above an excluded folder' };
      continue;
    }
    if (isExcludedReal(abs, list)) return { ok: false, reason: 'a path in the command leads into an excluded folder' };
    if (recursive && containsExcluded(abs, list)) return { ok: false, reason: 'a recursive command starts above an excluded folder' };
  }
  if (recursive && /\$(?!env:|true\b|false\b|null\b|_\b|psitem\b|\?)[a-z_{]/i.test(cmd)) return { ok: false, reason: 'a recursive command uses a variable as its target' };
  if (recursive && !sawPath && containsExcluded(where, list)) return { ok: false, reason: 'a recursive command runs from a folder above an excluded folder' };
  return { ok: true };
}

export const SHELL_REFUSAL = (why: string) => `Refused by S.A.M.M.I.'s privacy policy: ${why}. If you need this, run it yourself in your own terminal.`;
