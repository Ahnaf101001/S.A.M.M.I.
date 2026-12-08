import type { CoreState, PerfProfile } from '../shared/types';

type RGB = [number, number, number];

interface StyleSpec { color: RGB; accent: RGB; spin: number; pulse: number; jitter: number; ringSpeed: number; react: number; label: string }

export const STATE_STYLE: Record<CoreState, StyleSpec> = {
  idle:      { color: [34, 211, 238],  accent: [103, 232, 249], spin: 0.12, pulse: 0.025, jitter: 0.02, ringSpeed: 0.15, react: 0.15, label: 'IDLE' },
  listening: { color: [52, 211, 153],  accent: [110, 231, 183], spin: 0.22, pulse: 0.04,  jitter: 0.05, ringSpeed: 0.35, react: 1.0,  label: 'LISTENING' },
  thinking:  { color: [129, 140, 248], accent: [34, 211, 238],  spin: 0.75, pulse: 0.05,  jitter: 0.08, ringSpeed: 1.4,  react: 0.2,  label: 'THINKING' },
  tool:      { color: [251, 191, 36],  accent: [34, 211, 238],  spin: 0.45, pulse: 0.03,  jitter: 0.04, ringSpeed: 2.2,  react: 0.2,  label: 'RUNNING TOOL' },
  speaking:  { color: [45, 212, 191],  accent: [125, 211, 252], spin: 0.3,  pulse: 0.03,  jitter: 0.03, ringSpeed: 0.6,  react: 1.0,  label: 'SPEAKING' },
  approval:  { color: [251, 146, 60],  accent: [251, 113, 133], spin: 0.08, pulse: 0.09,  jitter: 0.02, ringSpeed: 0.25, react: 0.1,  label: 'AWAITING APPROVAL' },
};

/** Solid obsidian backdrop of the centre panel (canvas is opaque: alpha:false). Must match .core-panel in styles.css. */
export const CORE_BG = '#040a15';

export const DEFAULT_PERF: PerfProfile = { fps: 45, idleFps: 15, particles: 850, maxDpr: 1.5 };

export class NeuralCore {
  private ctx: CanvasRenderingContext2D;
  private pts = new Float32Array(0); // unit-sphere coords
  private seeds = new Float32Array(0);
  private n = 0;
  private w = 0; private h = 0; private dpr = 1;
  private rotY = 0; private rotX = 0.35; private ringT = 0;
  private cur: StyleSpec = { ...STATE_STYLE.idle, color: [...STATE_STYLE.idle.color] as RGB, accent: [...STATE_STYLE.idle.accent] as RGB };
  private target: StyleSpec = STATE_STYLE.idle;
  private level = 0;         // smoothed audio level 0..1
  private levelTarget = 0;
  private flash = 0;         // state-change flash
  private last = performance.now();
  private lastDraw = 0;
  private lastActive = performance.now();
  private frames = 0; private fpsT = performance.now();
  private running = false;
  private visible = true;
  private handle: { raf?: number; to?: number } = {};
  private perf: PerfProfile = DEFAULT_PERF;
  fps = 0;
  state: CoreState = 'idle';
  /** hide the centre wordmark while Sammy's portrait sits in the core */
  showLabel = true;
  onFps?: (fps: number) => void;

  constructor(private canvas: HTMLCanvasElement, perf?: PerfProfile) {
    // Opaque canvas: the browser can skip blending it with whatever is underneath.
    this.ctx = canvas.getContext('2d', { alpha: false })!;
    this.setPerf(perf ?? DEFAULT_PERF);
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    document.addEventListener('visibilitychange', () => this.setVisible(!document.hidden));
    this.start();
  }

  /** Apply a thermal-mode frame/particle budget. */
  setPerf(p: PerfProfile) {
    const rebuild = p.particles !== this.n;
    this.perf = { ...p };
    if (rebuild) this.buildSphere(p.particles);
    this.resize();
  }

