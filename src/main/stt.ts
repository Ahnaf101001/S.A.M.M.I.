import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { paths, ensureDir } from './paths';
import { loadSettings, getKey } from './config';
import { createLogger } from './logger';
import { openaiTranscribe } from './providers/openai';
import { geminiTranscribe } from './providers/gemini';
import { detectLang } from './lang';
import { providerHealth } from './providerHealth';
import type { Lang } from '../shared/types';

const log = createLogger('stt');

export class SttService {
  private child: ChildProcess | null = null;
  ready = false;
  error = '';
  /** called whenever ready/error changes so the HUD pill never goes stale */
  onChange: () => void = () => {};

  /** v4.7: for the service dashboard. */
  get running() { return !!this.child; }
  get pid() { return this.child?.pid; }

  pythonExe() { return path.join(paths.venv, 'Scripts', 'python.exe'); }
  installed() { return fs.existsSync(this.pythonExe()); }

  start() {
    const s = loadSettings();
    if (this.child || !this.installed()) { if (!this.installed()) log.warn('local STT venv missing — run Install-SAMMI.ps1 (or Settings → Install local voice engine)'); return; }
    if (s.networkMode === 'online' && s.sttProvider !== 'local') { log.info('online mode with cloud STT — local voice worker not started'); return; }
    ensureDir(paths.logs);
    const out = fs.openSync(path.join(paths.logs, 'stt-worker.log'), 'a');
    // Cool mode keeps speech recognition on the CPU so the GPU can idle; otherwise CUDA if available (int8_float16, ~300 MB VRAM).
    const device = s.thermalMode === 'cool' ? 'cpu' : 'auto';
    const modelsDir = path.join(path.dirname(paths.venv), 'models');
    this.child = spawn(this.pythonExe(), [path.join(paths.python, 'stt_server.py'), '--port', String(s.sttPort), '--model', s.sttModel, '--device', device, '--models-dir', modelsDir, '--parent', String(process.pid)], { windowsHide: true, stdio: ['ignore', out, out] });
    this.child.on('exit', (c) => { log.info('stt worker exited ' + c); const was = this.ready; this.child = null; this.ready = false; if (was) this.onChange(); });
    log.info('stt worker started pid=' + this.child.pid);
    const poll = setInterval(async () => {
      if (!this.child) return clearInterval(poll);
      try {
        const j: any = await (await fetch(`http://127.0.0.1:${s.sttPort}/health`, { signal: AbortSignal.timeout(1000) })).json();
        if (j.ready) { this.ready = true; this.error = ''; clearInterval(poll); log.info(`stt ready (${j.model} on ${j.device})`); this.onChange(); }
        else if (j.error) { this.error = String(j.error).slice(0, 160); clearInterval(poll); log.error('stt load failed: ' + j.error); this.onChange(); }
      } catch { /* still starting */ }
    }, 1500);
  }

  async stop() {
    const s = loadSettings();
    if (!this.child) return;
    const c = this.child;
    this.child = null; this.ready = false;
    try { await fetch(`http://127.0.0.1:${s.sttPort}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(600) }); } catch { /* ignore */ }
    // venv python.exe is a launcher with a child interpreter: kill the whole tree
    if (c?.pid) { try { require('child_process').execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 }); } catch { /* already gone */ } }
  }

  /** Restart the worker (e.g. thermal mode switched CPU ↔ GPU). */
  async restart() { await this.stop(); await new Promise((r) => setTimeout(r, 400)); this.start(); }

  async transcribe(wav: Buffer): Promise<{ text: string; lang: Lang; confidence?: number; engine?: string }> {
    const s = loadSettings();
    const forced = s.language === 'auto' ? undefined : s.language;
    const pref = s.sttProvider;
    // Offline mode never sends audio to the cloud.
    const order: ('local' | 'openai' | 'gemini')[] = s.networkMode === 'offline' ? ['local'] : ([pref, 'local', 'openai', 'gemini'].filter((v, i, a) => a.indexOf(v) === i) as ('local' | 'openai' | 'gemini')[]).filter((p) => p === 'local' || !providerHealth.pausedForBackground(p));
    let lastErr: unknown = null;
    for (const p of order) {
      try {
        if (p === 'local') {
          if (!this.ready) continue;
          const hint = [s.location?.split(',')[0], s.userName].filter(Boolean).join(', ').slice(0, 120);
          const r = await fetch(`http://127.0.0.1:${s.sttPort}/transcribe?lang=${forced ?? 'auto'}${hint ? '&hint=' + encodeURIComponent(hint) : ''}`, { method: 'POST', body: new Uint8Array(wav), headers: { 'Content-Type': 'audio/wav' }, signal: AbortSignal.timeout(30000) });
          const j: any = await r.json();
          if (!r.ok) throw new Error(j.error);
          log.info(`local stt ${j.ms}ms lang=${j.language} confidence=${j.confidence ?? '?'}`);
          return { text: j.text, lang: j.language === 'bn' ? 'bn' : detectLang(j.text), confidence: typeof j.confidence === 'number' ? j.confidence : undefined, engine: 'local' };
        }
        if (p === 'openai' && getKey('OPENAI_API_KEY')) { const r = await openaiTranscribe(wav, forced); return { text: r.text, lang: detectLang(r.text) }; }
        if (p === 'gemini' && getKey('GEMINI_API_KEY')) { const r = await geminiTranscribe(wav, s.models.gemini); return { text: r.text, lang: detectLang(r.text) }; }
      } catch (e) { lastErr = e; log.warn(`stt ${p} failed`, String(e)); }
    }
    throw new Error(lastErr ? String(lastErr) : s.networkMode === 'offline' ? 'Local voice engine is not ready (still loading, or not installed) and Offline mode blocks cloud speech-to-text.' : 'No speech-to-text engine available yet (local model still loading, and no cloud key set).');
  }
}

export const stt = new SttService();
