// Self-knowledge RAG: S.A.M.M.I.'s own documentation (Guide/*.md + README.md), chunked by heading and searched with the
// same hybrid BM25 + trigram fusion as the memory vault. Lets even a 3 B local model answer "how do I…" questions about
// installing, starting, voice commands, settings and troubleshooting from the real manual instead of guessing.

import * as fs from 'fs';
import * as path from 'path';
import { paths } from './paths';
import { tokenize, trigrams, cosineMap } from './vault';

export interface KnowledgeChunk { source: string; heading: string; text: string; tokens: string[] }
export interface KnowledgeHit { source: string; heading: string; text: string; score: number }

/** Markdown files that make up the knowledge base, in priority order (dev copy and installed build). */
export function knowledgeFiles(): string[] {
  const out: string[] = [];
  try {
    for (const f of fs.readdirSync(paths.guide).sort()) if (/\.md$/i.test(f)) out.push(path.join(paths.guide, f));
  } catch { /* no Guide folder */ }
  const readme = path.join(paths.root, 'README.md');
  if (fs.existsSync(readme)) out.push(readme);
  return out;
}

const MAX_CHUNK = 1800;

/** Split one Markdown document into heading-scoped chunks (headings inside ``` fences are code, not sections). */
export function chunkMarkdown(md: string, source: string): KnowledgeChunk[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const chunks: KnowledgeChunk[] = [];
  const trail: string[] = []; // h1 › h2 › h3
  let buf: string[] = [];
  let fence = false;
  const flush = () => {
    const text = buf.join('\n')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')       // images
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')     // links → text
      .replace(/<[^>]+>/g, '')                     // inline HTML
      .replace(/\n{3,}/g, '\n\n').trim();
    buf = [];
    if (text.length < 40) return;
    const heading = trail.filter(Boolean).join(' › ') || path.basename(source, '.md');
    // long sections are split on paragraph boundaries so each chunk stays focused
    const paras = text.split(/\n\n/);
    let cur = '';
    for (const p of paras) {
      if (cur && cur.length + p.length > MAX_CHUNK) { chunks.push(mk(cur)); cur = ''; }
      cur += (cur ? '\n\n' : '') + p;
    }
    if (cur) chunks.push(mk(cur));
    function mk(t: string): KnowledgeChunk { return { source, heading, text: t, tokens: tokenize(heading + ' ' + heading + ' ' + t) }; }
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const h = !fence && /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      const level = h[1].length;
      trail.length = level - 1;
      trail[level - 1] = h[2].replace(/[`*_]/g, '');
      continue;
    }
    buf.push(line);
  }
  flush();
  return chunks;
}

let cache: { key: string; chunks: KnowledgeChunk[] } | null = null;

/** All chunks, re-read only when a source file changes (mtime + size). */
export function loadKnowledge(files = knowledgeFiles()): KnowledgeChunk[] {
  const key = files.map((f) => { try { const st = fs.statSync(f); return `${f}:${st.mtimeMs}:${st.size}`; } catch { return f; } }).join('|');
  if (cache?.key === key) return cache.chunks;
  const chunks: KnowledgeChunk[] = [];
  for (const f of files) {
    try { chunks.push(...chunkMarkdown(fs.readFileSync(f, 'utf8'), path.basename(f))); } catch { /* unreadable */ }
  }
  cache = { key, chunks };
  return chunks;
}

/** Banglish/Bangla words mapped to the English terms the manual uses, so "kivabe install korbo" finds the install section. */
const SYNONYMS: Record<string, string> = {
  kivabe: 'how', কীভাবে: 'how', কিভাবে: 'how', chalu: 'start', চালু: 'start', bondho: 'stop', বন্ধ: 'stop', install: 'install', ইনস্টল: 'install',
  awaj: 'voice', আওয়াজ: 'voice', voice: 'voice', ভয়েস: 'voice', kotha: 'voice', mic: 'microphone', মাইক: 'microphone', settings: 'settings', সেটিংস: 'settings',
  phone: 'android', mobile: 'android', ফোন: 'android', apk: 'android', update: 'updating', uninstall: 'uninstalling', somossa: 'troubleshooting', সমস্যা: 'troubleshooting',
  problem: 'troubleshooting', error: 'troubleshooting', fix: 'troubleshooting', kaj: 'working', offline: 'offline', online: 'online', hybrid: 'hybrid', key: 'api key',
  wake: 'wake word', hotkey: 'hotkeys', shortcut: 'hotkeys', memory: 'vault', mone: 'vault', chobi: 'image', ছবি: 'image', picture: 'image', gpu: 'thermals',
  slow: 'performance', dhire: 'performance', ধীর: 'performance', ram: 'ram watchdog', model: 'local model', ollama: 'ollama',
};

function expandQuery(q: string): string[] {
  const t = tokenize(q);
  const extra = t.flatMap((w) => (SYNONYMS[w] ? tokenize(SYNONYMS[w]) : []));
  return [...new Set([...t, ...extra])];
}

/** Hybrid keyword (BM25) + trigram search with reciprocal-rank fusion over the documentation chunks. */
export function searchKnowledge(query: string, limit = 3, chunks = loadKnowledge()): KnowledgeHit[] {
  if (!chunks.length || !query.trim()) return [];
  const q = expandQuery(query);
  const N = chunks.length, avg = chunks.reduce((a, c) => a + c.tokens.length, 0) / N;
  const df = new Map<string, number>();
  for (const t of q) df.set(t, chunks.filter((c) => c.tokens.some((x) => x === t || (t.length > 3 && x.startsWith(t)))).length);
  const kw = chunks.map((c) => {
    let s = 0;
    for (const t of q) {
      const f = c.tokens.filter((x) => x === t || (t.length > 3 && x.startsWith(t))).length;
      if (!f) continue;
      const d = df.get(t) ?? 0;
      s += Math.log(1 + (N - d + 0.5) / (d + 0.5)) * ((f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (c.tokens.length / avg))));
    }
    return s;
  });
  const qg = trigrams(query);
  const sem = chunks.map((c) => cosineMap(qg, trigrams((c.heading + ' ' + c.text).slice(0, 4000))));
  const rank = (arr: number[]) => { const r = new Array<number>(arr.length); arr.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).forEach(([, i], k) => (r[i] = k)); return r; };
  const rk = rank(kw), rs = rank(sem);
  return chunks
    .map((c, i) => ({ source: c.source, heading: c.heading, text: c.text, score: (kw[i] > 0 ? 1 / (60 + rk[i]) : 0) + (kw[i] > 0 && sem[i] > 0.05 ? 1 / (60 + rs[i]) : 0) }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/** Retrieval block for the LLM: numbered excerpts with their manual section. */
export function knowledgeContext(hits: KnowledgeHit[], maxChars = 3600): string {
  let out = '';
  hits.forEach((h, i) => {
    const block = `[${i + 1}] ${h.source.replace(/\.md$/i, '').replace(/_/g, ' ')} — ${h.heading}\n${h.text}\n\n`;
    if (out.length + block.length <= maxChars) out += block;
    else if (!out) out = block.slice(0, maxChars);
  });
  return out.trim();
}

/**
 * True for questions about S.A.M.M.I. herself — installing, starting, settings, voice, troubleshooting — in English,
 * Banglish or Bangla. Plain commands ("open settings") and general questions ("how do I install Python") are not.
 */
export function isSelfHelpQuestion(text: string): boolean {
  const t = text.toLowerCase().replace(/\s+/g, ' ').trim();
  if (t.length < 8 || t.length > 260) return false;
  // "can you open settings?", "Sammy, turn on dark mode" are commands for the router/agent, not manual look-ups
  const body = t.replace(/^(?:(?:hey|hi|ok|okay)\s+)?(?:sammi|sammy|sami)[\s,!:]*/, '').replace(/^(?:please|can you|could you|would you|will you)\s+/, '');
  if (/^(open|close|launch|run|start|stop|kill|turn|switch|toggle|set|enable|disable|play|search|find|create|make|draw|generate|remind|remember|forget|delete|clean|show|take|read)\b/.test(body)) return false;
  const ask = /(^|\s)(how|where|why|what|which|can i|do i|is there|does|kivabe|kibhabe|keno|kothay|ki kore|কীভাবে|কিভাবে|কেন|কোথায়|কী করে)(\s|$)|\?/.test(t);
  if (!ask) return false;
  // features that only exist in S.A.M.M.I.: a how-to about them is about her even when she isn't named
  if (/\b(wake ?word|push[- ]to[- ]talk|hey sammi|the hud|approval gate|tier[- ]?2|memory vault|network mode|hybrid mode|offline mode|thermal mode|cool mode|media studio|companion app|phone app|ram watchdog|first-run wizard)\b/.test(t)) return true;
  const self = /\b(you|your|yourself|sammi|sammy|sami|s\.?a\.?m\.?m\.?i\.?|this app|the app|the hud|tomake|tomar|apnar)\b|স্যামি|তোমার|তোমাকে/.test(t);
  const topic = /\b(install|reinstall|uninstall|set ?up|setup|update|upgrade|start|stop|restart|launch|shut ?down|auto-?start|wake ?word|push[- ]to[- ]talk|hotkey|shortcut|mic(rophone)?|voice|language|bangla|offline|hybrid|online mode|network mode|api key|gemini|openai|ollama|llama\.?cpp|local model|vault|memory|forget|approval|approve|phone app|android|apk|pair|thermal|cool mode|ram watchdog|image engine|comfyui|media studio|settings?|logs?|troubleshoot|not working|doesn'?t work|won'?t start|error|crash|slow|tools?|features?|capabilit\w*|modes?)\b|চালু|বন্ধ|ইনস্টল|সেটিংস|ভয়েস|সমস্যা/.test(t);
  return self && topic;
}
