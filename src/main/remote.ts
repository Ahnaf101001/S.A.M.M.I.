// Companion API for the S.A.M.M.I. Android app (LAN / tunnel). Disabled by default; every call needs the access key.
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import type { HudEvent, MediaItem } from '../shared/types';

export interface RemoteDeps {
  key: () => string;
  allowApprovals: () => boolean;
  status: () => Record<string, unknown>;
  ask: (text: string) => void;
  approve: (id: string, approved: boolean) => boolean;
  cancel: () => void;
  listMedia: () => MediaItem[];
  resolveMedia: (file: string) => string | null;
  /** Sammy's husky voice for the phone: {b64, mime, engine, playbackRate} or null (phone uses its own TTS). */
  speak?: (text: string, lang: 'en' | 'bn') => Promise<{ b64: string; mime: string; engine: string; playbackRate: number } | null>;
  log?: (msg: string) => void;
}

interface Buffered { seq: number; ev: HudEvent }

const MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime' };

/** Constant-time key comparison. */
export function keyMatches(given: string | undefined | null, key: string) {
  if (!given || !key) return false;
  const a = Buffer.from(given), b = Buffer.from(key);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Non-loopback IPv4 addresses phones on the same Wi-Fi can use. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254.')) out.push(n.address);
  return out;
}

export class RemoteServer {
  private server: http.Server | null = null;
  private buf: Buffered[] = [];
  private seq = 0;
  private waiters = new Set<() => void>();
  private failures = new Map<string, { n: number; until: number }>();
  port = 0;

  constructor(private d: RemoteDeps) {}

  /** Feed HUD events; the phone long-polls /api/events. */
  push(ev: HudEvent) {
    // The HUD gets synthesised audio; the phone only needs the sentence (it fetches its own audio via /api/tts).
    if (ev.type === 'speak-audio') { const p = ev.payload as any; ev = { type: 'speak', payload: { text: p.text, lang: p.lang } }; }
    if (!['log', 'log-update', 'state', 'approval', 'approval-clear', 'speak', 'media', 'toast'].includes(ev.type)) return;
    this.buf.push({ seq: ++this.seq, ev });
    if (this.buf.length > 400) this.buf.splice(0, this.buf.length - 400);
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  eventsSince(since: number) { return this.buf.filter((b) => b.seq > since); }
  get lastSeq() { return this.seq; }

  start(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((resolve, reject) => {
      if (this.server) return resolve(this.port);
      const srv = http.createServer((req, res) => this.handle(req, res).catch((e) => { try { this.json(res, 500, { error: String(e?.message ?? e) }); } catch { /* closed */ } }));
      srv.on('error', reject);
      srv.listen(port, host, () => { this.server = srv; this.port = (srv.address() as any).port; resolve(this.port); });
    });
  }

  stop() {
    for (const w of this.waiters) w();
    this.waiters.clear();
    this.server?.close();
    this.server?.closeAllConnections?.();
    this.server = null;
  }

  get running() { return !!this.server; }

  private json(res: http.ServerResponse, code: number, o: unknown) {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(o));
  }

  private body(req: http.IncomingMessage): Promise<any> {
    return new Promise((resolve) => {
      let b = '';
      req.on('data', (d) => { b += d; if (b.length > 65536) req.destroy(); });
      req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://x');
    const ip = req.socket.remoteAddress ?? '?';
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST' }); return res.end(); }
    if (url.pathname === '/api/ping') return this.json(res, 200, { ok: true, name: 'S.A.M.M.I.', api: 1 });

    // --- auth (Bearer header, or ?key= for <img>/<video> URLs) with lock-out after repeated failures
    const f = this.failures.get(ip);
    if (f && f.until > Date.now()) return this.json(res, 429, { error: 'too many attempts — wait a minute' });
    const auth = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || url.searchParams.get('key');
    if (!keyMatches(auth, this.d.key())) {
      const n = (f?.n ?? 0) + 1;
      this.failures.set(ip, { n, until: n >= 8 ? Date.now() + 60_000 : 0 });
      if (n >= 8) this.d.log?.(`remote: locked out ${ip} after ${n} bad keys`);
      return this.json(res, 401, { error: 'access key required' });
    }
    this.failures.delete(ip);

    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/status') return this.json(res, 200, { ...this.d.status(), seq: this.seq });
    if (req.method === 'GET' && p === '/api/events') {
      const since = Number(url.searchParams.get('since') ?? 0);
      const wait = Math.min(25000, Number(url.searchParams.get('wait') ?? 20000));
      let ev = this.eventsSince(since);
      if (!ev.length && wait > 0) {
        await new Promise<void>((r) => { const t = setTimeout(r, wait); const w = () => { clearTimeout(t); r(); }; this.waiters.add(w); req.on('close', w); });
        ev = this.eventsSince(since);
      }
      return this.json(res, 200, { seq: this.seq, events: ev.map((b) => ({ seq: b.seq, ...b.ev })) });
    }
    if (req.method === 'POST' && p === '/api/ask') {
      const b = await this.body(req);
      const text = String(b.text ?? '').trim().slice(0, 2000);
      if (!text) return this.json(res, 400, { error: 'text required' });
      this.d.log?.(`remote ask from ${ip}: ${text.slice(0, 120)}`);
      this.d.ask(text);
      return this.json(res, 200, { ok: true, seq: this.seq });
    }
    if (req.method === 'POST' && p === '/api/approval') {
      if (!this.d.allowApprovals()) return this.json(res, 403, { error: 'Remote approvals are disabled in Settings — approve on the PC.' });
      const b = await this.body(req);
      const ok = this.d.approve(String(b.id ?? ''), !!b.approved);
      this.d.log?.(`remote approval from ${ip}: ${b.id} → ${b.approved ? 'APPROVED' : 'DENIED'}`);
      return this.json(res, ok ? 200 : 404, { ok });
    }
    if (req.method === 'POST' && p === '/api/tts') {
      const b = await this.body(req);
      const text = String(b.text ?? '').slice(0, 1500).trim();
      if (!text || !this.d.speak) return this.json(res, 400, { error: 'text required' });
      const a = await this.d.speak(text, b.lang === 'bn' ? 'bn' : 'en');
      return this.json(res, 200, a ?? { engine: 'none' });
    }
    if (req.method === 'POST' && p === '/api/cancel') { this.d.cancel(); return this.json(res, 200, { ok: true }); }
    if (req.method === 'GET' && p === '/api/media') return this.json(res, 200, { items: this.d.listMedia().map((m) => ({ kind: m.kind, file: m.file, prompt: m.prompt, engine: m.engine, url: `/api/media/file/${encodeURIComponent(m.file)}` })) });
    if (req.method === 'GET' && p.startsWith('/api/media/file/')) {
      const file = this.d.resolveMedia(p.slice('/api/media/file/'.length));
      if (!file) return this.json(res, 404, { error: 'not found' });
      const stat = fs.statSync(file);
      const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
      const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
      if (range) {
        const start = range[1] ? Number(range[1]) : 0, end = range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
        res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
        return fs.createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'max-age=3600' });
      return fs.createReadStream(file).pipe(res);
    }
    return this.json(res, 404, { error: 'not found' });
  }
}
