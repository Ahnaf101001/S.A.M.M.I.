import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ToolDef } from './registry';
import { isExcluded, isExcludedReal, EXCLUSION_REFUSAL } from '../exclusion';
import { searchKnowledge, knowledgeContext } from '../knowledge';
import { searchVault, readNote, writeNote, appendNote, replaceInNote, slugify, archiveNote, resolveNote, vaultRoot, Embedder, listMemories, forgetMemories } from '../vault';

let embedder: Embedder | undefined;
export function setEmbedder(e: Embedder | undefined) { embedder = e; }

function expandPath(p: string) {
  const home = os.homedir();
  const known: Record<string, string> = { desktop: 'Desktop', documents: 'Documents', downloads: 'Downloads', pictures: 'Pictures', music: 'Music', videos: 'Videos' };
  const k = p.trim().toLowerCase();
  if (known[k]) return path.join(home, known[k]);
  return path.resolve(p.replace(/^~/, home).replace(/%USERPROFILE%/i, home));
}

const PROTECTED = [/^[a-z]:\\?$/i, /^[a-z]:\\windows(\\|$)/i, /^[a-z]:\\program files/i, /^[a-z]:\\programdata(\\|$)/i, /\\appdata\\(local|roaming)\\microsoft(\\|$)/i];
export function isProtectedPath(p: string) { const r = path.resolve(p); return PROTECTED.some((x) => x.test(r)); }

const TEXT_EXT = /\.(md|txt|log|json|csv|ts|js|py|html|css|xml|yaml|yml|ini|cfg|ps1|bat|java|c|cpp|cs|go|rs|sql)$/i;

export function searchLocalFiles(query: string, folders: string[], maxResults = 15) {
  const q = query.toLowerCase().split(/\s+/).filter(Boolean);
  const results: { path: string; match: 'name' | 'content'; line?: string }[] = [];
  let scanned = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || results.length >= maxResults || scanned > 20000) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (results.length >= maxResults) return;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '$RECYCLE.BIN') continue;
      const p = path.join(dir, e.name);
      if (isExcluded(p)) continue; // privacy exclusion: never descend or read
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      scanned++;
      const name = e.name.toLowerCase();
      if (q.every((t) => name.includes(t))) { results.push({ path: p, match: 'name' }); continue; }
      if (TEXT_EXT.test(e.name)) {
        try {
          const st = fs.statSync(p);
          if (st.size > 1_000_000) continue;
          const text = fs.readFileSync(p, 'utf8');
          const lower = text.toLowerCase();
          if (q.every((t) => lower.includes(t))) {
            const line = text.split(/\r?\n/).find((l) => l.toLowerCase().includes(q[0])) ?? '';
            results.push({ path: p, match: 'content', line: line.trim().slice(0, 160) });
          }
        } catch { /* unreadable */ }
      }
    }
  };
  folders.map(expandPath).filter((f) => !isExcludedReal(f)).forEach((f) => walk(f, 0));
  return results;
}

