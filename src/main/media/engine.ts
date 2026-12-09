// Local image engine manager: finds ComfyUI / Stable Diffusion WebUI Forge / AUTOMATIC1111 installs on C:\ and H:\
// (or wherever Setup-ImageEngine.ps1 put them), calibrates launch flags to the GPU, starts the engine on demand,
// unloads it from VRAM when idle, and stops it when S.A.M.M.I. exits.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, ChildProcess, execFile } from 'child_process';
import { paths, ensureDir } from '../paths';
import { runPS } from '../ps';

export type EngineKind = 'comfyui' | 'forge' | 'a1111';
export type Profile = 'high' | 'normal' | 'lowvram' | 'novram' | 'cpu';

export interface Hardware { gpu: string; vendor: 'nvidia' | 'amd' | 'intel' | 'none'; vramMB: number; ramGB: number }

export interface Calibration {
  profile: Profile; model: 'sd15' | 'sdxl'; checkpoint: string; flags: string[];
  width: number; height: number; steps: number; cfg: number; sampler: string; scheduler: string;
  idleUnloadMin: number; stopAfterIdleMin: number;
}

export interface EngineInstall {
  kind: EngineKind; root: string; python: string; main: string; args: string[]; url: string; cwd: string;
  /** settings from sammi-engine.json (Setup-ImageEngine.ps1) */
  manifest?: Partial<Calibration> & { checkpoint?: string; gpu?: string };
}

const BASE_FLAGS = ['--listen', '127.0.0.1', '--port', '8188', '--disable-auto-launch', '--preview-method', 'none'];

/** GPU/RAM → safe launch flags and generation size. Mirrors Setup-ImageEngine.ps1 (kept in sync by a unit test). */
export function calibrate(hw: Hardware, want: 'auto' | 'sd15' | 'sdxl' = 'auto'): Calibration {
  const gb = hw.vramMB / 1024;
  const profile: Profile = hw.vendor === 'none' ? 'cpu' : gb >= 10 ? 'high' : gb >= 7.5 ? 'normal' : gb >= 3.5 ? 'lowvram' : 'novram';
  const model = want !== 'auto' ? want : profile === 'high' || profile === 'normal' ? 'sdxl' : 'sd15';
  const extra: Record<Profile, string[]> = {
    high: ['--fp16-vae'], normal: ['--fp16-vae'], lowvram: ['--lowvram', '--fp16-vae', '--disable-smart-memory'],
    novram: ['--novram', '--fp16-vae', '--disable-smart-memory'], cpu: ['--cpu'],
  };
  const flags = [...BASE_FLAGS, ...extra[profile], ...(hw.vendor === 'amd' ? ['--use-split-cross-attention'] : [])];
  const idle: Record<Profile, number> = { high: 15, normal: 10, lowvram: 3, novram: 2, cpu: 5 };
  if (model === 'sdxl') return { profile, model, checkpoint: 'DreamShaperXL_Turbo_v2_1.safetensors', flags, width: 1024, height: 1024, steps: 6, cfg: 2, sampler: 'dpmpp_sde', scheduler: 'karras', idleUnloadMin: idle[profile], stopAfterIdleMin: 20 };
  const big = profile === 'high' || profile === 'normal';
  return { profile, model, checkpoint: 'DreamShaper_8_pruned.safetensors', flags, width: big ? 768 : 512, height: big ? 768 : 512, steps: profile === 'cpu' ? 12 : big ? 24 : 20, cfg: 6, sampler: 'dpmpp_2m', scheduler: 'karras', idleUnloadMin: idle[profile], stopAfterIdleMin: 20 };
}

/** Forge launch flags per profile. Mirrors Setup-ImageEngine.ps1 -Engine forge (kept in sync by a unit test). */
export function forgeFlags(profile: Profile): string[] {
  const extra: Record<Profile, string[]> = { high: [], normal: [], lowvram: ['--always-offload-from-vram'], novram: ['--always-no-vram'], cpu: ['--always-cpu', '--skip-torch-cuda-test'] };
  return ['--api', '--port', '7860', '--skip-version-check', ...extra[profile]];
}

