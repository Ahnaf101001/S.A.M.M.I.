// v4.7: llama.cpp `llama-server` managed by S.A.M.M.I. — discovery, GGUF resolution (reuses Ollama's blob),
// VRAM-aware offload, hardened start (loopback, per-session API key, same-origin CORS, no web UI), readiness,
// health, crash detection and owned-only shutdown. Pure helpers are exported for unit tests.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import * as net from 'net';
import { spawn, execFile, ChildProcess } from 'child_process';

export interface LlamaInstall { dir: string; exe: string; cuda: boolean; cudaDlls: string[]; version: string }
export interface GgufRef { path: string; digest: string; sizeBytes: number; source: 'ollama' | 'file'; ollamaName?: string }
export interface VramInfo { totalMiB: number; usedMiB: number; freeMiB: number }
export interface LlamaStartConfig { exe: string; model: string; port: number; ctx: number; alias: string; gpuLayers: string; fitMarginMiB: number }

/** Folders searched for llama-server.exe: the configured one, then the S.A.M.M.I. engines folder next to the image engines. */
export function llamaDirs(configured: string, enginesImageGen: string): string[] {
  const list = [configured, path.join(path.dirname(enginesImageGen), 'llama.cpp')].filter(Boolean);
  return [...new Set(list.map((d) => path.resolve(d)))];
}

/** Find llama-server.exe and check the CUDA runtime that the CUDA build needs (ggml-cuda + cudart + cublas next to it). */
export function discoverLlama(dirs: string[], exists = fs.existsSync, readdir = (d: string) => fs.readdirSync(d)): LlamaInstall | null {
  for (const dir of dirs) {
    const exe = path.join(dir, 'llama-server.exe');
    if (!exists(exe)) continue;
    let files: string[] = [];
    try { files = readdir(dir); } catch { /* unreadable */ }
    const cudaDlls = files.filter((f) => /^(ggml-cuda|cudart64_\d+|cublas64_\d+|cublasLt64_\d+)\.dll$/i.test(f));
    const cuda = cudaDlls.some((f) => /^ggml-cuda/i.test(f)) && cudaDlls.some((f) => /^cudart64_/i.test(f)) && cudaDlls.some((f) => /^cublas64_/i.test(f));
    return { dir, exe, cuda, cudaDlls, version: '' };
  }
  return null;
}

/** Ollama's model store (OLLAMA_MODELS or %USERPROFILE%\.ollama\models). */
export function ollamaModelsDir(env = process.env): string {
  return env.OLLAMA_MODELS ? path.resolve(env.OLLAMA_MODELS) : path.join(env.USERPROFILE || os.homedir(), '.ollama', 'models');
}

/**
 * The GGUF blob behind an Ollama model name (e.g. "qwen2.5:3b"), read from Ollama's own manifest:
 * manifests/registry.ollama.ai/library/<name>/<tag> → layer with mediaType application/vnd.ollama.image.model.
 */
export function resolveOllamaGguf(name: string, modelsDir = ollamaModelsDir(), read = (p: string) => fs.readFileSync(p, 'utf8'), stat = (p: string) => fs.statSync(p)): GgufRef | null {
  if (!name) return null;
  const [repo, tag = 'latest'] = name.split(':');
  const parts = repo.includes('/') ? repo.split('/') : ['library', repo];
  const host = parts.length === 3 ? parts.shift()! : 'registry.ollama.ai';
  const manifest = path.join(modelsDir, 'manifests', host, ...parts, tag);
  let m: any;
  try { m = JSON.parse(read(manifest)); } catch { return null; }
  const layer = (m.layers ?? []).find((l: any) => l.mediaType === 'application/vnd.ollama.image.model');
  if (!layer?.digest) return null;
  const file = path.join(modelsDir, 'blobs', String(layer.digest).replace(':', '-'));
  try { const st = stat(file); return { path: file, digest: String(layer.digest), sizeBytes: st.size, source: 'ollama', ollamaName: name }; } catch { return null; }
}

/** Digest of a GGUF path when it is an Ollama blob (…\blobs\sha256-<hex>); used to spot the same model in both servers. */
export function blobDigest(p: string): string {
  const m = /sha256-([0-9a-f]{64})$/i.exec(path.basename(p || ''));
  return m ? 'sha256:' + m[1].toLowerCase() : '';
}