export const memoryTools: ToolDef[] = [
  {
    name: 'vault_search', domain: 'memory', description: 'Hybrid semantic + keyword search across the Markdown memory vault (notes, preferences, projects, knowledge). Use to recall anything previously remembered.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 } }, required: ['query'] },
    tier: 1, describe: (a: any) => `Search memory for "${a.query}"`,
    examples: ['What do you remember about my thesis project?', 'Search my notes for docker', 'amar notes e python niye ki ache?'],
    run: async (a: any) => {
      const hits = await searchVault(a.query, a.limit, embedder);
      if (!hits.length) return { ok: true, summary: `Nothing in memory matches "${a.query}".`, data: [] };
      return { ok: true, data: hits, summary: hits.map((h) => `[${h.path}] ${h.title}: ${h.snippet}`).join('\n') };
    },
  },
  {
    name: 'sammi_help', domain: 'memory',
    description: "Look up S.A.M.M.I.'s own user manual, installation guide and start/stop guide. Use for ANY question about S.A.M.M.I. herself: installing, updating, starting/stopping, wake word, push-to-talk, hotkeys, voice and languages, Offline/Hybrid/Online modes, API keys, local models, memory vault, approval gate, phone app, image engine, settings, logs and troubleshooting. Answer only from the returned excerpts.",
    parameters: { type: 'object', properties: { question: { type: 'string', description: "The user's question about S.A.M.M.I., in English" } }, required: ['question'] },
    tier: 1, describe: (a: any) => `Look up the S.A.M.M.I. manual: "${String(a.question).slice(0, 80)}"`,
    examples: ['How do I turn on the wake word?', 'How do I install S.A.M.M.I. on another PC?', 'How do I stop Sammy completely?', 'What does Hybrid mode do?', 'Why is my mic not working with Sammy?', 'How do I connect the phone app?',
      'tomake kivabe offline e chalabo?', 'sammi er wake word kivabe chalu korbo?', 'স্যামি কীভাবে বন্ধ করব?', 'তোমার ভয়েস কীভাবে বদলাব?'],
    run: async (a: any) => {
      const hits = searchKnowledge(String(a.question), 3);
      if (!hits.length) return { ok: true, summary: `The S.A.M.M.I. manual has nothing on "${a.question}". Say so plainly; do not guess.`, data: [] };
      const first = hits[0].text.replace(/[*`#>|]/g, '').replace(/\s+/g, ' ').trim();
      return {
        ok: true, data: hits,
        summary: `Excerpts from the S.A.M.M.I. manual (answer from these only; name the setting or command exactly as written):\n\n${knowledgeContext(hits)}`,
        say: `From the manual, ${hits[0].heading.split(' › ').pop()}: ${first.slice(0, 220).replace(/\s\S*$/, '')}…`,
      };
    },
  },
  {
    name: 'vault_read_note', domain: 'memory', description: 'Read a note from the memory vault by path (e.g. "projects/sammi.md") or name.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    tier: 1, describe: (a: any) => `Read note ${a.path}`, examples: ['Read my project note for S.A.M.M.I.', "Open today's daily note"],
    run: async (a: any) => { const n = readNote(a.path); return { ok: true, data: n, summary: `${n.path}:\n${n.content.slice(0, 6000)}` }; },
  },
  {
    name: 'vault_write_note', domain: 'memory', description: 'Create a new Markdown note in the vault. folder is one of projects, preferences, daily-notes, knowledge, drafts.',
    parameters: { type: 'object', properties: { folder: { type: 'string', enum: ['projects', 'preferences', 'daily-notes', 'knowledge', 'drafts'], default: 'knowledge' }, title: { type: 'string' }, content: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['title', 'content'] },
    tier: 1, describe: (a: any) => `Create note ${a.folder}/${slugify(a.title)}.md`,
    examples: ['Make a note: the router password is on the sticker', 'Save this as a knowledge note about React hooks'],
    run: async (a: any) => {
      const rel = `${a.folder}/${slugify(a.title)}.md`;
      const p = fs.existsSync(resolveNote(rel)) ? appendNote(rel, a.content) : writeNote(rel, a.content, { title: a.title, tags: a.tags });
      return { ok: true, summary: `Saved note ${p}.`, data: { path: p } };
    },
  },
  {
    name: 'vault_update_note', domain: 'memory', description: 'Update an existing vault note: append a timestamped line (safe) or replace exact text (requires approval).',
    parameters: { type: 'object', properties: { path: { type: 'string' }, mode: { type: 'string', enum: ['append', 'replace'], default: 'append' }, text: { type: 'string' }, find: { type: 'string' }, heading: { type: 'string' } }, required: ['path', 'text'] },
    tier: (a: any) => (a.mode === 'replace' ? 2 : 1),
    describe: (a: any) => a.mode === 'replace' ? `OVERWRITE text "${String(a.find ?? '').slice(0, 80)}" with "${String(a.text).slice(0, 80)}" in vault note ${a.path}` : `Append to ${a.path}`,
    examples: ['Add to my thesis note: chapter 2 done', 'Update the project note'],
    run: async (a: any) => {
      if (a.mode === 'replace') { if (!a.find) return { ok: false, summary: 'Replace needs "find" text.' }; replaceInNote(a.path, a.find, a.text); return { ok: true, summary: `Updated ${a.path}.` }; }
      const p = appendNote(a.path, a.text, a.heading);
      return { ok: true, summary: `Appended to ${p}.` };
    },
  },
  {
    name: 'remember_preference', domain: 'memory', description: 'Remember a user preference or personal fact permanently (stored in vault/preferences). Use whenever the user says "remember that…" or states a preference.',
    parameters: { type: 'object', properties: { topic: { type: 'string', description: 'Short topic, e.g. "coffee", "editor", "name"' }, fact: { type: 'string' } }, required: ['topic', 'fact'] },
    tier: 1, describe: (a: any) => `Remember preference ${a.topic}`,
    examples: ['Remember that I prefer dark themes', 'My name is Ahnaf, remember it', 'mone rakho ami cha beshi pochondo kori'],
    run: async (a: any) => {
      const p = appendNote(`preferences/${slugify(a.topic)}.md`, a.fact);
      return { ok: true, summary: `Got it — I'll remember that (${p}).` };
    },
  },
  {
    name: 'list_memories', domain: 'memory', description: 'Show what S.A.M.M.I. remembers about the user (every saved preference / personal fact). Use for "what do you remember about me?".',
    parameters: { type: 'object', properties: { filter: { type: 'string', description: 'Only facts containing this text' } } },
    tier: 1, describe: () => 'List remembered preferences',
    examples: ['What do you remember about me?', 'Show my saved preferences', 'amar sombondhe ki mone rekhecho?'],
    run: async (a: any) => {
      const all = listMemories().filter((f) => !a.filter || f.text.toLowerCase().includes(String(a.filter).toLowerCase()));
      if (!all.length) return { ok: true, summary: a.filter ? `Nothing remembered about "${a.filter}".` : 'No saved preferences yet.' };
      return { ok: true, data: all, summary: `${all.length} remembered fact(s):\n` + all.map((f) => `- ${f.text}  (${f.note})`).join('\n') };
    },
  },
  {
    name: 'forget_preference', domain: 'memory', description: 'Forget remembered facts that mention some text (or "*" for everything). Reversible: removed lines are kept in vault/archive/forgotten-<date>.md. Use for "forget that…", "stop remembering…".',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, description: 'Text the facts mention, a topic name, or "*" for all' } }, required: ['query'] },
    // forgetting everything is a bigger step → the approval gate asks first
    tier: (a: any) => (String(a?.query ?? '').trim() === '*' ? 2 : 1),
    describe: (a: any) => (String(a.query).trim() === '*' ? 'Forget EVERYTHING remembered about you (archived, recoverable)' : `Forget facts about "${a.query}"`),
    examples: ['Forget that I like dark themes', 'Stop remembering my coffee order', 'oita bhule jao'],
    run: async (a: any) => {
      const r = forgetMemories(String(a.query));
      if (!r.removed.length) return { ok: true, summary: `I had nothing saved about "${a.query}".` };
      return { ok: true, data: r, summary: `Forgot ${r.removed.length} fact(s): ${r.removed.map((f) => '"' + f.text.slice(0, 60) + '"').join(', ')}. A copy is in vault/${r.archive} if you change your mind.` };
    },
  },
  {
    name: 'local_file_search', domain: 'memory', description: 'Search local folders (default Desktop, Documents, Downloads) for files by name or text content.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, folders: { type: 'array', items: { type: 'string' } }, max: { type: 'integer', minimum: 1, maximum: 50, default: 15 } }, required: ['query'] },
    tier: 1, describe: (a: any) => `Search files for "${a.query}"`,
    examples: ['Find my resume PDF', 'Search Documents for invoice 2024', 'Downloads e setup file khujo'],
    run: async (a: any) => {
      const folders = a.folders?.length ? a.folders : ['Desktop', 'Documents', 'Downloads'];
      const r = searchLocalFiles(a.query, folders, a.max);
      return { ok: true, data: r, summary: r.length ? `${r.length} match(es): ` + r.map((x) => x.path + (x.line ? ` — "${x.line}"` : '')).join('\n') : `No files matching "${a.query}" in ${folders.join(', ')}.` };
    },
  },
  {
    name: 'file_organize', domain: 'memory', description: 'Safely move, rename, or archive a file/folder (vault notes are archived to vault/archive). Never deletes. System folders are refused.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['move', 'rename', 'archive'] }, source: { type: 'string' }, destination: { type: 'string', description: 'Target folder (move) or new name (rename)' } }, required: ['action', 'source'] },
    tier: 2,
    describe: (a: any) => a.action === 'archive' ? `ARCHIVE "${a.source}" (moved into an archive folder, not deleted)` : `${a.action.toUpperCase()} "${a.source}" → "${a.destination}"`,
    examples: ['Archive my old meeting note', 'Rename report.docx to report-final.docx', 'Move the installer from Downloads to H:\\Installers'],
    run: async (a: any) => {
      const vaultish = !/^[a-z]:[\\/]/i.test(a.source) && !a.source.startsWith('~');
      if (vaultish && a.action === 'archive') return { ok: true, summary: `Archived to ${archiveNote(a.source)}.` };
      const src = vaultish ? resolveNote(a.source) : expandPath(a.source);
      if (isExcludedReal(src)) return { ok: false, summary: EXCLUSION_REFUSAL };
      if (!fs.existsSync(src)) return { ok: false, summary: `Source not found: ${src}` };
      if (isProtectedPath(src)) return { ok: false, summary: 'Refused: that is a protected system location.' };
      let dest: string;
      if (a.action === 'archive') dest = path.join(path.dirname(src), '_archive', path.basename(src));
      else if (a.action === 'rename') { if (!a.destination) return { ok: false, summary: 'New name required.' }; dest = path.join(path.dirname(src), path.basename(a.destination)); }
      else { if (!a.destination) return { ok: false, summary: 'Destination folder required.' }; const d = vaultish ? path.join(vaultRoot(), a.destination) : expandPath(a.destination); fs.mkdirSync(d, { recursive: true }); dest = path.join(d, path.basename(src)); }
      if (isProtectedPath(dest)) return { ok: false, summary: 'Refused: destination is a protected system location.' };
      if (isExcludedReal(dest) || isExcludedReal(path.dirname(dest))) return { ok: false, summary: EXCLUSION_REFUSAL };
      if (fs.existsSync(dest)) return { ok: false, summary: `Refused: ${dest} already exists (no overwrite).` };
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { fs.renameSync(src, dest); } catch (e: any) {
        if (e.code !== 'EXDEV') throw e;
        fs.cpSync(src, dest, { recursive: true }); fs.rmSync(src, { recursive: true });
      }
      return { ok: true, summary: `${a.action}d: ${src} → ${dest}` };
    },
  },
];
