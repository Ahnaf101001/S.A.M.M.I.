/**
 * Memory diagnostics for the RAM watchdog and the "what's eating my RAM?" tool.
 * Every number comes from Windows (Get-Process / Win32_OperatingSystem) or Ollama's /api/ps — nothing is estimated.
 * Kept free of Electron imports so the pure parts are unit-tested.
 */
import * as os from 'os';
import { runPSJson } from './ps';

/** One authoritative RAM counter for the dashboard, the watchdog and the memory report. */
export const RAM_SOURCE = 'Windows GlobalMemoryStatusEx (Node os.totalmem / os.freemem)';
export const RAM_DEFINITION = 'used = total physical memory minus available memory (free + standby). Task Manager "In use" can differ by a few hundred MB: it also counts hardware-reserved and compressed memory and samples at a different moment.';

/** Read the authoritative counter now. */
export function readRam(): { totalBytes: number; availBytes: number } { return { totalBytes: os.totalmem(), availBytes: os.freemem() }; }

export type MemCategory = 'sammi' | 'ai' | 'browser' | 'system' | 'dev' | 'app';
export type RamLevel = 'normal' | 'elevated' | 'high' | 'critical' | 'severe';

export interface ProcRow { name: string; pid: number; wsMB: number; privMB: number }
export interface ProcGroup { key: string; label: string; category: MemCategory; count: number; wsMB: number; privMB: number; pids: number[] }
export interface LoadedModel { name: string; sizeMB: number; vramMB: number }
export interface Growth { label: string; fromMB: number; toMB: number; minutes: number }
export interface MemReport {
  ts: number;
  ram: { totalGB: number; usedGB: number; availGB: number; percent: number; level: RamLevel };
  commit: { usedGB: number; limitGB: number } | null;
  groups: ProcGroup[];
  models: LoadedModel[];
  imageEngineRunning: boolean;
  growth: Growth[];
  stats: { peakPercent: number; peakAt: number; avg1hPercent: number | null; samples: number };
  /** When and how the RAM figures were measured. */
  measure?: { sampledAt: number; source: string; definition: string };
  advice: string[];
  /** One readable paragraph (activity log / chat). */
  text: string;
}

// ------------------------------------------------------------------ classification (pure)

const FRIENDLY: Record<string, string> = {
  chrome: 'Google Chrome', msedge: 'Microsoft Edge', firefox: 'Firefox', brave: 'Brave', opera: 'Opera', vivaldi: 'Vivaldi',
  msedgewebview2: 'Edge WebView2 (embedded in other apps)', code: 'VS Code', 'memory compression': 'Windows memory compression',
  memcompression: 'Windows memory compression', explorer: 'File Explorer', msmpeng: 'Microsoft Defender', claude: 'Claude desktop',
  ollama: 'Ollama (local AI)', ollama_llama_server: 'Ollama (local AI)', 'llama-server': 'llama.cpp server', node: 'Node.js',
  python: 'Python', pythonw: 'Python', discord: 'Discord', spotify: 'Spotify', teams: 'Microsoft Teams', 'ms-teams': 'Microsoft Teams',
  searchhost: 'Windows Search', dwm: 'Desktop Window Manager', svchost: 'Windows services (svchost)', system: 'Windows kernel (System)',
  steam: 'Steam', steamwebhelper: 'Steam', whatsapp: 'WhatsApp', telegram: 'Telegram', idea64: 'IntelliJ IDEA', devenv: 'Visual Studio', java: 'Java',
};
const BROWSERS = new Set(['chrome', 'msedge', 'firefox', 'brave', 'opera', 'vivaldi']);
const AI = new Set(['ollama', 'ollama_llama_server', 'llama-server', 'lmstudio', 'lm studio', 'koboldcpp']);
const DEV = new Set(['code', 'node', 'python', 'pythonw', 'java', 'idea64', 'devenv', 'pycharm64', 'androidstudio64', 'studio64', 'gradle', 'git', 'powershell', 'pwsh', 'windowsterminal']);
const SYSTEM = new Set(['memory compression', 'memcompression', 'system', 'registry', 'svchost', 'dwm', 'csrss', 'lsass', 'wininit', 'winlogon', 'services', 'smss',
  'explorer', 'searchhost', 'searchindexer', 'msmpeng', 'nissrv', 'runtimebroker', 'sihost', 'ctfmon', 'fontdrvhost', 'audiodg', 'spoolsv', 'startmenuexperiencehost',
  'shellexperiencehost', 'textinputhost', 'wmiprvse', 'securityhealthservice', 'lockapp', 'widgets', 'phoneexperiencehost', 'taskhostw', 'conhost', 'dllhost', 'mpdefendercoreservice']);

