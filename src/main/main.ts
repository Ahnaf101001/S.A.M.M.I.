import { app, BrowserWindow, globalShortcut, ipcMain, Tray, Menu, nativeImage, screen, desktopCapturer, session, Notification, shell, protocol, net, dialog } from 'electron';
import { addReference, getReference, purgeReferences, ReferenceError } from './references';
import { execFile, execFileSync, spawn, ChildProcess } from 'child_process';
import { pathToFileURL } from 'url';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as crypto from 'crypto';
import type { HudEvent, PublicSettings, ProviderId, MediaItem } from '../shared/types';
import { paths, ensureDir, PACKAGED } from './paths';
import { loadSettings, updateSettings, setEnvKey, getKey, Settings, MEDIA_KEYS, KeyName, migrateEnvKeys, keysEncrypted } from './config';
import { PERF, ollamaPolicy, shouldUnload } from './thermal';
import { resolveProvider, checkInternet, Availability } from './modes';
import { RemoteServer, lanAddresses, RemoteDevice } from './remote';
import { ensureTls, shortFingerprint, compactFingerprint } from './tls';
import { listMedia, resolveMediaFile, cloudKeys, generateImage, editImage, MediaEnv, MediaRefusal } from './media';
import { localStatus, imageEngine } from './media';
import { detectHardware, calibrate, Calibration, Hardware } from './media/engine';
import { profileFlags } from './media/profile';
import * as QRCode from 'qrcode';
import { createLogger, closeLogger } from './logger';
import { telemetry } from './telemetry';
import { createRegistry } from './tools';
import { ApprovalGate } from './approval';
import { Agent } from './agent';
import { scheduler } from './scheduler';
import { initVault, writeNote, readNote, listMemories, forgetMemories, vaultRoot } from './vault';
import { setEmbedder } from './tools/memory';
import { stt } from './stt';
import { ollama, gemini, openai } from './providers';
import { tts } from './tts';
import { stripWakeWord } from './lang';
import { mentionsName, wakeAck, addressTerms } from './persona';
import { runPS, psq, haltProcesses } from './ps';
import { runCaptureDemo } from './capture';
import { configureMemDiag, diagnoseMemory, toastText, ramStats, latestReport, type MemReport } from './memdiag';

const log = createLogger('main');
const VERSION = '1.0.0';
const CAPTURE_MODE = process.argv.includes('--capture-screenshots');
const START_HIDDEN = process.argv.includes('--hidden');
const SHUTDOWN_CMD = process.argv.includes('--shutdown'); // "Stop S.A.M.M.I." shortcut of the installed app

app.setAppUserModelId('ai.sammi.desktop');
// Wake-word audio must keep running while the HUD is hidden; the neural-core animation is paused manually instead.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
// Laptop with integrated + discrete GPU: render the HUD on the power-saving GPU (Cool/Balanced) so the
// discrete GPU can idle and stays free for local AI models. Performance mode lets Chromium choose.
const BOOT_THERMAL = (() => { try { return loadSettings().thermalMode; } catch { return 'balanced'; } })();
if (BOOT_THERMAL !== 'performance') app.commandLine.appendSwitch('force_low_power_gpu');

protocol.registerSchemesAsPrivileged([{ scheme: 'sammi-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: false } }]);

if (!CAPTURE_MODE && !app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
if (SHUTDOWN_CMD) { app.quit(); process.exit(0); } // we got the lock → S.A.M.M.I. wasn't running; nothing to stop

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let controlServer: http.Server | null = null;
let shuttingDown = false;
let rendererReady = false;
let lastCameraFrame: { data: string; ts: number } | null = null;
const cameraWaiters: ((d: string) => void)[] = [];
const modelCache: Record<ProviderId, string[]> = { ollama: [], gemini: [], openai: [] };
let ollamaOnline = false;
let internet = true;
let warmedModel = '';
let lastUnload = 0;
let mediaStatus: Awaited<ReturnType<typeof localStatus>> = { comfyui: false, a1111: false, ffmpeg: false, installed: false, engineKind: null, engineDir: null, autoStart: true };
let engineCal: (Calibration & Hardware) | null = null;
let engineInstalling = false;
let pairQr = '';
let tlsError = '';
let remoteSig = '';
let studioAbort: AbortController | null = null;
/** Global emergency stop for automation; falls back if another app owns the first choice. */
const ESTOP_KEYS = ['Control+Alt+Shift+X', 'Control+Alt+F12'];
let estopKey = '';
const startedAt = Date.now();
const controlToken = crypto.randomBytes(16).toString('hex');

const registry = createRegistry();
const gate = new ApprovalGate(loadSettings().approvalTimeoutSec);

function emit(ev: HudEvent) {
  if (win && !win.isDestroyed()) win.webContents.send('hud', ev);
  remote?.push(ev);
}

function availability(): Availability {
  return { ollama: ollamaOnline, gemini: !!getKey('GEMINI_API_KEY'), openai: !!getKey('OPENAI_API_KEY'), internet };
}

// ---------------------------------------------------------------- screen / camera capture
async function foregroundTitle(): Promise<string> {
  const r = await runPS(`Add-Type -Namespace S -Name F -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);'; $b=New-Object System.Text.StringBuilder 512; [void][S.F]::GetWindowText([S.F]::GetForegroundWindow(),$b,512); $b.ToString()`, 5000);
  return r.stdout.trim();
}

async function captureScreen(target: 'active' | 'monitor' = 'monitor', monitor = 0): Promise<string> {
  const display = screen.getAllDisplays()[monitor] ?? screen.getPrimaryDisplay();
  const size = { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) };
  const wasVisible = win?.isVisible() && (win?.getOpacity() ?? 1) > 0;
  try {
    if (target === 'active') {
      const title = await foregroundTitle();
      if (title && !/S\.A\.M\.M\.I/.test(title)) {
        const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: size });
        const s = sources.find((x) => x.name === title) ?? sources.find((x) => title.includes(x.name) || x.name.includes(title));
        if (s && !s.thumbnail.isEmpty()) return 'data:image/jpeg;base64,' + s.thumbnail.toJPEG(85).toString('base64');
      }
    }
    if (wasVisible) { win!.setOpacity(0); await new Promise((r) => setTimeout(r, 120)); }
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    const s = sources.find((x) => x.display_id === String(display.id)) ?? sources[monitor] ?? sources[0];
    if (!s) throw new Error('No screen source available');
    return 'data:image/jpeg;base64,' + s.thumbnail.toJPEG(85).toString('base64');
  } finally {
    if (wasVisible) win?.setOpacity(1);
  }
}

function captureCamera(): Promise<string> {
  if (lastCameraFrame && Date.now() - lastCameraFrame.ts < 3000) return Promise.resolve(lastCameraFrame.data);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Camera did not respond — check camera permission / that no other app is using it.')), 8000);
    cameraWaiters.push((d) => { clearTimeout(t); resolve(d); });
    emit({ type: 'camera-request', payload: null });
  });
}

const agent = new Agent({
  registry, gate, emit: (ev) => hudEmit(ev),
  captureScreen: (t, m) => captureScreen(t, m),
  captureCamera,
  latestScreen: async () => { try { return await captureScreen('active'); } catch { return null; } },
  latestCamera: () => (lastCameraFrame && Date.now() - lastCameraFrame.ts < 5000 ? lastCameraFrame.data : null),
  availability,
});

