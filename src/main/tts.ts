// Sammy's voice: a husky, low, unhurried female voice from the best engine available.
//   online : ElevenLabs (key) · OpenAI gpt-4o-mini-tts (key, style instructions) · Microsoft Edge neural (free, Ava/Aria)
//   offline: Kokoro-82M neural (python/tts_server.py, CPU) · Windows voices (renderer speechSynthesis, last resort)
// Pitch/rate: Edge applies SSML prosody natively; for the others the HUD plays the audio slightly slower with
// preservesPitch=false (lower pitch) and the synthesis speed is compensated so the tempo matches the Rate setting.
import * as fs from 'fs';
import * as path from 'path';
import { spawn, ChildProcess, execFileSync } from 'child_process';
import { paths, ensureDir } from './paths';
import { loadSettings, getKey, TtsEngine, VoiceSettings } from './config';
import { providerHealth, classifyThrown } from './providerHealth';
import { createLogger } from './logger';
import { VOICE_STYLE } from './persona';
import type { Lang } from '../shared/types';

const log = createLogger('tts');
export const KOKORO_PORT = 47827;

export interface SpeechAudio { b64: string; mime: string; engine: Exclude<TtsEngine, 'auto' | 'system'>; playbackRate: number }
export type KokoroStatus = 'missing' | 'off' | 'loading' | 'ready' | 'error';

/** Pure: how a given engine realises the pitch/rate settings. */
export function prosodyPlan(engine: TtsEngine, v: Pick<VoiceSettings, 'pitch' | 'rate'>) {
  const pitch = clamp(v.pitch, -25, 15), rate = clamp(v.rate, -30, 30);
  if (engine === 'edge') return { playbackRate: 1, synthSpeed: 1, ssmlPitch: `${sign(pitch)}%`, ssmlRate: `${sign(rate)}%` };
  if (engine === 'system') return { playbackRate: 1, synthSpeed: 1, utterPitch: round2(clamp(1 + pitch / 50, 0.1, 2)), utterRate: round2(clamp(1 + rate / 100, 0.5, 2)) };
  // Resample-style pitch shift in the player: rate pr lowers pitch by (1-pr) and also slows tempo by pr → compensate in synthesis.
  const playbackRate = round2(1 + pitch / 100);
  const synthSpeed = round2((1 + rate / 100) / playbackRate);
  return { playbackRate, synthSpeed };
}
const clamp = (n: number, a: number, b: number) => Math.max(a, Math.min(b, Number.isFinite(n) ? n : 0));
const sign = (n: number) => (n >= 0 ? '+' : '') + Math.round(n);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pure: which engines to try, in order. 'system' (Windows voice in the HUD) is always the implicit last resort. */
export function engineOrder(pref: TtsEngine, lang: Lang, o: { online: boolean; keys: { openai: boolean; elevenlabs: boolean }; kokoro: boolean }): Exclude<TtsEngine, 'auto' | 'system'>[] {
  if (pref === 'system') return [];
  let order: Exclude<TtsEngine, 'auto' | 'system'>[] = pref === 'auto'
    ? ['elevenlabs', 'openai', 'edge', 'kokoro']
    : [pref, 'edge', 'kokoro'];
  order = order.filter((e, i) => order.indexOf(e) === i);
  return order.filter((e) => {
    if (e === 'kokoro') return o.kokoro && lang !== 'bn';           // Kokoro has no Bangla voice
    if (!o.online) return false;                                    // Offline mode: nothing leaves the PC
    if (e === 'openai') return o.keys.openai;
    if (e === 'elevenlabs') return o.keys.elevenlabs && lang !== 'bn';
    return true;                                                    // edge: free, needs internet only
  });
}

class TtsService {
  private child: ChildProcess | null = null;
  private status: KokoroStatus = 'off';
  private startPromise: Promise<boolean> | null = null;
  online = () => true;
  /** engine that last produced real audio ('' = none yet); 'system' when every neural engine failed */
  lastEngine = '';
  lastError = '';
  onChange: () => void = () => {};