export function classifyProcess(name: string): MemCategory {
  const n = name.toLowerCase();
  if (AI.has(n) || n.startsWith('ollama')) return 'ai';
  if (BROWSERS.has(n)) return 'browser';
  if (SYSTEM.has(n)) return 'system';
  if (DEV.has(n)) return 'dev';
  return 'app';
}

/** Group per-process rows by program. S.A.M.M.I.'s own processes and the image engine are recognised by PID, not by name. */
export function groupProcesses(rows: ProcRow[], own: { sammi?: number[]; imageEngine?: number[] } = {}): ProcGroup[] {
  const sammi = new Set(own.sammi ?? []), img = new Set(own.imageEngine ?? []);
  const map = new Map<string, ProcGroup>();
  for (const r of rows) {
    if (!r || !r.name || r.name === 'Idle') continue;
    let key = r.name.toLowerCase(), label = FRIENDLY[key] ?? r.name, category = classifyProcess(r.name);
    if (sammi.has(r.pid)) { key = '#sammi'; label = 'S.A.M.M.I.'; category = 'sammi'; }
    else if (img.has(r.pid)) { key = '#image-engine'; label = 'Image engine (ComfyUI/Forge)'; category = 'ai'; }
    if (key.startsWith('ollama')) key = 'ollama';
    const g = map.get(key) ?? { key, label, category, count: 0, wsMB: 0, privMB: 0, pids: [] };
    g.count++; g.wsMB += r.wsMB || 0; g.privMB += r.privMB || 0; g.pids.push(r.pid);
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => b.wsMB - a.wsMB);
}

export function ramLevel(percent: number): RamLevel {
  return percent >= 95 ? 'severe' : percent >= 90 ? 'critical' : percent >= 80 ? 'high' : percent >= 70 ? 'elevated' : 'normal';
}

// ------------------------------------------------------------------ leak / growth detection (pure)

export type History = Map<string, { label: string; samples: { ts: number; mb: number }[] }>;

export function recordHistory(h: History, groups: ProcGroup[], ts: number, keep = 24) {
  for (const g of groups.slice(0, 25)) {
    const e = h.get(g.key) ?? { label: g.label, samples: [] };
    e.samples.push({ ts, mb: g.privMB || g.wsMB });
    if (e.samples.length > keep) e.samples.splice(0, e.samples.length - keep);
    h.set(g.key, e);
  }
}

/**
 * A program is reported as "steadily growing" when, across ≥3 samples spanning ≥10 minutes (within the last 2 h), its private memory
 * never dropped by more than 5 % and grew by ≥300 MB and ≥25 %. That is a hint, not proof of a leak — busy apps grow too.
 */
export function findGrowth(h: History, now: number): Growth[] {
  const out: Growth[] = [];
  for (const { label, samples } of h.values()) {
    const s = samples.filter((x) => now - x.ts <= 2 * 3600_000);
    if (s.length < 3) continue;
    const first = s[0], last = s[s.length - 1];
    if (last.ts - first.ts < 10 * 60_000) continue;
    let steady = true;
    for (let i = 1; i < s.length; i++) if (s[i].mb < s[i - 1].mb * 0.95) { steady = false; break; }
    if (steady && last.mb - first.mb >= 300 && last.mb >= first.mb * 1.25) out.push({ label, fromMB: first.mb, toMB: last.mb, minutes: Math.round((last.ts - first.ts) / 60_000) });
  }
  return out.sort((a, b) => (b.toMB - b.fromMB) - (a.toMB - a.fromMB));
}

// ------------------------------------------------------------------ RAM statistics (fed every telemetry tick)

