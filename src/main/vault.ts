import * as fs from 'fs';
import * as path from 'path';
import { paths, ensureDir } from './paths';
import { isExcluded } from './exclusion';

export const VAULT_FOLDERS = ['projects', 'preferences', 'daily-notes', 'knowledge', 'drafts', 'archive'];

export type Embedder = (texts: string[]) => Promise<number[][] | null>;

export interface SearchHit { path: string; title: string; score: number; snippet: string; keyword: number; semantic: number }

export function vaultRoot() { return paths.vault; }

export function initVault() {
  const root = ensureDir(vaultRoot());
  VAULT_FOLDERS.forEach((f) => ensureDir(path.join(root, f)));
  ensureDir(path.join(root, '.sammi'));
  const readme = path.join(root, 'README.md');
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, `# S.A.M.M.I. Memory Vault\n\nObsidian-compatible Markdown vault. Open this folder as a vault in Obsidian.\n\n- **projects/** — project notes\n- **preferences/** — things S.A.M.M.I. remembers about you\n- **daily-notes/** — daily logs, reminders, calendar notes\n- **knowledge/** — facts, how-tos, research\n- **drafts/** — email / message drafts\n- **archive/** — archived notes (never deleted)\n`, 'utf8');
  }
  return root;
}

/** Resolve a vault-relative note path; refuses to escape the vault. Adds .md if missing. */
export function resolveNote(rel: string): string {
  let r = rel.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!r) throw new Error('Empty note path');
  if (!/\.(md|markdown|txt)$/i.test(r)) r += '.md';
  const full = path.resolve(vaultRoot(), r);
  const root = path.resolve(vaultRoot());
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Path escapes the vault: ' + rel);
  return full;
}

export function slugify(s: string) {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'note';
}

export function frontmatter(meta: Record<string, string | string[]>) {
  const lines = Object.entries(meta).map(([k, v]) => `${k}: ${Array.isArray(v) ? '[' + v.join(', ') + ']' : JSON.stringify(v)}`);
  return `---\n${lines.join('\n')}\n---\n\n`;
}

export function writeNote(rel: string, content: string, opts: { overwrite?: boolean; tags?: string[]; title?: string } = {}) {
  const full = resolveNote(rel);
  ensureDir(path.dirname(full));
  if (fs.existsSync(full) && !opts.overwrite) throw new Error(`Note already exists: ${rel}. Use update/append instead.`);
  const body = content.startsWith('---') ? content : frontmatter({ created: new Date().toISOString(), tags: opts.tags ?? [], source: 'sammi' }) + (opts.title ? `# ${opts.title}\n\n` : '') + content;
  fs.writeFileSync(full, body.endsWith('\n') ? body : body + '\n', 'utf8');
  return path.relative(vaultRoot(), full).replace(/\\/g, '/');
}

export function readNote(rel: string) {
  const full = resolveNote(rel);
  if (!fs.existsSync(full)) {
    // fuzzy: match by file name anywhere in the vault
    const hit = listNotes().find((n) => path.basename(n, '.md').toLowerCase() === path.basename(rel, '.md').toLowerCase() || n.toLowerCase().includes(slugify(rel)));
    if (!hit) throw new Error(`Note not found: ${rel}`);
    return { path: hit, content: fs.readFileSync(path.join(vaultRoot(), hit), 'utf8') };
  }
  return { path: path.relative(vaultRoot(), full).replace(/\\/g, '/'), content: fs.readFileSync(full, 'utf8') };
}

export function appendNote(rel: string, text: string, heading?: string) {
  const full = resolveNote(rel);
  ensureDir(path.dirname(full));
  if (!fs.existsSync(full)) writeNote(rel, '', { title: path.basename(full, '.md') });
  const stamp = new Date().toLocaleString();
  fs.appendFileSync(full, `\n${heading ? `## ${heading}\n` : ''}- ${stamp} — ${text}\n`, 'utf8');
  return path.relative(vaultRoot(), full).replace(/\\/g, '/');
}

export function replaceInNote(rel: string, find: string, replace: string) {
  const full = resolveNote(rel);
  const c = fs.readFileSync(full, 'utf8');
  if (!c.includes(find)) throw new Error('Text to replace was not found in the note');
  fs.writeFileSync(full, c.split(find).join(replace), 'utf8');
}

export function listNotes(): string[] {
  const root = vaultRoot();
  const out: string[] = [];
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(d, e.name);
      if (isExcluded(p)) continue;
      if (e.isDirectory()) walk(p);
      else if (/\.(md|markdown|txt)$/i.test(e.name)) out.push(path.relative(root, p).replace(/\\/g, '/'));
    }
  };
  walk(root);
  return out;
}

