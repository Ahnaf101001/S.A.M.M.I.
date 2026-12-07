// Microphone capture, energy VAD with adaptive noise floor, 16 kHz WAV encoding, and barge-in detection.
import { encodeWav } from '../shared/wav';
export { encodeWav };

export interface MicCallbacks {
  onLevel(level: number): void;
  onSpeechStart(): void;
  onUtterance(wav: ArrayBuffer, mode: 'ptt' | 'wake'): void;
  onBargeIn(): void;
  isSpeaking(): boolean;
}

export class Mic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private proc: ScriptProcessorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private chunks: Float32Array[] = [];
  private preroll: Float32Array[] = [];
  private floor = 0.008;
  private speechFrames = 0;
  private silenceMs = 0;
  private recording = false;
  private recordingMs = 0;
  private bargeMs = 0;
  mode: 'off' | 'ptt' | 'wake' = 'off';
  pttHeld = false;

  constructor(private cb: MicCallbacks) {}

  get active() { return !!this.stream; }

  async open() {
    if (this.stream) return;
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    this.ctx = new AudioContext();
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.proc = this.ctx.createScriptProcessor(2048, 1, 1);
    src.connect(this.analyser);
    src.connect(this.proc);
    this.proc.connect(this.ctx.destination); // required for onaudioprocess to fire (outputs silence)
    this.proc.onaudioprocess = (e) => this.process(e.inputBuffer.getChannelData(0));
  }

  close() {
    this.proc?.disconnect(); this.proc = null;
    this.stream?.getTracks().forEach((t) => t.stop()); this.stream = null;
    this.ctx?.close(); this.ctx = null;
    this.recording = false; this.chunks = []; this.mode = 'off';
    this.cb.onLevel(0);
  }

  /** Push-to-talk: begin capture immediately (even before VAD). */
  async startPtt() {
    await this.open();
    this.mode = 'ptt'; this.pttHeld = true;
    this.beginRecording();
  }
  /** Release PTT: send what we have. */
  stopPtt() {
    if (this.mode !== 'ptt') return;
    this.pttHeld = false;
    this.finish();
  }

  async startWake() { await this.open(); this.mode = 'wake'; }

  private beginRecording() {
    if (this.recording) return;
    this.recording = true; this.recordingMs = 0; this.silenceMs = 0;
    this.chunks = [...this.preroll];
    this.cb.onSpeechStart();
  }

  private finish() {
    if (!this.recording || !this.ctx) return;
    this.recording = false;
    const ms = this.recordingMs;
    const chunks = this.chunks; this.chunks = [];
    const mode = this.mode === 'ptt' ? 'ptt' : 'wake';
    if (ms > 350) this.cb.onUtterance(encodeWav(chunks, this.ctx.sampleRate), mode);
    if (this.mode === 'ptt' && !this.pttHeld) this.mode = 'off';
  }

  private process(data: Float32Array) {
    if (!this.ctx) return;
    const frameMs = (data.length / this.ctx.sampleRate) * 1000;
    let sum = 0; for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    const rms = Math.sqrt(sum / data.length);
    this.cb.onLevel(Math.min(1, rms * 9));
    const copy = new Float32Array(data);
    this.preroll.push(copy); if (this.preroll.length > 7) this.preroll.shift(); // ~300 ms

    const speakingOut = this.cb.isSpeaking();
    // While S.A.M.M.I. talks, require stronger + longer input to avoid self-triggering from speaker echo.
    const thresh = Math.max(speakingOut ? 0.045 : 0.014, this.floor * (speakingOut ? 4.5 : 3));
    const isSpeech = rms > thresh;
    if (!isSpeech && !this.recording) this.floor = this.floor * 0.97 + rms * 0.03; // adapt noise floor in silence

    // Barge-in: user starts talking over the assistant → stop speech instantly.
    if (speakingOut && (this.mode === 'wake' || this.mode === 'ptt')) {
      this.bargeMs = isSpeech ? this.bargeMs + frameMs : 0;
      if (this.bargeMs >= 180) { this.bargeMs = 0; this.cb.onBargeIn(); }
    }

    if (this.recording) {
      this.chunks.push(copy);
      this.recordingMs += frameMs;
      if (this.mode === 'ptt') {
        if (this.recordingMs > 30000) this.finish();
        if (!this.pttHeld) { this.silenceMs = isSpeech ? 0 : this.silenceMs + frameMs; if (this.silenceMs > 900) this.finish(); }
        return;
      }
      this.silenceMs = isSpeech ? 0 : this.silenceMs + frameMs;
      if (this.silenceMs > 750 || this.recordingMs > 20000) this.finish();
      return;
    }
    if (this.mode === 'wake') {
      this.speechFrames = isSpeech ? this.speechFrames + 1 : 0;
      if (this.speechFrames >= 3) { this.speechFrames = 0; this.beginRecording(); }
    }
  }
}