// ---------------------------------------------------------------- companion app API (LAN; off by default)
const remote: RemoteServer = new RemoteServer({
  key: () => loadSettings().remote.key,
  allowApprovals: () => loadSettings().remote.allowApprovals,
  status: () => ({
    name: 'S.A.M.M.I.', version: VERSION, state: agent.state, telemetry: telemetry.latest, networkMode: loadSettings().networkMode, thermalMode: loadSettings().thermalMode,
    provider: resolveProvider(loadSettings().networkMode, loadSettings().provider, availability()).provider, model: loadSettings().models[loadSettings().provider], pendingApproval: gate.list()[0] ?? null,
  }),
  ask: (text) => agent.handle(text, 'typed'),
  approve: (id, ok) => { if (!gate.list().some((p) => p.id === id)) return false; gate.resolve(id, ok); return true; },
  cancel: () => agent.cancel(),
  listMedia: () => listMedia(60),
  resolveMedia: (f) => resolveMediaFile(f),
  speak: (text, lang) => tts.synth(text, lang),
  log: (m) => log.info(m),
  memory: () => { const s = loadSettings(); return { userName: s.userName, addressAs: s.addressAs, facts: listMemories().map((f) => f.text).slice(0, 80) }; },
  screen: async () => { const img = await captureScreen('monitor'); agent.logEntry({ kind: 'system', text: '📱 Your phone viewed this screen.' }); return img; },
  paired: (ip) => { agent.logEntry({ kind: 'system', text: `📱 Phone paired (${ip})${remote.encrypted ? ' over an encrypted connection' : ''}. It has its own key now (revoke it any time in Settings → Phone App) — that PIN is used up.` }); refreshPairing(true).catch(() => {}); },
  devices: () => loadSettings().remote.devices ?? [],
  addDevice: (d: RemoteDevice) => { const r = loadSettings().remote; updateSettings({ remote: { ...r, devices: [...(r.devices ?? []), d].slice(-20) } }); log.info(`AUDIT remote: paired device ${d.id} "${d.name}" from ${d.ip}`); },
  allowPlain: () => !!loadSettings().remote.allowPlain,
});

/** Keep a fresh pairing PIN + QR code while phone access is on (Settings → Phone App). */
async function refreshPairing(force = false) {
  const r = loadSettings().remote;
  if (!r.enabled || !remote.running) { pairQr = ''; return; }
  const cur = remote.pin;
  const p = !force && cur && cur.expiresAt - Date.now() > 60_000 ? cur : remote.newPin();
  const addr = lanAddresses()[0];
  pairQr = addr ? await QRCode.toDataURL(RemoteServer.pairLink(`http://${addr}:${remote.port}`, p.pin) + (remote.encrypted ? `&fp=${compactFingerprint(remote.fingerprint)}` : ''), { margin: 1, width: 220, color: { dark: '#031018', light: '#e0f7ff' } }) : '';
  emit({ type: 'settings', payload: publicSettings() });
}

async function applyRemote() {
  const r = loadSettings().remote;
  const sig = JSON.stringify({ port: r.port, tls: r.tls !== false });
  if (remote.running && (!r.enabled || sig !== remoteSig)) { remote.stop(); pairQr = ''; log.info('companion API stopped'); }
  if (!r.enabled || remote.running) return;
  remoteSig = sig;
  let tls = null;
  tlsError = '';
  if (r.tls !== false) {
    try { tls = await ensureTls(paths.config, { log: (m) => log.info(m) }); }
    catch (e: any) { tlsError = String(e?.message ?? e); log.error('companion TLS unavailable — falling back to plain HTTP: ' + tlsError); emit({ type: 'toast', payload: 'Phone link encryption is unavailable (' + tlsError.slice(0, 80) + ') — using the unencrypted connection.' }); }
  }
  try {
    const port = await remote.start(r.port, '0.0.0.0', tls);
    log.info(`companion API listening on 0.0.0.0:${port}${remote.encrypted ? ` (HTTPS on ${remote.tlsPort}, certificate ${shortFingerprint(remote.fingerprint)})` : ' (plain HTTP)'}`);
    refreshPairing(true).catch(() => {});
    const addrs = lanAddresses().map((a) => remote.encrypted ? `https://${a}:${remote.tlsPort}` : `http://${a}:${port}`).join('  ');
    agent.logEntry({ kind: 'system', text: `📱 Companion access on: ${addrs || 'port ' + port}${remote.encrypted ? ` · encrypted (certificate ${shortFingerprint(remote.fingerprint)})` : ' · NOT encrypted'}` });
  } catch (e: any) { log.error('companion API failed', e); emit({ type: 'toast', payload: `Companion API could not start on port ${r.port}${r.tls !== false ? ` / ${r.port + 1}` : ''}: ${e.message}` }); }
}

/** Revoke one paired phone (or all with '*'): its token stops working immediately. */
function revokeDevice(id: string) {
  const r = loadSettings().remote;
  const gone = (r.devices ?? []).filter((d) => id === '*' || d.id === id);
  if (!gone.length) return 0;
  updateSettings({ remote: { ...r, devices: (r.devices ?? []).filter((d) => !(id === '*' || d.id === id)) } });
  for (const d of gone) log.info(`AUDIT remote: revoked device ${d.id} "${d.name}"`);
  agent.logEntry({ kind: 'system', text: `📱 Revoked ${gone.length === 1 ? `"${gone[0].name}"` : `${gone.length} phones`} — ${gone.length === 1 ? 'it' : 'they'} can no longer connect until paired again.` });
  return gone.length;
}

// ---------------------------------------------------------------- emergency stop
/** Stop everything S.A.M.M.I. is doing on this PC right now: agent, approvals, automation processes, image jobs, speech. */
function emergencyStop(source: string) {
  const killed = haltProcesses(5000);
  try { studioAbort?.abort('emergency stop'); } catch { /* ignore */ }
  studioAbort = null;
  agent.cancel('emergency stop');
  ttsGen++; ttsChain = Promise.resolve();
  rawEmit({ type: 'stop-speaking', payload: null });
  log.warn(`AUDIT EMERGENCY STOP (${source}): agent cancelled, pending approvals denied, ${killed} tool process(es) killed, new commands blocked for 5 s`);
  agent.logEntry({ kind: 'system', text: `🛑 Emergency stop — everything halted${killed ? ` (${killed} running command${killed === 1 ? '' : 's'} killed)` : ''}. Pending approvals were denied; nothing new runs for 5 seconds.` });
  emit({ type: 'toast', payload: '🛑 Emergency stop — all automation halted' });
}

// ---------------------------------------------------------------- thermal guard + GPU preference
/** GPU selection (integrated vs discrete) is a start-up switch; tell the user when a change needs a restart. */
function applyGpuPreference() {
  const want = loadSettings().thermalMode !== 'performance';
  if (want !== (BOOT_THERMAL !== 'performance')) agent.logEntry({ kind: 'system', text: `HUD rendering will move to the ${want ? 'power-saving (integrated)' : 'high-performance'} GPU after the next restart.` });
}

async function thermalGuard(gpuTemp: number | null | undefined) {
  const s = loadSettings();
  const pol = ollamaPolicy(s.thermalMode, s);
  if (gpuTemp == null || gpuTemp < pol.unloadAtC || Date.now() - lastUnload < 120_000) return;
  const loaded = await ollama.loaded();
  if (!shouldUnload(gpuTemp, pol, loaded.length > 0, lastUnload)) return;
  lastUnload = Date.now();
  const names = await ollama.unloadAll();
  warmedModel = '';
  const msg = `GPU at ${gpuTemp}°C (limit ${pol.unloadAtC}°C in ${s.thermalMode} mode) — unloaded ${names.join(', ')} from VRAM to cool down. It reloads automatically on your next question.`;
  log.warn('thermal guard: ' + msg);
  agent.logEntry({ kind: 'system', text: '🌡 ' + msg });
}

