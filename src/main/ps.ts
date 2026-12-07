import { spawn, execFile } from 'child_process';

export interface RunResult { code: number; stdout: string; stderr: string; timedOut: boolean }

/** Run a PowerShell script block (no profile, hidden). */
export function runPS(script: string, timeoutMs = 20000): Promise<RunResult> {
  const prefix = "$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;";
  const encoded = Buffer.from(prefix + script, 'utf16le').toString('base64');
  return runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], timeoutMs);
}

/** Run PowerShell and parse JSON output (script should end with ConvertTo-Json). */
export async function runPSJson<T = any>(script: string, timeoutMs = 20000): Promise<T> {
  const r = await runPS(script, timeoutMs);
  if (r.code !== 0 && !r.stdout.trim()) throw new Error((r.stderr || 'PowerShell failed').trim().slice(0, 800));
  const out = r.stdout.trim();
  if (!out) return [] as unknown as T;
  try { return JSON.parse(out) as T; } catch { throw new Error('Could not parse PowerShell output: ' + out.slice(0, 300)); }
}

export function runProcess(cmd: string, args: string[], timeoutMs = 20000, cwd?: string): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, cwd });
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