/** VRAM kept free when llama-server fits its layers: Windows desktop + speech worker + headroom, per profile. */
export function fitMargin(thermalMode: string, configured = 0): number {
  if (configured > 0) return Math.round(configured);
  return thermalMode === 'performance' ? 640 : thermalMode === 'cool' ? 1536 : 1024;
}

/** Fallback ladder after a failed start (out of memory etc.): auto-fit → bigger margin → half → CPU only. */
export function nextGpuLayers(prev: string, attempt: number): { gpuLayers: string; marginBoost: number } {
  if (attempt <= 0) return { gpuLayers: prev || 'auto', marginBoost: 0 };
  if (attempt === 1) return { gpuLayers: 'auto', marginBoost: 512 };
  if (attempt === 2) return { gpuLayers: '16', marginBoost: 512 };
  return { gpuLayers: '0', marginBoost: 0 };
}

/**
 * Command line. Hardening: 127.0.0.1 only, same-origin CORS, built-in web UI off, one slot (S.A.M.M.I. sends one
 * request at a time, which keeps the KV cache small). The API key is NOT here: it goes in the LLAMA_API_KEY
 * environment variable so it never appears in a process listing.
 */
export function buildLlamaArgs(c: LlamaStartConfig): string[] {
  const a = ['-m', c.model, '--host', '127.0.0.1', '--port', String(c.port), '--jinja', '-c', String(c.ctx), '-np', '1',
    '--alias', c.alias, '--cors-origins', 'localhost', '--no-webui', '-lv', '4']; // -lv 4: prints the GPU offload line; prompts are not logged (checked on build 13098)
  if (c.gpuLayers === 'auto') a.push('-ngl', 'auto', '--fit', 'on', '--fit-target', String(c.fitMarginMiB));
  else a.push('-ngl', String(Math.max(0, parseInt(c.gpuLayers, 10) || 0)), '--fit', 'off');
  return a;
}

/** Short API name for a model: "qwen2.5:3b" → "qwen2.5-3b". */
export function aliasFor(name: string, file: string): string {
  const base = name || path.basename(file).replace(/\.gguf$/i, '');
  return base.replace(/^sha256-[0-9a-f]{12,}$/i, 'local-gguf').replace(/[:/\\\s]+/g, '-').toLowerCase().slice(0, 48) || 'local-gguf';
}

/** "load_tensors: offloaded 37/37 layers to GPU" → {gpu: 37, total: 37}. */
export function parseOffload(logText: string): { gpu: number; total: number } | null {
  const m = [...logText.matchAll(/offloaded (\d+)\s*\/\s*(\d+) layers to GPU/gi)].pop();
  return m ? { gpu: +m[1], total: +m[2] } : null;
}

/** Signs in the server log that a start failed for lack of memory. */
export function looksOutOfMemory(logText: string): boolean {
  return /out of memory|failed to allocate|cudaMalloc failed|unable to allocate|ErrorOutOfDeviceMemory/i.test(logText);
}

export function queryVram(): Promise<VramInfo | null> {
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=memory.total,memory.used,memory.free', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) return resolve(null);
      const [t, u, f] = String(out).split('\n')[0].split(',').map((x) => parseInt(x.trim(), 10));
      resolve(Number.isFinite(t) ? { totalMiB: t, usedMiB: u, freeMiB: f } : null);
    });
  });
}

/**
 * Dedicated / shared GPU memory per process from the Windows GPU performance counters (nvidia-smi shows N/A per process
 * under WDDM). One PowerShell call; {} when the counters are unavailable.
 */
export function gpuProcessMemory(): Promise<Record<number, { dedicatedMiB: number; sharedMiB: number }>> {
  const ps = String.raw`$d=(Get-Counter '\GPU Process Memory(*)\Dedicated Usage','\GPU Process Memory(*)\Shared Usage' -EA SilentlyContinue).CounterSamples; $d|%{ "$($_.Path)|$($_.CookedValue)" }`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 15000 }, (_e, out) => {
      const r: Record<number, { dedicatedMiB: number; sharedMiB: number }> = {};
      for (const l of String(out ?? '').split(/\r?\n/)) {
        const m = /pid_(\d+)_.*(dedicated|shared) usage\|([\d.]+)/i.exec(l.trim()); if (!m) continue;
        const e = (r[+m[1]] ??= { dedicatedMiB: 0, sharedMiB: 0 }); const mib = Math.round(+m[3] / 1048576);
        if (/dedicated/i.test(m[2])) e.dedicatedMiB += mib; else e.sharedMiB += mib;
      }
      resolve(r);
    });
  });
}

