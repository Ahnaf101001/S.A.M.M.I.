// v4.7: service orchestrator. One place that knows every service S.A.M.M.I. depends on, decides which ones the
// current mode and provider need, starts them in dependency order (reusing healthy ones that already run), checks
// real health, restarts owned services after a crash with back-off (bounded), and stops only what it owns.
// Planning and restart policy are pure functions (unit-tested); adapters for each service live in main.ts.

export type SvcState = 'not-installed' | 'disabled' | 'stopped' | 'starting' | 'running' | 'healthy' | 'degraded' | 'unavailable' | 'failed' | 'stopping';
export type SvcId = 'backend' | 'ollama' | 'llamacpp' | 'stt' | 'tts' | 'image' | 'companion';

export interface ServiceStatus {
  id: SvcId; name: string; state: SvcState; installed: boolean;
  /** needed for the current mode/provider (or, for on-demand services, allowed to start) */
  required: boolean; reason: string;
  port?: number; pid?: number; model?: string; ramMB?: number; vramMB?: number;
  startMs?: number; lastError?: string; owner: 'sammi' | 'external' | 'none'; restarts: number; checkedAt: number; detail?: string;
}

export interface HealthResult { ok: boolean; degraded?: boolean; detail?: string; model?: string; port?: number }

export interface ServiceAdapter {
  id: SvcId; name: string;
  installed(): boolean | Promise<boolean>;
  health(): Promise<HealthResult>;
  /** Start it (when the plan needs it and it is not healthy). Absent = started on demand elsewhere. */
  start?(): Promise<{ ok: boolean; error?: string }>;
  /** Stop it — only called for services S.A.M.M.I. owns. */
  stop?(): Promise<void>;
  owned(): boolean;
  pid?(): number | undefined;
  startMs?(): number | undefined;
  lastError?(): string;
  /** Stop it when the plan no longer needs it (frees RAM/VRAM), e.g. llama.cpp after switching to Ollama. */
  releaseWhenUnneeded?: boolean;
  /** Restart automatically after an unexpected exit. */
  restartOnCrash?: boolean;
}

export interface PlanInput {
  mode: 'offline' | 'hybrid' | 'online';
  provider: string;
  sttProvider: 'local' | 'openai' | 'gemini';
  hasCloudKey: boolean;
  llamaInstalled: boolean;
  llamaManage: boolean;
  remoteEnabled: boolean;
  imageAutoStart: boolean;
}
export interface PlanItem { required: boolean; reason: string; onDemand?: boolean }

/**
 * Which services the current settings need.
 *  - Ollama: the local model in Offline/Hybrid (unless llama.cpp is the chosen local engine), or Online without a cloud key.
 *    Online with a cloud key does not start it (it is reused if it already runs, e.g. for memory search).
 *  - llama.cpp: only when it is the chosen provider and S.A.M.M.I. may manage it.
 *  - Speech recognition: local worker unless Online mode uses a cloud speech provider.
 *  - Image engine: on demand only (first picture), never at boot.
 */
export function planServices(i: PlanInput): Record<SvcId, PlanItem> {
  const llamaChosen = i.provider === 'llamacpp';
  const cloudChosen = !['ollama', 'llamacpp'].includes(i.provider);
  let ollama: PlanItem;
  if (llamaChosen && i.llamaInstalled && i.llamaManage) ollama = { required: false, reason: 'llama.cpp is the chosen local engine (Ollama is reused for memory search only if it already runs)' };
  else if (i.mode === 'offline') ollama = { required: true, reason: 'Offline mode needs a local model' };
  else if (i.mode === 'hybrid') ollama = { required: true, reason: cloudChosen ? 'Hybrid mode answers PC tasks with the local model' : 'chosen provider' };
  else ollama = i.hasCloudKey && cloudChosen ? { required: false, reason: 'Online mode with a cloud provider: no local model needed' } : { required: true, reason: cloudChosen ? 'Online mode without a usable cloud key falls back to the local model' : 'chosen provider' };
  const llamacpp: PlanItem = !llamaChosen ? { required: false, reason: 'not the chosen provider' }
    : !i.llamaInstalled ? { required: false, reason: 'chosen, but llama-server.exe was not found' }
    : !i.llamaManage ? { required: false, reason: 'chosen; automatic management is off (you start llama-server yourself)' }
    : { required: true, reason: 'chosen provider' };
  const stt: PlanItem = i.mode === 'online' && i.sttProvider !== 'local' ? { required: false, reason: 'Online mode with cloud speech recognition' } : { required: true, reason: i.mode === 'offline' ? 'Offline voice input stays on this PC' : 'local speech recognition' };
  return {
    backend: { required: true, reason: 'S.A.M.M.I. itself' },
    ollama, llamacpp, stt,
    tts: { required: true, reason: 'spoken replies', onDemand: true },
    image: { required: i.imageAutoStart, reason: i.imageAutoStart ? 'starts on the first picture, stops after idle' : 'automatic start is off', onDemand: true },
    companion: { required: i.remoteEnabled, reason: i.remoteEnabled ? 'phone access is on' : 'phone access is off' },
  };
}