// TTS: every sentence is synthesised by Sammy's voice pipeline (tts.ts) in order; null → HUD falls back to a Windows voice.
const rawEmit = (ev: HudEvent) => emit(ev);
let ttsChain: Promise<void> = Promise.resolve();
let ttsGen = 0;
function hudEmit(ev: HudEvent) {
  if (ev.type === 'speak') {
    const p = ev.payload as { text: string; lang: 'en' | 'bn' };
    const gen = ttsGen;
    const job = tts.synth(p.text, p.lang); // start synthesis now, emit in order
    ttsChain = ttsChain.then(() => job
      .then((a) => { if (gen !== ttsGen) return; rawEmit(a ? { type: 'speak-audio', payload: { ...p, ...a } } : ev); })
      .catch(() => { if (gen === ttsGen) rawEmit(ev); }));
    return;
  }
  if (ev.type === 'stop-speaking') { ttsGen++; ttsChain = Promise.resolve(); }
  rawEmit(ev);
}

// ---------------------------------------------------------------- settings
/** Installed copies have no Start-SAMMI.ps1: start `ollama serve` ourselves (thermal-friendly env) when Ollama is installed but not running. */
let ollamaChild: ChildProcess | null = null;
async function ensureOllama() {
  if (await ollama.available()) return;
  const candidates = [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Ollama', 'ollama.exe'), path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Ollama', 'ollama.exe')];
  const exe = candidates.find((c) => fs.existsSync(c));
  if (!exe) { log.info('Ollama not installed - local AI unavailable (cloud providers still work)'); return; }
  const s = loadSettings();
  const pol = ollamaPolicy(s.thermalMode, s);
  const env = { ...process.env, OLLAMA_KEEP_ALIVE: process.env.OLLAMA_KEEP_ALIVE ?? pol.keepAlive, OLLAMA_NUM_PARALLEL: '1', OLLAMA_MAX_LOADED_MODELS: '1', OLLAMA_FLASH_ATTENTION: '1' };
  try {
    ollamaChild = spawn(exe, ['serve'], { env, windowsHide: true, stdio: 'ignore' });
    ollamaChild.on('exit', () => { ollamaChild = null; });
    log.info(`started Ollama (${exe}, pid ${ollamaChild.pid}) - it will be stopped on shutdown`);
  } catch (e) { log.warn('could not start Ollama: ' + (e as Error).message); }
}

async function refreshModels() {
  ollamaOnline = await ollama.available();
  internet = loadSettings().networkMode === 'offline' ? false : await checkInternet();
  localStatus().then((m) => { mediaStatus = m; }).catch(() => {});
  const [o, g, oa] = await Promise.all([ollama.listModels(), gemini.listModels(), openai.listModels()]);
  modelCache.ollama = o; modelCache.gemini = g; modelCache.openai = oa;
  // Auto-detect: if the configured Ollama model isn't installed, pick the best installed chat model.
  const s = loadSettings();
  if (o.length && !o.includes(s.models.ollama) && !o.includes(s.models.ollama + ':latest')) {
    const chat = o.filter((m) => !/embed|vl|vision|llava|moondream|whisper/i.test(m));
    const pick = ['qwen2.5', 'llama3.2', 'llama3.1', 'qwen3', 'gemma3', 'mistral', 'phi'].map((p) => chat.find((m) => m.startsWith(p))).find(Boolean) ?? chat[0];
    if (pick) { updateSettings({ models: { ...s.models, ollama: pick } }); log.info('auto-selected Ollama model ' + pick); }
  }
  const cur = loadSettings();
  const pol = ollamaPolicy(cur.thermalMode, cur);
  const usesLocal = resolveProvider(cur.networkMode, cur.provider, availability(), 'system').provider === 'ollama';
  if (ollamaOnline && usesLocal && pol.warmOnStart && warmedModel !== cur.models.ollama && o.length) {
    warmedModel = cur.models.ollama;
    agent.logEntry({ kind: 'system', text: `Loading local model ${warmedModel} (keeps ${pol.keepAlive} after last use, ${cur.thermalMode} mode)…` });
    ollama.warm(warmedModel).then((w) => { log.info(`warmed ${warmedModel} in ${w.ms}ms`); agent.logEntry({ kind: 'system', text: w.ok ? `Local model ${warmedModel} ready (${(w.ms / 1000).toFixed(1)}s)` : `Could not load ${warmedModel}` }); }).catch(() => { warmedModel = ''; });
  }
  const embedModel = loadSettings().embedModel;
  setEmbedder(o.some((m) => m.startsWith(embedModel)) ? (texts) => ollama.embed(texts, embedModel) : undefined);
}

function publicSettings(): PublicSettings {
  const s = loadSettings();
  const m = s.media;
  return {
    provider: s.provider, models: s.models, availableModels: modelCache,
    hasKey: { gemini: !!getKey('GEMINI_API_KEY'), openai: !!getKey('OPENAI_API_KEY') },
    sttProvider: s.sttProvider, ttsProvider: s.ttsProvider, ttsVoice: s.ttsVoice, voice: s.voice,
    ttsStatus: { kokoro: tts.kokoroStatus(), openai: !!getKey('OPENAI_API_KEY'), elevenlabs: !!getKey('ELEVENLABS_API_KEY'), order: tts.order('en') }, wakeWord: s.wakeWord, pushToTalk: s.pushToTalk,
    screenVision: s.screenVision, cameraVision: s.cameraVision, language: s.language, hotkey: s.hotkey, ollamaOnline, sttOnline: stt.ready, sttError: stt.error, ttsEngine: tts.lastEngine, ttsError: tts.lastError,
    networkMode: s.networkMode, thermalMode: s.thermalMode, internet,
    effectiveProvider: resolveProvider(s.networkMode, s.provider, availability(), 'chat').provider,
    perf: PERF[s.thermalMode], ollamaKeepAlive: s.ollamaKeepAlive, ollamaNumCtx: s.ollamaNumCtx, gpuUnloadTempC: s.gpuUnloadTempC,
    mediaKeys: cloudKeys(),
    media: { engine: m.engine, localImage: m.localImage, comfyUrl: m.comfyUrl, a1111Url: m.a1111Url, cloudImage: m.cloudImage, cloudVideo: m.cloudVideo, negativePrompt: m.negativePrompt, style: m.style, width: m.width, height: m.height, videoSeconds: m.videoSeconds, localStatus: mediaStatus,
      autoStartLocal: m.autoStartLocal, freeOnline: m.freeOnline, localEngineDir: m.localEngineDir, defaultEngineDir: paths.engines, installing: engineInstalling,
      quality: m.quality, aspect: m.aspect, mature: m.mature, matureConfirmedAt: m.matureConfirmedAt, profile: m.profile ?? 'auto', installEngine: m.installEngine ?? 'comfyui', steps: m.steps,
      calibration: engineCal ? { gpu: engineCal.gpu, vramMB: engineCal.vramMB, ramGB: engineCal.ramGB, profile: engineCal.profile, checkpoint: engineCal.checkpoint, width: engineCal.width, height: engineCal.height, steps: engineCal.steps, flags: engineCal.flags } : null },
    remote: { enabled: s.remote.enabled, port: s.remote.port, key: s.remote.key, allowApprovals: s.remote.allowApprovals, addresses: lanAddresses(), pin: remote.pin?.pin, pinExpiresAt: remote.pin?.expiresAt, qr: pairQr,
      tls: s.remote.tls !== false, allowPlain: !!s.remote.allowPlain, encrypted: remote.encrypted, tlsPort: remote.tlsPort, fingerprint: remote.encrypted ? shortFingerprint(remote.fingerprint) : '', tlsError,
      devices: (s.remote.devices ?? []).map((d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, ip: d.ip, lastSeen: remote.lastSeen(d.id) || undefined })) },
    estopHotkey: estopKey,
    userName: s.userName, addressAs: s.addressAs, location: s.location,
    firstRunDone: s.firstRunDone, packaged: PACKAGED, voiceInstalled: stt.installed(), mediaDir: paths.media,
  };
}