export function portFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, host);
  });
}

export type LlamaState = 'not-installed' | 'stopped' | 'starting' | 'running' | 'failed' | 'stopping';

/** Owns at most one llama-server process. Never touches a server it did not start. */
export class LlamaServerManager {
  child: ChildProcess | null = null;
  state: LlamaState = 'stopped';
  install: LlamaInstall | null = null;
  model: GgufRef | null = null;
  port = 0;
  alias = '';
  lastError = '';
  startMs = 0;
  startedAt = 0;
  offload: { gpu: number; total: number } | null = null;
  vramBefore: VramInfo | null = null;
  vramAfter: VramInfo | null = null;
  /** Dedicated VRAM of the llama-server process itself (Windows GPU counters), measured when it became ready. */
  vramOwnMiB: number | null = null;
  gpuLayersUsed = '';
  marginUsed = 0;
  private key = '';
  private stopping = false;
  /** Called when an owned server exits without being asked to (crash). */
  onCrash: (code: number | null, tail: string) => void = () => {};
  log: (m: string) => void = () => {};

  constructor(private logFile: () => string) {}

  get owned() { return !!this.child && this.state !== 'stopped'; }
  get pid() { return this.child?.pid; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  /** Authorization for requests to the owned server only. */
  authHeader(): Record<string, string> { return this.owned && this.key ? { Authorization: `Bearer ${this.key}` } : {}; }

  readLogTail(bytes = 20000): string {
    try { const f = this.logFile(); const st = fs.statSync(f); const fd = fs.openSync(f, 'r'); const len = Math.min(bytes, st.size); const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, st.size - len); fs.closeSync(fd); return b.toString('utf8'); } catch { return ''; }
  }

  async version(exe: string): Promise<string> {
    return new Promise((resolve) => execFile(exe, ['--version'], { windowsHide: true, timeout: 15000 }, (_e, out, err) => {
      const m = /version:\s*([^\n]+)/i.exec(String(out) + String(err)); resolve(m ? m[1].trim() : '');
    }));
  }

  /**
   * Start and wait until /health answers ok. Retries down the offload ladder when the log shows an out-of-memory
   * failure. Resolves with the outcome; never throws.
   */
  async start(o: { install: LlamaInstall; model: GgufRef; alias: string; port: number; ctx: number; gpuLayers: string; marginMiB: number; timeoutMs?: number }): Promise<{ ok: boolean; error?: string }> {
    if (this.owned) return { ok: true };
    this.install = o.install; this.model = o.model; this.alias = o.alias; this.port = o.port; this.lastError = ''; this.offload = null;
    if (!o.install.version) o.install.version = await this.version(o.install.exe);
    for (let attempt = 0; attempt < 4; attempt++) {
      const step = nextGpuLayers(o.gpuLayers, attempt);
      if (attempt > 0 && o.gpuLayers !== 'auto' && step.gpuLayers === 'auto') continue; // a fixed setting: only step down
      const r = await this.startOnce({ ...o, gpuLayers: step.gpuLayers, marginMiB: o.marginMiB + step.marginBoost });
      if (r.ok) return r;
      if (!r.oom) return r;
      this.log(`llama-server ran out of memory with -ngl ${step.gpuLayers}; retrying with less on the GPU`);
    }
    return { ok: false, error: this.lastError || 'llama-server could not start' };
  }

