import * as fs from 'fs';
import * as path from 'path';
import { paths, ensureDir } from './paths';

type Level = 'INFO' | 'WARN' | 'ERROR' | 'DEBUG';

let stream: fs.WriteStream | null = null;
let quiet = false;

export function setLoggerQuiet(q: boolean) { quiet = q; }
export function isLoggerQuiet() { return quiet; }

function getStream() {
  if (!stream) {
    ensureDir(paths.logs);
    stream = fs.createWriteStream(path.join(paths.logs, 'sammi.log'), { flags: 'a' });
  }
  return stream;
}

function write(level: Level, scope: string, msg: string, extra?: unknown) {
  const line = `${new Date().toISOString()} [${level}] [${scope}] ${msg}${extra !== undefined ? ' ' + safe(extra) : ''}`;
  if (!quiet) {
    try { getStream().write(line + '\n'); } catch { /* ignore */ }
    if (level === 'ERROR') console.error(line); else if (process.env.SAMMI_DEBUG) console.log(line);
  }
}

function safe(v: unknown) {
  if (v instanceof Error) return v.stack ?? v.message;
  try { return JSON.stringify(v); } catch { return String(v); }
}

export function createLogger(scope: string) {
  return {
    info: (m: string, e?: unknown) => write('INFO', scope, m, e),
    warn: (m: string, e?: unknown) => write('WARN', scope, m, e),
    error: (m: string, e?: unknown) => write('ERROR', scope, m, e),
    debug: (m: string, e?: unknown) => { if (process.env.SAMMI_DEBUG) write('DEBUG', scope, m, e); },
  };
}

export function closeLogger() { stream?.end(); stream = null; }