/** Delay before the n-th automatic restart: 2 s, 4 s, 8 s … capped at 60 s. */
export function backoffMs(attempt: number): number { return Math.min(60_000, 2000 * 2 ** Math.max(0, attempt)); }

/** At most `max` automatic restarts inside `windowMs`; after that the service stays failed until the user acts. */
export class RestartBudget {
  private times: number[] = [];
  constructor(public max = 3, public windowMs = 10 * 60_000) {}
  allow(now = Date.now()) { this.times = this.times.filter((t) => now - t < this.windowMs); return this.times.length < this.max; }
  record(now = Date.now()) { this.times.push(now); }
  get count() { return this.times.length; }
  reset() { this.times = []; }
}

const ORDER: SvcId[] = ['backend', 'ollama', 'llamacpp', 'stt', 'tts', 'image', 'companion'];

export class ServiceOrchestrator {
  private st = new Map<SvcId, ServiceStatus>();
  private budgets = new Map<SvcId, RestartBudget>();
  private wasHealthy = new Map<SvcId, boolean>();
  private busy: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  log: (m: string) => void = () => {};
  /** User-visible note (activity log). */
  note: (m: string) => void = () => {};
  onChange: (s: ServiceStatus[]) => void = () => {};
  stopped = false;

  constructor(private adapters: ServiceAdapter[], private planFn: () => Record<SvcId, PlanItem>) {
    for (const a of adapters) { this.budgets.set(a.id, new RestartBudget()); this.st.set(a.id, { id: a.id, name: a.name, state: 'stopped', installed: false, required: false, reason: '', owner: 'none', restarts: 0, checkedAt: 0 }); }
  }

  private adapter(id: SvcId) { return this.adapters.find((a) => a.id === id); }
  /** Copies: callers (the Services panel adds RAM/VRAM to them) must not change the orchestrator's own records. */
  snapshot(): ServiceStatus[] { return ORDER.map((id) => this.st.get(id)).filter(Boolean).map((s) => ({ ...s! })); }
  get(id: SvcId): ServiceStatus | undefined { const s = this.st.get(id); return s && { ...s }; }