  pythonExe() { return path.join(paths.venv, 'Scripts', 'python.exe'); }
  kokoroInstalled() { return fs.existsSync(path.join(paths.venv, 'Lib', 'site-packages', 'kokoro_onnx')); }
  kokoroStatus(): KokoroStatus { return this.kokoroInstalled() ? this.status : 'missing'; }
  private modelsDir() { return path.join(path.dirname(paths.venv), 'models', 'kokoro'); }

  /** Start the Kokoro worker (idempotent); resolves true when it can speak. First run downloads ~115 MB. */
  ensureKokoro(waitMs = 25000): Promise<boolean> {
    if (this.status === 'ready') return Promise.resolve(true);
    if (!this.kokoroInstalled()) return Promise.resolve(false);
    if (!this.startPromise) {
      ensureDir(paths.logs);
      const out = fs.openSync(path.join(paths.logs, 'tts-worker.log'), 'a');
      this.child = spawn(this.pythonExe(), [path.join(paths.python, 'tts_server.py'), '--port', String(KOKORO_PORT), '--models-dir', this.modelsDir(), '--parent', String(process.pid)], { windowsHide: true, stdio: ['ignore', out, out] });
      this.status = 'loading';
      log.info('kokoro worker started pid=' + this.child.pid);
      this.child.on('exit', (c) => { log.info('kokoro worker exited ' + c); this.child = null; this.status = 'off'; this.startPromise = null; });
      this.startPromise = new Promise((resolve) => {
        const t0 = Date.now();
        const poll = setInterval(async () => {
          if (!this.child) { clearInterval(poll); return resolve(false); }
          try {
            const j: any = await (await fetch(`http://127.0.0.1:${KOKORO_PORT}/health`, { signal: AbortSignal.timeout(1000) })).json();
            if (j.ready) { this.status = 'ready'; clearInterval(poll); log.info(`kokoro ready in ${Date.now() - t0} ms`); resolve(true); }
            else if (j.error) { this.status = 'error'; clearInterval(poll); log.error('kokoro failed: ' + j.error); resolve(false); }
          } catch { /* starting */ }
          if (Date.now() - t0 > 600000) { clearInterval(poll); resolve(false); }
        }, 1000);
      });
    }
    return Promise.race([this.startPromise, new Promise<boolean>((r) => setTimeout(() => r(false), waitMs))]);
  }

