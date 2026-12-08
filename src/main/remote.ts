// Companion API for the S.A.M.M.I. Android app (LAN / tunnel). Disabled by default; every call needs a key.
// Encrypted by default: the full API runs on HTTPS (port + 1) with a self-signed certificate the app pins by its SHA-256
// fingerprint (delivered in the pairing QR code). The plain HTTP port only serves the QR landing page and /api/ping,
// unless the user explicitly allows old unencrypted apps. Each paired phone gets its own token, which can be revoked.
import * as http from 'http';
import * as https from 'https';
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
  /** Phone-requested screenshot of the PC (JPEG data URL). */
  screen?: () => Promise<string>;
  /** Called after a phone paired with the PIN. */
  paired?: (ip: string) => void;
  /** The user's remembered preferences + profile, so the phone's standalone mode knows them too (read-only). */
  memory?: () => { userName: string; addressAs: string; facts: string[] };
  /** Paired phones (token hashes only) and how to add one. */
  devices?: () => RemoteDevice[];
  addDevice?: (d: RemoteDevice) => void;
  /** Accept the full API over plain HTTP too (old app versions). */
  allowPlain?: () => boolean;
}

export interface RemoteDevice { id: string; name: string; tokenHash: string; createdAt: string; ip: string }
export interface RemoteTls { pfx: Buffer; passphrase: string; fingerprint: string }

export const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

/** The device whose token this is (constant-time compare of SHA-256 hashes), or null. */
export function deviceFor(token: string | undefined | null, devices: RemoteDevice[]): RemoteDevice | null {
  if (!token) return null;
  const h = Buffer.from(hashToken(token), 'hex');
  let hit: RemoteDevice | null = null;
  for (const d of devices) {
    const b = Buffer.from(d.tokenHash, 'hex');
    if (b.length === h.length && crypto.timingSafeEqual(b, h)) hit = d;
  }
  return hit;
}