let hwCache: Hardware | null = null;
/** nvidia-smi first; otherwise the 64-bit VRAM size from the display-adapter registry keys. */
export async function detectHardware(): Promise<Hardware> {
  if (hwCache) return hwCache;
  const ramGB = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10;
  const smi = await new Promise<string>((res) => execFile('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 6000 }, (e, out) => res(e ? '' : String(out))));
  const line = smi.split(/\r?\n/).find((l) => l.includes(','));
  if (line) { const [n, m] = line.split(','); return (hwCache = { gpu: n.trim(), vendor: 'nvidia', vramMB: Number(m) || 0, ramGB }); }
  const r = await runPS(`$b=$null; Get-ChildItem 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object { $q = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue; if ($q -and $q.'HardwareInformation.qwMemorySize') { $mb=[int]([int64]$q.'HardwareInformation.qwMemorySize'/1MB); if (-not $b -or $mb -gt $b.mb) { $b=@{name="$($q.DriverDesc)";mb=$mb} } } }; if ($b) { $b.name + '|' + $b.mb }`, 10000);
  const [name, mb] = r.stdout.trim().split('|');
  const vendor = /nvidia|geforce|rtx|gtx|quadro/i.test(name ?? '') ? 'nvidia' : /amd|radeon/i.test(name ?? '') ? 'amd' : /\barc\b/i.test(name ?? '') ? 'intel' : 'none';
  return (hwCache = { gpu: name || 'none', vendor, vramMB: Number(mb) || 0, ramGB });
}

// ------------------------------------------------------------------ discovery
const exists = (p: string) => { try { return fs.existsSync(p); } catch { return false; } };

/** Recognise an engine install in folder `d` (portable ComfyUI, git ComfyUI, Forge portable, A1111/Forge git). */
export function inspectFolder(d: string, has: (p: string) => boolean = exists): EngineInstall | null {
  const j = (...p: string[]) => path.join(d, ...p);
  const comfyMain = has(j('ComfyUI', 'main.py')) ? j('ComfyUI', 'main.py') : has(j('main.py')) && has(j('comfy')) ? j('main.py') : null;
  if (comfyMain) {
    const py = [j('python_embeded', 'python.exe'), j('python_embedded', 'python.exe'), j('venv', 'Scripts', 'python.exe'), j('.venv', 'Scripts', 'python.exe'), path.join(path.dirname(comfyMain), 'venv', 'Scripts', 'python.exe')].find(has);
    if (py) return { kind: 'comfyui', root: d, python: py, main: comfyMain, args: BASE_FLAGS.slice(), url: 'http://127.0.0.1:8188', cwd: d };
  }
  for (const sub of ['webui', '.']) {
    const launchPy = j(sub, 'launch.py');
    if (!has(launchPy)) continue;
    const forge = has(j(sub, 'modules_forge')) || /forge/i.test(d);
    const py = [j('system', 'python', 'python.exe'), j(sub, 'venv', 'Scripts', 'python.exe'), j('venv', 'Scripts', 'python.exe')].find(has);
    if (py) return { kind: forge ? 'forge' : 'a1111', root: d, python: py, main: launchPy, args: ['--api', '--port', '7860', '--skip-version-check', ...(forge ? ['--always-offload-from-vram'] : ['--medvram'])], url: 'http://127.0.0.1:7860', cwd: path.dirname(launchPy) };
  }
  return null;
}

function readManifest(dir: string): EngineInstall | null {
  const f = path.join(dir, 'sammi-engine.json');
  if (!exists(f)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    if (!m?.main || !exists(m.main) || !exists(m.python)) return null;
    const kind: EngineKind = ['comfyui', 'forge', 'a1111'].includes(m.kind) ? m.kind : 'comfyui';
    // WebUIs (Forge / A1111) must run from the folder that holds launch.py; ComfyUI portable from its root
    const cwd = typeof m.cwd === 'string' && exists(m.cwd) ? m.cwd : kind === 'comfyui' ? m.root : path.dirname(m.main);
    return { kind, root: m.root, python: m.python, main: m.main, args: Array.isArray(m.args) ? m.args : BASE_FLAGS.slice(), url: m.url ?? (kind === 'comfyui' ? 'http://127.0.0.1:8188' : 'http://127.0.0.1:7860'), cwd, manifest: m };
  } catch { return null; }
}

/** Where to look: the configured folder, the default Engines folder, then C:\ and H:\ (one level) and the user's folders. */
export function candidateDirs(extra: string[] = []): string[] {
  const home = os.homedir();
  const roots = [...extra.filter(Boolean), paths.engines, path.dirname(paths.engines), 'C:\\', 'H:\\', 'C:\\AI', 'H:\\AI', home, path.join(home, 'Desktop'), path.join(home, 'Documents'), path.join(home, 'Downloads')];
  const out = new Set<string>();
  for (const r of roots) {
    if (!exists(r)) continue;
    out.add(r);
    let kids: fs.Dirent[] = [];
    try { kids = fs.readdirSync(r, { withFileTypes: true }); } catch { continue; }
    for (const k of kids) if (k.isDirectory() && /comfy|forge|webui|stable.?diffusion|sd.?web|imagegen|automatic1111/i.test(k.name)) {
      const d = path.join(r, k.name);
      out.add(d);
      try { for (const g of fs.readdirSync(d, { withFileTypes: true })) if (g.isDirectory() && /comfy|forge|webui|stable/i.test(g.name)) out.add(path.join(d, g.name)); } catch { /* ignore */ }
    }
  }
  return [...out];
}

/** Re-order installs for the user's choice (Settings → Local image engine): ComfyUI first, or Forge / A1111 first. */
export function preferKind(list: EngineInstall[], pref: 'auto' | 'comfyui' | 'a1111' | string): EngineInstall[] {
  if (pref !== 'comfyui' && pref !== 'a1111') return list;
  const want = (e: EngineInstall) => (pref === 'comfyui' ? e.kind === 'comfyui' : e.kind !== 'comfyui');
  return [...list.filter(want), ...list.filter((e) => !want(e))];
}

/** Environment for the engine process. Forge's one-click package ships its own git + Python (environment.bat adds them to PATH). */
export function engineEnv(e: EngineInstall, base: NodeJS.ProcessEnv = process.env, has: (p: string) => boolean = exists): NodeJS.ProcessEnv {
  // PYTHONNOUSERSITE: packages in the user's own site-packages (%APPDATA%\Python\PythonXY) must not shadow the engine's
  // bundled ones. A CPU-only torch there made Forge's CUDA check fail on this PC (ComfyUI is started with -s already).
  const env: NodeJS.ProcessEnv = { ...base, PYTHONUNBUFFERED: '1', PYTHONNOUSERSITE: '1', COMMANDLINE_ARGS: e.kind === 'comfyui' ? base.COMMANDLINE_ARGS : e.args.join(' ') };
  if (e.kind !== 'comfyui') {
    const extra = [path.join(e.root, 'system', 'git', 'bin'), path.join(e.root, 'system', 'python'), path.join(e.root, 'system', 'python', 'Scripts')].filter(has);
    if (extra.length) {
      const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
      env[key] = [...extra, env[key] ?? ''].join(path.delimiter);
    }
  }
  return env;
}

export function findEngines(extra: string[] = []): EngineInstall[] {
  const found: EngineInstall[] = [];
  const seen = new Set<string>();
  for (const d of candidateDirs(extra)) {
    const e = readManifest(d) ?? inspectFolder(d);
    if (e && !seen.has(e.main.toLowerCase())) { seen.add(e.main.toLowerCase()); found.push(e); }
  }
  // Prefer an install with a S.A.M.M.I. manifest (calibrated), then ComfyUI, then Forge, then A1111.
  const rank = (e: EngineInstall) => (e.manifest ? 0 : 1) * 10 + ({ comfyui: 0, forge: 1, a1111: 2 } as const)[e.kind];
  return found.sort((a, b) => rank(a) - rank(b));
}

// ------------------------------------------------------------------ process manager
const health = async (e: { kind: EngineKind; url: string }) => {
  try { const r = await fetch(e.url.replace(/\/+$/, '') + (e.kind === 'comfyui' ? '/system_stats' : '/sdapi/v1/options'), { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
};

export class ImageEngineManager {
  private child: ChildProcess | null = null;
  private starting: Promise<boolean> | null = null;
  /** Kind of the engine process S.A.M.M.I. started (only one engine runs at a time on a small GPU). */
  childKind: EngineKind | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private stopTimer: NodeJS.Timeout | null = null;
  private cached: { at: number; list: EngineInstall[] } | null = null;
  active: EngineInstall | null = null;
  log: (m: string) => void = () => {};
  extraDirs: () => string[] = () => [];
  /** 'auto' | 'comfyui' | 'a1111' (Forge counts as a WebUI) — Settings → Local image engine */
  prefer: () => string = () => 'auto';
  /** extra launch flags (manual Low-VRAM profile), applied when S.A.M.M.I. starts the engine */
  extraArgs: (e: EngineInstall) => string[] = () => [];

  installs(force = false): EngineInstall[] {
    if (!force && this.cached && Date.now() - this.cached.at < 60_000) return this.cached.list;
    const list = findEngines(this.extraDirs());
    this.cached = { at: Date.now(), list };
    return list;
  }

  /** Best install (or null). */
  best(): EngineInstall | null { return preferKind(this.installs(), this.prefer())[0] ?? null; }
  get startedByUs() { return !!this.child; }
  /** PID of the engine process S.A.M.M.I. started (for the RAM report), if any. */
  get pid(): number | undefined { return this.child?.pid; }

  /** Start the best install if it isn't already serving. Resolves true when the API answers. */
  async ensureRunning(note: (t: string) => void = () => {}, timeoutMs = 240_000, signal?: AbortSignal): Promise<boolean> {
    const e = this.best();
    if (!e) return false;
    if (await health(e)) { this.active = e; return true; }
    if (this.starting) return this.starting;
    // v4.7: the user switched ComfyUI ↔ Forge while our other engine runs — stop it first (both don't fit on 4 GB).
    if (this.child && this.childKind && this.childKind !== e.kind) {
      const old = this.child;
      this.log(`image engine: stopping ${this.childKind} before starting ${e.kind} (one engine at a time)`);
      note(`Stopping ${this.childKind === 'comfyui' ? 'ComfyUI' : 'Forge'} first — only one image engine fits in GPU memory.`);
      const gone = new Promise<void>((r) => old.once('exit', () => r()));
      this.stop();
      await Promise.race([gone, new Promise((r) => setTimeout(r, 20000))]);
    }
    this.starting = (async () => {
      try {
        if (!this.child) {
          const logFile = path.join(ensureDir(paths.logs), 'image-engine.log');
          const out = fs.openSync(logFile, 'a');
          const flags = [...e.args, ...this.extraArgs(e)];
          // Forge/A1111 read their flags from COMMANDLINE_ARGS (launch_utils appends it to sys.argv); passing them on the
          // command line as well would give every flag twice.
          const args = e.kind === 'comfyui' ? ['-s', e.main, ...flags] : [e.main];
          note(`🎨 Warming up the local image engine (${e.kind === 'comfyui' ? 'ComfyUI' : e.kind === 'forge' ? 'Forge' : 'Automatic1111'}) — first start takes a minute…`);
          this.log(`image engine: starting ${e.python} ${args.join(' ')}`);
          const env = engineEnv({ ...e, args: flags });
          const child = spawn(e.python, args, { cwd: e.cwd, windowsHide: true, stdio: ['ignore', out, out], env });
          this.child = child;
          this.childKind = e.kind;
          // Only this process's own exit may clear this.child: a stopped engine can take seconds to exit (ComfyUI frees
          // ~6 GB of pinned memory first), and its late exit event must not mark a newly started engine as crashed.
          child.on('exit', (code) => { this.log(`image engine exited (${code}) · ${e.kind} pid ${child.pid}`); if (this.child === child) { this.child = null; this.childKind = null; } try { fs.closeSync(out); } catch { /* ignore */ } });
        }
        const t0 = Date.now();
        while (Date.now() - t0 < timeoutMs) {
          if (signal?.aborted) return false;
          if (await health(e)) { this.active = e; this.log(`image engine ready in ${Math.round((Date.now() - t0) / 1000)} s`); this.touch(); return true; }
          if (!this.child) return false; // crashed — see logs/image-engine.log
          await new Promise((r) => setTimeout(r, 1500));
        }
        return false;
      } finally { this.starting = null; }
    })();
    return this.starting;
  }

  /** Call after every job: unload from VRAM after the calibrated idle time, stop the process after a longer idle. */
  touch() {
    const e = this.active ?? this.best();
    if (!e) return;
    const idleMin = e.manifest?.idleUnloadMin ?? 5;
    const stopMin = e.manifest?.stopAfterIdleMin ?? 20;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.idleTimer = setTimeout(() => { this.unload().catch(() => {}); }, idleMin * 60_000);
    if (this.child) this.stopTimer = setTimeout(() => { this.log('image engine idle — stopping it to free RAM/VRAM'); this.stop(); }, stopMin * 60_000);
    this.idleTimer.unref?.(); this.stopTimer?.unref?.();
  }

  /** Free GPU memory without stopping the server. */
  async unload() {
    const e = this.active ?? this.best();
    if (!e || !(await health(e))) return;
    const base = e.url.replace(/\/+$/, '');
    if (e.kind === 'comfyui') await fetch(base + '/free', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }), signal: AbortSignal.timeout(5000) });
    else await fetch(base + '/sdapi/v1/unload-checkpoint', { method: 'POST', signal: AbortSignal.timeout(5000) });
    this.log('image engine: models unloaded from VRAM (idle)');
  }

  /** Stop the engine process if S.A.M.M.I. started it. */
  stop() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.stopTimer) clearTimeout(this.stopTimer);
    const pid = this.child?.pid;
    this.child = null;
    this.childKind = null;
    this.active = null; // the next job picks the engine again (the user may have switched ComfyUI ↔ Forge)
    if (pid) { try { require('child_process').execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* already gone */ } }
  }
}

export const imageEngine = new ImageEngineManager();