  /** Serialise reconcile/check runs so two never start the same service. */
  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    const run = this.busy.then(f, f);
    this.busy = run.then(() => undefined, () => undefined);
    return run;
  }

  private async refresh(a: ServiceAdapter, plan: PlanItem) {
    const s = this.st.get(a.id)!;
    const installed = await a.installed();
    let h: HealthResult = { ok: false };
    if (installed) { try { h = await a.health(); } catch (e: any) { h = { ok: false, detail: String(e?.message ?? e) }; } }
    const owned = a.owned();
    const state: SvcState = !installed ? 'not-installed'
      : h.ok ? (h.degraded ? 'degraded' : 'healthy')
      : s.state === 'failed' ? 'failed'
      : plan.required && !plan.onDemand ? 'unavailable' : plan.required ? 'stopped' : 'disabled';
    Object.assign(s, {
      installed, required: plan.required, reason: plan.reason, state,
      owner: h.ok || owned ? (owned ? 'sammi' : 'external') : 'none',
      pid: a.pid?.(), startMs: a.startMs?.() ?? s.startMs, model: h.model ?? (h.ok ? s.model : undefined), port: h.port ?? s.port,
      detail: h.detail ?? '', lastError: a.lastError?.() || s.lastError, checkedAt: Date.now(),
    });
    return h;
  }

  /** Bring services in line with the plan (start what's needed, release owned ones that aren't). */
  reconcile(why = 'settings'): Promise<ServiceStatus[]> {
    return this.exclusive(async () => {
      if (this.stopped) return this.snapshot();
      const plan = this.planFn();
      for (const id of ORDER) {
        const a = this.adapter(id);
        if (!a) continue;
        const p = plan[id];
        const h = await this.refresh(a, p);
        const s = this.st.get(id)!;
        if (p.required && !p.onDemand && s.installed && !h.ok && a.start && s.state !== 'failed') {
          s.state = 'starting'; this.onChange(this.snapshot());
          this.log(`services: starting ${a.name} (${p.reason}; ${why})`);
          const t0 = Date.now();
          const r = await a.start().catch((e: any) => ({ ok: false, error: String(e?.message ?? e) }));
          s.startMs = a.startMs?.() ?? Date.now() - t0;
          if (!r.ok) { s.state = 'failed'; s.lastError = r.error ?? 'did not start'; this.log(`services: ${a.name} failed to start: ${s.lastError}`); this.note(`⚠ ${a.name} could not start: ${s.lastError}`); }
          else await this.refresh(a, p);
        } else if (!p.required && a.releaseWhenUnneeded && a.owned() && a.stop) {
          s.state = 'stopping'; this.onChange(this.snapshot());
          this.log(`services: stopping ${a.name} (${p.reason})`);
          await a.stop().catch(() => {});
          await this.refresh(a, p);
          this.note(`${a.name} stopped — ${p.reason}. Its memory is free again.`);
        }
        this.wasHealthy.set(id, this.st.get(id)!.state === 'healthy' || this.st.get(id)!.state === 'degraded');
      }
      this.onChange(this.snapshot());
      return this.snapshot();
    });
  }

  /** Periodic health check: detect crashes of owned services and restart them with back-off (bounded). */
  check(): Promise<ServiceStatus[]> {
    return this.exclusive(async () => {
      if (this.stopped) return this.snapshot();
      const plan = this.planFn();
      for (const id of ORDER) {
        const a = this.adapter(id);
        if (!a) continue;
        const was = this.wasHealthy.get(id) ?? false;
        const h = await this.refresh(a, plan[id]);
        const s = this.st.get(id)!;
        if (was && !h.ok && plan[id].required && !plan[id].onDemand && a.restartOnCrash && a.start) {
          const b = this.budgets.get(id)!;
          if (!b.allow()) {
            s.state = 'failed'; s.lastError = `stopped responding ${b.count} times in ${b.windowMs / 60000} min — not restarting again automatically`;
            this.note(`⚠ ${a.name} keeps failing (${b.count} restarts in ${b.windowMs / 60000} min). I stopped restarting it; open Settings → Services to retry.`);
          } else {
            const delay = backoffMs(b.count);
            b.record(); s.restarts++;
            this.note(`${a.name} stopped responding — restarting it in ${Math.round(delay / 1000)} s (attempt ${b.count}).`);
            this.log(`services: ${a.name} unhealthy; restart attempt ${b.count} after ${delay} ms`);
            await new Promise((r) => setTimeout(r, delay));
            if (this.stopped) return this.snapshot();
            s.state = 'starting';
            const r = await a.start().catch((e: any) => ({ ok: false, error: String(e?.message ?? e) }));
            if (!r.ok) { s.state = 'failed'; s.lastError = r.error ?? 'restart failed'; }
            await this.refresh(a, plan[id]);
          }
        }
        this.wasHealthy.set(id, this.st.get(id)!.state === 'healthy' || this.st.get(id)!.state === 'degraded');
      }
      this.onChange(this.snapshot());
      return this.snapshot();
    });
  }

  /** Clear a failed state and try again (Settings → Services → Retry). */
  retry(id: SvcId) { const s = this.st.get(id); if (s?.state === 'failed') { s.state = 'stopped'; s.lastError = ''; this.budgets.get(id)?.reset(); } return this.reconcile('retry'); }

  /** The crash path for services that report their own exit (faster than waiting for the next check). */
  crashed(id: SvcId) { setTimeout(() => { this.check().catch(() => {}); }, 500); }

  startMonitor(everyMs = 20_000) { this.timer = setInterval(() => { this.check().catch(() => {}); }, everyMs); this.timer.unref?.(); }

  /** Shutdown: stop every service S.A.M.M.I. owns (reverse order). Never touches external ones. */
  async stopOwned(): Promise<string[]> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const done: string[] = [];
    for (const id of [...ORDER].reverse()) {
      const a = this.adapter(id);
      if (a?.stop && a.owned()) { try { await a.stop(); done.push(a.name); } catch { /* best effort */ } }
    }
    return done;
  }
}
