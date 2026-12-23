import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { paths, ensureDir } from './paths';
import { loadSettings, updateSettings } from './config';
import type { Telemetry } from '../shared/types';
import { createLogger } from './logger';
import { ramStats, ramLevel, type RamLevel } from './memdiag';

const log = createLogger('scheduler');

export interface Reminder { id: string; text: string; due: number; created: number; fired?: boolean }

export function parseWhen(opts: { inMinutes?: number; at?: string }, now = new Date()): number {
  if (opts.inMinutes != null) return now.getTime() + opts.inMinutes * 60000;
  if (opts.at) {
    const hm = opts.at.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (hm) {
      let h = Number(hm[1]); const m = Number(hm[2] ?? 0);
      if (hm[3]?.toLowerCase() === 'pm' && h < 12) h += 12;
      if (hm[3]?.toLowerCase() === 'am' && h === 12) h = 0;
      const d = new Date(now); d.setHours(h, m, 0, 0);
      if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
    const t = Date.parse(opts.at);
    if (!Number.isNaN(t)) return t;
  }
  throw new Error('Could not understand the reminder time. Use inMinutes or at="HH:MM" / ISO date.');
}

/** Thermal (CPU/GPU temperature) alert hysteresis, per sensor. */
export interface TempAlertState { armed: boolean; lastAt: number; coolSince: number }
export const TEMP_ALERT_DEFAULTS = { rearmDropC: 5, rearmSustainMs: 2 * 60_000, remindMs: 30 * 60_000 };
/**
 * A temperature alert fires once when the sensor reaches its limit, then stays quiet while it hovers there: it re-arms only
 * after the reading has stayed `rearmDropC` below the limit for `rearmSustainMs`, and reminds at most every `remindMs`
 * while still hot (previously: a repeat every 10 minutes for as long as a laptop GPU sat at 85 °C).
 */
export function tempAlertDecision(st: TempAlertState, tempC: number, limitC: number, now: number, cfg = TEMP_ALERT_DEFAULTS): boolean {
  if (tempC < limitC) {
    if (tempC <= limitC - cfg.rearmDropC) {
      if (!st.coolSince) st.coolSince = now;
      if (now - st.coolSince >= cfg.rearmSustainMs) st.armed = true;
    } else st.coolSince = 0;
    return false;
  }
  st.coolSince = 0;
  const notify = st.armed || now - st.lastAt >= cfg.remindMs;
  if (notify) { st.armed = false; st.lastAt = now; }
  return notify;
}

export type RoutineName = 'thermal_watchdog' | 'ram_watchdog' | 'daily_brief';
const ROUTINE_KEY: Record<RoutineName, 'thermalWatchdog' | 'ramWatchdog' | 'dailyBrief'> = { thermal_watchdog: 'thermalWatchdog', ram_watchdog: 'ramWatchdog', daily_brief: 'dailyBrief' };

/** Pure watchdog evaluation (unit-tested). */
export function evaluateWatchdog(t: Telemetry, limits: { cpuTempC: number; gpuTempC: number; ramPercent: number }, enabled: { thermal: boolean; ram: boolean }) {
  const alerts: { key: string; message: string }[] = [];
  if (enabled.thermal && t.cpu.temp != null && t.cpu.temp >= limits.cpuTempC) alerts.push({ key: 'cpu-temp', message: `CPU temperature is ${t.cpu.temp}°C (limit ${limits.cpuTempC}°C). Consider closing heavy apps or checking cooling.` });
  if (enabled.thermal && t.gpu?.temp != null && t.gpu.temp >= limits.gpuTempC) alerts.push({ key: 'gpu-temp', message: `GPU temperature is ${t.gpu.temp}°C (limit ${limits.gpuTempC}°C).` });
  if (enabled.ram && t.ram.percent >= limits.ramPercent) alerts.push({ key: 'ram', message: `RAM usage is ${t.ram.percent}% (${t.ram.usedGB}/${t.ram.totalGB} GB). Ask me "what is eating my RAM?"` });
  return alerts;
}

export interface RamAlertState { armed: boolean; lastAt: number; lastLevel: RamLevel | ''; aboveSince: number; /** since when usage has been below the re-arm level */ belowSince?: number; /** a severe alert was already sent in this episode */ severeSent?: boolean }
export interface RamAlertCfg { notifyAt: number; rearmDrop: number; cooldownMs: number; remindMs: number; sustainMs: number; /** usage must stay below the re-arm level this long */ rearmSustainMs: number }
export const RAM_ALERT_DEFAULTS: Omit<RamAlertCfg, 'notifyAt'> = { rearmDrop: 5, cooldownMs: 10 * 60_000, remindMs: 60 * 60_000, sustainMs: 10_000, rearmSustainMs: 5 * 60_000 };

/**
 * RAM alert decision with hysteresis (unit-tested). An alert needs the usage to stay at/above `notifyAt` for `sustainMs`.
 * After an alert it re-arms only once usage stays below `notifyAt - rearmDrop` for `rearmSustainMs` (a brief dip — for example
 * S.A.M.M.I. unloading its own model — does not count); while it stays high it reminds at most every `remindMs`.
 * A climb into the severe band (≥95 %) is reported once per episode, straight away, so hovering around 95 % cannot repeat it.
 */
export function ramAlertDecision(st: RamAlertState, percent: number, now: number, cfg: RamAlertCfg): { notify: boolean; level: RamLevel } {
  const level = ramLevel(percent);
  if (percent < cfg.notifyAt) {
    st.aboveSince = 0;
    if (percent < cfg.notifyAt - cfg.rearmDrop) {
      if (!st.belowSince) st.belowSince = now;
      if (now - st.belowSince >= cfg.rearmSustainMs) { st.armed = true; st.lastLevel = ''; st.severeSent = false; }
    } else st.belowSince = 0;
    return { notify: false, level };
  }
  st.belowSince = 0;
  if (!st.aboveSince) st.aboveSince = now;
  if (now - st.aboveSince < cfg.sustainMs) return { notify: false, level };
  const since = now - st.lastAt;
  const notify = (st.armed && since >= cfg.cooldownMs) || since >= cfg.remindMs || (level === 'severe' && !st.severeSent && since >= 60_000);
  if (notify) { st.armed = false; st.lastAt = now; st.lastLevel = level; if (level === 'severe') st.severeSent = true; }
  return { notify, level };
}

export class Scheduler extends EventEmitter {
  private ramState: RamAlertState = { armed: true, lastAt: 0, lastLevel: '', aboveSince: 0 };
  /** RAM alerts are silenced until this time (Snooze in the Memory panel). Telemetry and stats keep running. */
  ramSnoozedUntil = 0;
  snoozeRam(minutes: number) { this.ramSnoozedUntil = minutes > 0 ? Date.now() + minutes * 60_000 : 0; return this.ramSnoozedUntil; }
  private reminders: Reminder[] = [];
  private timer: NodeJS.Timeout | null = null;
  private tempState = new Map<string, TempAlertState>();
  private lastBriefDay = '';
  private file = () => path.join(paths.vault, '.sammi', 'reminders.json');

  load() {
    try { this.reminders = JSON.parse(fs.readFileSync(this.file(), 'utf8')); } catch { this.reminders = []; }
    return this;
  }
  private save() { ensureDir(path.dirname(this.file())); fs.writeFileSync(this.file(), JSON.stringify(this.reminders, null, 2)); }

  start() {
    this.load();
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), 1000);
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  add(text: string, due: number): Reminder {
    const r: Reminder = { id: Math.random().toString(36).slice(2, 9), text, due, created: Date.now() };
    this.reminders.push(r); this.save();
    return r;
  }
  list() { return this.reminders.filter((r) => !r.fired).sort((a, b) => a.due - b.due); }
  cancel(id: string) { const n = this.reminders.length; this.reminders = this.reminders.filter((r) => r.id !== id); this.save(); return n !== this.reminders.length; }

  routines() {
    const s = loadSettings().routines;
    return { thermal_watchdog: s.thermalWatchdog, ram_watchdog: s.ramWatchdog, daily_brief: s.dailyBrief, dailyBriefTime: s.dailyBriefTime };
  }
  setRoutine(name: RoutineName, on: boolean, time?: string) {
    const patch: any = { routines: { [ROUTINE_KEY[name]]: on } };
    if (time) patch.routines.dailyBriefTime = time;
    updateSettings(patch);
  }

  /** Feed telemetry to the watchdogs (called every second by main). */
  onTelemetry(t: Telemetry) {
    const s = loadSettings();
    ramStats.record(t.ram.percent, t.ts);
    if (s.routines.ramWatchdog && Date.now() >= this.ramSnoozedUntil) {
      const d = ramAlertDecision(this.ramState, t.ram.percent, Date.now(), { ...RAM_ALERT_DEFAULTS, notifyAt: s.watchdog.ramPercent });
      if (d.notify) { log.warn(`watchdog: RAM ${t.ram.percent}% (${t.ram.usedGB}/${t.ram.totalGB} GB, ${d.level})`); this.emit('ram-alert', { telemetry: t, level: d.level }); }
    }
    if (s.routines.thermalWatchdog) {
      const sensors: [string, number | null | undefined, number][] = [['cpu-temp', t.cpu.temp, s.watchdog.cpuTempC], ['gpu-temp', t.gpu?.temp, s.watchdog.gpuTempC]];
      for (const [key, temp, limit] of sensors) {
        if (temp == null) continue;
        let st = this.tempState.get(key);
        if (!st) { st = { armed: true, lastAt: 0, coolSince: 0 }; this.tempState.set(key, st); }
        if (!tempAlertDecision(st, temp, limit, Date.now())) continue;
        const a = evaluateWatchdog(t, s.watchdog, { thermal: true, ram: false }).find((x) => x.key === key);
        if (a) { this.emit('alert', a.message); log.warn('watchdog: ' + a.message); }
      }
    }
  }

  private tick() {
    const now = Date.now();
    let changed = false;
    for (const r of this.reminders) {
      if (!r.fired && r.due <= now) { r.fired = true; changed = true; this.emit('reminder', r); }
    }
    if (changed) { this.reminders = this.reminders.filter((r) => !r.fired || now - r.due < 86400_000); this.save(); }
    const s = loadSettings().routines;
    if (s.dailyBrief) {
      const d = new Date();
      const day = d.toDateString();
      const [h, m] = s.dailyBriefTime.split(':').map(Number);
      if (this.lastBriefDay !== day && d.getHours() === h && d.getMinutes() === m) { this.lastBriefDay = day; this.emit('brief'); }
    }
  }
}

export const scheduler = new Scheduler();
