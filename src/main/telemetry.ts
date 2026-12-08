import * as os from 'os';
import * as fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import type { Telemetry } from '../shared/types';
import { createLogger } from './logger';
import { readRam, RAM_SOURCE, RAM_DEFINITION } from './memdiag';

const log = createLogger('telemetry');

export interface CpuSnapshot { idle: number; total: number }

export function cpuSnapshot(): CpuSnapshot {
  let idle = 0, total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

/** CPU load % between two snapshots. */
export function computeCpuLoad(prev: CpuSnapshot, cur: CpuSnapshot): number {
  const dt = cur.total - prev.total;
  const di = cur.idle - prev.idle;
  if (dt <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((1 - di / dt) * 1000) / 10));
}

/** Parse one line of `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`. */
export function parseNvidiaSmiLine(line: string) {
  const parts = line.split(',').map((s) => s.trim());
  if (parts.length < 5) return null;
  const num = (s: string) => { const n = parseFloat(s); return Number.isFinite(n) ? n : null; };
  return { name: parts[0], load: num(parts[1]), vramUsedMB: num(parts[2]), vramTotalMB: num(parts[3]), temp: num(parts[4]) };
}

// Persistent PowerShell sampler: network byte totals every interval, ACPI thermal zone every 5th sample.
const SAMPLER = (intervalMs: number) => `
$ErrorActionPreference='SilentlyContinue'
$i=0
while ($true) {
  if (-not (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue)) { exit }
  $rx=0; $tx=0
  foreach ($n in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($n.OperationalStatus -eq 'Up' -and $n.NetworkInterfaceType -ne 'Loopback') {
      $s=$n.GetIPStatistics(); $rx+=$s.BytesReceived; $tx+=$s.BytesSent
    }
  }
  $temp=$null
  if ($i % 5 -eq 0) {
    try {
      $c=(Get-Counter '\\Thermal Zone Information(*)\\High Precision Temperature' -ErrorAction Stop).CounterSamples | Measure-Object -Property CookedValue -Maximum
      if ($c.Maximum -gt 0) { $temp=[math]::Round(($c.Maximum/10)-273.15,1) }
    } catch {}
  }
  [Console]::Out.WriteLine((@{rx=$rx;tx=$tx;temp=$temp} | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  $i++
  Start-Sleep -Milliseconds ${intervalMs}
}`;

export class TelemetryService extends EventEmitter {
  private prevCpu = cpuSnapshot();
  private prevNet: { rx: number; tx: number; t: number } | null = null;
  private net = { rxKBps: 0, txKBps: 0 };
  private cpuTemp: number | null = null;
  private gpu: Telemetry['gpu'] = null;
  private disks: Telemetry['disks'] = [];
  private timer: NodeJS.Timeout | null = null;
  private diskTimer: NodeJS.Timeout | null = null;
  private children: ChildProcess[] = [];
  private intervalMs = 2000;
  latest: Telemetry | null = null;

  /** Default 2 s: smooth sparklines without waking the CPU/GPU every second. */
  start(intervalMs = 2000) {
    if (this.timer) return;
    this.intervalMs = Math.max(500, intervalMs);
    this.refreshDisks();
    this.diskTimer = setInterval(() => this.refreshDisks(), 30000);
    this.startSampler();
    this.startNvidia();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.tick();
  }

  /** Change the sampling period (thermal mode switch) — restarts the helper processes. */
  setInterval(intervalMs: number) {
    if (!this.timer || Math.max(500, intervalMs) === this.intervalMs) return;
    this.stop();
    this.start(intervalMs);
  }

  get interval() { return this.intervalMs; }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.diskTimer) clearInterval(this.diskTimer);
    this.timer = this.diskTimer = null;
    for (const c of this.children) { try { c.kill(); } catch { /* ignore */ } }
    this.children = [];
  }

  /** One-shot snapshot (used by tools without starting the service). */
  async snapshot(): Promise<Telemetry> {
    if (this.latest && Date.now() - this.latest.ts < 3000) return this.latest;
    const a = cpuSnapshot();
    await new Promise((r) => setTimeout(r, 400));
    this.prevCpu = a;
    this.refreshDisks();
    if (!this.gpu) await this.queryNvidiaOnce();
    return this.build();
  }

  private tick() {
    this.latest = this.build();
    this.emit('telemetry', this.latest);
  }

  private build(): Telemetry {
    const cur = cpuSnapshot();
    const load = computeCpuLoad(this.prevCpu, cur);
    this.prevCpu = cur;
    const { totalBytes: total, availBytes: free } = readRam();
    const cpus = os.cpus();
    return {
      ts: Date.now(),
      cpu: { load, temp: this.cpuTemp, cores: cpus.length, model: cpus[0]?.model?.trim() ?? 'CPU' },
      ram: { usedGB: round((total - free) / 1073741824, 1), totalGB: round(total / 1073741824, 1), percent: round(((total - free) / total) * 100, 1) },
      ramMeta: { source: RAM_SOURCE, definition: RAM_DEFINITION, intervalMs: this.intervalMs },
      gpu: this.gpu,
      disks: this.disks,
      net: { ...this.net },
    };
  }

  private refreshDisks() {
    const out: Telemetry['disks'] = [];
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = `${letter}:\\`;
      try {
        if (!fs.existsSync(root)) continue;
        const s = fs.statfsSync(root);
        const totalGB = (s.blocks * s.bsize) / 1073741824;
        if (totalGB < 0.5) continue;
        out.push({ mount: `${letter}:`, freeGB: round((s.bavail * s.bsize) / 1073741824, 1), totalGB: round(totalGB, 1) });
      } catch { /* not ready */ }
    }
    this.disks = out;
  }

  private startSampler() {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'], { windowsHide: true });
      child.stdin.write(SAMPLER(this.intervalMs) + '\n');
      child.stdin.end();
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (!line.startsWith('{')) continue;
          try {
            const j = JSON.parse(line);
            const now = Date.now();
            if (this.prevNet && now > this.prevNet.t) {
              const dt = (now - this.prevNet.t) / 1000;
              this.net = { rxKBps: round(Math.max(0, j.rx - this.prevNet.rx) / 1024 / dt, 1), txKBps: round(Math.max(0, j.tx - this.prevNet.tx) / 1024 / dt, 1) };
            }
            this.prevNet = { rx: j.rx, tx: j.tx, t: now };
            if (typeof j.temp === 'number' && j.temp > 0 && j.temp < 130) this.cpuTemp = j.temp;
          } catch { /* ignore */ }
        }
      });
      child.on('error', (e) => log.warn('sampler error', e.message));
      this.children.push(child);
    } catch (e) { log.warn('sampler failed', e); }
  }

  private startNvidia() {
    try {
      const child = spawn('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits', '-lms', String(this.intervalMs)], { windowsHide: true });
      let buf = '';
      child.stdout.on('data', (d) => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
          const g = parseNvidiaSmiLine(line);
          if (g) this.gpu = g;
        }
      });
      child.on('error', () => { /* no NVIDIA GPU */ });
      this.children.push(child);
    } catch { /* ignore */ }
  }

  private queryNvidiaOnce(): Promise<void> {
    return new Promise((resolve) => {
      try {
        const c = spawn('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'], { windowsHide: true });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.on('error', () => resolve());
        c.on('close', () => { const g = parseNvidiaSmiLine(out.split('\n')[0] ?? ''); if (g) this.gpu = g; resolve(); });
      } catch { resolve(); }
    });
  }
}

function round(n: number, d: number) { const f = 10 ** d; return Math.round(n * f) / f; }

export const telemetry = new TelemetryService();