// ---------------------------------------------------------------- TTS
export interface SpeechClip { b64: string; mime: string; playbackRate?: number; engine?: string }

export class Speaker {
  private queue: { text: string; lang: string; audio?: SpeechClip }[] = [];
  private playing = false;
  private audioEl: HTMLAudioElement | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private levelTimer: number | null = null;
  voiceName = '';
  /** Pitch/rate in % for Windows voices (neural engines get theirs applied in the main process / player). */
  prosody = { pitch: -10, rate: -8 };
  speaking = false;

  constructor(private onLevel: (v: number) => void, private onDone: () => void, private onStart: () => void, private onNoVoice: (lang: string) => void) {}

  voices() { return speechSynthesis.getVoices(); }

  enqueue(text: string, lang: string, audio?: SpeechClip) {
    this.queue.push({ text, lang, audio });
    if (!this.playing) this.next();
  }

  stop() {
    this.queue = [];
    speechSynthesis.cancel();
    if (this.audioEl) { this.audioEl.pause(); this.audioEl.src = ''; this.audioEl = null; }
    this.setSpeaking(false);
    this.playing = false;
  }

  private setSpeaking(on: boolean) {
    if (on === this.speaking) return;
    this.speaking = on;
    if (on) {
      this.onStart();
      const tick = () => {
        if (!this.speaking) return;
        if (this.analyser) {
          const a = new Uint8Array(this.analyser.fftSize);
          this.analyser.getByteTimeDomainData(a);
          let s = 0; for (const v of a) s += ((v - 128) / 128) ** 2;
          this.onLevel(Math.min(1, Math.sqrt(s / a.length) * 4));
        } else {
          // speechSynthesis gives no audio stream: synthesize a natural-looking envelope
          const t = performance.now() / 1000;
          this.onLevel(0.35 + 0.25 * Math.abs(Math.sin(t * 9.1)) + 0.2 * Math.abs(Math.sin(t * 3.7 + 1)));
        }
        this.levelTimer = requestAnimationFrame(tick);
      };
      tick();
    } else {
      if (this.levelTimer) cancelAnimationFrame(this.levelTimer);
      this.onLevel(0);
    }
  }

  private pickVoice(lang: string): SpeechSynthesisVoice | null {
    const vs = this.voices();
    if (lang === 'bn') return vs.find((v) => /^bn/i.test(v.lang)) ?? null;
    // Sammy is a woman: prefer female English voices (neural ones first) when none is chosen.
    const en = vs.filter((v) => /^en/i.test(v.lang));
    return vs.find((v) => v.name === this.voiceName) ?? en.find((v) => /natural|online/i.test(v.name) && /ava|aria|jenny|emma|sonia|michelle|female/i.test(v.name)) ?? en.find((v) => /zira|aria|jenny|ava|hazel|susan|heera|female/i.test(v.name)) ?? en[0] ?? vs[0] ?? null;
  }

  private next() {
    const item = this.queue.shift();
    if (!item) { this.playing = false; this.setSpeaking(false); this.onDone(); return; }
    this.playing = true;
    if (item.audio) {
      const el = new Audio(`data:${item.audio.mime};base64,${item.audio.b64}`);
      // Pitch shift: play slightly slower WITHOUT pitch correction → lower, huskier voice (tempo is pre-compensated).
      const pr = Math.max(0.6, Math.min(1.5, item.audio.playbackRate || 1));
      el.preservesPitch = false; el.defaultPlaybackRate = pr; el.playbackRate = pr;
      this.audioEl = el;
      try {
        this.audioCtx ??= new AudioContext();
        const src = this.audioCtx.createMediaElementSource(el);
        this.analyser = this.audioCtx.createAnalyser(); this.analyser.fftSize = 512;
        src.connect(this.analyser); this.analyser.connect(this.audioCtx.destination);
      } catch { this.analyser = null; }
      el.onended = () => { this.analyser = null; this.next(); };
      el.onerror = () => { this.analyser = null; this.next(); };
      el.play().then(() => this.setSpeaking(true)).catch(() => this.next());
      return;
    }
    const voice = this.pickVoice(item.lang);
    if (!voice && item.lang === 'bn') { this.onNoVoice('bn'); this.next(); return; }
    const u = new SpeechSynthesisUtterance(item.text);
    if (voice) { u.voice = voice; u.lang = voice.lang; }
    u.pitch = Math.max(0.1, Math.min(2, 1 + this.prosody.pitch / 50));
    u.rate = Math.max(0.5, Math.min(2, 1 + this.prosody.rate / 100));
    u.onstart = () => this.setSpeaking(true);
    u.onend = () => this.next();
    u.onerror = () => this.next();
    this.analyser = null;
    speechSynthesis.speak(u);
  }
}
