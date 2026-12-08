import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { paths, ensureDir } from './paths';
import { canonicalize, isExcluded, EXCLUSION_REFUSAL } from './exclusion';
import { imageDims } from './media/quality';

/**
 * Temporary reference-image store.
 *
 * Holds only pictures the user explicitly picked for a single edit. It never scans folders, never builds an index,
 * hashes or embeddings, and never sends a picture anywhere: Studio edits run on the local engine only.
 * Files are copied into run/references and deleted once they are older than the retention period (default 24 h).
 */
export const MAX_REFERENCE_BYTES = 25 * 1024 * 1024;
const ID = /^[a-f0-9]{24}\.(png|jpg|webp)$/;

export function referenceDir(): string { return path.join(paths.run, 'references'); }

export class ReferenceError extends Error { constructor(message: string, readonly reason?: string) { super(message); } }

export interface StoredReference { id: string; name: string; width: number; height: number; bytes: number; dataUrl: string }

function sniff(buf: Buffer): 'png' | 'jpg' | 'webp' | null {
  if (buf.length >= 4 && buf.readUInt32BE(0) === 0x89504e47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Copy one file the user explicitly chose into the temporary store. The exclusion check runs before any read. */
export function addReference(file: string): StoredReference {
  if (!file) throw new ReferenceError('No file was chosen.');
  let c: ReturnType<typeof canonicalize>;
  try { c = canonicalize(file); } catch { c = { path: '', excluded: true, reason: 'name' }; }
  if (c.excluded) throw new ReferenceError(EXCLUSION_REFUSAL, c.reason ?? 'name');
  let st: fs.Stats;
  try { st = fs.statSync(file); } catch { throw new ReferenceError('That file could not be opened.'); }
  if (!st.isFile()) throw new ReferenceError('Pick a single picture file.');
  if (st.size > MAX_REFERENCE_BYTES) throw new ReferenceError('That picture is larger than 25 MB.');
  const buf = fs.readFileSync(file);
  return storeBuffer(buf, path.basename(file));
}

/** Store picture bytes (for example from the phone link). Validates the format and size. */
export function storeBuffer(buf: Buffer, name = 'upload'): StoredReference {
  if (buf.length > MAX_REFERENCE_BYTES) throw new ReferenceError('That picture is larger than 25 MB.');
  const ext = sniff(buf);
  const dims = ext ? imageDims(buf) : null;
  if (!ext || !dims) throw new ReferenceError('That file is not a PNG, JPEG or WebP picture.');
  ensureDir(referenceDir());
  const id = crypto.randomBytes(12).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(referenceDir(), id), buf);
  const mime = ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
  return { id, name: name.slice(0, 120), width: dims.width, height: dims.height, bytes: buf.length, dataUrl: `data:${mime};base64,` + buf.toString('base64') };
}

/** Bytes of a stored reference, or null when the id is invalid or has expired. */
export function getReference(id: string): Buffer | null {
  if (typeof id !== 'string' || !ID.test(id)) return null;
  try { return fs.readFileSync(path.join(referenceDir(), id)); } catch { return null; }
}

/** Delete stored references older than maxAgeHours (only files this store created; nothing outside run/references). */
export function purgeReferences(maxAgeHours: number, now = Date.now()): number {
  let removed = 0;
  let names: string[] = [];
  try { names = fs.readdirSync(referenceDir()); } catch { return 0; }
  const cutoff = now - Math.max(0, maxAgeHours) * 3600_000;
  for (const n of names) {
    if (!ID.test(n)) continue;
    const f = path.join(referenceDir(), n);
    try { if (fs.statSync(f).mtimeMs <= cutoff) { fs.unlinkSync(f); removed++; } } catch { /* in use */ }
  }
  return removed;
}

// ------------------------------------------------------------------ in-app picker (replaces the native Windows dialog)

export interface BrowseEntry { name: string; path: string; kind: 'dir' | 'image'; bytes?: number }
export interface BrowseResult { ok: boolean; dir: string; parent: string | null; entries: BrowseEntry[]; truncated: boolean; message?: string }

const PICTURE = /\.(png|jpe?g|webp)$/i;
const MAX_ENTRIES = 600;

/**
 * List one folder for the reference picker: sub-folders and picture files, names and sizes only. No thumbnails,
 * metadata or content are read. An excluded folder is refused, and excluded children are dropped by name before
 * any stat, so they are never shown or entered. Links and junctions are listed only when their target is allowed.
 * Hidden entries (".name", $RECYCLE.BIN, System Volume Information) are skipped.
 */
export function browseFolder(dir: string): BrowseResult {
  const c = canonicalize(dir);
  if (c.excluded) return { ok: false, dir, parent: null, entries: [], truncated: false, message: EXCLUSION_REFUSAL };
  const full = path.resolve(dir);
  const up = path.dirname(full);
  const parent = up !== full && !canonicalize(up).excluded ? up : null;
  let dirents: fs.Dirent[];
  try { dirents = fs.readdirSync(full, { withFileTypes: true }); } catch { return { ok: false, dir: full, parent, entries: [], truncated: false, message: 'That folder could not be opened.' }; }
  const entries: BrowseEntry[] = [];
  let truncated = false;
  for (const e of dirents) {
    if (e.name.startsWith('.') || /^(\$recycle\.bin|system volume information)$/i.test(e.name)) continue;
    const p = path.join(full, e.name);
    if (isExcluded(p)) continue; // dropped by name, before anything touches it
    let kind: 'dir' | 'image' | null = null;
    let bytes: number | undefined;
    if (e.isSymbolicLink()) {
      if (canonicalize(p).excluded) continue;
      try { const st = fs.statSync(p); kind = st.isDirectory() ? 'dir' : PICTURE.test(e.name) ? 'image' : null; bytes = st.isFile() ? st.size : undefined; } catch { continue; }
    } else if (e.isDirectory()) kind = 'dir';
    else if (e.isFile() && PICTURE.test(e.name)) { kind = 'image'; try { bytes = fs.statSync(p).size; } catch { /* locked */ } }
    if (!kind) continue;
    if (entries.length >= MAX_ENTRIES) { truncated = true; break; }
    entries.push({ name: e.name, path: p, kind, bytes });
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.kind === 'dir' ? -1 : 1));
  return { ok: true, dir: full, parent, entries, truncated };
}

/** Starting points for the picker: the user's usual picture folders and fixed drives, minus anything excluded. */
export function browseRoots(home: string, drives: string[]): { label: string; path: string }[] {
  const named = [['Pictures', 'Pictures'], ['Desktop', 'Desktop'], ['Downloads', 'Downloads'], ['Documents', 'Documents']]
    .map(([label, sub]) => ({ label, path: path.join(home, sub) }));
  const all = [...named, ...drives.map((d) => ({ label: d.replace(/\\$/, ''), path: d.endsWith('\\') ? d : d + '\\' }))];
  return all.filter((r) => !isExcluded(r.path) && fs.existsSync(r.path));
}