// ---------------------------------------------------------------- window / tray / hotkeys
function iconPath(name = 'icon.png') { return path.join(paths.assets, name); }

function createWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1360, Math.round(wa.width * 0.86));
  const height = Math.min(860, Math.round(wa.height * 0.88));
  win = new BrowserWindow({
    width, height, x: wa.x + Math.round((wa.width - width) / 2), y: wa.y + Math.round((wa.height - height) / 2),
    // Opaque obsidian window: nothing on the desktop bleeds through, and the compositor skips per-pixel alpha blending.
    frame: false, transparent: false, resizable: true, hasShadow: true, show: false, backgroundColor: '#030812',
    title: 'S.A.M.M.I.', icon: iconPath(), alwaysOnTop: !CAPTURE_MODE, skipTaskbar: false, minWidth: 900, minHeight: 600,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, sandbox: true },
  });
  win.setAlwaysOnTop(!CAPTURE_MODE, 'floating');
  win.loadFile(path.join(paths.renderer, 'index.html'), { query: CAPTURE_MODE ? { capture: '1' } : {} });
  win.once('ready-to-show', () => { if (!START_HIDDEN) { win?.show(); win?.focus(); } });
  win.on('close', (e) => { if (!shuttingDown) { e.preventDefault(); win?.hide(); } });
  // Pause the neural-core animation whenever nobody can see it (hidden, minimised).
  const vis = (v: boolean) => () => emit({ type: 'visibility', payload: v });
  win.on('hide', vis(false)); win.on('minimize', vis(false)); win.on('show', vis(true)); win.on('restore', vis(true));
  win.webContents.on('console-message', (_e, level, message, line, source) => { if (level >= 2) log.warn(`renderer ${level === 3 ? 'error' : 'warn'}: ${message} (${path.basename(source)}:${line})`); });
  win.webContents.on('render-process-gone', (_e, d) => log.error('renderer gone: ' + d.reason));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
}

function toggleWindow(forceShow = false) {
  if (!win) return;
  if (win.isVisible() && win.isFocused() && !forceShow) win.hide();
  else { win.show(); win.focus(); }
}

function registerHotkeys() {
  globalShortcut.unregisterAll();
  const s = loadSettings();
  const tryReg = (acc: string, fn: () => void) => { try { return globalShortcut.register(acc, fn); } catch { return false; } };
  let ok = tryReg(s.hotkey, () => toggleWindow());
  if (!ok) { ok = tryReg('Control+Alt+Space', () => toggleWindow()); log.warn(`hotkey ${s.hotkey} unavailable (used by another app) → Ctrl+Alt+Space ${ok ? 'registered' : 'failed'}`); emit({ type: 'toast', payload: `${s.hotkey} is taken by another app — using Ctrl+Alt+Space` }); }
  tryReg('Alt+Shift+S', () => { toggleWindow(true); emit({ type: 'listen', payload: 'toggle' }); });
  estopKey = ESTOP_KEYS.find((k) => tryReg(k, () => emergencyStop('hotkey ' + k))) ?? '';
  if (estopKey) log.info(`emergency stop hotkey: ${estopKey}`);
  else { log.warn('emergency stop hotkey unavailable (taken by another app) — use the tray menu or the Stop button'); emit({ type: 'toast', payload: 'Emergency-stop hotkey is taken by another app — use the tray menu Emergency stop.' }); }
}

function createTray() {
  const img = nativeImage.createFromPath(iconPath('tray.png'));
  tray = new Tray(img.isEmpty() ? nativeImage.createFromPath(iconPath()) : img);
  tray.setToolTip('S.A.M.M.I. — Alt+Space to summon');
  const menu = Menu.buildFromTemplate([
    { label: 'Show / Hide HUD   (Alt+Space)', click: () => toggleWindow() },
    { label: 'Talk now   (Alt+Shift+S)', click: () => { toggleWindow(true); emit({ type: 'listen', payload: 'toggle' }); } },
    { label: '🛑 Emergency stop   (Ctrl+Alt+Shift+X)', click: () => emergencyStop('tray') },
    { type: 'separator' },
    { label: 'Open Memory Vault', click: () => shell.openPath(paths.vault) },
    { label: 'Open Logs', click: () => shell.openPath(paths.logs) },
    { label: 'Open Guide', click: () => shell.openPath(paths.guide) },
    { label: 'Open Media folder', click: () => shell.openPath(ensureDir(paths.media)) },
    { label: 'Unload local models (free VRAM)', click: () => { ollama.unloadAll().then((n) => { warmedModel = ''; agent.logEntry({ kind: 'system', text: n.length ? `⏏ Unloaded ${n.join(', ')} — GPU memory freed.` : 'No local models were loaded.' }); }).catch(() => {}); } },
    { type: 'separator' },
    { label: 'Stop / Shutdown S.A.M.M.I.', click: () => shutdown('tray') },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => toggleWindow());
}

// ---------------------------------------------------------------- profile + image engine helpers
/** Keep the user's profile in the Markdown vault (preferences/profile.md) so every model sees it. */
function saveProfileNote() {
  const s = loadSettings();
  if (!s.userName.trim()) return;
  const body = [
    '# User profile', '',
    `- Name: ${s.userName.trim()}`,
    `- Call them: ${s.addressAs || s.userName.trim().split(/\s+/)[0]} (by mood: everyday chat / orders / playful moments)`,
    `- Home city: ${s.location}`,
    '- Calls the assistant: Sammy (also Sammi, Sami, S.A.M.M.I., স্যামি)', '',
  ].join('\n');
  try {
    let cur = '';
    try { cur = readNote('preferences/profile.md').content; } catch { /* new */ }
    if (!cur.includes(body.trim())) writeNote('preferences/profile.md', body, { overwrite: true, tags: ['profile'] });
  } catch (e) { log.warn('profile note: ' + (e as Error).message); }
}

async function calibrateEngine() {
  const hw = await detectHardware();
  engineCal = { ...hw, ...calibrate(hw) };
  log.info(`image engine calibration: ${hw.gpu} ${hw.vramMB} MB VRAM, ${hw.ramGB} GB RAM → ${engineCal.profile} (${engineCal.checkpoint}, ${engineCal.width}px, ${engineCal.steps} steps)`);
}

// ---------------------------------------------------------------- Studio panel (advanced image controls)
const dataUrlBuf = (u: unknown): Buffer | undefined => {
  const m = typeof u === 'string' ? u.match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/) : null;
  return m ? Buffer.from(m[2], 'base64') : undefined;
};

async function studioEnv(signal: AbortSignal): Promise<MediaEnv> {
  const s = loadSettings();
  return {
    mode: s.networkMode, internet: s.networkMode === 'offline' ? false : await checkInternet(), signal, lang: s.language === 'bn' ? 'bn' : 'en',
    note: (t) => emit({ type: 'studio', payload: { status: t } }),
    freeGpu: async () => { const n = await ollama.unloadAll().catch(() => [] as string[]); if (n.length) { warmedModel = ''; emit({ type: 'studio', payload: { status: `Freed GPU memory (unloaded ${n.join(', ')}).` } }); } },
  };
}