// ---------------- Hybrid search ----------------
export function tokenize(s: string): string[] {
  return (s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? []).filter((t) => t.length > 1 && !STOP.has(t));
}
const STOP = new Set('the a an and or of to in on for is are was were be it this that with my me i you your what which who how do does did at by from as about please can could'.split(' '));

export function trigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  const t = ' ' + s.toLowerCase().replace(/\s+/g, ' ') + ' ';
  for (let i = 0; i < t.length - 2; i++) { const g = t.slice(i, i + 3); m.set(g, (m.get(g) ?? 0) + 1); }
  return m;
}
export function cosineMap(a: Map<string, number>, b: Map<string, number>) {
  let dot = 0, na = 0, nb = 0;
  a.forEach((v, k) => { na += v * v; const w = b.get(k); if (w) dot += v * w; });
  b.forEach((v) => (nb += v * v));
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
export function cosine(a: number[], b: number[]) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

interface Doc { path: string; title: string; text: string; tokens: string[] }

function loadDocs(): Doc[] {
  return listNotes().map((p) => {
    const text = fs.readFileSync(path.join(vaultRoot(), p), 'utf8');
    const title = text.match(/^#\s+(.+)$/m)?.[1] ?? path.basename(p, path.extname(p));
    return { path: p, title, text, tokens: tokenize(p + ' ' + title + ' ' + text) };
  });
}

function bm25(docs: Doc[], q: string[]): number[] {
  const N = docs.length, avg = docs.reduce((a, d) => a + d.tokens.length, 0) / Math.max(1, N);
  const df = new Map<string, number>();
  for (const t of new Set(q)) df.set(t, docs.filter((d) => d.tokens.includes(t)).length);
  return docs.map((d) => {
    let s = 0;
    for (const t of q) {
      const f = d.tokens.filter((x) => x === t || (t.length > 3 && x.startsWith(t))).length;
      if (!f) continue;
      const idf = Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
      s += idf * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (d.tokens.length / avg))));
    }
    return s;
  });
}

const embCacheFile = () => path.join(vaultRoot(), '.sammi', 'embeddings.json');

async function semanticScores(docs: Doc[], query: string, embed?: Embedder): Promise<number[]> {
  if (embed) {
    try {
      let cache: Record<string, { h: string; v: number[] }> = {};
      try { cache = JSON.parse(fs.readFileSync(embCacheFile(), 'utf8')); } catch { /* none */ }
      const hash = (s: string) => String(s.length) + ':' + s.slice(0, 64);
      const missing = docs.filter((d) => cache[d.path]?.h !== hash(d.text));
      if (missing.length) {
        const vecs = await embed(missing.map((d) => (d.title + '\n' + d.text).slice(0, 4000)));
        if (!vecs) throw new Error('no embeddings');
        missing.forEach((d, i) => (cache[d.path] = { h: hash(d.text), v: vecs[i] }));
        ensureDir(path.dirname(embCacheFile()));
        fs.writeFileSync(embCacheFile(), JSON.stringify(cache));
      }
      const [qv] = (await embed([query])) ?? [];
      if (qv) return docs.map((d) => cosine(qv, cache[d.path].v));
    } catch { /* fall back to trigram similarity */ }
  }
  const qg = trigrams(query);
  return docs.map((d) => cosineMap(qg, trigrams((d.title + ' ' + d.text).slice(0, 6000))));
}