export class RamStats {
  private minutes: { m: number; sum: number; n: number }[] = [];
  peakPercent = 0; peakAt = 0; samples = 0;
  record(percent: number, ts = Date.now()) {
    this.samples++;
    if (percent > this.peakPercent) { this.peakPercent = percent; this.peakAt = ts; }
    const m = Math.floor(ts / 60_000);
    const last = this.minutes[this.minutes.length - 1];
    if (last && last.m === m) { last.sum += percent; last.n++; } else this.minutes.push({ m, sum: percent, n: 1 });
    if (this.minutes.length > 1440) this.minutes.splice(0, this.minutes.length - 1440); // 24 h at one-minute resolution
  }
  avg(minutes: number, ts = Date.now()): number | null {
    const from = Math.floor(ts / 60_000) - minutes;
    const b = this.minutes.filter((x) => x.m > from);
    const n = b.reduce((a, x) => a + x.n, 0);
    return n ? Math.round((b.reduce((a, x) => a + x.sum, 0) / n) * 10) / 10 : null;
  }
  /** Per-minute averages for a chart (oldest first). */
  series(minutes = 60, ts = Date.now()) {
    const from = Math.floor(ts / 60_000) - minutes;
    return this.minutes.filter((x) => x.m > from).map((x) => ({ t: x.m * 60_000, percent: Math.round((x.sum / x.n) * 10) / 10 }));
  }
}

// ------------------------------------------------------------------ report text (pure)

const gb = (mb: number) => (mb / 1024).toFixed(mb >= 10240 ? 0 : 1);

export function buildAdvice(r: Pick<MemReport, 'groups' | 'models' | 'imageEngineRunning' | 'growth' | 'ram'>): string[] {
  const a: string[] = [];
  const models = r.models.reduce((s, m) => s + m.sizeMB, 0);
  if (r.models.length) a.push(`My local model${r.models.length > 1 ? 's' : ''} (${r.models.map((m) => m.name).join(', ')}) hold ${gb(models)} GB${r.models.some((m) => m.vramMB) ? ` (${gb(r.models.reduce((s, m) => s + m.vramMB, 0))} GB of it on the GPU)` : ''}. I can unload ${r.models.length > 1 ? 'them' : 'it'} now. The next local answer then takes a few seconds longer to start.`);
  if (r.imageEngineRunning) a.push('The image engine is running. Unloading its checkpoint frees GPU memory; it reloads on the next picture.');
  const sammi = r.groups.find((g) => g.category === 'sammi');
  if (sammi && sammi.wsMB > 1200) a.push(`S.A.M.M.I.'s own window processes use ${gb(sammi.wsMB)} GB. Switching to the Cool profile lowers the HUD's frame rate and memory.`);
  for (const b of r.groups.filter((g) => g.category === 'browser' && g.wsMB >= 1024)) a.push(`${b.label} uses ${gb(b.wsMB)} GB across ${b.count} processes. Closing tabs you don't need frees the most memory. I won't close it for you.`);
  const comp = r.groups.find((g) => g.key === 'memory compression' || g.key === 'memcompression');
  if (comp && comp.wsMB >= 1024) a.push(`Windows is compressing ${gb(comp.wsMB)} GB of memory. That's Windows coping with full RAM, not a fault in itself.`);
  for (const g of r.growth.slice(0, 3)) a.push(`${g.label} grew steadily from ${gb(g.fromMB)} to ${gb(g.toMB)} GB over ${g.minutes} min. That can be a leak or just a heavy workload; restarting it would tell.`);
  if (!a.length && r.ram.level !== 'normal') a.push('No single program stands out. The memory is spread across many apps.');
  return a;
}

export function reportText(r: Omit<MemReport, 'text'>, topN = 6): string {
  const top = r.groups.slice(0, topN).map((g) => `${g.label} ${gb(g.wsMB)} GB${g.count > 1 ? ` (${g.count} processes)` : ''}`).join(', ');
  const head = `RAM ${r.ram.percent}% — ${r.ram.usedGB} of ${r.ram.totalGB} GB used, ${r.ram.availGB} GB free (${r.ram.level}).`;
  const commit = r.commit ? ` Committed memory ${r.commit.usedGB}/${r.commit.limitGB} GB.` : '';
  const stats = r.stats.samples ? ` Peak this session ${r.stats.peakPercent}%${r.stats.avg1hPercent != null ? `, average over the last hour ${r.stats.avg1hPercent}%` : ''}.` : '';
  return `${head}${commit} Largest consumers: ${top}.${stats}${r.advice.length ? ' ' + r.advice.join(' ') : ''}`;
}