/** One Studio job: txt2img / img2img / inpaint / outpaint with the user's sampler, steps, CFG, seed and profile. */
async function studioGenerate(q: any): Promise<{ ok: boolean; item?: MediaItem; message: string; refused?: boolean; quality?: unknown }> {
  if (studioAbort) return { ok: false, message: 'A Studio picture is already being made — wait for it or press Cancel.' };
  const ac = new AbortController();
  studioAbort = ac;
  const num = (v: unknown) => (v === '' || v == null || !Number.isFinite(Number(v)) ? undefined : Number(v));
  const mode = ['txt2img', 'img2img', 'inpaint', 'outpaint'].includes(q?.mode) ? q.mode : 'txt2img';
  const common = { negative_prompt: typeof q?.negative === 'string' && q.negative.trim() ? q.negative.slice(0, 1000) : undefined, sampler: q?.sampler || undefined, scheduler: q?.scheduler || undefined, steps: num(q?.steps), cfg: num(q?.cfg), seed: num(q?.seed), profile: q?.profile || undefined };
  const prompt = String(q?.prompt ?? '').trim().slice(0, 2000);
  try {
    if (prompt.length < 2) return { ok: false, message: 'Describe the picture first.' };
    const env = await studioEnv(ac.signal);
    log.info(`studio ${mode}: ${prompt.slice(0, 120)}`);
    if (mode === 'txt2img') {
      const out = await generateImage({ prompt, ...common, aspect: q?.aspect || undefined, quality: q?.quality || undefined, engine: ['auto', 'local', 'cloud'].includes(q?.engine) ? q.engine : undefined }, env);
      agent.logEntry({ kind: 'system', text: out.item.prompt, tool: 'Media Studio · Studio', media: out.item });
      return { ok: true, item: out.item, quality: out.quality, message: `Done with the ${out.how}${out.quality.actual ? ` · ${out.quality.actual.width}×${out.quality.actual.height}` : ''}.` };
    }
    const refId = typeof q?.ref === 'string' ? q.ref : '';
    const data = refId ? getReference(refId) ?? undefined : dataUrlBuf(q?.data);
    if (refId && !data) return { ok: false, message: 'That reference picture has expired. Choose it again.' };
    const file = typeof q?.file === 'string' && q.file ? q.file : undefined;
    if (!data && !(file && resolveMediaFile(file))) return { ok: false, message: 'Pick a reference picture from the history or your PC first.' };
    const out = await editImage({ mode, prompt, ...common, file: data ? undefined : file, data, mask: dataUrlBuf(q?.mask), pad: q?.pad, strength: num(q?.strength), quality: q?.quality || undefined }, env);
    agent.logEntry({ kind: 'system', text: out.item.prompt, tool: 'Media Studio · Studio', media: out.item });
    return { ok: true, item: out.item, quality: out.quality, message: `Done${out.quality.actual ? ` · ${out.quality.actual.width}×${out.quality.actual.height}` : ''}.` };
  } catch (e: any) {
    if (e instanceof MediaRefusal) { log.info(`studio refused (${e.reason})`); return { ok: false, refused: true, message: e.say }; }
    if (ac.signal.aborted) return { ok: false, message: 'Cancelled.' };
    log.warn('studio failed: ' + (e?.message ?? e));
    return { ok: false, message: String(e?.message ?? e).slice(0, 300) };
  } finally { if (studioAbort === ac) studioAbort = null; }
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.handle('submit-text', (_e, text: string, source: 'typed' | 'voice') => { agent.handle(text, source); });
  ipcMain.handle('submit-audio', async (_e, wav: ArrayBuffer, mode: 'ptt' | 'wake') => {
    const buf = Buffer.from(wav);
    const t0 = Date.now();
    const r = await stt.transcribe(buf);
    log.info(`stt ${Date.now() - t0}ms (${mode}): ${r.text}`);
    let text = r.text.trim();
    let triggered = mode === 'ptt';
    if (mode === 'wake') {
      const cmd = stripWakeWord(text);
      if (cmd !== null) { triggered = true; text = cmd; }
      else if (gate.hasPending() && /^(yes|no|approve|deny|cancel|haan|ha|na|হ্যাঁ|না)/i.test(text)) triggered = true; // answer approvals without wake word
      else if (mentionsName(text) && text.split(/\s+/).length <= 10) triggered = true; // "you're Sammy", "thanks Sammi" — her name anywhere in a short sentence
      else if (agent.state === 'speaking' && text.length > 2) triggered = false;
    }
    if (triggered && text && !/^\[?(blank_audio|music|silence)\]?$/i.test(text)) agent.handle(text, 'voice');
    else if (triggered && !text && mode === 'wake') agent.say(wakeAck(r.lang, addressTerms(loadSettings().userName, loadSettings().addressAs)), r.lang);
    return { text, lang: r.lang, triggered };
  });
  ipcMain.handle('vision-frame', (_e, _kind: string, dataUrl: string) => {
    lastCameraFrame = { data: dataUrl, ts: Date.now() };
    while (cameraWaiters.length) cameraWaiters.shift()!(dataUrl);
  });
  ipcMain.handle('approval', (_e, id: string, approved: boolean) => { gate.resolve(id, approved); });
  ipcMain.handle('cancel', () => agent.cancel());
  ipcMain.handle('get-settings', () => publicSettings());
  ipcMain.handle('update-settings', async (_e, patch: Partial<Settings>) => applySettingsPatch(patch));
  // "Test Sammy's Voice": synthesise a sample with the current engine + pitch/rate and play it in the HUD.
  ipcMain.handle('tts-preview', async (_e, lang: 'en' | 'bn' = 'en') => {
    const line = lang === 'bn' ? 'হুম, এই তো আমি — স্যামি। কেমন লাগছে আমার গলা?' : "Mm, hey you. It's Sammy — low, slow, and very much at your service. Like what you hear?";
    ttsGen++; ttsChain = Promise.resolve(); rawEmit({ type: 'stop-speaking', payload: null });
    const a = await tts.synth(line, lang);
    rawEmit(a ? { type: 'speak-audio', payload: { text: line, lang, ...a } } : { type: 'speak', payload: { text: line, lang, interruptible: true } });
    return { engine: a?.engine ?? 'system' };
  });
  ipcMain.handle('set-api-key', async (_e, provider: string, key: string) => {
    const name: KeyName | undefined = provider === 'brave' ? 'BRAVE_API_KEY' : provider === 'elevenlabs' ? 'ELEVENLABS_API_KEY' : MEDIA_KEYS[provider];
    if (!name) throw new Error('unknown provider ' + provider);
    setEnvKey(name, key.trim());
    await refreshModels();
    const ps = publicSettings(); emit({ type: 'settings', payload: ps });
    return ps;
  });
  ipcMain.handle('open-media', async (_e, file: string, reveal: boolean) => {
    const full = resolveMediaFile(file);
    if (!full) return;
    if (reveal) shell.showItemInFolder(full); else await shell.openPath(full);
  });
  ipcMain.handle('memory-report', async () => { const rep = await diagnoseMemory(); return { ...rep, series: ramStats.series(60), snoozedUntil: scheduler.ramSnoozedUntil }; });
  ipcMain.handle('snooze-ram', (_e, minutes: number) => { const until = scheduler.snoozeRam(Number(minutes) || 0); agent.logEntry({ kind: 'system', text: until ? `🔕 RAM alerts snoozed until ${new Date(until).toLocaleTimeString()}.` : '🔔 RAM alerts back on.' }); return until; });
  ipcMain.handle('optimize-memory', async () => {
    const before = latestReport();
    const n = await ollama.unloadAll(); warmedModel = '';
    try { await imageEngine.unload(); } catch { /* not running */ }
    await new Promise((r) => setTimeout(r, 2500));
    const after = await diagnoseMemory();
    const freed = before ? Math.round((before.ram.usedGB - after.ram.usedGB) * 10) / 10 : null;
    agent.logEntry({ kind: 'system', text: n.length ? `⏏ Unloaded ${n.join(', ')}.${freed != null ? ` RAM ${before!.ram.usedGB} → ${after.ram.usedGB} GB.` : ''} No other apps were touched.` : 'Nothing of mine was loaded. The memory is used by other programs.' });
    return { ...after, series: ramStats.series(60), unloaded: n };
  });
  ipcMain.handle('unload-models', async () => { const n = await ollama.unloadAll(); warmedModel = ''; agent.logEntry({ kind: 'system', text: n.length ? `⏏ Unloaded ${n.join(', ')} — GPU memory freed.` : 'No local models were loaded.' }); return n; });
  ipcMain.handle('open-media-folder', async () => { await shell.openPath(ensureDir(paths.media)); });
  ipcMain.handle('open-external', async (_e, url: string) => { if (/^https?:\/\//.test(url)) await shell.openExternal(url); });
  ipcMain.handle('complete-first-run', async (_e, patch: Partial<Settings>) => { await applySettingsPatch({ ...patch, firstRunDone: true }); log.info('first-run wizard completed'); return publicSettings(); });
  ipcMain.handle('regenerate-remote-key', async () => { updateSettings({ remote: { ...loadSettings().remote, key: require('crypto').randomBytes(9).toString('base64url') } }); const ps = publicSettings(); emit({ type: 'settings', payload: ps }); return ps; });
  ipcMain.handle('install-voice', async () => {
    const script = path.join(paths.scripts, 'Setup-Voice.ps1');
    if (!fs.existsSync(script)) return { ok: false, message: 'Setup-Voice.ps1 not found.' };
    execFile('powershell.exe', ['-NoProfile', '-Command', `Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','"${script}"','-Target','"${paths.venv}"'`], { windowsHide: true });
    return { ok: true, message: 'Voice engine setup opened in a new window. Restart S.A.M.M.I. when it finishes.' };
  });
  ipcMain.handle('refresh-models', async () => { await refreshModels(); return publicSettings(); });
  ipcMain.handle('calibrate-image-engine', async () => { await calibrateEngine(); imageEngine.installs(true); mediaStatus = await localStatus(); return publicSettings(); });
  ipcMain.handle('new-pairing-pin', async () => { await refreshPairing(true); return publicSettings(); });
  ipcMain.handle('memory-action', async (_e, action: 'list' | 'open' | 'export' | 'forget-all') => {
    if (action === 'list') return { ok: true, facts: listMemories().map((f) => ({ text: f.text, note: f.note })) };
    if (action === 'open') { await shell.openPath(vaultRoot()); return { ok: true, message: 'Opened the memory vault' }; }
    if (action === 'export') {
      const dest = path.join(app.getPath('documents'), `S.A.M.M.I-memory-${new Date().toISOString().slice(0, 10)}.zip`);
      await runPS(`Compress-Archive -Path ${psq(path.join(vaultRoot(), '*'))} -DestinationPath ${psq(dest)} -Force`);
      log.info('memory exported to ' + dest);
      shell.showItemInFolder(dest);
      return { ok: true, message: 'Memory exported to ' + dest };
    }
    if (action === 'forget-all') { const r = forgetMemories('*'); log.info(`AUDIT memory: forgot ${r.removed.length} fact(s) from the HUD`); return { ok: true, message: r.removed.length ? `Forgot ${r.removed.length} fact(s) — a copy is in vault/${r.archive}` : 'Nothing was remembered yet' }; }
    return { ok: false, message: 'unknown action' };
  });
  ipcMain.handle('install-image-engine', async (_e, dir?: string, engine?: string, acceptUnverified?: boolean) => {
    const script = path.join(paths.scripts, 'Setup-ImageEngine.ps1');
    if (!fs.existsSync(script)) return { ok: false, message: 'Setup-ImageEngine.ps1 not found.' };
    if (engineInstalling) return { ok: false, message: 'The image engine setup is already running.' };
    const kind = engine === 'forge' ? 'forge' : 'comfyui';
    // Forge's official package has no published checksum: only run it after the user accepted that in the HUD dialog
    if (kind === 'forge' && !acceptUnverified) return { ok: false, message: 'Forge was not installed: its package has no published checksum and that was not accepted.' };
    const target = (dir && dir.trim()) || loadSettings().media.localEngineDir || paths.engines;
    updateSettings({ media: { ...loadSettings().media, localEngineDir: target, installEngine: kind } });
    engineInstalling = true; emit({ type: 'settings', payload: publicSettings() });
    const name = kind === 'forge' ? 'Stable Diffusion WebUI Forge' : 'ComfyUI';
    agent.logEntry({ kind: 'system', text: `🎨 Installing the local image engine (${name}, calibrated for ${engineCal?.gpu ?? 'your GPU'}) into ${kind === 'forge' ? path.join(target, 'Forge') : target} — about 4 GB; progress shows in the setup window.` });
    if (kind === 'forge') log.info('AUDIT image engine: user accepted installing the Forge package without a published checksum (size-checked, SHA-256 recorded)');
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-InstallDir', target, '-Engine', kind, '-Yes', ...(kind === 'forge' ? ['-AcceptUnverifiedForge'] : [])];
    const child = spawn('powershell.exe', args, { windowsHide: false, detached: false, stdio: 'ignore' });
    child.on('exit', async () => {
      engineInstalling = false; imageEngine.installs(true); mediaStatus = await localStatus().catch(() => mediaStatus);
      agent.logEntry({ kind: 'system', text: mediaStatus.installed ? '🎨 Local image engine installed and registered — it starts automatically when you ask for an image, and unloads from the GPU when idle.' : '🎨 The image engine setup closed before finishing — run it again any time from Settings → Media Studio.' });
      emit({ type: 'settings', payload: publicSettings() });
    });
    return { ok: true, message: `${name} setup is running in its own window (about 4 GB download).` };
  });
  ipcMain.handle('revoke-device', async (_e, id: string) => { const n = revokeDevice(String(id ?? '')); const ps = publicSettings(); emit({ type: 'settings', payload: ps }); return { ok: n > 0, removed: n, settings: ps }; });
  ipcMain.handle('emergency-stop', async () => { emergencyStop('HUD'); return true; });
  ipcMain.handle('studio-history', async () => listMedia(80).filter((m) => m.kind === 'image'));
  // Reference pictures: the main process opens the picker and reads the file, so the privacy exclusion is enforced here.
  ipcMain.handle('pick-reference', async () => {
    try { purgeReferences(loadSettings().privacy.referenceRetentionHours); } catch { /* best effort */ }
    const r = win ? await dialog.showOpenDialog(win, { title: 'Choose a reference picture', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] })
      : await dialog.showOpenDialog({ title: 'Choose a reference picture', properties: ['openFile'], filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true, message: '' };
    try {
      const s = addReference(r.filePaths[0]);
      log.info(`reference picture stored: ${s.id} (${s.width}x${s.height}, ${s.bytes} bytes)`);
      return { ok: true, ref: s.id, url: s.dataUrl, label: s.name, width: s.width, height: s.height, message: '' };
    } catch (e: any) {
      if (e instanceof ReferenceError) { log.info('reference refused: ' + e.message); return { ok: false, message: e.message }; }
      return { ok: false, message: String(e?.message ?? e).slice(0, 200) };
    }
  });
  ipcMain.handle('studio-cancel', async () => { studioAbort?.abort('cancelled'); studioAbort = null; return true; });
  ipcMain.handle('studio-generate', async (_e, q: any) => studioGenerate(q));
  ipcMain.on('hide', () => win?.hide());
  ipcMain.on('shutdown', () => shutdown('hud'));
  ipcMain.on('speaking-done', () => agent.speakingDone());
  ipcMain.on('renderer-ready', () => { rendererReady = true; emit({ type: 'settings', payload: publicSettings() }); });
}

async function applySettingsPatch(patch: Partial<Settings>): Promise<PublicSettings> {
  const allowed: (keyof Settings)[] = ['provider', 'models', 'sttProvider', 'ttsProvider', 'ttsVoice', 'voice', 'wakeWord', 'pushToTalk', 'screenVision', 'cameraVision', 'language', 'hotkey', 'userName', 'addressAs', 'location',
    'networkMode', 'thermalMode', 'ollamaKeepAlive', 'ollamaNumCtx', 'gpuUnloadTempC', 'media', 'remote', 'firstRunDone'];
  const clean: any = {};
  for (const k of allowed) if (k in patch) clean[k] = (patch as any)[k];
  if (clean.remote) {
    delete clean.remote.key; delete clean.remote.devices; // keys / paired devices change only through their own actions
    clean.remote.port = Math.max(1024, Math.min(65534, Number(clean.remote.port ?? loadSettings().remote.port)));
    for (const k of ['tls', 'allowPlain', 'allowApprovals', 'enabled']) if (k in clean.remote) clean.remote[k] = !!clean.remote[k];
    if (clean.remote.allowPlain === true && !loadSettings().remote.allowPlain) log.info('AUDIT remote: unencrypted (legacy) phone connections ALLOWED by the user');
    if (clean.remote.tls === false && loadSettings().remote.tls !== false) log.info('AUDIT remote: phone link encryption turned OFF by the user');
  }
  if (clean.networkMode && !['offline', 'online', 'hybrid'].includes(clean.networkMode)) delete clean.networkMode;
  if (clean.thermalMode && !['cool', 'balanced', 'performance'].includes(clean.thermalMode)) delete clean.thermalMode;
  const before = loadSettings();
  if (clean.media) {
    const md = clean.media;
    if (md.quality && !['draft', 'standard', 'high', 'ultra'].includes(md.quality)) delete md.quality;
    if (md.aspect && !/^\d+(\.\d+)?:\d+(\.\d+)?$/.test(md.aspect)) delete md.aspect;
    if (md.profile && !['auto', 'lowvram', 'balanced', 'quality'].includes(md.profile)) delete md.profile;
    if (md.installEngine && !['comfyui', 'forge'].includes(md.installEngine)) delete md.installEngine;
    // mature mode: only via the HUD's explicit 18+ confirmation, always audit-logged
    if (md.mature === true && !before.media.mature) {
      if (!md.matureConfirmedAt) delete md.mature;
      else { md.matureConfirmedAt = new Date().toISOString(); log.info('AUDIT mature mode ENABLED by the user (18+ confirmed in the HUD)'); }
    } else if (md.mature === false && before.media.mature) log.info('AUDIT mature mode disabled');
  }
  const prev = { hotkey: before.hotkey, thermal: before.thermalMode, mode: before.networkMode, remote: JSON.stringify(before.remote) };
  updateSettings(clean);
  const now = loadSettings();
  if (clean.hotkey && clean.hotkey !== prev.hotkey) registerHotkeys();
  if (now.thermalMode !== prev.thermal) {
    log.info(`thermal mode ${prev.thermal} → ${now.thermalMode}`);
    applyGpuPreference();
    if ((prev.thermal === 'cool') !== (now.thermalMode === 'cool')) stt.restart().catch(() => {}); // CPU ↔ GPU speech engine
    if (now.thermalMode === 'cool') { ollama.unloadAll().then((n) => { warmedModel = ''; if (n.length) agent.logEntry({ kind: 'system', text: `❄ Cool mode: unloaded ${n.join(', ')} from VRAM; it loads on demand.` }); }).catch(() => {}); }
    telemetry.setInterval(now.thermalMode === 'cool' ? Math.max(3000, now.telemetryIntervalMs) : now.telemetryIntervalMs);
  }
  if (now.networkMode !== prev.mode) {
    log.info(`network mode ${prev.mode} → ${now.networkMode}`);
    agent.logEntry({ kind: 'system', text: now.networkMode === 'offline' ? '🔒 Offline mode: local model, local voice, local vault and local media only — nothing leaves this PC.' : now.networkMode === 'online' ? '🌐 Online mode: cloud models, live web search and cloud media.' : '⚡ Hybrid mode: local model for PC tasks, cloud + web when available.' });
    await refreshModels().catch(() => {});
  }
  if (JSON.stringify(now.remote) !== prev.remote) await applyRemote();
  if (clean.userName !== undefined || clean.addressAs !== undefined || clean.location !== undefined) saveProfileNote();
  if (clean.media?.localEngineDir !== undefined) imageEngine.installs(true);
  const ps = publicSettings();
  emit({ type: 'settings', payload: ps });
  return ps;
}

// ---------------------------------------------------------------- local control API (used by Start/Stop scripts)
function startControlServer() {
  const port = loadSettings().controlPort;
  ensureDir(paths.run);
  fs.writeFileSync(path.join(paths.run, 'control.token'), controlToken);
  controlServer = http.createServer((req, res) => {
    const json = (code: number, o: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const authed = req.headers['x-sammi-token'] === controlToken;
    if (req.method === 'GET' && req.url === '/health') {
      return json(200, { ok: true, name: 'S.A.M.M.I.', version: VERSION, pid: process.pid, uptimeSec: Math.round((Date.now() - startedAt) / 1000), provider: loadSettings().provider, model: loadSettings().models[loadSettings().provider], ollama: ollamaOnline, stt: stt.ready, tools: registry.names().length, rendererReady, state: agent.state });
    }
    if (!authed) return json(401, { error: 'token required' });
    if (req.method === 'POST' && req.url === '/shutdown') { json(200, { ok: true }); setTimeout(() => shutdown('control-api'), 50); return; }
    if (req.method === 'POST' && req.url === '/show') { toggleWindow(true); return json(200, { ok: true }); }
    if (req.method === 'POST' && req.url === '/ask') {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => { try { agent.handle(JSON.parse(body).text, 'typed'); json(200, { ok: true }); } catch { json(400, { error: 'bad body' }); } });
      return;
    }
    json(404, { error: 'not found' });
  });
  controlServer.on('error', (e) => log.error('control server', e));
  controlServer.listen(port, '127.0.0.1', () => log.info(`control API on 127.0.0.1:${port}`));
}

function writePid() {
  ensureDir(paths.run);
  fs.writeFileSync(path.join(paths.run, 'sammi.pid'), String(process.pid));
}

// ---------------------------------------------------------------- shutdown
async function shutdown(source: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  const t0 = Date.now();
  log.info(`shutdown requested by ${source}`);
  try { emit({ type: 'toast', payload: 'S.A.M.M.I. shutting down…' }); } catch { /* ignore */ }
  try { agent.cancel('shutdown'); } catch { /* ignore */ }
  try { remote.stop(); } catch { /* ignore */ }
  telemetry.stop();
  scheduler.stop();
  await stt.stop();
  await tts.stop();
  try { imageEngine.stop(); } catch { /* ignore */ }
  if (ollamaChild?.pid) { try { execFileSync('taskkill', ['/T', '/F', '/PID', String(ollamaChild.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ } }
  globalShortcut.unregisterAll();
  controlServer?.close();
  tray?.destroy();
  for (const f of ['sammi.pid', 'control.token', 'ready']) { try { fs.unlinkSync(path.join(paths.run, f)); } catch { /* ignore */ } }
  log.info(`shutdown complete in ${Date.now() - t0} ms (workers, scheduler, telemetry, hotkeys, tray stopped)`);
  closeLogger();
  try { win?.destroy(); } catch { /* ignore */ }
  // All our resources are released; don't wait on Chromium's GPU/renderer teardown.
  setTimeout(() => process.exit(0), 250);
  app.exit(0);
}

// ---------------------------------------------------------------- boot
app.on('second-instance', (_e, argv) => { if (argv.includes('--shutdown')) shutdown('stop-shortcut'); else toggleWindow(true); });
app.on('window-all-closed', () => { /* keep running in tray */ });
app.on('before-quit', () => { if (!shuttingDown) shutdown('before-quit'); });
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (e) => log.error('uncaught', e));
process.on('unhandledRejection', (e) => log.error('unhandledRejection', e));

app.whenReady().then(async () => {
  log.info(`S.A.M.M.I. ${VERSION} starting (pid ${process.pid}) capture=${CAPTURE_MODE}`);
  initVault();
  try { const moved = migrateEnvKeys(); log.info(`API keys: ${keysEncrypted() ? 'encrypted with Windows DPAPI' : 'plain .env (encryption unavailable)'}${moved ? ` — moved ${moved} key(s) out of .env` : ''}`); } catch (e) { log.warn('key migration failed: ' + (e as Error).message); }
  loadSettings();
  saveProfileNote();
  imageEngine.log = (m) => log.info(m);
  imageEngine.extraDirs = () => [loadSettings().media.localEngineDir];
  imageEngine.prefer = () => loadSettings().media.localImage;
  imageEngine.extraArgs = (e) => profileFlags(loadSettings().media.profile, e.kind, e.args);
  // Allow mic / camera / screen for our own HUD only
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(wc.getURL().startsWith('file:') && ['media', 'display-capture', 'notifications', 'clipboard-read'].includes(perm)));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => !!wc?.getURL().startsWith('file:') && ['media', 'display-capture', 'notifications', 'clipboard-read'].includes(perm));

  // Gallery files for the Media Studio cards: sammi-media://media/<file> → outputs/media/<file>
  protocol.handle('sammi-media', (req) => {
    const file = resolveMediaFile(new URL(req.url).pathname.replace(/^\/+/, ''));
    if (!file) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString(), { headers: req.headers });
  });

  registerIpc();
  configureMemDiag({
    ownPids: () => ({ sammi: app.getAppMetrics().map((m) => m.pid), imageEngine: imageEngine.pid ? [imageEngine.pid] : [] }),
    loadedModels: () => ollama.loaded(),
  });
  // Temporary reference pictures expire after privacy.referenceRetentionHours (checked at start and hourly).
  const purgeRefs = () => { try { const n = purgeReferences(loadSettings().privacy.referenceRetentionHours); if (n) log.info(`removed ${n} expired reference picture(s)`); } catch { /* best effort */ } };
  purgeRefs();
  setInterval(purgeRefs, 3600_000).unref();
  createWindow();

  if (CAPTURE_MODE) {
    await new Promise<void>((r) => win!.webContents.once('did-finish-load', () => r()));
    telemetry.start(1000);
    telemetry.on('telemetry', (t) => emit({ type: 'telemetry', payload: t }));
    await refreshModels().catch(() => {});
    await calibrateEngine().catch(() => {});
    await runCaptureDemo(win!, emit, () => ({ ...publicSettings(), sttOnline: stt.installed() }), path.join(paths.guide, 'images'), { media: listMedia().find((m) => m.kind === 'video') ?? listMedia()[0], snoozeState: () => scheduler.ramSnoozedUntil, verifyFile: path.join(paths.logs, 'capture-verify.json') });
    shuttingDown = true;
    telemetry.stop();
    app.exit(0);
    return;
  }

  writePid();
  startControlServer();
  createTray();
  registerHotkeys();

  const st0 = loadSettings();
  telemetry.start(st0.thermalMode === 'cool' ? Math.max(3000, st0.telemetryIntervalMs) : st0.telemetryIntervalMs);
  telemetry.on('telemetry', (t) => {
    scheduler.onTelemetry(t);
    thermalGuard(t.gpu?.temp).catch(() => {});
    if (win?.isVisible() && !win.isMinimized()) emit({ type: 'telemetry', payload: t });
  });
  log.info(`HUD GPU: ${BOOT_THERMAL === 'performance' ? 'Chromium default' : 'power-saving (force_low_power_gpu)'} · thermal ${BOOT_THERMAL}`);
  applyRemote().catch(() => {});

  scheduler.start();
  scheduler.on('reminder', (r) => {
    new Notification({ title: '⏰ S.A.M.M.I. reminder', body: r.text, icon: iconPath() }).show();
    agent.logEntry({ kind: 'system', text: `⏰ Reminder: ${r.text}` });
    agent.say(`Reminder: ${r.text}`, 'en');
  });
  scheduler.on('ram-alert', async ({ telemetry: t, level }: { telemetry: any; level: string }) => {
    const s = loadSettings();
    const who = s.addressAs.split(',').map((x) => x.trim()).find((x) => /^boss$/i.test(x)) ?? s.addressAs.split(',')[0]?.trim() ?? '';
    let rep: MemReport | null = null;
    try { rep = await diagnoseMemory(); } catch (e: any) { log.warn('memory diagnosis failed: ' + e.message); }
    // Safe self-optimization only: at the severe level, while Sammy is idle, unload HER OWN local models. Other apps are never touched.
    let auto = '';
    if (rep && level === 'severe' && s.watchdog.ramAutoOptimize && agent.state === 'idle' && rep.models.length) {
      const names = await ollama.unloadAll().catch(() => [] as string[]);
      if (names.length) { warmedModel = ''; auto = ` I unloaded my own model (${names.join(', ')}) to give you room. It reloads when you next ask me something.`; }
    }
    const body = rep ? toastText(rep, who) + (auto ? ' Unloaded my local model.' : '') : `RAM usage is ${t.ram.percent}% (${t.ram.usedGB}/${t.ram.totalGB} GB). Ask me "what is eating my RAM?"`;
    const n = new Notification({ title: level === 'severe' ? '⛔ S.A.M.M.I. watchdog — severe memory pressure' : '⚠ S.A.M.M.I. watchdog — critical memory usage', body, icon: iconPath() });
    n.on('click', () => { toggleWindow(true); if (rep) emit({ type: 'memory', payload: rep }); });
    n.show();
    agent.logEntry({ kind: 'system', text: '⚠ ' + (rep ? rep.text : body) + auto });
  });
  scheduler.on('alert', (msg: string) => {
    new Notification({ title: '⚠ S.A.M.M.I. watchdog', body: msg, icon: iconPath() }).show();
    agent.logEntry({ kind: 'system', text: '⚠ ' + msg });
  });
  scheduler.on('brief', () => agent.handle('Give me my daily brief: today\'s weather, my PC health, any pending reminders, and recent system errors. Keep it short.', 'typed'));

  stt.onChange = tts.onChange = () => emit({ type: 'settings', payload: publicSettings() });
  stt.start();
  tts.online = () => internet;
  if (tts.order('en')[0] === 'kokoro') tts.ensureKokoro().catch(() => {}); // offline voice first → warm it up now
  setTimeout(() => { if (tts.order('en')[0] === 'edge') tts.synth('Hi.', 'en', 'edge').catch(() => {}); }, 4000); // first neural sentence is slow cold → warm the path
  if (PACKAGED) await ensureOllama().catch(() => {});
  refreshModels().then(() => emit({ type: 'settings', payload: publicSettings() })).catch(() => {});
  calibrateEngine().catch(() => {});
  setInterval(() => { if (remote.running && !remote.pin) refreshPairing(true).catch(() => {}); }, 60_000);
  let bootChecks = 0;
  const boot = setInterval(() => { if (ollamaOnline || ++bootChecks > 12) return clearInterval(boot); refreshModels().then(() => emit({ type: 'settings', payload: publicSettings() })).catch(() => {}); }, 5000);
  setInterval(() => { refreshModels().then(() => emit({ type: 'settings', payload: publicSettings() })).catch(() => {}); }, 30000);

  ensureDir(paths.run);
  fs.writeFileSync(path.join(paths.run, 'ready'), new Date().toISOString());
  log.info(`ready - ${registry.names().length} tools registered (startup ${Date.now() - startedAt} ms)`);
});