  async stop() {
    const c = this.child;
    this.child = null; this.status = 'off'; this.startPromise = null;
    if (!c) return;
    try { await fetch(`http://127.0.0.1:${KOKORO_PORT}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(600) }); } catch { /* ignore */ }
    if (c.pid) { try { execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3000 }); } catch { /* gone */ } }
  }

  order(lang: Lang) {
    const s = loadSettings();
    return engineOrder(s.ttsProvider, lang, {
      online: s.networkMode !== 'offline' && this.online(),
      // v4.7: a provider that just reported no credits/quota is skipped for a while instead of failing every sentence
      keys: { openai: !!getKey('OPENAI_API_KEY') && !providerHealth.pausedForBackground('openai'), elevenlabs: !!getKey('ELEVENLABS_API_KEY') && !providerHealth.pausedForBackground('elevenlabs') },
      kokoro: this.kokoroInstalled(),
    });
  }

  /** Synthesise one sentence with the first engine that works; null → let the HUD use a Windows voice. */
  async synth(text: string, lang: Lang, only?: Exclude<TtsEngine, 'auto' | 'system'>): Promise<SpeechAudio | null> {
    const s = loadSettings();
    const list = only ? [only] : this.order(lang);
    for (const engine of list) {
      const plan = prosodyPlan(engine, s.voice);
      const t0 = Date.now();
      try {
        let buf: Buffer, mime = 'audio/mpeg';
        if (engine === 'edge') buf = await edgeSpeak(text, lang === 'bn' ? s.voice.edgeVoiceBn : s.voice.edgeVoice, plan.ssmlPitch!, plan.ssmlRate!);
        else if (engine === 'openai') buf = await openaiTts(text, s.voice.openaiVoice);
        else if (engine === 'elevenlabs') buf = await elevenTts(text, s.voice.elevenVoiceId, s.voice.elevenModel, plan.synthSpeed);
        else {
          if (!(await this.ensureKokoro(engine === list[0] ? 25000 : 2500))) throw new Error('kokoro not ready (' + this.status + ')');
          const r = await fetch(`http://127.0.0.1:${KOKORO_PORT}/speak`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, voice: s.voice.kokoroVoice, speed: plan.synthSpeed }), signal: AbortSignal.timeout(30000) });
          if (!r.ok) throw new Error('kokoro ' + r.status + ' ' + (await r.text()).slice(0, 120));
          buf = Buffer.from(await r.arrayBuffer()); mime = 'audio/wav';
        }
        if (buf.length < 400) throw new Error('empty audio');
        log.info(`${engine} ${text.length} chars → ${Math.round(buf.length / 1024)} KB in ${Date.now() - t0} ms`);
        if (this.lastEngine !== engine) { this.lastEngine = engine; this.lastError = ''; this.onChange(); }
        return { b64: buf.toString('base64'), mime, engine, playbackRate: plan.playbackRate };
      } catch (e) {
        this.lastError = `${engine}: ${String((e as Error)?.message ?? e).slice(0, 120)}`;
        log.warn(`${engine} tts failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
        if (engine === 'openai' || engine === 'elevenlabs') {
          const c = classifyThrown(engine, e);
          if (c.kind === 'quota') { providerHealth.fail(engine, c); log.warn(`${engine} has no credits — skipped for speech for ${providerHealth.quotaPauseMs / 60000} min`); }
        }
      }
    }
    if (!only && this.lastEngine !== 'system') { this.lastEngine = 'system'; this.onChange(); }
    return null;
  }
}

export const tts = new TtsService();

// ---------------------------------------------------------------- engines
async function edgeSpeak(text: string, voice: string, pitch: string, rate: string): Promise<Buffer> {
  const { MsEdgeTTS, OUTPUT_FORMAT } = await import('msedge-tts');
  const t = new MsEdgeTTS();
  try {
    await t.setMetadata(voice || 'en-US-AvaNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = t.toStream(text, { pitch, rate });
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => reject(new Error('edge tts timeout')), 12000);
      audioStream.on('data', (c: Buffer) => chunks.push(c));
      audioStream.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
      audioStream.on('error', (e: Error) => { clearTimeout(timer); reject(e); });
    });
  } finally { try { t.close(); } catch { /* ignore */ } }
}

async function openaiTts(text: string, voice: string): Promise<Buffer> {
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', signal: AbortSignal.timeout(20000),
    headers: { Authorization: 'Bearer ' + getKey('OPENAI_API_KEY'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: voice || 'shimmer', input: text, response_format: 'mp3', instructions: VOICE_STYLE }),
  });
  if (!r.ok) throw new Error(`openai tts ${r.status}: ${(await r.text()).slice(0, 800)}`); // whole error body: the quota code comes after the message
  return Buffer.from(await r.arrayBuffer());
}

async function elevenTts(text: string, voiceId: string, model: string, speed: number): Promise<Buffer> {
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId || 'EXAVITQu4vr4xnSDxMaL')}?output_format=mp3_44100_128`, {
    method: 'POST', signal: AbortSignal.timeout(20000),
    headers: { 'xi-api-key': getKey('ELEVENLABS_API_KEY'), 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: model || 'eleven_flash_v2_5', voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.35, use_speaker_boost: true, speed: clamp(speed, 0.7, 1.2) } }),
  });
  if (!r.ok) throw new Error(`elevenlabs ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return Buffer.from(await r.arrayBuffer());
}
