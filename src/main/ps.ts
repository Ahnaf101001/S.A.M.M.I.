import { spawn, execFile } from 'child_process';

export interface RunResult { code: number; stdout: string; stderr: string; timedOut: boolean }

/**
 * PowerShell started with -EncodedCommand and redirected pipes serialises its error / progress / warning streams
 * as CLIXML ("#< CLIXML <Objs …>"). Turn that back into the plain message text.
 */
export function cleanPSError(stderr: string): string {
  if (!stderr) return '';
  if (!stderr.includes('#< CLIXML') && !stderr.includes('<Objs')) return stderr.trim();
  const decode = (s: string) => s
    .replace(/_x000D_/g, '').replace(/_x000A_/g, '\n').replace(/_x0009_/g, ' ')
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const errors = [...stderr.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map((m) => decode(m[1])).join('');
  const lines = errors.split('\n').map((l) => l.trim()).filter(Boolean)
    // drop PowerShell's position block ("At line:3 char:5", "+ throw …", "+ CategoryInfo …")
    .filter((l) => !/^(At line:\d+|At [A-Z]:\\|\+ |\+$|~+$|CategoryInfo|FullyQualifiedErrorId)/.test(l));
  return lines.join(' ').replace(/\s+/g, ' ').trim();
}

/** First meaningful line of a PowerShell error (CLIXML-safe). */
export function psError(r: RunResult, fallback = 'PowerShell command failed'): string {
  const msg = cleanPSError(r.stderr);
  return (msg.split('\n')[0] || (r.timedOut ? 'timed out' : '') || fallback).slice(0, 300);
}

/** Run a PowerShell script block (no profile, hidden). Errors come back as plain text on stderr, never CLIXML. */
export function runPS(script: string, timeoutMs = 20000): Promise<RunResult> {
  const prefix = "$ProgressPreference='SilentlyContinue';$WarningPreference='SilentlyContinue';$InformationPreference='SilentlyContinue';$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;\n";
  // A terminating error is written as one plain line and exit code 1 (instead of a serialised ErrorRecord).
  const wrapped = `${prefix}try {\n${script}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
  return runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand', encoded], timeoutMs)
    .then((r) => ({ ...r, stderr: cleanPSError(r.stderr) }));
}

/** Run PowerShell and parse JSON output (script should end with ConvertTo-Json). */
export async function runPSJson<T = any>(script: string, timeoutMs = 20000): Promise<T> {
  const r = await runPS(script, timeoutMs);
  if (r.code !== 0 && !r.stdout.trim()) throw new Error((r.stderr || 'PowerShell failed').trim().slice(0, 800));
  const out = r.stdout.trim();
  if (!out) return [] as unknown as T;
  try { return JSON.parse(out) as T; } catch { throw new Error('Could not parse PowerShell output: ' + out.slice(0, 300)); }
}

// ------------------------------------------------------------------ emergency stop
/** Every PowerShell / shell process the tools start (automation, scripts) — killed by the emergency stop. */
const live = new Set<number>();
let blockedUntil = 0;

/** Kill every running tool process and refuse new ones for `blockMs`. Returns how many were killed. */
export function haltProcesses(blockMs = 5000): number {
  blockedUntil = Date.now() + blockMs;
  const pids = [...live];
  live.clear();
  for (const pid of pids) killTree(pid);
  return pids.length;
}
export function processesBlocked() { return Date.now() < blockedUntil; }
export function liveProcessCount() { return live.size; }

export function runProcess(cmd: string, args: string[], timeoutMs = 20000, cwd?: string): Promise<RunResult> {
  if (processesBlocked()) return Promise.resolve({ code: -1, stdout: '', stderr: 'Stopped by the emergency stop — no new commands for a few seconds.', timedOut: false });
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, cwd });
    if (child.pid) live.add(child.pid);
    child.on('exit', () => { if (child.pid) live.delete(child.pid); });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
    child.stdout.on('data', (d) => { if (stdout.length < 2_000_000) stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (stderr.length < 200_000) stderr += d.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + e.message, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr, timedOut }); });
  });
}

export function killTree(pid?: number) {
  if (!pid) return;
  try { execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {}); } catch { /* ignore */ }
}

/** Escape a value for a single-quoted PowerShell string literal. */
export function psq(s: string): string { return "'" + String(s).replace(/'/g, "''") + "'"; }