/** Short body for a Windows toast (≈3 lines). */
export function toastText(r: MemReport, addressAs = 'Boss'): string {
  const top = r.groups.slice(0, 3).map((g) => `${g.label.replace(/ \(.*\)$/, '')} ${gb(g.wsMB)} GB`).join(' · ');
  return `${addressAs}, RAM is at ${r.ram.percent}% (${r.ram.usedGB}/${r.ram.totalGB} GB, ${r.ram.availGB} GB free). Biggest: ${top}. Click for the full report.`;
}

// ------------------------------------------------------------------ collection (Windows)

type OwnPids = () => { sammi: number[]; imageEngine: number[] };
type Models = () => Promise<LoadedModel[]>;
let ownPids: OwnPids = () => ({ sammi: [process.pid], imageEngine: [] });
let loadedModels: Models = async () => [];
export function configureMemDiag(o: { ownPids?: OwnPids; loadedModels?: Models }) {
  if (o.ownPids) ownPids = o.ownPids;
  if (o.loadedModels) loadedModels = o.loadedModels;
}

export const ramStats = new RamStats();
const history: History = new Map();
let lastReport: MemReport | null = null;
export const latestReport = () => lastReport;

const SCRIPT = `$o=Get-CimInstance Win32_OperatingSystem;
$p=@(Get-Process | ForEach-Object { [pscustomobject]@{ n=$_.ProcessName; p=$_.Id; w=[math]::Round($_.WorkingSet64/1MB); m=[math]::Round($_.PrivateMemorySize64/1MB) } });
[pscustomobject]@{ total=[double]$o.TotalVisibleMemorySize; free=[double]$o.FreePhysicalMemory; vtotal=[double]$o.TotalVirtualMemorySize; vfree=[double]$o.FreeVirtualMemory; procs=$p } | ConvertTo-Json -Compress -Depth 3`;

export async function diagnoseMemory(): Promise<MemReport> {
  const [raw, models] = await Promise.all([runPSJson<any>(SCRIPT, 20000), loadedModels().catch(() => [] as LoadedModel[])]);
  const ts = Date.now();
  const own = ownPids();
  const rows: ProcRow[] = (Array.isArray(raw.procs) ? raw.procs : [raw.procs]).filter(Boolean).map((x: any) => ({ name: String(x.n), pid: Number(x.p), wsMB: Number(x.w) || 0, privMB: Number(x.m) || 0 }));
  const groups = groupProcesses(rows, own);
  recordHistory(history, groups, ts);
  // Same counter as the dashboard (telemetry.ts), read right after the process list: WMI FreePhysicalMemory is not used for RAM.
  const now = readRam();
  const totalKB = now.totalBytes / 1024, freeKB = now.availBytes / 1024;
  const r1 = (n: number) => Math.round(n * 10) / 10;
  const percent = r1(((totalKB - freeKB) / totalKB) * 100);
  const ram = { totalGB: r1(totalKB / 1048576), usedGB: r1((totalKB - freeKB) / 1048576), availGB: r1(freeKB / 1048576), percent, level: ramLevel(percent) };
  const commit = raw.vtotal ? { usedGB: r1((Number(raw.vtotal) - Number(raw.vfree)) / 1048576), limitGB: r1(Number(raw.vtotal) / 1048576) } : null;
  const growth = findGrowth(history, ts);
  const base = { ts, measure: { sampledAt: Date.now(), source: RAM_SOURCE, definition: RAM_DEFINITION }, ram, commit, groups, models, imageEngineRunning: own.imageEngine.length > 0, growth,
    stats: { peakPercent: ramStats.peakPercent, peakAt: ramStats.peakAt, avg1hPercent: ramStats.avg(60, ts), samples: ramStats.samples } };
  const advice = buildAdvice(base);
  const rep: MemReport = { ...base, advice, text: '' };
  rep.text = reportText(rep);
  lastReport = rep;
  return rep;
}