/** Hybrid keyword (BM25) + semantic (embeddings, or trigram fallback) search with reciprocal-rank fusion. */
export async function searchVault(query: string, limit = 5, embed?: Embedder): Promise<SearchHit[]> {
  const docs = loadDocs();
  if (!docs.length) return [];
  const q = tokenize(query);
  const kw = bm25(docs, q);
  const sem = await semanticScores(docs, query, embed);
  const rank = (arr: number[]) => { const idx = arr.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]); const r = new Array(arr.length); idx.forEach(([, i], k) => (r[i] = k)); return r; };
  const rk = rank(kw), rs = rank(sem);
  const hits = docs.map((d, i) => ({
    path: d.path, title: d.title, keyword: kw[i], semantic: sem[i],
    score: (kw[i] > 0 ? 1 / (60 + rk[i]) : 0) + (sem[i] > 0.08 ? 1 / (60 + rs[i]) : 0),
    snippet: snippet(d.text, q),
  }));
  return hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}

function snippet(text: string, q: string[]) {
  const body = text.replace(/^---[\s\S]*?---\s*/, '');
  const lower = body.toLowerCase();
  let pos = -1;
  for (const t of q) { pos = lower.indexOf(t); if (pos >= 0) break; }
  const start = Math.max(0, pos - 80);
  return body.slice(start, start + 240).replace(/\s+/g, ' ').trim();
}

/** Move a note to archive/ (never deletes). */
export function archiveNote(rel: string) {
  const full = resolveNote(rel);
  if (!fs.existsSync(full)) throw new Error('Note not found: ' + rel);
  const dest = path.join(vaultRoot(), 'archive', path.basename(full));
  const target = fs.existsSync(dest) ? dest.replace(/\.md$/, `-${Date.now()}.md`) : dest;
  fs.renameSync(full, target);
  return path.relative(vaultRoot(), target).replace(/\\/g, '/');
}

// ---------------- Memory control (inspect / forget / export) ----------------
export interface MemoryFact { note: string; line: number; text: string }

/** Everything S.A.M.M.I. remembers about the user: one entry per bullet in vault/preferences/*.md. */
export function listMemories(): MemoryFact[] {
  const out: MemoryFact[] = [];
  for (const rel of listNotes().filter((n) => n.startsWith('preferences/'))) {
    const lines = fs.readFileSync(path.join(vaultRoot(), rel), 'utf8').split(/\r?\n/);
    lines.forEach((l, i) => {
      const m = l.match(/^\s*[-*]\s+(?:[^—]*—\s+)?(.+)$/);
      if (m && m[1].trim()) out.push({ note: rel, line: i, text: m[1].trim() });
    });
  }
  return out;
}

/**
 * Forget facts that mention `query` (case-insensitive). Reversible: the removed lines are appended to
 * archive/forgotten-<date>.md, so nothing is truly lost unless the user deletes that file.
 */
export function forgetMemories(query: string): { removed: MemoryFact[]; archive: string | null } {
  const q = query.trim().toLowerCase();
  if (q !== '*' && q.length < 2) return { removed: [], archive: null };
  const all = q === '*' ? listMemories() : listMemories().filter((f) => f.text.toLowerCase().includes(q) || path.basename(f.note, '.md').toLowerCase() === q);
  if (!all.length) return { removed: [], archive: null };
  const byNote = new Map<string, Set<number>>();
  for (const f of all) { if (!byNote.has(f.note)) byNote.set(f.note, new Set()); byNote.get(f.note)!.add(f.line); }
  for (const [rel, idx] of byNote) {
    const full = path.join(vaultRoot(), rel);
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    fs.writeFileSync(full, lines.filter((_, i) => !idx.has(i)).join('\n'), 'utf8');
  }
  const day = new Date().toISOString().slice(0, 10);
  const archRel = `archive/forgotten-${day}.md`;
  const arch = path.join(vaultRoot(), archRel);
  ensureDir(path.dirname(arch));
  fs.appendFileSync(arch, `\n## Forgotten ${new Date().toLocaleString()} (query: "${query}")\n` + all.map((f) => `- [${f.note}] ${f.text}`).join('\n') + '\n', 'utf8');
  return { removed: all, archive: archRel };
}

/** Plain-text summary of the user's preferences, for the phone and for prompts. */
export function memoryDigest(max = 2500): string {
  return listMemories().map((f) => `- ${f.text}`).join('\n').slice(0, max);
}