  private async startOnce(o: { install: LlamaInstall; model: GgufRef; alias: string; port: number; ctx: number; gpuLayers: string; marginMiB: number; timeoutMs?: number }): Promise<{ ok: boolean; error?: string; oom?: boolean }> {
    this.state = 'starting';
    this.stopping = false;
    this.key = crypto.randomBytes(24).toString('base64url');
    this.vramBefore = await queryVram();
    this.gpuLayersUsed = o.gpuLayers; this.marginUsed = o.marginMiB;
    const args = buildLlamaArgs({ exe: o.install.exe, model: o.model.path, port: o.port, ctx: o.ctx, alias: o.alias, gpuLayers: o.gpuLayers, fitMarginMiB: o.marginMiB });
    fs.mkdirSync(path.dirname(this.logFile()), { recursive: true });
    fs.writeFileSync(this.logFile(), `# ${new Date().toISOString()} llama-server ${args.join(' ')}\n`);
    const out = fs.openSync(this.logFile(), 'a');
    const t0 = Date.now();
    const env = { ...process.env, LLAMA_API_KEY: this.key };
    delete (env as any).LLAMA_ARG_HOST; // never let an inherited variable widen the bind address
    const child = spawn(o.install.exe, args, { cwd: o.install.dir, env, windowsHide: true, stdio: ['ignore', out, out] });
    this.child = child;
    this.log(`llama-server starting (pid ${child.pid}, port ${o.port}, -ngl ${o.gpuLayers}${o.gpuLayers === 'auto' ? `, fit margin ${o.marginMiB} MiB` : ''}, ctx ${o.ctx})`);
    let exited: number | null | undefined;
    child.on('exit', (code) => {
      exited = code;
      try { fs.closeSync(out); } catch { /* closed */ }
      if (this.child !== child) return; // an older process
      const wasRunning = this.state === 'running';
      this.child = null;
      this.state = this.stopping ? 'stopped' : 'failed';
      this.log(`llama-server exited (${code})${this.stopping ? '' : ' unexpectedly'}`);
      if (wasRunning && !this.stopping) this.onCrash(code, this.readLogTail(4000));
    });
    const deadline = t0 + (o.timeoutMs ?? 180_000);
    while (Date.now() < deadline) {
      if (exited !== undefined) {
        const tail = this.readLogTail();
        this.lastError = (tail.split('\n').filter((l) => /error|failed|out of memory/i.test(l)).pop() ?? `exited with code ${exited}`).trim().slice(0, 300);
        this.state = 'failed';
        return { ok: false, error: this.lastError, oom: looksOutOfMemory(tail) };
      }
      try {
        const r = await fetch(`http://127.0.0.1:${o.port}/health`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) {
          const j: any = await r.json().catch(() => ({}));
          if (!j.status || j.status === 'ok') {
            this.state = 'running';
            this.startMs = Date.now() - t0;
            this.startedAt = Date.now();
            this.offload = parseOffload(this.readLogTail(200000));
            this.vramAfter = await queryVram();
            this.vramOwnMiB = child.pid ? (await gpuProcessMemory())[child.pid]?.dedicatedMiB ?? null : null;
            this.log(`llama-server ready in ${(this.startMs / 1000).toFixed(1)} s${this.offload ? ` (${this.offload.gpu}/${this.offload.total} layers on the GPU)` : ''}`);
            return { ok: true };
          }
        }
      } catch { /* not up yet */ }
      await new Promise((r) => setTimeout(r, 700));
    }
    this.lastError = `not ready after ${Math.round((o.timeoutMs ?? 180_000) / 1000)} s`;
    await this.stop();
    this.state = 'failed';
    return { ok: false, error: this.lastError };
  }

  /** Stop the owned server (graceful first, then the process tree). A server S.A.M.M.I. did not start is never touched. */
  async stop(): Promise<void> {
    const c = this.child;
    if (!c) { if (this.state !== 'failed') this.state = 'stopped'; return; }
    this.stopping = true;
    this.state = 'stopping';
    const gone = new Promise<void>((r) => c.once('exit', () => r()));
    try { c.kill(); } catch { /* already gone */ }
    const t = await Promise.race([gone.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
    if (!t && c.pid) { try { require('child_process').execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* gone */ } }
    this.child = null;
    this.state = 'stopped';
    this.key = '';
  }

  /** One short generation to measure speed (tokens/s from the server's own timings). */
  async bench(): Promise<{ tokensPerSec: number; promptPerSec: number } | null> {
    if (!this.owned) return null;
    try {
      const r = await fetch(this.url + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', ...this.authHeader() }, body: JSON.stringify({ model: this.alias, messages: [{ role: 'user', content: 'Count from 1 to 20.' }], max_tokens: 48, temperature: 0 }), signal: AbortSignal.timeout(120000) });
      const j: any = await r.json();
      return { tokensPerSec: Math.round((j.timings?.predicted_per_second ?? 0) * 10) / 10, promptPerSec: Math.round(j.timings?.prompt_per_second ?? 0) };
    } catch { return null; }
  }
}