  private buildSphere(N: number) {
    this.n = N;
    this.pts = new Float32Array(N * 3);
    this.seeds = new Float32Array(N);
    const g = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < N; i++) {
      const y = 1 - (i / (N - 1)) * 2;
      const r = Math.sqrt(1 - y * y);
      const th = g * i;
      this.pts[i * 3] = Math.cos(th) * r; this.pts[i * 3 + 1] = y; this.pts[i * 3 + 2] = Math.sin(th) * r;
      this.seeds[i] = Math.random() * Math.PI * 2;
    }
  }

  /** Pause completely while the HUD is hidden / minimised; resume on show. */
  setVisible(v: boolean) {
    if (v === this.visible) return;
    this.visible = v;
    if (v) this.start(); else this.stop();
  }

  private start() {
    if (this.running || !this.visible) return;
    this.running = true;
    this.last = performance.now();
    this.lastDraw = 0;
    this.schedule();
  }

  private stop() {
    this.running = false;
    if (this.handle.raf) cancelAnimationFrame(this.handle.raf);
    if (this.handle.to) clearTimeout(this.handle.to);
    this.handle = {};
    this.onFps?.(0);
  }

  setState(s: CoreState) {
    if (s === this.state) return;
    this.state = s;
    this.target = STATE_STYLE[s];
    this.flash = 1;
    this.lastActive = performance.now();
  }

  /** Feed audio amplitude (0..1) from mic or speech output. */
  setLevel(v: number) {
    this.levelTarget = Math.max(0, Math.min(1, v));
    if (v > 0.03) this.lastActive = performance.now();
  }

  /** Idle = nothing is happening for 2.5 s → drop to the idle frame rate. */
  private targetFps(now: number) {
    const busy = this.state !== 'idle' || this.level > 0.02 || this.flash > 0 || now - this.lastActive < 2500;
    return busy ? this.perf.fps : this.perf.idleFps;
  }

  private schedule() {
    if (!this.running) return;
    const fps = this.targetFps(performance.now());
    if (fps <= 24) {
      // Low rates: sleep between frames instead of waking on every display refresh (144 Hz → 15 fps costs ~10× less).
      this.handle.to = window.setTimeout(() => { this.handle.raf = requestAnimationFrame((t) => this.frame(t, true)); }, Math.max(0, 1000 / fps - 4));
    } else {
      this.handle.raf = requestAnimationFrame((t) => this.frame(t, false));
    }
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(this.perf.maxDpr, window.devicePixelRatio || 1);
    this.w = Math.max(1, r.width); this.h = Math.max(1, r.height);
    this.canvas.width = Math.round(this.w * this.dpr); this.canvas.height = Math.round(this.h * this.dpr);
  }

  private frame(now: number, timed: boolean) {
    if (!this.running) return;
    const fps = this.targetFps(now);
    // Frame-rate cap with delta throttling: skip display refreshes until our frame budget has elapsed.
    if (!timed && this.lastDraw && now - this.lastDraw < 1000 / fps - 2) { this.schedule(); return; }
    this.lastDraw = now;
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    this.frames++;
    if (now - this.fpsT >= 1000) { this.fps = Math.round((this.frames * 1000) / (now - this.fpsT)); this.frames = 0; this.fpsT = now; this.onFps?.(this.fps); }
    this.step(dt, now / 1000);
    this.draw(now / 1000);
    this.schedule();
  }

  private step(dt: number, t: number) {
    const k = 1 - Math.pow(0.0015, dt); // ~400ms ease
    const c = this.cur, g = this.target;
    for (let i = 0; i < 3; i++) { c.color[i] += (g.color[i] - c.color[i]) * k; c.accent[i] += (g.accent[i] - c.accent[i]) * k; }
    c.spin += (g.spin - c.spin) * k; c.pulse += (g.pulse - c.pulse) * k; c.jitter += (g.jitter - c.jitter) * k;
    c.ringSpeed += (g.ringSpeed - c.ringSpeed) * k; c.react += (g.react - c.react) * k;
    const lk = this.levelTarget > this.level ? 1 - Math.pow(0.0001, dt) : 1 - Math.pow(0.02, dt); // fast attack, slower release
    this.level += (this.levelTarget - this.level) * lk;
    this.rotY += dt * c.spin * (1 + this.level * 1.5);
    this.rotX = 0.35 + Math.sin(t * 0.21) * 0.12;
    this.ringT += dt * c.ringSpeed;
    this.flash = Math.max(0, this.flash - dt * 1.8);
  }

  private draw(t: number) {
    const { ctx, w, h, dpr } = this;
    const c = this.cur;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = CORE_BG; // opaque obsidian backdrop — nothing behind the HUD can show through
    ctx.fillRect(0, 0, w, h);
    const cx = w / 2, cy = h / 2 - 10;
    const R0 = Math.min(w, h) * 0.27;
    const breathe = 1 + Math.sin(t * (this.state === 'approval' ? 4.2 : 1.6)) * c.pulse;
    const lv = this.level * c.react;
    const R = R0 * breathe * (1 + lv * 0.22);
    const [r, g, b] = c.color.map(Math.round) as RGB;
    const [ar, ag, ab] = c.accent.map(Math.round) as RGB;

    // Outer glow (bounded to the glow radius instead of filling the whole canvas)
    const gr = R * 2.1;
    const glow = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, gr);
    glow.addColorStop(0, `rgba(${r},${g},${b},${0.20 + lv * 0.25 + this.flash * 0.2})`);
    glow.addColorStop(0.45, `rgba(${r},${g},${b},0.06)`);
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(cx - gr, cy - gr, gr * 2, gr * 2);

    ctx.globalCompositeOperation = 'lighter';

    // Rings
    const rings = [
      { rad: R * 1.38, width: 1.2, segs: 3, gap: 0.5, dir: 1, speed: 1, alpha: 0.55 },
      { rad: R * 1.52, width: 2.2, segs: 5, gap: 0.35, dir: -1, speed: 0.6, alpha: 0.4 },
      { rad: R * 1.66, width: 0.8, segs: 1, gap: 0.0, dir: 1, speed: 0.2, alpha: 0.22 },
      { rad: R * 1.80, width: 1.0, segs: 48, gap: 0.55, dir: -1, speed: 0.3, alpha: 0.25 },
    ];
    for (const rg of rings) {
      ctx.lineWidth = rg.width;
      ctx.strokeStyle = `rgba(${ar},${ag},${ab},${rg.alpha * (0.7 + lv * 0.6)})`;
      const seg = (Math.PI * 2) / rg.segs;
      const off = this.ringT * rg.speed * rg.dir;
      ctx.beginPath();
      for (let i = 0; i < rg.segs; i++) {
        const a0 = off + i * seg;
        ctx.moveTo(cx + Math.cos(a0) * rg.rad, cy + Math.sin(a0) * rg.rad);
        ctx.arc(cx, cy, rg.rad, a0, a0 + seg * (1 - rg.gap));
      }
      ctx.stroke(); // one stroke per ring instead of one per segment
    }

    // Tool state: orbiting satellites
    if (this.state === 'tool' || this.state === 'thinking') {
      ctx.fillStyle = `rgba(${ar},${ag},${ab},0.95)`;
      for (let i = 0; i < 3; i++) {
        const a = this.ringT * (1.6 + i * 0.4) + (i * Math.PI * 2) / 3;
        const rr = R * (1.38 + i * 0.14);
        ctx.beginPath(); ctx.arc(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr, 2.6, 0, Math.PI * 2); ctx.fill();
      }
    }

    // Speaking / listening: radial waveform ring
    if (lv > 0.02 || this.state === 'speaking' || this.state === 'listening') {
      ctx.beginPath();
      const M = 120;
      for (let i = 0; i <= M; i++) {
        const a = (i / M) * Math.PI * 2;
        const n = Math.sin(a * 6 + t * 5) * 0.5 + Math.sin(a * 11 - t * 7.3) * 0.3 + Math.sin(a * 17 + t * 3.1) * 0.2;
        const rr = R * 1.18 + n * (4 + lv * R * 0.28);
        const x = cx + Math.cos(a) * rr, y = cy + Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `rgba(${r},${g},${b},${0.35 + lv * 0.5})`;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    }

    // Particle sphere — bucketed into 4 depth bands so fillStyle changes 8× per frame instead of once per particle
    const cyR = Math.cos(this.rotY), syR = Math.sin(this.rotY), cxR = Math.cos(this.rotX), sxR = Math.sin(this.rotX);
    const fov = 3.2;
    const jit = c.jitter + lv * 0.12;
    const thinking = this.state === 'thinking';
    const bands: number[][] = [[], [], [], []];
    const accentBand: number[] = [];
    for (let i = 0; i < this.n; i++) {
      let x = this.pts[i * 3], y = this.pts[i * 3 + 1], z = this.pts[i * 3 + 2];
      const s = this.seeds[i];
      const d = 1 + Math.sin(t * 2.3 + s * 3 + y * 4) * jit + (thinking ? Math.sin(t * 6 + s) * 0.03 : 0);
      x *= d; y *= d; z *= d;
      const x1 = x * cyR - z * syR, z1 = x * syR + z * cyR;
      const y2 = y * cxR - z1 * sxR, z2 = y * sxR + z1 * cxR;
      const p = fov / (fov + z2);
      const depth = (1 - z2) * 0.5; // 0 back .. 1 front
      const size = (0.7 + depth * 1.4) * (1 + lv * 0.4);
      const px = cx + x1 * R * p - size / 2, py = cy + y2 * R * p - size / 2;
      (depth > 0.82 ? accentBand : bands[Math.max(0, Math.min(3, Math.floor(depth * 4)))]).push(px, py, size); // jitter can push depth slightly outside 0..1
    }
    bands.forEach((arr, bi) => {
      ctx.fillStyle = `rgba(${r},${g},${b},${0.12 + ((bi + 0.5) / 4) * 0.75})`;
      for (let k = 0; k < arr.length; k += 3) ctx.fillRect(arr[k], arr[k + 1], arr[k + 2], arr[k + 2]);
    });
    ctx.fillStyle = `rgba(${ar},${ag},${ab},0.82)`;
    for (let k = 0; k < accentBand.length; k += 3) ctx.fillRect(accentBand[k], accentBand[k + 1], accentBand[k + 2], accentBand[k + 2]);

    // Inner core
    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.55);
    core.addColorStop(0, `rgba(${ar},${ag},${ab},${0.22 + lv * 0.4})`);
    core.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = core;
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.55, 0, Math.PI * 2); ctx.fill();

    ctx.globalCompositeOperation = 'source-over';
    if (!this.showLabel) return;
    ctx.font = '600 11px "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = `rgba(226,250,255,${0.75 + lv * 0.25})`;
    (ctx as any).letterSpacing = '6px';
    ctx.fillText('S.A.M.M.I.', cx + 3, cy + 4);
    (ctx as any).letterSpacing = '0px';
  }
}