/** A readable name for a newly paired phone. */
export function deviceName(given: unknown, ua: string | undefined, n: number): string {
  const g = String(given ?? '').replace(/[^\p{L}\p{N} ._()'-]/gu, '').trim().slice(0, 40);
  if (g) return g;
  const m = (ua ?? '').match(/Android [\d.]+;\s*([^;)]+?)(?:\s+Build|\))/);
  return m ? m[1].trim().slice(0, 40) : `Phone ${n}`;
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
  private secure: https.Server | null = null;
  private tls: RemoteTls | null = null;
  /** HTTPS port (port + 1) while encryption is on, else 0 */
  tlsPort = 0;
  private seen = new Map<string, number>();
  private buf: Buffered[] = [];
  private seq = 0;
  private waiters = new Set<() => void>();
  private failures = new Map<string, { n: number; until: number }>();
  port = 0;
  /** One-time pairing PIN shown on the PC (Settings → Phone App) and in its QR code. */
  private pairing: { pin: string; expiresAt: number; tries: number } | null = null;

  /** Issue a fresh 6-digit PIN valid for `ttlMs` (single use). */
  newPin(ttlMs = 10 * 60_000) { this.pairing = { pin: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: Date.now() + ttlMs, tries: 0 }; return { ...this.pairing }; }
  get pin() { return this.pairing && this.pairing.expiresAt > Date.now() ? { pin: this.pairing.pin, expiresAt: this.pairing.expiresAt } : null; }

  /** QR payload: an http link any phone camera opens; that page hands off to the app (sammi://pair?u=…&p=…&fp=…). */
  static pairLink(url: string, pin: string) { return `${url.replace(/\/+$/, '')}/pair?p=${pin}`; }
  /** Deep link the Android app handles (`fp` = certificate SHA-256 the app pins). */
  static appLink(url: string, pin: string, fp = '') { return `sammi://pair?u=${encodeURIComponent(url.replace(/\/+$/, ''))}&p=${pin}${fp ? `&fp=${fp}` : ''}`; }

  /** Landing page for the QR code (no secrets on it — only the PIN that was already in the QR, and the public fingerprint). */
  static pairPage(base: string, pin: string, valid: boolean, fp = '') {
    const app = RemoteServer.appLink(base, pin, fp);
    const intent = `intent://pair?u=${encodeURIComponent(base)}&p=${pin}${fp ? `&fp=${fp}` : ''}#Intent;scheme=sammi;package=ai.sammi.mobile;end`;
    const e = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair with S.A.M.M.I.</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#030812;color:#e0f7ff;font:16px system-ui,sans-serif;text-align:center}main{padding:28px;max-width:360px}h1{font-size:20px;letter-spacing:.25em;color:#67e8f9}a.btn{display:block;margin:22px 0 10px;padding:14px;border-radius:12px;background:#22d3ee;color:#031018;font-weight:700;text-decoration:none}code{font-size:28px;letter-spacing:.3em;color:#fde68a}small{color:#94a3b8}</style></head>
<body><main><h1>S.A.M.M.I.</h1>${valid ? `<p>Pair this phone with your PC</p><a class="btn" href="${e(intent)}">Open in the S.A.M.M.I. app</a><a href="${e(app)}" style="color:#67e8f9">sammi:// link</a><p><small>Or in the app: Settings → Pair with PIN</small></p><p><small>Address</small><br>${e(base)}</p><p><small>PIN</small><br><code>${e(pin)}</code></p>${fp ? `<p><small>Encrypted · certificate</small><br><small>${e((fp.slice(0, 16).match(/.{4}/g) ?? []).join(' ').toUpperCase())}</small></p>` : ''}`
      : '<p>This pairing PIN has expired or was already used.</p><p><small>On the PC: Settings → Phone App → New PIN, then scan again.</small></p>'}</main></body></html>`;
  }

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

  /** Start the plain port and, with `tls`, the encrypted API on port + 1 (port 0 = any free ports, for tests). */
  async start(port: number, host = '0.0.0.0', tls?: RemoteTls | null): Promise<number> {
    if (this.server) return this.port;
    const handler = (secure: boolean) => (req: http.IncomingMessage, res: http.ServerResponse) => this.handle(req, res, secure).catch((e) => { try { this.json(res, 500, { error: String(e?.message ?? e) }); } catch { /* closed */ } });
    const listen = (srv: http.Server | https.Server, p: number) => new Promise<number>((resolve, reject) => { srv.once('error', reject); srv.listen(p, host, () => { srv.off('error', reject); resolve((srv.address() as any).port); }); });
    const plain = http.createServer(handler(false));
    this.port = await listen(plain, port);
    this.server = plain;
    if (tls) {
      try {
        const sec = https.createServer({ pfx: tls.pfx, passphrase: tls.passphrase, minVersion: 'TLSv1.2' }, handler(true));
        this.tlsPort = await listen(sec, port ? this.port + 1 : 0);
        this.secure = sec; this.tls = tls;
      } catch (e) { this.stop(); throw e; }
    }
    return this.port;
  }

  stop() {
    for (const w of this.waiters) w();
    this.waiters.clear();
    for (const s of [this.server, this.secure]) { s?.close(); s?.closeAllConnections?.(); }
    this.server = null; this.secure = null; this.tls = null; this.tlsPort = 0;
  }

  get encrypted() { return !!this.secure; }
  get fingerprint() { return this.tls?.fingerprint ?? ''; }
  /** When each paired phone last called (ms epoch). */
  lastSeen(id: string) { return this.seen.get(id) ?? 0; }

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

  /** https://<host>:<tlsPort> for the host the phone used to reach us. */
  private secureBase(hostHeader: string | undefined) {
    const host = (hostHeader ?? 'localhost').replace(/:\d+$/, '').replace(/[^\w.:\[\]-]/g, '');
    return `https://${host}:${this.tlsPort}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, secure = false) {
    const url = new URL(req.url ?? '/', 'http://x');
    const ip = req.socket.remoteAddress ?? '?';
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST' }); return res.end(); }
    if (url.pathname === '/api/ping') return this.json(res, 200, { ok: true, name: 'S.A.M.M.I.', api: 3, pairing: !!this.pin, secure, tls: this.secure ? { port: this.tlsPort, fp: this.fingerprint } : null });

    if (req.method === 'GET' && url.pathname === '/pair') {
      const pin = String(url.searchParams.get('p') ?? '').replace(/\D/g, '').slice(0, 6);
      const base = this.secure ? this.secureBase(req.headers.host) : `http://${req.headers.host ?? 'localhost:' + this.port}`;
      const valid = !!this.pin && pin.length === 6; // never reveals whether the PIN is right (that check is rate-limited in /api/pair)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(RemoteServer.pairPage(base, pin, valid, this.fingerprint));
    }
    // With encryption on, everything below (PIN exchange, keys, chat, screen, media) is HTTPS-only.
    if (this.secure && !secure && !this.d.allowPlain?.()) {
      return this.json(res, 426, { error: 'This PC now uses an encrypted connection. Update the S.A.M.M.I. app (1.3.2 or later) and pair again with the QR code.', tls: { port: this.tlsPort, fp: this.fingerprint } });
    }
    // --- PIN pairing: exchange the one-time PIN for the access key (no key needed for this call)
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      const f0 = this.failures.get(ip);
      if (f0 && f0.until > Date.now()) return this.json(res, 429, { error: 'too many attempts — wait a minute' });
      const b = await this.body(req);
      const given = String(b.pin ?? '').replace(/\D/g, '');
      const p = this.pairing;
      if (!p || p.expiresAt < Date.now()) return this.json(res, 410, { error: 'No active PIN — open Settings → Phone App on the PC and press New PIN.' });
      if (!keyMatches(given, p.pin)) {
        p.tries++;
        const n = (f0?.n ?? 0) + 1;
        this.failures.set(ip, { n, until: n >= 5 ? Date.now() + 60_000 : 0 });
        if (p.tries >= 10) { this.pairing = null; this.d.log?.('remote: pairing PIN revoked after 10 wrong attempts'); }
        return this.json(res, 401, { error: 'wrong PIN' });
      }
      this.pairing = null; // single use
      this.failures.delete(ip);
      // a fresh token for this phone (only its hash is stored); falls back to the shared key without a device store
      let key = this.d.key(), deviceId = '';
      if (this.d.addDevice) {
        key = crypto.randomBytes(24).toString('base64url');
        deviceId = 'dev_' + crypto.randomBytes(5).toString('hex');
        const name = deviceName(b.name, req.headers['user-agent'], (this.d.devices?.().length ?? 0) + 1);
        this.d.addDevice({ id: deviceId, name, tokenHash: hashToken(key), createdAt: new Date().toISOString(), ip });
        this.seen.set(deviceId, Date.now());
      }
      this.d.log?.(`remote: phone paired from ${ip}${deviceId ? ` as ${deviceId}` : ''}${secure ? ' (encrypted)' : ' (UNENCRYPTED)'}`);
      this.d.paired?.(ip);
      return this.json(res, 200, { ok: true, key, deviceId, name: 'S.A.M.M.I.', secure });
    }

    // --- auth (Bearer header, or ?key= for <img>/<video> URLs) with lock-out after repeated failures
    const f = this.failures.get(ip);
    if (f && f.until > Date.now()) return this.json(res, 429, { error: 'too many attempts — wait a minute' });
    const auth = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') || url.searchParams.get('key');
    const dev = deviceFor(auth, this.d.devices?.() ?? []);
    if (dev) this.seen.set(dev.id, Date.now());
    if (!dev && !keyMatches(auth, this.d.key())) {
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
    if (req.method === 'GET' && p === '/api/memory') {
      if (!this.d.memory) return this.json(res, 501, { error: 'memory unavailable' });
      return this.json(res, 200, { ...this.d.memory(), ts: Date.now() });
    }
    if (req.method === 'POST' && p === '/api/screen') {
      if (!this.d.screen) return this.json(res, 501, { error: 'screen capture unavailable' });
      this.d.log?.(`remote: screen capture requested from ${ip}`);
      return this.json(res, 200, { image: await this.d.screen(), ts: Date.now() });
    }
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
