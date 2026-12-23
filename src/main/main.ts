import { app, BrowserWindow, globalShortcut, ipcMain, Tray, Menu, nativeImage, screen, desktopCapturer, session, Notification, shell, protocol, net } from 'electron';
import { addReference, getReference, purgeReferences, ReferenceError, browseFolder, browseRoots } from './references';
import { execFile, execFileSync, spawn, ChildProcess } from 'child_process';
import { pathToFileURL } from 'url';
import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import * as crypto from 'crypto';
import * as os from 'os';
import type { HudEvent, PublicSettings, ProviderId, MediaItem } from '../shared/types';
import { paths, ensureDir, PACKAGED, DATA } from './paths';
import { loadSettings, updateSettings, setEnvKey, getKey, Settings, MEDIA_KEYS, KeyName, migrateEnvKeys, keysEncrypted, SAMMI_LOCAL_MODEL, SAMMI_LOCAL_BASE } from './config';
import { PERF, ollamaPolicy, NO_HOLD, holdPolicy, startHold, holdStep, cpuOnlyNow, canAutoWarm, preloadFits, type UnloadHold } from './thermal';
import { resolveProvider, checkInternet, Availability } from './modes';
import { RemoteServer, lanAddresses, RemoteDevice } from './remote';
import { ensureTls, shortFingerprint, compactFingerprint } from './tls';
import { listMedia, resolveMediaFile, cloudKeys, generateImage, editImage, referenceImage, variationImage, MediaEnv, MediaRefusal } from './media';
import type { RefRole } from './media/cloud';
import { localStatus, imageEngine } from './media';
import { detectHardware, calibrate, Calibration, Hardware } from './media/engine';
import { ENGINE_CAPS, routeImage, type EngineStates, type EngineId, type ImageOp, type RouteDecision } from './media/engines';
import { detectConditioning, CONDITIONING_MANIFEST, CONDITIONING_VRAM_NOTE } from './media/conditioning';
import { REF_ROLES } from './media/cloud';
import { profileFlags } from './media/profile';
import * as QRCode from 'qrcode';
import { createLogger, closeLogger } from './logger';
import { telemetry } from './telemetry';
import { createRegistry } from './tools';
import { ApprovalGate } from './approval';
import { Agent } from './agent';
import { scheduler, Scheduler } from './scheduler';
import { initVault, writeNote, readNote, listMemories, forgetMemories, vaultRoot } from './vault';
import { setEmbedder } from './tools/memory';
import { stt } from './stt';
import { ollama, gemini, openai, anthropic, llamacpp } from './providers';
import { isLoopbackUrl } from './providers/llamacpp';
import { tts } from './tts';
import { stripWakeWord } from './lang';
import { mentionsName, wakeAck, addressTerms } from './persona';
import { runPS, runPSJson, psq, haltProcesses } from './ps';
import { setExcludedPaths } from './exclusion';
import { imageDims, type Quality } from './media/quality';
import type { Aspect, JobProgress } from './media/common';
import { withProgress } from './media/common';
import { runCaptureDemo } from './capture';
import { analyzeReferenceImage } from './media/analyze';
import { checkKey, maskKey, CRED_PROVIDERS, type KeyCheck, type CredProvider } from './credentials';
import { configureMemDiag, diagnoseMemory, toastText, ramStats, latestReport, type MemReport } from './memdiag';
import { LlamaServerManager, discoverLlama, llamaDirs, resolveOllamaGguf, ollamaModelsDir, aliasFor, fitMargin, blobDigest, portFree, queryVram, gpuProcessMemory, type GgufRef } from './llamaserver';
import { setLlamaCppRuntime } from './providers/llamacpp';
import { setOllamaCpuOnly, resetModelFallback } from './providers/ollama';
import { listGeminiModels, probeGeminiModel } from './providers/gemini';
import { ServiceOrchestrator, planServices, type ServiceAdapter } from './services';
import { providerHealth, pickGeminiModel, type ClassifiedError } from './providerHealth';
import { isExcluded } from './exclusion';
import type { ServicesView } from '../shared/types';

const log = createLogger('main');
const VERSION = app.getVersion(); // from package.json — never drifts from the installer version
const CAPTURE_MODE = process.argv.includes('--capture-screenshots');
const START_HIDDEN = process.argv.includes('--hidden');
const SHUTDOWN_CMD = process.argv.includes('--shutdown'); // "Stop S.A.M.M.I." shortcut of the installed app

const APP_ID = 'ai.sammi.desktop';
// productName is already "S.A.M.M.I." (dev and packaged), so this pins the name without moving Electron's userData folder.
app.setName('S.A.M.M.I.');
app.setAppUserModelId(APP_ID);
/**
 * Windows shows a toast's sender from the AppUserModelID. The installer's Start-menu shortcut names it, but a developer
 * copy (electron.exe) or the portable zip has no such shortcut, so Windows fell back to "Electron". Registering the
 * ID's display name and icon for the current user (HKCU, no elevation) makes every toast say "S.A.M.M.I.".
 * The uninstaller removes the key.
 */
function registerToastIdentity() {
  if (process.platform !== 'win32') return;
  const key = 'HKCU\\Software\\Classes\\AppUserModelId\\' + APP_ID;
  const icon = path.join(paths.assets, 'icon.png');
  const values: [string, string][] = [['DisplayName', 'S.A.M.M.I.']];
  if (fs.existsSync(icon) && !icon.includes('.asar')) values.push(['IconUri', icon]);
  for (const [name, data] of values) {
    execFile('reg.exe', ['add', key, '/v', name, '/t', 'REG_SZ', '/d', data, '/f'], { windowsHide: true, timeout: 5000 }, (err) => { if (err) log.warn(`toast identity: could not set ${name}: ${err.message}`); });
  }
}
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
const modelCache: Record<ProviderId, string[]> = { ollama: [], gemini: [], openai: [], anthropic: [], llamacpp: [] };
let llamacppOnline = false;
let ollamaOnline = false;
let internet = true;
let warmedModel = '';
let lastUnload = 0;
// ---- v4.7: managed llama.cpp, unload hold (no reload while hot / RAM-starved), cloud-list cadence, Gemini registry
const llamaMgr = new LlamaServerManager(() => path.join(paths.logs, 'llama-server.log'));
llamaMgr.log = (m) => log.info(m);
setLlamaCppRuntime({ url: () => (llamaMgr.owned && llamaMgr.state === 'running' ? llamaMgr.url : undefined), headers: () => llamaMgr.authHeader() });
let unloadHold: UnloadHold = NO_HOLD;
let lastGpuTemp: number | null = null;
let lastRamPct: number | null = null;
let preloadSkipNoted = '';
const holdPol = () => { const s = loadSettings(); return holdPolicy(ollamaPolicy(s.thermalMode, s).unloadAtC, s.watchdog.ramPercent); };
setOllamaCpuOnly(() => cpuOnlyNow(unloadHold, lastGpuTemp, holdPol()));
let cloudListedAt = 0;
const geminiUnavailable = new Set<string>();
const geminiProbed = new Set<string>();
let geminiSuggested = '';
let ollamaStartedMs = 0;
let duplicateNoted = '';
/** S.A.M.M.I.'s own Ollama models — the only ones it unloads automatically (other Ollama work is left alone). */
const ownOllamaModels = () => { const s = loadSettings(); return [...new Set([s.models.ollama, s.visionModels.ollama, s.embedModel].filter(Boolean))]; };
async function unloadOwnOllama(): Promise<string[]> {
  const out: string[] = [];
  for (const m of ownOllamaModels()) if (await ollama.unload(m).catch(() => false)) out.push(m);
  if (out.length) warmedModel = '';
  return out;
}
/** Ollama model store lookup, skipped entirely when OLLAMA_MODELS points into an excluded folder. */
const resolveGguf = (name: string) => (isExcluded(ollamaModelsDir()) ? null : resolveOllamaGguf(name));
// excluded folders are filtered out before any filesystem call (a hand-edited settings.json could name one)
const llamaInstall = () => discoverLlama(llamaDirs(loadSettings().llamacpp.dir, paths.engines).filter((d) => !isExcluded(d)));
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
  return { ollama: ollamaOnline, gemini: !!getKey('GEMINI_API_KEY'), openai: !!getKey('OPENAI_API_KEY'), anthropic: !!getKey('ANTHROPIC_API_KEY'), llamacpp: llamacppOnline, internet };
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
  onProviderError: (p, c, m) => onProviderError(p, c, m),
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
    // SAMMI_REMOTE_HOST=127.0.0.1 keeps the phone API on this PC only (for a tunnel such as Tailscale / Cloudflare, or
    // an emulator through adb reverse). Only loopback is accepted as an override; anything else means all interfaces.
    const host = process.env.SAMMI_REMOTE_HOST === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
    const port = await remote.start(r.port, host, tls);
    log.info(`companion API listening on ${host}:${port}${remote.encrypted ? ` (HTTPS on ${remote.tlsPort}, certificate ${shortFingerprint(remote.fingerprint)})` : ' (plain HTTP)'}`);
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

/**
 * v4.7 heat/RAM guard with hysteresis. Over the limit: unload S.A.M.M.I.'s own Ollama models (and move an owned
 * llama.cpp server to the CPU) and start a hold. While the hold lasts nothing is pre-loaded onto the GPU again; a question
 * is still answered, on the CPU. The hold ends only after the GPU stays well below the limit (or RAM recovers).
 */
async function thermalGuard(gpuTemp: number | null | undefined, ramPct?: number | null) {
  if (gpuTemp != null) lastGpuTemp = gpuTemp;
  if (ramPct != null) lastRamPct = ramPct;
  const s = loadSettings();
  const pol = ollamaPolicy(s.thermalMode, s);
  const hp = holdPol();
  const was = unloadHold.reason;
  const step = holdStep(unloadHold, { gpuTemp, ramPct }, hp);
  unloadHold = step.hold;
  if (step.released) {
    const text = was === 'thermal' ? `🌡 GPU cooled to ${gpuTemp}°C — the local model may use the GPU again.` : `RAM is back to ${ramPct}% — the local model loads again when there is room, or when you next ask.`;
    log.info('unload hold released: ' + text);
    agent.logEntry({ kind: 'system', text });
    if (was === 'thermal' && llamaMgr.owned && llamaMgr.gpuLayersUsed === '0' && agent.state === 'idle') restartLlama('GPU cooled', loadSettings().llamacpp.gpuLayers).catch(() => {});
  }
  if (gpuTemp == null || gpuTemp < pol.unloadAtC || Date.now() - lastUnload < 120_000) return;
  if (unloadHold.reason === 'thermal') return; // already holding: nothing goes back on the GPU automatically
  const loaded = await ollama.loaded();
  const own = loaded.filter((m) => ownOllamaModels().some((o) => m.name === o || m.name === o + ':latest'));
  const llamaGpu = llamaMgr.owned && llamaMgr.gpuLayersUsed !== '0';
  if (!own.length && !llamaGpu) return;
  lastUnload = Date.now();
  unloadHold = startHold('thermal');
  const resume = pol.unloadAtC - hp.hysteresisC;
  const names = own.length ? await unloadOwnOllama() : [];
  let movedLlama = false;
  if (llamaGpu && agent.state === 'idle') { await restartLlama(`GPU at ${gpuTemp}°C`, '0').catch(() => {}); movedLlama = true; }
  const what = [...names, ...(movedLlama ? [`llama.cpp (${llamaMgr.alias}, now on the CPU)`] : [])].join(', ') || 'nothing (busy — retried next reading)';
  const msg = `GPU at ${gpuTemp}°C (limit ${pol.unloadAtC}°C in ${s.thermalMode} mode) — unloaded ${what} from the GPU. Nothing is loaded back onto the GPU until it stays below ${resume}°C for a minute (at least 3 minutes); questions meanwhile run on the CPU.`;
  log.warn('thermal guard: ' + msg);
  agent.logEntry({ kind: 'system', text: '🌡 ' + msg });
}

async function restartLlama(reason: string, gpuLayers: string) {
  if (!llamaMgr.owned) return;
  log.info(`llama.cpp restart (${reason}) with -ngl ${gpuLayers}`);
  await llamaMgr.stop();
  await startLlama(gpuLayers);
}

/** Is a llama-server that S.A.M.M.I. did not start answering at the configured address? (reused, never duplicated) */
async function llamaExternalHealthy(): Promise<boolean> {
  if (llamaMgr.owned) return false;
  try { const r = await fetch(loadSettings().llamacppUrl.replace(/\/+$/, '') + '/health', { signal: AbortSignal.timeout(1500) }); if (!r.ok) return false; const j: any = await r.json().catch(() => ({})); return !j.status || j.status === 'ok'; } catch { return false; }
}

/** Model file a llama-server reports (/props model_path) → Ollama blob digest, to detect the same model loaded twice. */
async function llamaServedModel(): Promise<{ path: string; digest: string; alias: string } | null> {
  const base = llamaMgr.owned ? llamaMgr.url : loadSettings().llamacppUrl.replace(/\/+$/, '');
  try {
    const j: any = await (await fetch(base + '/props', { headers: llamaMgr.authHeader(), signal: AbortSignal.timeout(2000) })).json();
    const p = String(j.model_path ?? '');
    return { path: p, digest: blobDigest(p), alias: String(j.model_alias ?? j.default_generation_settings?.model ?? '') };
  } catch { return null; }
}

/** Start S.A.M.M.I.'s own llama-server (reuses a healthy external one instead). */
async function startLlama(gpuOverride?: string): Promise<{ ok: boolean; error?: string }> {
  const s = loadSettings(); const L = s.llamacpp;
  const inst = llamaInstall();
  if (inst && isExcluded(inst.dir)) return { ok: false, error: 'the llama.cpp folder is inside an excluded folder' };
  if (!inst) return { ok: false, error: `llama-server.exe not found in ${llamaDirs(L.dir, paths.engines).join(' or ')}` };
  if (await llamaExternalHealthy()) { log.info('llama.cpp: a server is already running at ' + s.llamacppUrl + ' — reusing it'); return { ok: true }; }
  let model: GgufRef | null = null;
  if (L.model) {
    if (isExcluded(L.model)) return { ok: false, error: 'the model file is inside an excluded folder' };
    try { const st = fs.statSync(L.model); model = { path: L.model, digest: blobDigest(L.model), sizeBytes: st.size, source: 'file' }; } catch { return { ok: false, error: `model file not found: ${L.model}` }; }
  } else model = resolveGguf(s.models.ollama);
  if (!model) return { ok: false, error: `no GGUF file found for "${s.models.ollama}" (pull it with Ollama, or set a model file)` };
  if (isExcluded(model.path)) return { ok: false, error: 'the model file is inside an excluded folder' };
  let port = L.port;
  if (!(await portFree(port))) { port = 0; for (let p = L.port + 1; p <= L.port + 20; p++) if (await portFree(p)) { port = p; break; } }
  if (!port) return { ok: false, error: `ports ${L.port}–${L.port + 20} are all in use` };
  if (port !== L.port) log.info(`llama.cpp: port ${L.port} is used by another program — using ${port}`);
  // exclusive model: never keep the same weights in Ollama and llama.cpp at once
  if (L.exclusive && model.source === 'ollama' && await ollama.unload(s.models.ollama).catch(() => false)) {
    warmedModel = '';
    agent.logEntry({ kind: 'system', text: `Unloaded ${s.models.ollama} from Ollama — llama.cpp serves the same model now, so it isn't kept in memory twice.` });
  }
  if (!inst.cuda) log.warn('llama.cpp: CUDA DLLs (ggml-cuda, cudart64_*, cublas64_*) not found next to llama-server.exe — it will run on the CPU');
  const gpuLayers = gpuOverride ?? (unloadHold.reason === 'thermal' ? '0' : L.gpuLayers);
  const r = await llamaMgr.start({ install: inst, model, alias: aliasFor(L.model ? '' : s.models.ollama, model.path), port, ctx: L.ctx, gpuLayers, marginMiB: fitMargin(s.thermalMode, L.fitMarginMiB) });
  if (r.ok) {
    llamacppOnline = true;
    const b = await llamaMgr.bench();
    const off = llamaMgr.offload;
    const used = llamaMgr.vramOwnMiB ?? (llamaMgr.vramBefore && llamaMgr.vramAfter ? llamaMgr.vramAfter.usedMiB - llamaMgr.vramBefore.usedMiB : null);
    const text = `llama.cpp ready (${llamaMgr.alias}) in ${(llamaMgr.startMs / 1000).toFixed(1)} s · ${off ? `${off.gpu}/${off.total} layers on the GPU` : 'CPU'}${used != null ? ` · ${used} MiB VRAM` : ''}${b ? ` · ${b.tokensPerSec} tokens/s` : ''} · port ${llamaMgr.port}, this PC only, key-protected.`;
    log.info(text);
    agent.logEntry({ kind: 'system', text });
  }
  return r;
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
const ollamaExe = () => [path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Ollama', 'ollama.exe'), path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Ollama', 'ollama.exe')].find((c) => fs.existsSync(c));
async function ensureOllama(): Promise<{ ok: boolean; error?: string }> {
  if (await ollama.available()) return { ok: true };
  const exe = ollamaExe();
  if (!exe) { log.info('Ollama not installed - local AI unavailable (cloud providers still work)'); return { ok: false, error: 'Ollama is not installed' }; }
  const s = loadSettings();
  const pol = ollamaPolicy(s.thermalMode, s);
  const env = { ...process.env, OLLAMA_KEEP_ALIVE: process.env.OLLAMA_KEEP_ALIVE ?? pol.keepAlive, OLLAMA_NUM_PARALLEL: '1', OLLAMA_MAX_LOADED_MODELS: '1', OLLAMA_FLASH_ATTENTION: '1' };
  try {
    ollamaChild = spawn(exe, ['serve'], { env, windowsHide: true, stdio: 'ignore' });
    ollamaChild.on('exit', () => { ollamaChild = null; });
    log.info(`started Ollama (${exe}, pid ${ollamaChild.pid}) - it will be stopped on shutdown`);
  } catch (e) { log.warn('could not start Ollama: ' + (e as Error).message); return { ok: false, error: (e as Error).message }; }
  const t0 = Date.now();
  while (Date.now() - t0 < 30_000) { if (await ollama.available()) { ollamaStartedMs = Date.now() - t0; return { ok: true }; } if (!ollamaChild) break; await new Promise((r) => setTimeout(r, 500)); }
  return { ok: false, error: 'Ollama did not answer within 30 s' };
}

// ---------------------------------------------------------------- v4.7 service orchestrator
const svcPlan = () => {
  const s = loadSettings();
  return planServices({
    mode: s.networkMode, provider: s.provider, sttProvider: s.sttProvider,
    hasCloudKey: !!(getKey('GEMINI_API_KEY') || getKey('OPENAI_API_KEY') || getKey('ANTHROPIC_API_KEY')),
    llamaInstalled: !!llamaInstall(), llamaManage: s.llamacpp.manage, remoteEnabled: s.remote.enabled, imageAutoStart: s.media.autoStartLocal,
  });
};
const svcAdapters: ServiceAdapter[] = [
  { id: 'backend', name: 'S.A.M.M.I. core', installed: () => true, health: async () => ({ ok: true }), owned: () => true, pid: () => process.pid },
  {
    id: 'ollama', name: 'Ollama', installed: () => !!ollamaExe() || ollamaOnline,
    health: async () => { const ok = await ollama.available(); ollamaOnline = ok; return { ok, port: 11434 }; },
    start: () => ensureOllama(), owned: () => !!ollamaChild, pid: () => ollamaChild?.pid, startMs: () => ollamaStartedMs || undefined,
    stop: async () => { if (ollamaChild?.pid) { await unloadOwnOllama().catch(() => {}); try { execFileSync('taskkill', ['/T', '/F', '/PID', String(ollamaChild.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* gone */ } } },
  },
  {
    id: 'llamacpp', name: 'llama.cpp', installed: () => !!llamaInstall(),
    health: async () => {
      if (llamaMgr.owned) { const ok = llamaMgr.state === 'running' && await fetch(llamaMgr.url + '/health', { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false); llamacppOnline = ok; return { ok, port: llamaMgr.port, model: llamaMgr.alias, detail: llamaMgr.offload ? `${llamaMgr.offload.gpu}/${llamaMgr.offload.total} layers on GPU` : undefined }; }
      const ok = await llamaExternalHealthy(); llamacppOnline = ok; return { ok, detail: ok ? 'started outside S.A.M.M.I. (reused, never stopped by it)' : undefined };
    },
    start: () => startLlama(), stop: () => llamaMgr.stop(), owned: () => llamaMgr.owned, pid: () => llamaMgr.pid,
    startMs: () => llamaMgr.startMs || undefined, lastError: () => llamaMgr.lastError, releaseWhenUnneeded: true, restartOnCrash: true,
  },
  {
    id: 'stt', name: 'Local speech recognition', installed: () => stt.installed(),
    health: async () => ({ ok: stt.ready, degraded: stt.running && !stt.ready, detail: stt.running && !stt.ready ? 'loading the model' : stt.error || undefined }),
    start: async () => { stt.start(); const t0 = Date.now(); while (Date.now() - t0 < 90_000 && stt.running && !stt.ready) await new Promise((r) => setTimeout(r, 500)); return stt.ready ? { ok: true } : { ok: false, error: stt.error || 'the speech worker did not become ready' }; },
    stop: () => stt.stop(), owned: () => stt.running, pid: () => stt.pid, lastError: () => stt.error, releaseWhenUnneeded: true, restartOnCrash: true,
  },
  { id: 'tts', name: 'Offline voice (Kokoro)', installed: () => tts.kokoroStatus() !== 'missing', health: async () => ({ ok: tts.kokoroStatus() === 'ready', detail: tts.kokoroStatus() }), owned: () => tts.kokoroStatus() === 'ready' },
  {
    id: 'image', name: 'Local image engine', installed: () => mediaStatus.installed,
    health: async () => { mediaStatus = await localStatus().catch(() => mediaStatus); const ok = mediaStatus.comfyui || mediaStatus.a1111; return { ok, detail: ok ? (mediaStatus.comfyui ? 'ComfyUI' : 'Forge') : 'starts when you ask for an image' }; },
    stop: async () => imageEngine.stop(), owned: () => imageEngine.startedByUs, pid: () => imageEngine.pid,
  },
  { id: 'companion', name: 'Phone companion API', installed: () => true, health: async () => ({ ok: remote.running, detail: remote.running ? (remote.encrypted ? 'encrypted' : 'plain HTTP') : undefined }), owned: () => remote.running },
];
const orchestrator = new ServiceOrchestrator(svcAdapters, svcPlan);
orchestrator.log = (m) => log.info('services: ' + m);
orchestrator.note = (m) => agent.logEntry({ kind: 'system', text: m });
orchestrator.onChange = () => { try { emit({ type: 'services', payload: null }); } catch { /* window not ready */ } };
llamaMgr.onCrash = () => { llamacppOnline = false; orchestrator.check().catch(() => {}); };

/** Working-set RAM (MB) per pid, plus Ollama / llama-server processes S.A.M.M.I. didn't start (one PowerShell call). */
function processRam(pids: number[]): Promise<{ byPid: Record<number, number>; byName: Record<string, number>; pidsByName: Record<string, number[]> }> {
  const ids = pids.filter(Boolean).join(',');
  const ps = `$o=@{};${ids ? `Get-Process -Id ${ids} -EA SilentlyContinue|%{"P $($_.Id) $($_.WorkingSet64)"};` : ''}Get-Process -Name ollama,llama-server -EA SilentlyContinue|%{$n=$_.Name; if($n -eq 'llama-server' -and $_.Path -match 'Ollama'){$n='ollama'}; "N $n $($_.WorkingSet64) $($_.Id)"}`; // Ollama's bundled runner is also called llama-server.exe: count it as Ollama
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 8000 }, (_e, out) => {
      const byPid: Record<number, number> = {}; const byName: Record<string, number> = {}; const pidsByName: Record<string, number[]> = {};
      for (const l of String(out ?? '').split(/\r?\n/)) {
        const m = /^(P|N) (\S+) (\d+)/.exec(l.trim()); if (!m) continue;
        const mb = Math.round(+m[3] / 1048576);
        if (m[1] === 'P') byPid[+m[2]] = mb; else { byName[m[2]] = (byName[m[2]] ?? 0) + mb; const id = Number(l.trim().split(' ')[3]); if (id) (pidsByName[m[2]] ??= []).push(id); }
      }
      resolve({ byPid, byName, pidsByName });
    });
  });
}

async function servicesView(): Promise<ServicesView> {
  const snap = orchestrator.snapshot();
  const [mem, loaded, vram, served, gpu] = await Promise.all([processRam(snap.map((r) => r.pid ?? 0)), ollama.loaded(), queryVram(), llamacppOnline ? llamaServedModel() : Promise.resolve(null), gpuProcessMemory()]);
  const gpuOf = (pids: number[]) => pids.reduce((a, p) => a + (gpu[p]?.dedicatedMiB ?? 0), 0) || undefined;
  const s = loadSettings();
  for (const r of snap) {
    if (r.id === 'ollama' && mem.byName.ollama) r.ramMB = mem.byName.ollama; // server + its model runners, whoever started it
    else if (r.pid && mem.byPid[r.pid]) r.ramMB = mem.byPid[r.pid];
    else if (r.id === 'llamacpp' && r.owner !== 'sammi' && mem.byName['llama-server']) r.ramMB = mem.byName['llama-server'];
    // VRAM per process from the Windows GPU counters (Ollama's runner is a child process, so its models are counted from /api/ps)
    if (r.id === 'ollama') r.vramMB = loaded.reduce((a, m) => a + m.vramMB, 0) || undefined;
    else if (r.id === 'llamacpp') r.vramMB = gpuOf(llamaMgr.owned && llamaMgr.pid ? [llamaMgr.pid] : mem.pidsByName['llama-server'] ?? []);
    else if (r.pid) r.vramMB = gpuOf([r.pid]);
  }
  const own = ownOllamaModels();
  const models: ServicesView['models'] = loaded.map((m) => ({ service: 'Ollama', model: m.name, ramMB: m.sizeMB - m.vramMB, vramMB: m.vramMB, owner: own.some((o) => m.name === o || m.name === o + ':latest') ? 'S.A.M.M.I.' : 'another program' }));
  if (served) models.push({ service: 'llama.cpp', model: served.alias || path.basename(served.path), digest: served.digest ? served.digest.slice(0, 12) : undefined, owner: llamaMgr.owned ? 'S.A.M.M.I.' : 'started outside S.A.M.M.I.' });
  const duplicates: string[] = [];
  if (served?.digest) for (const m of loaded) { const g = resolveGguf(m.name); if (g?.digest === served.digest) duplicates.push(`${m.name} is loaded in both Ollama and llama.cpp`); }
  const providers = (['gemini', 'openai', 'anthropic'] as const).map((p) => { const h = providerHealth.get(p); if (!getKey(p === 'gemini' ? 'GEMINI_API_KEY' : p === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY')) h.status = 'no-key' as any; return { provider: p, status: h.status, lastError: h.lastError, lastOk: h.lastOk, models: h.models, latencyMs: h.latencyMs }; });
  void s;
  return { services: snap, models, duplicates, providers, vram, hold: { reason: unloadHold.reason, since: unloadHold.since } };
}

async function refreshModels(forceCloud = false) {
  ollamaOnline = await ollama.available();
  internet = loadSettings().networkMode === 'offline' ? false : await checkInternet();
  localStatus().then((m) => { mediaStatus = m; }).catch(() => {});
  llamacppOnline = await llamacpp.available();
  // Offline mode (internet === false) contacts no cloud service, not even to list models with a saved key.
  // v4.7: cloud model lists are free but chatty — refresh them every 10 minutes (or when asked), not every 30 s.
  const cloudDue = internet && (forceCloud || Date.now() - cloudListedAt > 10 * 60_000);
  const [o, lc] = await Promise.all([ollama.listModels(), llamacppOnline ? llamacpp.listModels() : Promise.resolve([] as string[])]);
  modelCache.ollama = o; modelCache.llamacpp = lc;
  if (!internet) { modelCache.gemini = []; modelCache.openai = []; modelCache.anthropic = []; }
  else if (cloudDue) {
    cloudListedAt = Date.now();
    const [gi, oa, an] = await Promise.all([listGeminiModels(), openai.listModels(), anthropic.listModels()]);
    modelCache.gemini = gi.filter((m) => m.methods.includes('generateContent') && /gemini/.test(m.name) && !/embedding|tts|image|aqa/.test(m.name)).map((m) => m.name);
    modelCache.openai = oa; modelCache.anthropic = an;
    for (const [p, n] of [['gemini', gi.length], ['openai', oa.length], ['anthropic', an.length]] as [string, number][]) {
      const key = getKey(p === 'gemini' ? 'GEMINI_API_KEY' : p === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY');
      if (!key) providerHealth.setStatus(p, 'no-key'); else { providerHealth.setModels(p, n); if (n && providerHealth.get(p).status !== 'quota') providerHealth.setStatus(p, 'ok', `${n} models listed`); }
    }
    if (gi.length) await applyGeminiRegistry(gi);
  }
  // llama-server serves one model; use whatever it reports.
  if (lc.length && !lc.includes(loadSettings().models.llamacpp)) updateSettings({ models: { ...loadSettings().models, llamacpp: lc[0] } });
  // S.A.M.M.I.'s own model (ollama/Modelfile): once installed, switch from the stock base model one time only.
  if (o.includes(SAMMI_LOCAL_MODEL)) {
    resetModelFallback();
    const s0 = loadSettings();
    if (!s0.sammiModelAdopted) {
      updateSettings({ sammiModelAdopted: true, ...(s0.models.ollama === SAMMI_LOCAL_BASE ? { models: { ...s0.models, ollama: SAMMI_LOCAL_MODEL } } : {}) });
      if (s0.models.ollama === SAMMI_LOCAL_BASE) log.info(`using ${SAMMI_LOCAL_MODEL} (S.A.M.M.I. persona + 4 GB tuning) instead of ${SAMMI_LOCAL_BASE}`);
    }
  }
  // Auto-detect: if the configured Ollama model isn't installed, pick the best installed chat model.
  const s = loadSettings();
  if (o.length && !o.includes(s.models.ollama) && !o.includes(s.models.ollama + ':latest')) {
    const chat = o.filter((m) => !/embed|vl|vision|llava|moondream|whisper/i.test(m));
    const pick = ['sammi-qwen2.5', 'qwen2.5', 'llama3.2', 'llama3.1', 'qwen3', 'gemma3', 'mistral', 'phi'].map((p) => chat.find((m) => m.startsWith(p))).find(Boolean) ?? chat[0];
    if (pick) { updateSettings({ models: { ...s.models, ollama: pick } }); log.info('auto-selected Ollama model ' + pick); }
  }
  const cur = loadSettings();
  const pol = ollamaPolicy(cur.thermalMode, cur);
  const usesLocal = resolveProvider(cur.networkMode, cur.provider, availability(), 'system').provider === 'ollama';
  if (!canAutoWarm(unloadHold) && usesLocal && warmedModel !== cur.models.ollama && ollamaOnline) log.info(`not preloading ${cur.models.ollama}: ${unloadHold.reason} hold since ${new Date(unloadHold.since).toLocaleTimeString()}`);
  checkDuplicateModels().catch(() => {});
  let roomToPreload = true;
  if (ollamaOnline && usesLocal && canAutoWarm(unloadHold) && pol.warmOnStart && warmedModel !== cur.models.ollama && o.length) {
    const sizes = await ollama.modelSizes();
    const bytes = sizes[cur.models.ollama] ?? sizes[cur.models.ollama + ':latest'] ?? 0;
    roomToPreload = preloadFits(lastRamPct, bytes, os.totalmem(), cur.watchdog.ramPercent);
    if (!roomToPreload && preloadSkipNoted !== cur.models.ollama) {
      preloadSkipNoted = cur.models.ollama;
      log.info(`not preloading ${cur.models.ollama}: RAM ${lastRamPct}% + ${(bytes / 1073741824).toFixed(1)} GB model would reach the ${cur.watchdog.ramPercent}% alert level; it loads when asked`);
    }
  }
  if (ollamaOnline && usesLocal && canAutoWarm(unloadHold) && roomToPreload && pol.warmOnStart && warmedModel !== cur.models.ollama && o.length) {
    preloadSkipNoted = '';
    warmedModel = cur.models.ollama;
    agent.logEntry({ kind: 'system', text: `Loading local model ${warmedModel} (keeps ${pol.keepAlive} after last use, ${cur.thermalMode} mode)…` });
    ollama.warm(warmedModel).then((w) => { log.info(`warmed ${warmedModel} in ${w.ms}ms`); agent.logEntry({ kind: 'system', text: w.ok ? `Local model ${warmedModel} ready (${(w.ms / 1000).toFixed(1)}s)` : `Could not load ${warmedModel}` }); }).catch(() => { warmedModel = ''; });
  }
  const embedModel = loadSettings().embedModel;
  setEmbedder(o.some((m) => m.startsWith(embedModel)) ? (texts) => ollama.embed(texts, embedModel) : undefined);
}

/** v4.7: keep Gemini on a model the key can actually use (retired models → newest of the same family), and say so. */
async function applyGeminiRegistry(gi: { name: string; methods: string[] }[]) {
  const cur = loadSettings();
  // a listed model can still be retired for generation: check the configured ones once with the free countTokens call
  for (const m of [...new Set([cur.models.gemini, cur.visionModels.gemini])]) {
    if (!m || geminiProbed.has(m) || geminiUnavailable.has(m)) continue;
    geminiProbed.add(m);
    const p = await probeGeminiModel(m);
    if (p.status === 404) { geminiUnavailable.add(m); if (p.suggested) geminiSuggested = p.suggested; log.info(`gemini registry: ${m} answers 404 (retired)${p.suggested ? `; Google suggests ${p.suggested}` : ''}`); }
  }
  const chat = pickGeminiModel(cur.models.gemini, gi, geminiUnavailable, geminiSuggested);
  const vis = pickGeminiModel(cur.visionModels.gemini, gi, geminiUnavailable, geminiSuggested);
  if (chat.changed || vis.changed) {
    updateSettings({ models: { ...cur.models, gemini: chat.model }, visionModels: { ...cur.visionModels, gemini: vis.model } });
    const text = `Gemini model ${chat.changed ? `"${cur.models.gemini}" → "${chat.model}"` : `vision "${cur.visionModels.gemini}" → "${vis.model}"`} (${chat.changed ? chat.reason : vis.reason}). Change it in Settings → AI & Network.`;
    log.info('gemini registry: ' + text);
    agent.logEntry({ kind: 'system', text: 'ℹ ' + text });
  }
}

/** A provider call failed for a known reason: remember it; a retired Gemini model is replaced from the live list. */
function onProviderError(provider: ProviderId, c: ClassifiedError, model: string) {
  log.warn(`provider ${provider} (${model}): ${c.kind}${c.status ? ' ' + c.status : ''}`);
  if (provider === 'gemini' && c.kind === 'model-unavailable' && model) {
    geminiUnavailable.add(model);
    if (c.suggestedModel) geminiSuggested = c.suggestedModel;
    listGeminiModels().then((gi) => (gi.length ? applyGeminiRegistry(gi) : undefined)).catch(() => {});
  }
}

/** Same weights in Ollama and llama.cpp? Unload S.A.M.M.I.'s Ollama copy when llama.cpp is in use, otherwise point it out once. */
async function checkDuplicateModels() {
  const s = loadSettings();
  if (!llamacppOnline || !ollamaOnline) return;
  const served = await llamaServedModel();
  if (!served?.digest) return;
  const mine = resolveGguf(s.models.ollama);
  if (!mine || mine.digest !== served.digest) return;
  const inOllama = (await ollama.loaded()).some((m) => m.name === s.models.ollama || m.name === s.models.ollama + ':latest');
  if (!inOllama) return;
  if (s.provider === 'llamacpp' && s.llamacpp.exclusive) {
    if (await ollama.unload(s.models.ollama)) { warmedModel = ''; agent.logEntry({ kind: 'system', text: `Unloaded ${s.models.ollama} from Ollama — llama.cpp already serves the same model.` }); }
  } else if (duplicateNoted !== served.digest) {
    duplicateNoted = served.digest;
    const own = llamaMgr.owned ? 'S.A.M.M.I.\'s llama.cpp server' : 'a llama.cpp server you started yourself';
    agent.logEntry({ kind: 'system', text: `ℹ ${s.models.ollama} is loaded twice: in Ollama and in ${own}. ${llamaMgr.owned ? 'I stop mine when llama.cpp is not the chosen provider.' : 'Close that server (Ctrl+C in its window) to free about ' + (mine.sizeBytes / 1073741824).toFixed(1) + ' GB, or choose llama.cpp as the provider.'}` });
  }
}

function publicSettings(): PublicSettings {
  const s = loadSettings();
  const m = s.media;
  return {
    provider: s.provider, models: s.models, availableModels: modelCache,
    hasKey: { gemini: !!getKey('GEMINI_API_KEY'), openai: !!getKey('OPENAI_API_KEY'), anthropic: !!getKey('ANTHROPIC_API_KEY') },
    keyHints: { gemini: maskKey(getKey('GEMINI_API_KEY')), openai: maskKey(getKey('OPENAI_API_KEY')), anthropic: maskKey(getKey('ANTHROPIC_API_KEY')) },
    keyChecks: { ...keyChecks }, keysEncrypted: keysEncrypted(),
    llamacppOnline, llamacppUrl: s.llamacppUrl,
    llamacpp: (() => { const i = llamaInstall(); return { manage: s.llamacpp.manage, gpuLayers: s.llamacpp.gpuLayers, exclusive: s.llamacpp.exclusive, port: s.llamacpp.port, ctx: s.llamacpp.ctx, model: s.llamacpp.model, installed: !!i, cuda: !!i?.cuda }; })(),
    sttMinConfidence: s.sttMinConfidence,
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
    title: 'S.A.M.M.I. — Sophisticated Adaptive Multimodal Machine Intelligence', icon: iconPath(), alwaysOnTop: !CAPTURE_MODE, skipTaskbar: false, minWidth: 900, minHeight: 600,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, sandbox: true },
  });
  win.setAlwaysOnTop(!CAPTURE_MODE, 'floating');
  win.loadFile(path.join(paths.renderer, 'index.html'), { query: CAPTURE_MODE ? { capture: '1' } : {} });
  win.once('ready-to-show', () => { if (!START_HIDDEN) { win?.show(); win?.focus(); } });
  win.on('close', (e) => { if (!shuttingDown) { e.preventDefault(); win?.hide(); } });
  // Pause the neural-core animation whenever nobody can see it (hidden, minimised).
  const vis = (v: boolean) => () => emit({ type: 'visibility', payload: v });
  win.on('hide', vis(false)); win.on('minimize', vis(false)); win.on('show', vis(true)); win.on('restore', vis(true));
  // Electron 35+: the details are on the event object (level is 'info' | 'warning' | 'error' | 'debug').
  win.webContents.on('console-message', (e: any) => {
    const level = String(e?.level ?? '');
    if (level !== 'warning' && level !== 'error') return;
    log.warn(`renderer ${level === 'error' ? 'error' : 'warn'}: ${e.message} (${path.basename(String(e.sourceId ?? ''))}:${e.lineNumber ?? '?'})`);
  });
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
  tray.setToolTip('S.A.M.M.I. — Sophisticated Adaptive Multimodal Machine Intelligence · Alt+Space to summon');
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
    freeGpu: async () => { const n = await unloadOwnOllama().catch(() => [] as string[]); if (n.length) { warmedModel = ''; emit({ type: 'studio', payload: { status: `Freed GPU memory (unloaded ${n.join(', ')}).` } }); } },
  };
}

/** One Studio job: txt2img / img2img / inpaint / outpaint with the user's sampler, steps, CFG, seed and profile. */
/** Test hook (acceptance mode only): sees the same progress readings the Studio gets. */
let progressTap: ((p: JobProgress) => void) | null = null;
async function studioGenerate(q: any): Promise<{ ok: boolean; item?: MediaItem; message: string; refused?: boolean; quality?: unknown }> {
  // engine progress (steps / percent / elapsed) goes to the Studio at most once a second
  let lastTick = 0;
  return withProgress((p) => { const now = Date.now(); if (now - lastTick < 900) return; lastTick = now; emit({ type: 'studio', payload: { progress: p } }); progressTap?.(p); }, () => studioJob(q));
}
async function studioJob(q: any): Promise<{ ok: boolean; item?: MediaItem; message: string; refused?: boolean; quality?: unknown }> {
  if (studioAbort) return { ok: false, message: 'A Studio picture is already being made — wait for it or press Cancel.' };
  const ac = new AbortController();
  studioAbort = ac;
  const num = (v: unknown) => (v === '' || v == null || !Number.isFinite(Number(v)) ? undefined : Number(v));
  const mode = ['txt2img', 'img2img', 'inpaint', 'outpaint', 'references', 'variation'].includes(q?.mode) ? q.mode : 'txt2img';
  const common = { negative_prompt: typeof q?.negative === 'string' && q.negative.trim() ? q.negative.slice(0, 1000) : undefined, sampler: q?.sampler || undefined, scheduler: q?.scheduler || undefined, steps: num(q?.steps), cfg: num(q?.cfg), seed: num(q?.seed), profile: q?.profile || undefined };
  const prompt = String(q?.prompt ?? '').trim().slice(0, 2000);
  try {
    if (prompt.length < 2 && mode !== 'variation') return { ok: false, message: 'Describe the picture first.' };
    const env = await studioEnv(ac.signal);
    log.info(`studio ${mode}: ${prompt.slice(0, 120)}`);
    if (mode === 'txt2img') {
      const out = await generateImage({ prompt, ...common, aspect: q?.aspect || undefined, quality: q?.quality || undefined, engine: ['auto', 'local', 'cloud'].includes(q?.engine) ? q.engine : undefined }, env);
      agent.logEntry({ kind: 'system', text: out.item.prompt, tool: 'Media Studio · Studio', media: out.item });
      return { ok: true, item: out.item, quality: out.quality, message: `Done with the ${out.how}${out.quality.actual ? ` · ${out.quality.actual.width}×${out.quality.actual.height}` : ''}.` };
    }
    if (mode === 'references') {
      const list = Array.isArray(q?.refs) ? q.refs.slice(0, 4) : [];
      const pickRoles = (r: any): RefRole[] => { const raw = Array.isArray(r?.roles) ? r.roles : [r?.role]; const ok = raw.filter((x: unknown) => REF_ROLES.includes(x as RefRole)) as RefRole[]; return ok.length ? [...new Set(ok)] : ['general']; };
      const refs = list.map((r: any) => ({ buf: getReference(String(r?.ref ?? '')), role: pickRoles(r) }));
      if (!refs.length) return { ok: false, message: 'Add at least one reference picture.' };
      if (refs.some((r: { buf: Buffer | null }) => !r.buf)) return { ok: false, message: 'A reference picture has expired. Add it again.' };
      const provider = q?.provider === 'gemini' ? 'gemini' : q?.provider === 'local' ? 'local' : 'openai';
      if (provider !== 'local' && q?.cloudConsent !== true) return { ok: false, message: 'Tick "Send these pictures" to allow this request to upload them.' };
      log.info(`studio references: ${refs.length} picture(s) → ${provider}${provider === 'local' ? ' (on this PC)' : ' (user consent for this request)'}`);
      const out = await referenceImage({ prompt, negative_prompt: common.negative_prompt, aspect: q?.aspect || undefined, quality: q?.quality || undefined, provider, refs: refs as { buf: Buffer; role: RefRole[] }[], cloudConsent: provider !== 'local' }, env);
      agent.logEntry({ kind: 'system', text: out.item.prompt, tool: 'Media Studio · References', media: out.item });
      const qr = out.quality;
      return { ok: true, item: out.item, quality: qr, message: `Done${qr.actual ? ` · ${qr.actual.width}×${qr.actual.height}` : ''}${qr.native && qr.actual && (qr.native.width !== qr.actual.width) ? ` (painted ${qr.native.width}×${qr.native.height}, ${qr.method === 'ai-upscale' ? 'AI-upscaled' : 'resampled'})` : ''}.` };
    }
    const refId = typeof q?.ref === 'string' ? q.ref : '';
    // Pictures from the PC arrive only as ids from the reference store (picked and checked in the main process); raw bytes are not accepted.
    const data = refId ? getReference(refId) ?? undefined : undefined;
    if (refId && !data) return { ok: false, message: 'That reference picture has expired. Choose it again.' };
    const file = typeof q?.file === 'string' && q.file ? q.file : undefined;
    if (!data && !(file && resolveMediaFile(file))) return { ok: false, message: 'Pick a reference picture from the history or your PC first.' };
    if (mode === 'variation') {
      const out = await variationImage({ file: data ? undefined : file, data, cloudConsent: q?.cloudConsent === true }, env);
      agent.logEntry({ kind: 'system', text: out.item.prompt, tool: 'Media Studio · Variation', media: out.item });
      return { ok: true, item: out.item, quality: out.quality, message: 'Done · OpenAI dall-e-2 variation.' };
    }
    const engine = q?.editEngine === 'openai' || q?.editEngine === 'gemini' ? q.editEngine : 'local';
    if (engine !== 'local') log.info(`studio ${mode} → ${engine} (user consent: ${q?.cloudConsent === true})`);
    const out = await editImage({ mode, prompt, ...common, file: data ? undefined : file, data, mask: dataUrlBuf(q?.mask), pad: q?.pad, strength: num(q?.strength), quality: q?.quality || undefined, engine, cloudConsent: q?.cloudConsent === true }, env);
    agent.logEntry({ kind: 'system', text: out.item.prompt, tool: 'Media Studio · Studio', media: out.item });
    return { ok: true, item: out.item, quality: out.quality, message: `Done${out.quality.actual ? ` · ${out.quality.actual.width}×${out.quality.actual.height}` : ''}.` };
  } catch (e: any) {
    if (e instanceof MediaRefusal) { log.info(`studio refused (${e.reason})`); return { ok: false, refused: true, message: e.say }; }
    if (ac.signal.aborted) return { ok: false, message: 'Cancelled.' };
    log.warn('studio failed: ' + (e?.message ?? e));
    return { ok: false, message: String(e?.message ?? e).slice(0, 300) };
  } finally { if (studioAbort === ac) studioAbort = null; }
}

// ---------------------------------------------------------------- image engine router (Studio shows the choice and why)
const keyChecks: Partial<Record<CredProvider, KeyCheck>> = {};
let conditioningCache: Awaited<ReturnType<typeof detectConditioning>> | null = null;
async function engineStates(): Promise<EngineStates> {
  const m = loadSettings().media;
  const keys = cloudKeys();
  const st = mediaStatus;
  const comfyUp = st.comfyui || (st.installed && m.autoStartLocal && st.engineKind === 'comfyui');
  const off = (k: string) => ({ available: !!keys[k], detail: keys[k] ? undefined : `no ${k} API key (Settings → Media Studio)` });
  return {
    comfyui: { available: comfyUp, running: st.comfyui, detail: comfyUp ? undefined : 'ComfyUI is not installed or not running', refsSupported: conditioningCache ? conditioningCache.refsSupported : undefined },
    forge: { available: st.a1111, running: st.a1111, detail: st.a1111 ? undefined : 'Forge/A1111 is not running' },
    openai: off('openai'), gemini: off('gemini'), stability: off('stability'), fal: off('fal'), replicate: off('replicate'), luma: off('luma'),
    pollinations: { available: !!m.freeOnline, detail: m.freeOnline ? undefined : 'the free online engine is turned off' },
    sketch: { available: true },
  };
}
async function imageRoute(q: any): Promise<RouteDecision> {
  const s = loadSettings();
  const ops: ImageOp[] = ['txt2img', 'img2img', 'inpaint', 'outpaint', 'upscale', 'references', 'edit', 'variation'];
  const op: ImageOp = ops.includes(q?.op) ? q.op : 'txt2img';
  if (op === 'references' && !conditioningCache && mediaStatus.comfyui) conditioningCache = await detectConditioning(s.media.comfyUrl).catch(() => null);
  const ids = Object.keys(ENGINE_CAPS);
  const states = await engineStates();
  let preferred: string = q?.preferred ?? 'auto';
  // Studio's coarse choices map to the engine the real pipeline would use
  if (preferred === 'local') preferred = states.comfyui?.available || !states.forge?.available ? 'comfyui' : 'forge';
  if (preferred === 'cloud') preferred = s.media.cloudImage;
  if (op === 'txt2img' && preferred === 'auto') {
    // text-to-image in Auto uses the configured cloud provider only (Settings → Media Studio), as generateImage does
    for (const id of ['openai', 'gemini', 'stability', 'fal', 'replicate', 'luma'] as const) if (id !== s.media.cloudImage) states[id] = { available: false, detail: `not the configured cloud provider (${s.media.cloudImage})` };
  }
  return routeImage({
    op, refs: Number(q?.refs) || 0, mask: !!q?.mask, width: Number(q?.width) || undefined, height: Number(q?.height) || undefined,
    mode: s.networkMode, internet: s.networkMode === 'offline' ? false : await checkInternet(),
    preferred: (ids.includes(preferred) ? preferred : 'auto') as EngineId | 'auto', cloudConsent: q?.cloudConsent === true, vramMB: engineCal?.vramMB ?? 0,
  }, states);
}

/**
 * Describe a reference picture's visible traits for the chosen roles with the LOCAL vision model (Ollama), so the
 * user can check what will be used. This is a text description only; generation conditions on the picture itself.
 * Never sent to a cloud model.
 */
async function analyzeReference(id: string, roles: string[]): Promise<{ ok: boolean; text: string; model?: string }> {
  return analyzeReferenceImage(getReference(id), roles, { ollama, visionModel: loadSettings().visionModels.ollama });
}

// ---------------------------------------------------------------- RAM alert (watchdog)
/**
 * What happens when the scheduler raises a RAM alert: measure, optionally unload Sammy's own model (severe + idle only),
 * show a clickable Windows toast that opens the Memory panel, and log the report. `synthetic` marks controlled test
 * readings: the toast title says TEST so it can't be mistaken for a real alert.
 */
async function onRamAlert({ telemetry: t, level, synthetic = false }: { telemetry: any; level: string; synthetic?: boolean }) {
  const s = loadSettings();
  const who = s.addressAs.split(',').map((x) => x.trim()).find((x) => /^boss$/i.test(x)) ?? s.addressAs.split(',')[0]?.trim() ?? '';
  let rep: MemReport | null = null;
  try { rep = await diagnoseMemory(); } catch (e: any) { log.warn('memory diagnosis failed: ' + e.message); }
  // Safe self-optimization only: at the severe level, while Sammy is idle, unload HER OWN local models. Other apps are never touched.
  let auto = '';
  let unloaded: string[] = [];
  if (rep && level === 'severe' && s.watchdog.ramAutoOptimize && agent.state === 'idle' && rep.models.length) {
    unloaded = await unloadOwnOllama().catch(() => [] as string[]);
    if (unloaded.length) { if (!unloadHold.reason) unloadHold = startHold('ram'); auto = ` I unloaded my own model (${unloaded.join(', ')}) to give you room. It isn't preloaded again until RAM drops below ${s.watchdog.ramPercent - 5}%; asking me something still loads it.`; }
  }
  const head = synthetic ? `TEST reading ${t.ram.percent}% (synthetic, real RAM ${rep?.ram.percent ?? '?'}%) · ` : '';
  const body = head + (rep ? toastText(rep, who) + (auto ? ' Unloaded my local model.' : '') : `RAM usage is ${t.ram.percent}% (${t.ram.usedGB}/${t.ram.totalGB} GB). Ask me "what is eating my RAM?"`);
  const title = (synthetic ? 'TEST · ' : '') + (level === 'severe' ? '⛔ S.A.M.M.I. watchdog — severe memory pressure' : '⚠ S.A.M.M.I. watchdog — critical memory usage');
  const n = new Notification({ title, body, icon: iconPath() });
  const shown = new Promise<boolean>((r) => { n.once('show', () => r(true)); setTimeout(() => r(false), 4000); });
  n.on('click', () => { toggleWindow(true); if (rep) emit({ type: 'memory', payload: rep }); });
  n.show();
  agent.logEntry({ kind: 'system', text: (synthetic ? '🧪 TEST alert (synthetic reading) — ' : '⚠ ') + (rep ? rep.text : body) + auto });
  return { level, unloaded, toastShown: await shown, title, measuredPercent: rep?.ram.percent ?? null };
}

// ---------------------------------------------------------------- live watchdog verification (capture mode only)
/**
 * Controlled, reversible test of the watchdog in the running app. Synthetic RAM readings (92 % and 96 %) go into
 * real Scheduler instances, which use the same hysteresis and sustain rules as production. The alert handler, Windows
 * toast, Ollama unload, Memory panel buttons and Resource Monitor are all real. Physical RAM is never filled.
 * Only the Resource Monitor window this test opens itself is closed again. Result: logs\watchdog-verify.json.
 */
/**
 * v4.7 live service check (capture mode, isolated SAMMI_DATA). Starts S.A.M.M.I.'s OWN llama-server on port 8090
 * (a server already on 8080 is left alone), checks its security, kills only that child to test crash recovery, runs the
 * heat hold through the real thermalGuard with synthetic temperatures, switches provider, and shuts down.
 * Writes logs/services-verify.json.
 */
async function verifyServicesLive(): Promise<Record<string, unknown>> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const out: Record<string, any> = { at: new Date().toISOString(), version: VERSION, data: paths.data, method: 'Real app (Electron capture mode), isolated SAMMI_DATA, real llama-server/Ollama/GPU. GPU temperatures in the hold test are synthetic readings fed to the real guard.' };
  const step = (k: string, v: any) => { out[k] = v; log.info(`services verify ${k}: ${JSON.stringify(v).slice(0, 400)}`); };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const ps = (cmd: string) => new Promise<string>((res) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 15000 }, (_e, o) => res(String(o ?? '').trim())));
  const listeners = (port: number) => ps(`(Get-NetTCPConnection -State Listen -LocalPort ${port} -EA SilentlyContinue | % { $_.LocalAddress }) -join ','`);
  const external = await ps(`(Get-Process llama-server,ollama -EA SilentlyContinue | % { "$($_.ProcessName):$($_.Id)" }) -join ','`);
  const allExt = external.split(',').filter(Boolean).map((x) => +x.split(':')[1]);
  // the processes that must survive: the external servers listening on their ports (short-lived helpers come and go on their own)
  const extPids = (await ps(`(Get-NetTCPConnection -State Listen -LocalPort 8080,11434 -EA SilentlyContinue | % { $_.OwningProcess } | Sort-Object -Unique) -join ','`)).split(',').filter(Boolean).map(Number);
  const gpu0 = await gpuProcessMemory();
  out.externalGpuBefore = Object.fromEntries([...extPids, ...allExt].map((p) => [p, gpu0[p] ?? null]));
  const model = loadSettings().models.ollama;
  step('baseline', { vram: await queryVram(), externalProcesses: external, mustSurvive: extPids, ollamaLoaded: (await ollama.loaded()).map((m) => m.name), listen8080: await listeners(8080) });

  // ---- 1. owned start with exclusive model handling
  updateSettings({ networkMode: 'online', sttProvider: 'openai', provider: 'llamacpp', llamacppUrl: 'http://127.0.0.1:8090', llamacpp: { ...loadSettings().llamacpp, port: 8090, manage: true, exclusive: true, gpuLayers: 'auto' }, remote: { ...loadSettings().remote, enabled: false } });
  const w = await ollama.warm(model);
  const beforeStart = { warmedInOllama: w.ok, loaded: (await ollama.loaded()).map((m) => m.name), vram: await queryVram() };
  const t0 = Date.now();
  const snap = await orchestrator.reconcile('verify startup');
  const llamaRow = snap.find((r) => r.id === 'llamacpp')!;
  step('start', { ms: Date.now() - t0, beforeStart, state: llamaRow.state, owner: llamaRow.owner, pid: llamaMgr.pid, port: llamaMgr.port, alias: llamaMgr.alias, offload: llamaMgr.offload, gpuLayers: llamaMgr.gpuLayersUsed, marginMiB: llamaMgr.marginUsed, startMs: llamaMgr.startMs, vramBefore: llamaMgr.vramBefore, vramAfter: llamaMgr.vramAfter, ollamaLoadedAfter: (await ollama.loaded()).map((m) => m.name), ollamaRow: snap.find((r) => r.id === 'ollama'), bench: await llamaMgr.bench() });
  out.pass_start = llamaRow.state === 'healthy' && llamaRow.owner === 'sammi' && llamaMgr.port === 8090;
  out.pass_exclusive = beforeStart.loaded.some((n) => n.startsWith(model)) && !(await ollama.loaded()).some((m) => m.name.startsWith(model));

  // ---- 2. security
  const u = llamaMgr.url; const auth = llamaMgr.authHeader();
  const key = (auth.Authorization ?? '').replace(/^Bearer /, '');
  const st = async (path_: string, init: RequestInit = {}) => { try { const r = await fetch(u + path_, { ...init, signal: AbortSignal.timeout(5000) }); return { status: r.status, acao: r.headers.get('access-control-allow-origin') }; } catch (e: any) { return { status: 0, error: e?.message }; } };
  const cmdline = await ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${llamaMgr.pid}").CommandLine`);
  const sec = {
    healthNoKey: await st('/health'), modelsNoKey: await st('/v1/models'), modelsWrongKey: await st('/v1/models', { headers: { Authorization: 'Bearer wrong' } }), modelsWithKey: await st('/v1/models', { headers: auth }),
    corsPreflightForeign: await st('/v1/chat/completions', { method: 'OPTIONS', headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' } }),
    corsGetForeign: await st('/v1/models', { headers: { ...auth, Origin: 'http://evil.example' } }),
    webui: await st('/'),
    listenAddresses: await listeners(8090),
    keyLength: key.length, keyInCommandLine: !!key && cmdline.includes(key), apiKeyFlagInCommandLine: /--api-key/.test(cmdline), hostArg: /--host 127\.0\.0\.1/.test(cmdline),
    keyInLog: (() => { try { return !!key && fs.readFileSync(path.join(paths.logs, 'llama-server.log'), 'utf8').includes(key); } catch { return false; } })(),
    keyInAppLog: (() => { try { return !!key && fs.readdirSync(paths.logs).some((f) => f.endsWith('.log') && fs.readFileSync(path.join(paths.logs, f), 'utf8').includes(key)); } catch { return false; } })(),
  };
  step('security', sec);
  out.pass_security = sec.modelsNoKey.status === 401 && sec.modelsWrongKey.status === 401 && sec.modelsWithKey.status === 200 && sec.corsGetForeign.acao !== '*' && sec.corsGetForeign.acao !== 'http://evil.example' && (sec.corsPreflightForeign as any).acao !== 'http://evil.example' && (sec.corsPreflightForeign as any).acao !== '*'
    && sec.listenAddresses === '127.0.0.1' && !sec.keyInCommandLine && !sec.apiKeyFlagInCommandLine && !sec.keyInLog && !sec.keyInAppLog;

  // ---- 3. chat + tool call through the app's own llama.cpp provider path
  try {
    const t1 = Date.now();
    const r = await fetch(u + '/v1/chat/completions', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(120000),
      body: JSON.stringify({ model: llamaMgr.alias, temperature: 0, max_tokens: 120, messages: [{ role: 'user', content: 'What is the weather in Dhaka right now? Use the tool.' }], tools: [{ type: 'function', function: { name: 'get_weather', description: 'Current weather for a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }] }) });
    const j: any = await r.json();
    const tc = j.choices?.[0]?.message?.tool_calls?.[0];
    const models = await llamacpp.listModels();
    step('chat', { status: r.status, ms: Date.now() - t1, toolCall: tc ? { name: tc.function?.name, args: tc.function?.arguments } : null, providerListModels: models });
    out.pass_chat = r.status === 200 && tc?.function?.name === 'get_weather' && /dhaka/i.test(tc.function.arguments ?? '') && models.length > 0;
  } catch (e: any) { step('chat', { error: e?.message }); out.pass_chat = false; }

  // ---- 4. crash recovery (kill only our own child)
  const ownPid = llamaMgr.pid!;
  if (ownPid && !extPids.includes(ownPid)) {
    const t2 = Date.now();
    try { execFileSync('taskkill', ['/PID', String(ownPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ }
    let row = orchestrator.get('llamacpp')!;
    for (let i = 0; i < 120; i++) { await sleep(1000); row = orchestrator.get('llamacpp')!; if (row.restarts > 0 && row.state === 'healthy' && llamaMgr.pid && llamaMgr.pid !== ownPid) break; }
    step('crash', { killedPid: ownPid, newPid: llamaMgr.pid, restarts: row.restarts, state: row.state, recoveredMs: Date.now() - t2, externalStillAlive: extPids.map((p) => [p, alive(p)]), otherExternalAtBaseline: allExt.filter((p) => !extPids.includes(p)).map((p) => [p, alive(p)]) });
    out.pass_crash = row.state === 'healthy' && row.restarts === 1 && llamaMgr.pid !== ownPid && extPids.every(alive);
  }

  // ---- 5. heat hold through the real guard (synthetic GPU temperatures), llama.cpp moves to the CPU and back
  lastUnload = 0;
  const lim = ollamaPolicy(loadSettings().thermalMode, loadSettings()).unloadAtC;
  await thermalGuard(lim + 10, 50);
  await sleep(500);
  const hot = { hold: { ...unloadHold }, gpuLayers: llamaMgr.gpuLayersUsed, offload: llamaMgr.offload, ownVramMiB: llamaMgr.vramOwnMiB, healthy: llamaMgr.state === 'running' };
  await thermalGuard(lim - 3, 50); // below the limit but above the resume point: still held
  const stillHeld = unloadHold.reason === 'thermal';
  unloadHold = { ...unloadHold, since: unloadHold.since - 200_000 };
  await thermalGuard(lim - 12, 50); // cool reading starts the stable timer
  unloadHold = { ...unloadHold, coolSince: unloadHold.coolSince - 61_000 };
  await thermalGuard(lim - 12, 50); // stable for a minute → release → restart on the GPU
  for (let i = 0; i < 60 && llamaMgr.gpuLayersUsed === '0'; i++) await sleep(1000);
  for (let i = 0; i < 120 && llamaMgr.state !== 'running'; i++) await sleep(1000);
  step('thermalLlama', { limitC: lim, hot, stillHeldBetween: stillHeld, released: !unloadHold.reason, gpuLayersAfter: llamaMgr.gpuLayersUsed, offloadAfter: llamaMgr.offload, ownVramAfterMiB: llamaMgr.vramOwnMiB });
  out.pass_thermal_llama = hot.hold.reason === 'thermal' && hot.gpuLayers === '0' && (hot.offload?.gpu ?? 0) === 0 && stillHeld && !unloadHold.reason && llamaMgr.gpuLayersUsed !== '0' && (llamaMgr.offload?.gpu ?? 0) > 0;

  // ---- 6. provider switch releases the owned llama.cpp server and its VRAM
  const vramWithLlama = await queryVram();
  const t3 = Date.now();
  updateSettings({ provider: 'ollama' });
  const snap2 = await orchestrator.reconcile('verify provider switch');
  await sleep(1500);
  const vramAfterSwitch = await queryVram();
  step('switch', { ms: Date.now() - t3, llamaState: snap2.find((r) => r.id === 'llamacpp')!.state, owned: llamaMgr.owned, listen8090: await listeners(8090), vramWithLlama, vramAfterSwitch, ollamaRow: snap2.find((r) => r.id === 'ollama') });
  out.pass_switch = !llamaMgr.owned && (await listeners(8090)) === '' && !!vramWithLlama && !!vramAfterSwitch && vramAfterSwitch.usedMiB < vramWithLlama.usedMiB;

  // ---- 7. the reload oscillation fix: Ollama model unloaded for heat is NOT warmed again by the 30 s refresh
  const hasModel = async () => (await ollama.loaded()).some((m) => m.name.startsWith(model));
  const waitFor = async (want: boolean, ms: number) => { for (let i = 0; i < ms / 500; i++) { if ((await hasModel()) === want) return true; await sleep(500); } return (await hasModel()) === want; };
  warmedModel = '';
  await refreshModels(true);
  const warmed = await waitFor(true, 60_000); // the warm-up runs in the background
  lastUnload = 0;
  await thermalGuard(lim + 10, 50);
  const afterUnload = (await ollama.loaded()).map((m) => m.name);
  const reloads: string[][] = [];
  for (let i = 0; i < 3; i++) { await refreshModels(); await sleep(5000); reloads.push((await ollama.loaded()).map((m) => m.name)); }
  unloadHold = { ...unloadHold, since: unloadHold.since - 200_000 };
  await thermalGuard(lim - 12, 50);
  unloadHold = { ...unloadHold, coolSince: unloadHold.coolSince - 61_000 };
  await thermalGuard(lim - 12, 50);
  await refreshModels();
  await waitFor(true, 60_000);
  const afterRelease = (await ollama.loaded()).map((m) => m.name);
  step('thermalOllama', { warmedFirst: warmed, afterUnload, refreshesDuringHold: reloads, released: !unloadHold.reason, afterRelease });
  out.pass_no_oscillation = warmed && !afterUnload.some((n) => n.startsWith(model)) && reloads.every((l) => !l.some((n) => n.startsWith(model))) && afterRelease.some((n) => n.startsWith(model));
  await ollama.unload(model).catch(() => {}); warmedModel = '';
  await waitFor(false, 20_000);

  // ---- 8. repeated start/stop (leaks, timings)
  const cycles: any[] = [];
  updateSettings({ provider: 'llamacpp' });
  const vram0 = await queryVram();
  for (let i = 0; i < 3; i++) {
    const a = Date.now(); const r = await startLlama(); const startMs = Date.now() - a;
    const pid = llamaMgr.pid!; const ownMiB = llamaMgr.vramOwnMiB; const offload = llamaMgr.offload;
    const b = Date.now(); await llamaMgr.stop(); const stopMs = Date.now() - b;
    await sleep(1500);
    const g = await gpuProcessMemory();
    cycles.push({ ok: r.ok, error: r.error, pid, startMs, stopMs, ownVramMiB: ownMiB, offload, processGone: !alive(pid), gpuCounterAfterStop: g[pid] ?? null, vramTotalAfterStop: (await queryVram())?.usedMiB, port8090: await listeners(8090) });
  }
  step('cycles', { vramBaseline: vram0?.usedMiB, cycles });
  // leak check per process: each stopped server is gone and holds no GPU memory; every start reports the same VRAM
  const sizes = cycles.map((c) => c.ownVramMiB ?? 0);
  out.pass_cycles = cycles.every((c) => c.ok && c.port8090 === '' && c.processGone && !c.gpuCounterAfterStop) && Math.max(...sizes) - Math.min(...sizes) < 150;

  // ---- 8b. Settings → Services in the real window, and the settings path (manage off → our server is released)
  await orchestrator.reconcile('verify ui');
  const js = (c: string) => win!.webContents.executeJavaScript(c);
  const view = await servicesView();
  await js(`(document.querySelector('#btn-settings') || document.querySelector('[data-open-settings]'))?.click(); document.querySelector('#settings-tabs .tab[data-tab="services"]').click();`);
  await sleep(6000);
  let shotFile = '';
  try { const img = await win!.webContents.capturePage(); shotFile = path.join(paths.logs, 'services-tab.png'); fs.writeFileSync(shotFile, img.toPNG()); } catch (e: any) { shotFile = 'capture failed: ' + e?.message; }
  const rowsText: string = await js(`document.querySelector('#svc-rows')?.innerText ?? ''`);
  const manageBefore: boolean = await js(`document.querySelector('#tg-llama-manage').classList.contains('on')`);
  await js(`window.sammi.updateSettings({ llamacpp: { manage: false } })`);
  for (let i = 0; i < 40 && llamaMgr.owned; i++) await sleep(500);
  const releasedByToggle = !llamaMgr.owned && loadSettings().llamacpp.port === 8090; // other llama.cpp fields kept (partial patch merged)
  await js(`window.sammi.updateSettings({ llamacpp: { manage: true } })`);
  for (let i = 0; i < 120 && !(llamaMgr.owned && llamaMgr.state === 'running'); i++) await sleep(500);
  step('ui', { rowsText: rowsText.slice(0, 1500), manageBefore, releasedByToggle, restartedByToggle: llamaMgr.owned && llamaMgr.state === 'running', screenshot: shotFile,
    view: { services: view.services.map((r) => ({ id: r.id, state: r.state, owner: r.owner, ramMB: r.ramMB, vramMB: r.vramMB, required: r.required })), models: view.models, duplicates: view.duplicates, providers: view.providers, vram: view.vram, hold: view.hold } });
  const lr = view.services.find((r) => r.id === 'llamacpp');
  out.pass_ui = /llama\.cpp/.test(rowsText) && manageBefore && releasedByToggle && llamaMgr.owned && !!lr?.vramMB && lr.vramMB > 500 && !!lr.ramMB;

  // ---- 9. shutdown: owned services only
  await orchestrator.reconcile('verify before shutdown');
  const ownedBefore = orchestrator.snapshot().filter((r) => r.owner === 'sammi').map((r) => r.id);
  const t4 = Date.now();
  const stopped = await orchestrator.stopOwned();
  await sleep(1000);
  step('shutdown', { ms: Date.now() - t4, ownedBefore, stopped, listen8090: await listeners(8090), externalStillAlive: extPids.map((p) => [p, alive(p)]), listen8080: await listeners(8080) });
  out.pass_shutdown = (await listeners(8090)) === '' && extPids.every(alive);
  const gpu1 = await gpuProcessMemory();
  out.externalGpuAfter = Object.fromEntries([...extPids, ...allExt].map((p) => [p, gpu1[p] ?? null]));
  out.passed = Object.keys(out).filter((k) => k.startsWith('pass_') && out[k] === true).length;
  out.total = Object.keys(out).filter((k) => k.startsWith('pass_')).length;
  fs.writeFileSync(path.join(paths.logs, 'services-verify.json'), JSON.stringify(out, null, 2));
  return out;
}

/**
 * v4.7 live provider check (capture mode, isolated SAMMI_DATA with a copy of the encrypted keys). Free model lists;
 * the retired Gemini model through the real agent (404, then the registry picks a live model, then one tiny answer);
 * OpenAI through the real agent (expected: no credits → one request, friendly message, no retries). No image or paid
 * Anthropic request. Writes logs/providers-verify.json. Key values are never logged.
 */
async function verifyProvidersLive(): Promise<Record<string, unknown>> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const out: Record<string, any> = { at: new Date().toISOString(), version: VERSION, method: 'Real app (capture mode), isolated SAMMI_DATA, real provider APIs with the user\'s stored keys (values never read into the report).' };
  const step = (k: string, v: any) => { out[k] = v; log.info(`providers verify ${k}: ${JSON.stringify(v).slice(0, 500)}`); };
  const hosts: Record<string, number> = {};
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => { try { const u = new URL(typeof input === 'string' ? input : input.url); if (!/^(127\.|localhost)/.test(u.hostname)) { const k = u.hostname + u.pathname.replace(/\/models\/[^/:]+/, '/models/*').replace(/key=[^&]+/, ''); hosts[k] = (hosts[k] ?? 0) + 1; } } catch { /* ignore */ } return realFetch(input, init); }) as any;
  const d = (agent as any).d; const origEmit = d.emit;
  const entries = new Map<string, any>();
  d.emit = (ev: any) => { if (ev.type === 'log') entries.set(ev.payload.id, { ...ev.payload }); else if (ev.type === 'log-update') { const e = entries.get(ev.payload.id); if (e) Object.assign(e, ev.payload); } return origEmit(ev); };
  const ask = async (text: string) => {
    const before = new Set(entries.keys()); const h0 = { ...hosts }; const t0 = Date.now();
    await agent.handle(text, 'typed');
    for (let i = 0; i < 120 && agent.state !== 'idle'; i++) await sleep(500);
    const calls = Object.fromEntries(Object.entries(hosts).map(([k, v]) => [k, v - (h0[k] ?? 0)]).filter(([, v]) => (v as number) > 0));
    return { ms: Date.now() - t0, log: [...entries.values()].filter((e) => !before.has(e.id)).map((e) => ({ kind: e.kind, text: String(e.text ?? '').slice(0, 500) })), calls };
  };
  const hasKey = { gemini: !!getKey('GEMINI_API_KEY'), openai: !!getKey('OPENAI_API_KEY'), anthropic: !!getKey('ANTHROPIC_API_KEY') };
  step('keys', hasKey);
  step('startup', { geminiModelAfterStartup: loadSettings().models.gemini, visionAfterStartup: loadSettings().visionModels.gemini, geminiListed: modelCache.gemini.length, openaiListed: modelCache.openai.length, anthropicListed: modelCache.anthropic.length, health: providerHealth.all().map((h) => ({ p: h.provider, status: h.status, models: h.models })) });

  // ---- Gemini: retired model → friendly error + registry → next question works
  if (hasKey.gemini) {
    updateSettings({ networkMode: 'online', provider: 'gemini', models: { ...loadSettings().models, gemini: 'gemini-2.5-flash' } });
    geminiUnavailable.clear();
    const a1 = await ask('Reply with just the word OK.');
    for (let i = 0; i < 20 && loadSettings().models.gemini === 'gemini-2.5-flash'; i++) await sleep(500);
    const picked = loadSettings().models.gemini;
    const a2 = await ask('Reply with just the word OK.');
    step('gemini', { first: a1, picked, second: a2, health: providerHealth.get('gemini') });
    out.pass_gemini_retired = a1.log.some((e) => e.kind === 'error' || /not available|isn't available|no longer|unavailable|retired/i.test(e.text)) && picked !== 'gemini-2.5-flash' && a1.log.concat(a2.log).some((e) => /Gemini model/.test(e.text))
      && a2.log.some((e) => e.kind === 'assistant' && /ok/i.test(e.text));
  }
  // ---- OpenAI: no credits → one request, friendly message with the billing link, no retry loop, TTS skips it
  if (hasKey.openai) {
    updateSettings({ networkMode: 'online', provider: 'openai' });
    const a = await ask('Reply with just the word OK.');
    const chatCalls = Object.entries(a.calls).filter(([k]) => /api\.openai\.com\/v1\/(chat|responses)/.test(k)).reduce((x, [, v]) => x + (v as number), 0);
    const h = providerHealth.get('openai');
    step('openai', { ask: a, chatCalls, health: { status: h.status, lastError: h.lastError }, pausedForBackground: providerHealth.pausedForBackground('openai'), ttsOrder: tts.order('en') });
    out.pass_openai_quota_or_ok = (h.status === 'quota' && chatCalls === 1 && a.log.some((e) => e.text.includes('https://platform.openai.com/settings/organization/billing')) && !tts.order('en').includes('openai' as any))
      || (h.status === 'ok' && a.log.some((e) => e.kind === 'assistant')); // if credits were added meanwhile, a normal answer is also correct
  }
  // ---- Anthropic: free model list only (a message would be billed)
  step('anthropic', { keyStored: hasKey.anthropic, modelsListed: modelCache.anthropic.length, health: providerHealth.get('anthropic').status });
  step('allCloudCalls', hosts);
  d.emit = origEmit; globalThis.fetch = realFetch;
  out.passed = Object.keys(out).filter((k) => k.startsWith('pass_') && out[k] === true).length;
  out.total = Object.keys(out).filter((k) => k.startsWith('pass_')).length;
  fs.writeFileSync(path.join(paths.logs, 'providers-verify.json'), JSON.stringify(out, null, 2));
  return out;
}

/**
 * v4.7 answer quality of a small local model (qwen2.5:3b) with the old and the new (focused) prompt, through the real
 * agent in Offline mode. Same questions, history cleared between sets. Scored by simple, stated checks — not a benchmark.
 * Writes logs/prompts-verify.json.
 */
async function verifyPromptsLive(): Promise<Record<string, unknown>> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const Q: { q: string; expect: RegExp; tool?: boolean }[] = [
    { q: 'Hi Sammi!', expect: /hi|hello|hey|help/i },
    { q: 'What is the capital of Japan?', expect: /tokyo/i },
    { q: 'How many legs does a spider have?', expect: /\b(eight|8)\b/i },
    { q: 'What is 17 times 3?', expect: /\b51\b/ },
    { q: 'Who wrote Romeo and Juliet?', expect: /shakespeare/i },
    { q: 'Explain what a GPU is in one sentence.', expect: /graphic/i },
    { q: 'Tell me one fun fact about cats.', expect: /cat/i },
    { q: 'Write one short sentence about rain.', expect: /rain/i },
    { q: 'How much RAM is my PC using right now?', expect: /\d+(\.\d+)?\s*(%|gb|percent)/i, tool: true },
    { q: 'Thanks, that is all.', expect: /welcome|anytime|glad|no problem|happy|sure/i },
    // the user's own voice transcripts from 2026-12-09 (logs/sammi.log, local), including two misheard ones
    { q: 'S.A.M.I.I.I.I.I.I.I.I.', expect: /repeat|again|didn.t catch|not sure|unclear|could you|pardon|sorry|what do you|how can i help|yes\?|listening/i },
    { q: 'Sammy, what happened to your lives?', expect: /repeat|mean|not sure|clarif|sorry|lives|voice|\?/i },
    { q: 'Sammy, what happened to your voice? Voice.', expect: /voice|speech|speak|audio|sound/i },
    { q: 'In this offline mode, what services can you still provide for me? And what tools can you still use?', expect: /offline|local|without (the )?internet|this (pc|computer)|files?|apps?|system/i },
    { q: "How's it going?", expect: /good|great|well|fine|going|thanks/i },
    { q: 'Why is it taking so long to respond to my questions on any type of conversation?', expect: /model|cpu|gpu|hardware|memory|ram|local|load|slow/i },
  ];
  const d = (agent as any).d; const origEmit = d.emit;
  const entries = new Map<string, any>();
  d.emit = (ev: any) => { if (ev.type === 'log') entries.set(ev.payload.id, { ...ev.payload }); else if (ev.type === 'log-update') { const e = entries.get(ev.payload.id); if (e) Object.assign(e, ev.payload); } return origEmit(ev); };
  updateSettings({ networkMode: 'offline', provider: 'ollama' });
  const model = loadSettings().models.ollama;
  await ollama.warm(model);
  const run = async (label: string, small: '0' | '1') => {
    process.env.SAMMI_SMALL_PROMPT = small;
    (agent as any).history = [];
    const rows: any[] = [];
    for (const item of Q) {
      const before = new Set(entries.keys()); const t0 = Date.now();
      await agent.handle(item.q, 'typed');
      for (let i = 0; i < 240 && agent.state !== 'idle'; i++) await sleep(500);
      const got = [...entries.values()].filter((e) => !before.has(e.id));
      const answer = got.filter((e) => e.kind === 'assistant').map((e) => String(e.text ?? '')).join(' ').trim();
      const tools = got.filter((e) => e.kind === 'tool').map((e) => e.tool);
      const offTopicTime = !/time|date|clock/i.test(item.q) && /(current|the) (time|date)|what time|time and date|date and time/i.test(answer);
      const ok = item.expect.test(answer) && !offTopicTime && (!item.tool || tools.length > 0);
      rows.push({ q: item.q, ok, answer: answer.slice(0, 300), tools, offTopicTime, ms: Date.now() - t0 });
      log.info(`prompts ${label}: ${ok ? 'OK ' : 'BAD'} ${item.q} → ${answer.slice(0, 120)}`);
    }
    return { label, score: rows.filter((r) => r.ok).length, of: rows.length, offTopicTime: rows.filter((r) => r.offTopicTime).length, meanMs: Math.round(rows.reduce((a, r) => a + r.ms, 0) / rows.length), rows };
  };
  const before = await run('old prompt', '0');
  const after = await run('focused small-model prompt', '1');
  d.emit = origEmit;
  delete process.env.SAMMI_SMALL_PROMPT;
  const out = { at: new Date().toISOString(), version: VERSION, model, method: 'Real agent, Offline mode, Ollama ' + model + ', same 16 questions (10 simple + 6 real voice transcripts of the user); check = expected keyword present, no unrequested time/date talk, and a tool used where the question needs live data. Not a benchmark.', before, after };
  fs.writeFileSync(path.join(paths.logs, 'prompts-verify.json'), JSON.stringify(out, null, 2));
  return out;
}

async function verifyWatchdogLive(): Promise<Record<string, unknown>> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const js = (c: string) => win!.webContents.executeJavaScript(c);
  const names = async () => (await ollama.loaded()).map((m) => m.name);
  const out: Record<string, any> = { at: new Date().toISOString(), method: 'Synthetic RAM readings fed to real Scheduler instances; the app, toast, Ollama and Windows are real. Physical RAM was not filled.' };
  const model = loadSettings().models.ollama;
  await ensureOllama(); // starts the installed Ollama the same way the packaged app does (stopped again on exit)
  for (let i = 0; i < 40 && !(await ollama.available()); i++) await sleep(500);
  out.ollamaAvailable = await ollama.available();
  const base = await telemetry.snapshot();
  const fake = (percent: number) => ({ ...base, ts: Date.now(), ram: { totalGB: base.ram.totalGB, usedGB: Math.round(base.ram.totalGB * percent) / 100, percent } });
  const raise = async (percent: number) => {
    const s = new Scheduler();
    const t0 = Date.now();
    const hit = new Promise<{ level: string }>((r) => s.once('ram-alert', (a: any) => r(a)));
    let fired: { level: string } | null = null;
    hit.then((a) => { fired = a; });
    for (let i = 0; i < 20 && !fired; i++) { s.onTelemetry(fake(percent) as any); await sleep(1000); }
    if (!fired) return { percent, fired: false };
    const f = fired as { level: string };
    const r = await onRamAlert({ telemetry: fake(percent), level: f.level, synthetic: true });
    return { percent, fired: true, afterMs: Date.now() - t0, ...r };
  };
  try {
    // 1) critical: alert and toast, no unload
    const w1 = await ollama.warm(model);
    out.critical = { modelLoadedBefore: w1.ok ? await names() : [], ...(await raise(92)), modelLoadedAfter: await names() };
    // 2) severe while idle: alert, toast, and Sammy's own model unloaded
    out.agentState = agent.state;
    const w2 = await ollama.warm(model);
    out.severe = { modelLoadedBefore: w2.ok ? await names() : [], ...(await raise(96)), modelLoadedAfter: await names() };
    // 3) Optimize S.A.M.M.I. button in the Memory panel
    const w3 = await ollama.warm(model);
    const before3 = w3.ok ? await names() : [];
    await js(`document.getElementById('ram-card').click()`);
    for (let i = 0; i < 40; i++) { await sleep(250); if (await js(`document.querySelectorAll('#mem-rows tr').length`)) break; }
    const t3 = Date.now();
    await js(`document.getElementById('mem-optimize').click()`);
    await sleep(300);
    for (let i = 0; i < 60; i++) { await sleep(250); if (!(await js(`document.getElementById('mem-optimize').disabled`))) break; }
    out.optimize = { modelLoadedBefore: before3, modelLoadedAfter: await names(), ms: Date.now() - t3, buttonLabel: await js(`document.getElementById('mem-optimize').textContent`), panelSummary: String(await js(`document.getElementById('mem-summary').innerText`)).replace(/\s+/g, ' ').slice(0, 300) };
    // 4) Resource Monitor button
    const pids = async () => { const r = await runPSJson<any>(`@(Get-Process perfmon,resmon -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id) | ConvertTo-Json -Compress`).catch(() => []); return (Array.isArray(r) ? r : r == null ? [] : [r]).map(Number); };
    const pre = await pids();
    await js(`document.getElementById('mem-resmon').click()`);
    let opened: number[] = [];
    for (let i = 0; i < 40 && !opened.length; i++) { await sleep(500); opened = (await pids()).filter((p) => !pre.includes(p)); }
    out.resourceMonitor = { opened: opened.length > 0, newPids: opened, alreadyRunningBefore: pre };
    if (opened.length) {
      await sleep(2500);
      await runPS(opened.map((p) => `$p=Get-Process -Id ${p} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`).join('; '), 10000);
      await sleep(3000);
      out.resourceMonitor.closedByTest = (await pids()).filter((p) => opened.includes(p)).length === 0;
    }
    await js(`document.getElementById('mem-close').click()`);
  } catch (e: any) { out.error = String(e?.message ?? e); }
  const c = out.critical, s = out.severe, o = out.optimize, m = out.resourceMonitor;
  out.pass = {
    criticalAlert: !!c?.fired && c.level === 'critical' && c.toastShown === true && (c.unloaded ?? []).length === 0,
    severeAlertAndAutoUnload: !!s?.fired && s.level === 'severe' && s.toastShown === true && (s.modelLoadedBefore ?? []).length > 0 && (s.modelLoadedAfter ?? []).length === 0,
    optimizeButton: !!o && o.modelLoadedBefore.length > 0 && o.modelLoadedAfter.length === 0,
    resourceMonitorButton: !!m?.opened,
  };
  try { fs.writeFileSync(path.join(ensureDir(paths.logs), 'watchdog-verify.json'), JSON.stringify(out, null, 2)); } catch { /* ignore */ }
  return out;
}

// ---------------------------------------------------------------- live picker verification (capture mode only)
/**
 * Exercises the in-app reference picker in the running app: renderer UI → IPC → main-process checks. No native
 * Windows dialog is opened. A temporary test folder holds an ordinary picture and a sub-folder that is added to the
 * exclusion list for this run only (settings.json is not changed). Checks:
 *  - the blocked sub-folder is not listed;
 *  - browsing into it is refused;
 *  - picking a file inside it is refused;
 *  - the ordinary picture is accepted.
 * The picker panel is opened through its real button. Only the test folder is listed. Result: logs\picker-verify.json.
 */
async function verifyPickerLive(): Promise<Record<string, unknown>> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const js = (c: string) => win!.webContents.executeJavaScript(c);
  const dir = ensureDir(path.join(paths.run, 'picker-test'));
  const blocked = ensureDir(path.join(dir, 'blocked-folder'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const okFile = path.join(dir, 'ok-test.png'), badFile = path.join(blocked, 'blocked-test.png');
  fs.writeFileSync(okFile, png); fs.writeFileSync(badFile, png);
  const saved = loadSettings().privacy.excludedPaths;
  setExcludedPaths([...saved, blocked]); // this run only
  const out: Record<string, any> = { at: new Date().toISOString(), method: 'In-app picker driven in the running app (button click, then IPC browse and pick). No native dialog.' };
  try {
    // open the Studio and the picker through the real UI, pointed at the test folder
    await js(`document.getElementById('btn-studio')?.click()`);
    await sleep(800);
    await js(`(async () => { const m = document.querySelector('#studio [data-mode="img2img"]'); if (m) m.click(); })()`);
    await sleep(400);
    out.pickerButtonPresent = await js(`!!document.getElementById('st-pick')`);
    await js(`document.getElementById('st-pick')?.click()`);
    await sleep(600);
    out.pickerOpened = await js(`!document.getElementById('picker').classList.contains('hidden')`);
    out.rootsShown = await js(`document.querySelectorAll('#pk-roots button').length`);
    await js(`window.__pkGo && window.__pkGo(${JSON.stringify(dir)})`);
    for (let i = 0; i < 20; i++) { await sleep(200); if (await js(`document.querySelectorAll('#pk-list [data-path]').length`)) break; }
    const listed: string[] = await js(`[...document.querySelectorAll('#pk-list [data-path]')].map((e) => e.dataset.name)`);
    out.listedInTestFolder = listed;
    out.blockedFolderHidden = !listed.includes('blocked-folder') && listed.includes('ok-test.png');
    const intoBlocked = await js(`window.sammi.refBrowse(${JSON.stringify(blocked)})`);
    out.browseIntoBlocked = { ok: intoBlocked.ok, entries: intoBlocked.entries.length, message: intoBlocked.message };
    const pickBad = await js(`window.sammi.refPick(${JSON.stringify(badFile)})`);
    out.pickBlocked = { ok: pickBad.ok, reason: pickBad.reason, message: pickBad.message };
    // pick the ordinary picture through the list item (real click)
    await js(`document.querySelector('#pk-list [data-name="ok-test.png"]')?.click()`);
    await sleep(800);
    out.pickAllowed = { pickerClosed: await js(`document.getElementById('picker').classList.contains('hidden')`), referenceShown: await js(`!!document.getElementById('st-ref-img')?.getAttribute('src')?.startsWith('data:image/png')`) };
    await js(`document.getElementById('btn-studio-close')?.click()`);
  } catch (e: any) { out.error = String(e?.message ?? e); }
  finally { setExcludedPaths(saved); fs.rmSync(dir, { recursive: true, force: true }); }
  out.pass = {
    excludedFolderNotListed: out.blockedFolderHidden === true,
    browseIntoExcludedRefused: out.browseIntoBlocked?.ok === false && out.browseIntoBlocked?.entries === 0,
    excludedFileRefused: out.pickBlocked?.ok === false && /exclusion list/.test(out.pickBlocked?.message ?? ''),
    allowedFileAccepted: out.pickAllowed?.pickerClosed === true && out.pickAllowed?.referenceShown === true,
  };
  try { fs.writeFileSync(path.join(ensureDir(paths.logs), 'picker-verify.json'), JSON.stringify(out, null, 2)); } catch { /* ignore */ }
  return out;
}

// ---------------------------------------------------------------- live image-resolution verification (capture mode only)
/**
 * Generates two pictures on the installed local engine (2K square and 4K 16:9). For each it records the requested
 * size, the native size the model painted, the method (native / AI upscale / resampled) and the final size, read
 * from the saved file's header. Only the local engine is used. Result: logs\image-verify.json.
 */
async function verifyImagesLive(): Promise<Record<string, unknown>> {
  const out: Record<string, any> = { at: new Date().toISOString(), method: 'Real local-engine generations; final size read from the saved PNG header.' };
  const ac = new AbortController();
  const env = await studioEnv(ac.signal);
  const runs: [string, Quality, Aspect][] = [['2K square', 'high', '1:1'], ['4K 16:9', 'ultra', '16:9']];
  out.runs = [];
  for (const [label, quality, aspect] of runs) {
    const t0 = Date.now();
    try {
      const r = await generateImage({ prompt: 'a lighthouse on a rocky cliff at sunset, oil painting', quality, aspect, engine: 'local', seed: 1234 }, env);
      const file = resolveMediaFile(r.item.file);
      const dims = file ? imageDims(fs.readFileSync(file)) : null;
      out.runs.push({ label, quality, aspect, seconds: Math.round((Date.now() - t0) / 1000), engine: r.item.engine, requested: r.quality.requested, native: r.quality.native ?? null, method: r.quality.method, reported: r.quality.actual, fileHeader: dims, shortfall: r.quality.shortfall ?? null, file: r.item.file });
    } catch (e: any) { out.runs.push({ label, quality, aspect, error: String(e?.message ?? e).slice(0, 300) }); }
  }
  out.pass = Object.fromEntries(out.runs.map((r: any) => [r.label, !!r.fileHeader && !!r.requested && r.fileHeader.width === r.requested.width && r.fileHeader.height === r.requested.height]));
  try { fs.writeFileSync(path.join(ensureDir(paths.logs), 'image-verify.json'), JSON.stringify(out, null, 2)); } catch { /* ignore */ }
  return out;
}

// ---------------------------------------------------------------- real-app acceptance run (capture mode only)
/**
 * The v4.6 acceptance workflows, run in the real app with an isolated SAMMI_DATA. The UI is driven through its own
 * buttons where a button exists, otherwise through the renderer bridge (renderer → IPC → main), never by calling engine
 * code directly. Engines, Ollama and the GPU are real. Test pictures are synthetic (made by this project's own earlier
 * test runs) and are copied into the isolated data folder. No native dialog is used and no folder outside the
 * isolated data and the test fixtures is listed. Phase 1 ends with a real restart (app.relaunch); phase 2 checks what
 * persisted, then the offline / consent / explanation checks. Result: logs\acceptance-v46.json (+ screenshots).
 */
async function verifyAcceptanceLive(phase: 1 | 2): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const js = (c: string) => win!.webContents.executeJavaScript(c);
  const outArg = process.argv.find((a) => a.startsWith('--accept-out='));
  const outDir = ensureDir(outArg ? outArg.slice('--accept-out='.length) : path.join(paths.logs, 'acceptance'));
  const stateFile = path.join(paths.logs, 'acceptance-phase1.json');
  const shot = async (name: string) => { try { const img = await win!.webContents.capturePage(); fs.writeFileSync(path.join(outDir, name + '.png'), img.toPNG()); return name + '.png'; } catch (e: any) { return 'screenshot failed: ' + e?.message; } };
  const waitFor = async (expr: string, ms: number) => { const t = Date.now(); while (Date.now() - t < ms) { if (await js(expr).catch(() => false)) return true; await sleep(300); } return false; };
  const W: Record<string, any> = phase === 1 ? {} : JSON.parse(fs.readFileSync(stateFile, 'utf8')).W;
  const step = async (id: string, title: string, fn: () => Promise<Record<string, any>>) => {
    const t0 = Date.now();
    log.info(`acceptance ${id}: ${title}`);
    try { const r = await fn(); W[id] = { title, seconds: Math.round((Date.now() - t0) / 100) / 10, ...r }; }
    catch (e: any) { W[id] = { title, seconds: Math.round((Date.now() - t0) / 100) / 10, pass: false, error: String(e?.message ?? e).slice(0, 400) }; }
    log.info(`acceptance ${id}: ${W[id].pass ? 'PASS' : 'FAIL'}`);
  };
  // every request the main process makes through fetch(); non-loopback hosts are what matter for Offline mode
  const realFetch = globalThis.fetch;
  const requests: { host: string; path: string; at: number }[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    try { const u = new URL(typeof input === 'string' ? input : input?.url ?? String(input)); requests.push({ host: u.hostname, path: u.pathname, at: Date.now() }); } catch { /* not a URL */ }
    return realFetch(input, init);
  }) as typeof fetch;
  const loopback = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  const cloudSince = (t: number) => requests.filter((r) => r.at >= t && !loopback(r.host));
  // the connectivity probe (modes.ts checkInternet: gstatic generate_204, then 1.1.1.1) sends no user data; in Hybrid /
  // Online it is expected, so local jobs are judged on everything else. In Offline mode even the probe must not happen.
  const isProbe = (r: { host: string; path: string }) => (/(^|\.)gstatic\.com$/.test(r.host) && r.path === '/generate_204') || (r.host === '1.1.1.1' && r.path === '/cdn-cgi/trace');
  const uploadsSince = (t: number) => cloudSince(t).filter((r) => !isProbe(r));
  const fixtures = ensureDir(path.join(paths.run, 'acceptance-fixtures'));
  const fixture = (name: string) => path.join(fixtures, name);
  const pick = async (name: string) => js(`window.sammi.refPick(${JSON.stringify(fixture(name))})`);
  const gen = (q: any) => js(`window.sammi.studioGenerate(${JSON.stringify(q)})`) as Promise<any>;
  const fileInfo = (item: any) => { const f = item?.file ? resolveMediaFile(item.file) : null; const d = f ? imageDims(fs.readFileSync(f)) : null; return { file: item?.file ?? null, engine: item?.engine ?? null, fileHeader: d }; };
  const progress: JobProgress[] = [];
  progressTap = (p) => progress.push(p);
  const setMode = async (m: 'offline' | 'hybrid' | 'online') => { await js(`document.querySelector('#mode-switch button[data-mode="${m}"]').click()`); await sleep(1200); return loadSettings().networkMode; };

  if (phase === 1) {
    for (const f of ['src-portrait.png', 'src-palette.png', 'src-pose.png']) {
      const src = path.join(paths.root, '..', 'Reports', 'evidence', 'v46', f);
      if (fs.existsSync(src)) fs.copyFileSync(src, fixture(f));
    }
    await step('W01', 'Launch S.A.M.M.I.', async () => ({ pass: !!win && !win.isDestroyed() && (await js('document.readyState')) === 'complete', version: VERSION, data: DATA, tools: registry.names().length, startupMs: Date.now() - startedAt, screenshot: await shot('w01-launch') }));
    await step('W02', 'Open Settings', async () => {
      await js(`document.getElementById('btn-settings').click()`);
      const open = await waitFor(`!document.getElementById('settings').classList.contains('hidden')`, 5000);
      const s = await shot('w02-settings');
      return { pass: open, screenshot: s };
    });
    await step('W03', 'Verify provider configuration', async () => {
      const ps: any = await js('window.sammi.getSettings()');
      const providerOptions: string[] = await js(`[...document.querySelectorAll('#sel-provider option')].map((o) => o.value)`);
      const keyRows = await js(`['gemini','openai','anthropic'].map((p) => ({ p, test: !!document.querySelector('#settings .test-key[data-key="' + p + '"]') && !!document.getElementById('key-' + p + '-check'), remove: !!document.querySelector('#settings .del-key[data-key="' + p + '"]') }))`);
      const need = ['ollama', 'gemini', 'openai', 'anthropic', 'llamacpp'];
      return { pass: need.every((p) => providerOptions.includes(p)), provider: ps.provider, models: ps.models, providerOptions: [...new Set(providerOptions)], keyRows, keyHints: ps.keyHints, llamacppUrl: ps.llamacppUrl ?? loadSettings().llamacppUrl, screenshot: await shot('w03-providers') };
    });
    await step('W04', 'Verify secure credential storage', async () => {
      // A clearly fake placeholder (not a credential) is stored through the same setEnvKey the Save button uses, read back,
      // looked for in the file on disk, then removed. Nothing is sent: refreshModels is not called and the run is Offline.
      await setMode('offline');
      const t = Date.now();
      const placeholder = 'sammi-acceptance-placeholder-NOT-A-KEY-' + crypto.randomBytes(6).toString('hex');
      const before = getKey('OPENAI_API_KEY');
      setEnvKey('OPENAI_API_KEY', placeholder);
      const file = path.join(paths.config, 'secrets.dat');
      const raw = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
      const ps: any = publicSettings();
      const r = { encrypted: keysEncrypted(), fileExists: raw.length > 0, plaintextOnDisk: raw.includes(Buffer.from(placeholder)), readBack: getKey('OPENAI_API_KEY') === placeholder, hint: ps.keyHints?.openai ?? null, hintHidesKey: !String(ps.keyHints?.openai ?? '').includes(placeholder.slice(0, -4)), envFilePlain: fs.existsSync(paths.envFile) && fs.readFileSync(paths.envFile, 'utf8').includes(placeholder) };
      setEnvKey('OPENAI_API_KEY', before);
      const removed = getKey('OPENAI_API_KEY') === before;
      const sent = [...cloudSince(t)];
      return { pass: r.encrypted && r.fileExists && !r.plaintextOnDisk && r.readBack && r.hintHidesKey && !r.envFilePlain && removed && sent.length === 0, ...r, removedAgain: removed, cloudRequestsDuring: sent };
    });
    await step('W05', 'Switch Offline, Hybrid and Online modes', async () => {
      const seen: Record<string, string> = {};
      for (const m of ['offline', 'hybrid', 'online', 'hybrid'] as const) seen[m + (seen[m] ? '2' : '')] = await setMode(m);
      const pill = await js(`[...document.querySelectorAll('#mode-switch button')].filter((b) => b.classList.contains('active')).map((b) => b.dataset.mode)`);
      return { pass: seen.offline === 'offline' && seen.hybrid === 'hybrid' && seen.online === 'online', seen, activeButton: pill, screenshot: await shot('w05-modes') };
    });
    await js(`document.getElementById('btn-settings-close')?.click()`);
    await step('W06', 'Verify local model detection', async () => {
      await refreshModels();
      for (let i = 0; i < 20 && !mediaStatus.installed; i++) await sleep(300);
      const engines = imageEngine.installs(true).map((e) => ({ kind: e.kind, root: e.root }));
      return { pass: ollamaOnline && modelCache.ollama.length > 0 && engines.length > 0, ollamaOnline, ollamaModels: modelCache.ollama, llamacppOnline, llamacppModels: modelCache.llamacpp, imageEngines: engines, mediaInstalled: mediaStatus.installed };
    });
    await step('W07', 'Open Media Studio', async () => {
      await js(`document.getElementById('btn-studio').click()`);
      const open = await waitFor(`!document.getElementById('studio').classList.contains('hidden')`, 5000);
      return { pass: open, engineLine: await js(`document.getElementById('st-engine').textContent`), screenshot: await shot('w07-studio') };
    });
    // W08 / W15 / W17 / W18 — one Studio job through the real Generate button on the local engine (ComfyUI)
    await step('W08', 'Generate a local image (Studio Generate button, ComfyUI)', async () => {
      await js(`document.querySelector('#studio [data-mode="txt2img"]').click()`);
      await js(`(() => { const t = document.getElementById('st-prompt'); t.value = 'a glass teapot on a wooden table by a window, soft morning light, photo'; t.dispatchEvent(new Event('input')); document.getElementById('st-engine-pref').value = 'local'; document.getElementById('st-quality').value = 'standard'; document.getElementById('st-aspect').value = '4:3'; })()`);
      progress.length = 0;
      const t = Date.now();
      await js(`document.getElementById('st-go').click()`);
      await waitFor(`document.getElementById('st-go').disabled`, 5000);
      let progressShot = '', progressText = '';
      const done = await (async () => { const t1 = Date.now(); while (Date.now() - t1 < 15 * 60_000) { if (!(await js(`document.getElementById('st-go').disabled`))) return true; if (!progressShot && progress.some((p) => (p.step ?? 0) >= 3)) { await sleep(400); progressText = await js(`document.getElementById('st-progress-text').textContent`); progressShot = await shot('w18-progress'); } await sleep(500); } return false; })();
      const status = await js(`document.getElementById('st-status').textContent`);
      const item = listMedia(5).find((m) => m.kind === 'image' && new Date(m.created ?? 0).getTime() >= t - 2000) ?? listMedia(1)[0];
      const fi = fileInfo(item);
      W.__progressComfy = { readings: progress.length, withSteps: progress.filter((p) => p.step != null).length, last: progress[progress.length - 1] ?? null, uiText: progressText, screenshot: progressShot };
      return { pass: done && /^Done/.test(status) && !!fi.fileHeader, status, ...fi, screenshot: await shot('w08-result') };
    });
    await step('W15', 'Run a ComfyUI workflow', async () => ({ pass: /ComfyUI/i.test(W.W08?.engine ?? '') || /ComfyUI/i.test(W.W08?.status ?? ''), engine: W.W08?.engine, note: 'The W08 job ran as a ComfyUI API workflow (checkpoint → sampler → decode → save graph built by the app).' }));
    await step('W09', 'Edit an image locally (img2img through the bridge, local engine)', async () => {
      const r = await pick('src-portrait.png');
      if (!r.ok) return { pass: false, pick: r };
      const t = Date.now();
      const g = await gen({ mode: 'img2img', prompt: 'the same portrait as a watercolor painting', ref: r.ref, strength: 0.55, quality: 'standard', editEngine: 'local' });
      return { pass: g.ok === true && uploadsSince(t).length === 0, message: g.message, ...fileInfo(g.item), quality: g.quality, uploadsDuring: uploadsSince(t), probesDuring: cloudSince(t).filter(isProbe).length };
    });
    await step('W12', 'Analyze an image with local vision', async () => {
      const r = await pick('src-portrait.png');
      const t = Date.now();
      const a = await js(`window.sammi.refAnalyze(${JSON.stringify(r.ref)}, ['face', 'hair', 'outfit'])`);
      return { pass: a.ok === true && String(a.text).length > 40 && uploadsSince(t).length === 0, model: a.model, text: String(a.text).slice(0, 600), uploadsDuring: uploadsSince(t), probesDuring: cloudSince(t).filter(isProbe).length };
    });
    // W10 / W11 / W13: two pictures, one carrying several roles, through IP-Adapter on ComfyUI
    await step('W10', 'Use multiple reference images (local)', async () => {
      const a = await pick('src-portrait.png'), b = await pick('src-palette.png');
      const t = Date.now();
      const cond = await js('window.sammi.imageConditioning()');
      const g = await gen({ mode: 'references', provider: 'local', prompt: 'a woman reading in a cafe, illustration', aspect: '1:1', quality: 'standard', refs: [{ ref: a.ref, roles: ['face', 'hair', 'outfit'] }, { ref: b.ref, roles: ['palette'] }] });
      W.__refs = g;
      return { pass: g.ok === true && uploadsSince(t).length === 0, message: g.message, ...fileInfo(g.item), conditioning: { refsSupported: cond.refsSupported, faceSupported: cond.faceSupported, poseSupported: cond.poseSupported }, uploadsDuring: uploadsSince(t), probesDuring: cloudSince(t).filter(isProbe).length };
    });
    await step('W11', 'Assign multiple roles to one reference image', async () => ({ pass: W.W10?.pass === true && /Plus Face/i.test(W.W10?.engine ?? ''), engine: W.W10?.engine, roles: ['face', 'hair', 'outfit'], note: 'The first W10 picture carried face + hair + outfit; the engine label shows the Plus Face loader was used for its face role.' }));
    await step('W13', 'Use IP-Adapter conditioning', async () => ({ pass: W.W10?.pass === true && /IP-Adapter/i.test(W.W10?.engine ?? ''), engine: W.W10?.engine }));
    await step('W14', 'Use pose conditioning (OpenPose ControlNet)', async () => {
      const p = await pick('src-pose.png'), f = await pick('src-portrait.png');
      const t = Date.now();
      const g = await gen({ mode: 'references', provider: 'local', prompt: 'a dancer on a stage, illustration', aspect: '3:4', quality: 'standard', refs: [{ ref: p.ref, roles: ['pose'] }, { ref: f.ref, roles: ['face'] }] });
      return { pass: g.ok === true && /OpenPose/i.test(g.item?.engine ?? '') && uploadsSince(t).length === 0, message: g.message, ...fileInfo(g.item), uploadsDuring: uploadsSince(t), probesDuring: cloudSince(t).filter(isProbe).length };
    });
    await step('W19', 'Cancel a generation (Studio Cancel button)', async () => {
      await js(`document.querySelector('#studio [data-mode="txt2img"]').click()`);
      await js(`(() => { const t = document.getElementById('st-prompt'); t.value = 'a lighthouse in a storm, oil painting'; t.dispatchEvent(new Event('input')); document.getElementById('st-engine-pref').value = 'local'; document.getElementById('st-quality').value = 'high'; })()`);
      progress.length = 0;
      await js(`document.getElementById('st-go').click()`);
      const t1 = Date.now(); while (Date.now() - t1 < 120_000 && !progress.some((p) => (p.step ?? 0) >= 2)) await sleep(300);
      const atCancel = progress[progress.length - 1] ?? null;
      const tc = Date.now();
      await js(`document.getElementById('st-cancel').click()`);
      const stopped = await waitFor(`!document.getElementById('st-go').disabled`, 60_000);
      const uiMs = Date.now() - tc;
      let queue: any = null; const comfy = loadSettings().media.comfyUrl;
      for (let i = 0; i < 20; i++) { queue = await (await realFetch(comfy + '/queue')).json().catch(() => null); if (queue && !queue.queue_running?.length && !queue.queue_pending?.length) break; await sleep(500); }
      const idle = !!queue && !queue.queue_running?.length && !queue.queue_pending?.length;
      const status = await js(`document.getElementById('st-status').textContent`);
      return { pass: stopped && idle && /Cancel/i.test(status), status, progressAtCancel: atCancel, uiReturnedMs: uiMs, comfyIdleAfter: idle, comfyQueue: queue && { running: queue.queue_running?.length, pending: queue.queue_pending?.length } };
    });
    // W16: Forge, chosen in Settings (local engine preference), started by the app itself
    await step('W16', 'Run a Forge workflow', async () => {
      const ps: any = await js('window.sammi.getSettings()');
      imageEngine.stop(); await sleep(4000); // one engine at a time on a 4 GB GPU
      await js(`window.sammi.updateSettings({ media: ${JSON.stringify({ ...ps.media, localImage: 'a1111' })} })`);
      progress.length = 0;
      const t = Date.now();
      const g = await gen({ mode: 'txt2img', prompt: 'a red vintage bicycle against a brick wall, photo', engine: 'local', quality: 'standard', aspect: '1:1' });
      W.__progressForge = { readings: progress.length, withSteps: progress.filter((p) => p.step != null).length, sample: progress.filter((p) => p.step != null).slice(-3) };
      const fi = fileInfo(g.item);
      imageEngine.stop(); await sleep(4000);
      await js(`window.sammi.updateSettings({ media: ${JSON.stringify({ ...ps.media, localImage: ps.media.localImage })} })`);
      return { pass: g.ok === true && /Forge/i.test(fi.engine ?? '') && uploadsSince(t).length === 0, message: g.message, ...fi, uploadsDuring: uploadsSince(t), probesDuring: cloudSince(t).filter(isProbe).length };
    });
    await step('W17', 'Verify image output and dimensions', async () => {
      const rows = ['W08', 'W09', 'W10', 'W14', 'W16'].map((k) => ({ k, header: W[k]?.fileHeader ?? null, message: W[k]?.message ?? W[k]?.status ?? '' }));
      const ok = rows.every((r) => { if (!r.header) return false; const m = String(r.message).match(/(\d+)×(\d+)/); return !m || (Number(m[1]) === r.header.width && Number(m[2]) === r.header.height); });
      return { pass: ok, rows, note: 'The size the app reported in its message is compared with the size read from the saved PNG header.' };
    });
    await step('W18', 'Verify progress reporting', async () => {
      const c = W.__progressComfy ?? {}, f = W.__progressForge ?? {};
      return { pass: (c.withSteps ?? 0) > 0 && (f.withSteps ?? 0) > 0 && /step \d+\/\d+/.test(c.uiText ?? ''), comfyui: c, forge: f };
    });
    // W20: settings to check after the restart, then a real relaunch
    await setMode('hybrid');
    await js(`window.sammi.updateSettings({ media: { ...(${JSON.stringify((await js('window.sammi.getSettings()')).media)}), quality: 'high', aspect: '16:9' } })`);
    W.__persist = { networkMode: loadSettings().networkMode, quality: loadSettings().media.quality, aspect: loadSettings().media.aspect, historyIds: (await js('window.sammi.studioHistory()')).map((m: any) => m.id ?? m.file).slice(0, 10) };
    W.W20 = { title: 'Restart the application', relaunchAt: new Date().toISOString(), pid: process.pid };
    globalThis.fetch = realFetch; progressTap = null;
    fs.writeFileSync(stateFile, JSON.stringify({ W, requests: requests.filter((r) => !loopback(r.host)) }, null, 2));
    log.info('acceptance phase 1 done — relaunching');
    app.relaunch({ args: process.argv.slice(1).filter((a) => !a.startsWith('--verify-acceptance')).concat('--verify-acceptance=phase2') });
    return;
  }

  // ---------------- phase 2 (after the restart)
  const p1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  W.W20 = { ...W.W20, pass: process.pid !== W.W20.pid, newPid: process.pid, restartedAt: new Date().toISOString(), screenshot: await shot('w20-after-restart') };
  await step('W21', 'Configuration and history persist', async () => {
    const s = loadSettings(); const want = W.__persist;
    const hist = (await js('window.sammi.studioHistory()')).map((m: any) => m.id ?? m.file);
    const kept = want.historyIds.filter((id: string) => hist.includes(id));
    return { pass: s.networkMode === want.networkMode && s.media.quality === 'high' && s.media.aspect === '16:9' && kept.length === want.historyIds.length && kept.length > 0, expected: want, now: { networkMode: s.networkMode, quality: s.media.quality, aspect: s.media.aspect, historyKept: kept.length } };
  });
  await step('W22', 'Cloud requests are blocked in Offline mode', async () => {
    await js(`document.getElementById('btn-settings').click()`); await sleep(500);
    const mode = await setMode('offline');
    await js(`document.getElementById('btn-settings-close')?.click()`);
    const t = Date.now();
    const a = await gen({ mode: 'txt2img', prompt: 'a mountain lake at dawn', engine: 'cloud', quality: 'draft' });
    const r = await pick('src-portrait.png');
    const b = await gen({ mode: 'references', provider: 'openai', cloudConsent: true, prompt: 'a portrait', refs: [{ ref: r.ref, roles: ['face'] }] });
    const c = await js(`window.sammi.checkApiKey('openai')`).catch((e: any) => ({ error: String(e) }));
    const route = await js(`window.sammi.imageRoute({ op: 'txt2img', preferred: 'cloud' })`);
    await refreshModels();
    const sent = cloudSince(t);
    return {
      pass: mode === 'offline' && sent.length === 0 && !(a.ok && !/sketch|local/i.test(a.item?.engine ?? '')) && b.ok === false,
      cloudTxt2img: { ok: a.ok, message: a.message, engine: a.item?.engine ?? null }, cloudReferences: { ok: b.ok, message: b.message },
      keyTest: c?.settings?.keyChecks?.openai ?? c, route: { engine: route.engine, reason: route.reason }, cloudRequestsDuring: sent,
      method: 'Every fetch() made by the main process was recorded; Chromium-level traffic from the renderer is not covered by this spy (the renderer loads only local files).',
    };
  });
  await step('W23', 'Image uploads require explicit consent', async () => {
    await setMode('hybrid');
    const r = await pick('src-portrait.png');
    const t = Date.now();
    const refs = await gen({ mode: 'references', provider: 'openai', prompt: 'a portrait', refs: [{ ref: r.ref, roles: ['face'] }] });
    const edit = await gen({ mode: 'img2img', prompt: 'make it blue', ref: r.ref, editEngine: 'openai' });
    const vary = await gen({ mode: 'variation', ref: r.ref, prompt: '' });
    const route = await js(`window.sammi.imageRoute({ op: 'references', refs: 1, preferred: 'openai', cloudConsent: false })`);
    const sent = uploadsSince(t);
    return { pass: refs.ok === false && /Send these pictures/.test(refs.message) && edit.ok === false && /Send this picture/i.test(edit.message) && vary.ok === false && sent.length === 0, references: refs.message, edit: edit.message, variation: vary.message, route: { engine: route.engine, reason: route.reason }, uploadsAttempted: sent };
  });
  await step('W24', 'Unsupported capabilities are clearly explained', async () => {
    const cases: [string, any][] = [
      ['references on Forge', { op: 'references', refs: 2, preferred: 'forge' }],
      ['variation on ComfyUI', { op: 'variation', refs: 1, preferred: 'comfyui' }],
      ['inpaint with no mask on the free engine', { op: 'inpaint', preferred: 'pollinations' }],
      ['cloud edit without consent', { op: 'img2img', refs: 1, preferred: 'openai', cloudConsent: false }],
    ];
    const rows: any[] = [];
    for (const [label, q] of cases) { const d = await js(`window.sammi.imageRoute(${JSON.stringify(q)})`); rows.push({ label, engine: d.engine, reason: d.reason, considered: d.considered?.filter((c: any) => !c.ok).slice(0, 4) }); }
    const noKey = await gen({ mode: 'variation', ref: (await pick('src-portrait.png')).ref, prompt: '', cloudConsent: true });
    return { pass: rows.every((r) => String(r.reason).length > 15) && noKey.ok === false && String(noKey.message).length > 15, routes: rows, variationWithoutKey: noKey.message, screenshot: await shot('w24-explained') };
  });
  globalThis.fetch = realFetch; progressTap = null;
  const ids = Array.from({ length: 24 }, (_, i) => 'W' + String(i + 1).padStart(2, '0'));
  const summary = ids.map((id) => ({ id, title: W[id]?.title ?? '(not run)', pass: W[id]?.pass === true }));
  const out = { at: new Date().toISOString(), version: VERSION, data: DATA, method: 'Real app (Electron, capture mode) with an isolated SAMMI_DATA; UI buttons and the renderer bridge; real engines, Ollama and GPU; synthetic test pictures; restart via app.relaunch.', passed: summary.filter((s) => s.pass).length, total: 24, summary, workflows: W, cloudRequestsPhase1: p1.requests, cloudRequestsPhase2: requests.filter((r) => !loopback(r.host)) };
  fs.writeFileSync(path.join(paths.logs, 'acceptance-v46.json'), JSON.stringify(out, null, 2));
  fs.writeFileSync(path.join(outDir, 'acceptance-v46.json'), JSON.stringify(out, null, 2));
  log.info(`acceptance: ${out.passed}/24 passed`);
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
    // v4.7: a push-to-talk transcript the recogniser isn't sure about goes to the text box for a check instead of being acted on
    const minConf = loadSettings().sttMinConfidence;
    const review = mode === 'ptt' && !!text && r.confidence != null && r.confidence < minConf;
    if (review) {
      log.info(`stt low confidence ${r.confidence!.toFixed(2)} < ${minConf} — sent to review: ${text}`);
      agent.logEntry({ kind: 'system', text: `🎙 I may have misheard (confidence ${Math.round(r.confidence! * 100)}%). I put "${text}" in the text box — fix it if needed and press Enter.` });
      return { text, lang: r.lang, triggered: false, review: true, confidence: r.confidence };
    }
    if (triggered && text && !/^\[?(blank_audio|music|silence)\]?$/i.test(text)) agent.handle(text, 'voice');
    else if (triggered && !text && mode === 'wake') agent.say(wakeAck(r.lang, addressTerms(loadSettings().userName, loadSettings().addressAs)), r.lang);
    return { text, lang: r.lang, triggered, confidence: r.confidence };
  });
  ipcMain.handle('services-status', () => servicesView());
  ipcMain.handle('services-retry', async (_e, id: string) => { if (['ollama', 'llamacpp', 'stt'].includes(id)) await orchestrator.retry(id as any); return servicesView(); });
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
  const keyNameOf = (provider: string): KeyName | undefined => provider === 'brave' ? 'BRAVE_API_KEY' : provider === 'elevenlabs' ? 'ELEVENLABS_API_KEY' : provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : MEDIA_KEYS[provider];
  ipcMain.handle('set-api-key', async (_e, provider: string, key: string) => {
    const name = keyNameOf(String(provider));
    if (!name) throw new Error('unknown provider ' + provider);
    setEnvKey(name, String(key ?? '').trim());
    delete keyChecks[provider as CredProvider]; // a new key has not been checked yet
    log.info(`API key saved for ${provider}`); // never the key
    await refreshModels();
    const ps = publicSettings(); emit({ type: 'settings', payload: ps });
    return ps;
  });
  ipcMain.handle('delete-api-key', async (_e, provider: string) => {
    const name = keyNameOf(String(provider));
    if (!name) throw new Error('unknown provider ' + provider);
    setEnvKey(name, '');
    delete keyChecks[provider as CredProvider];
    log.info(`API key removed for ${provider}`);
    await refreshModels();
    const ps = publicSettings(); emit({ type: 'settings', payload: ps });
    return ps;
  });
  // "Test": one real authenticated request (model list, no generation) with the saved key; the result is shown as-is.
  ipcMain.handle('check-api-key', async (_e, provider: string) => {
    if (!CRED_PROVIDERS.includes(provider as CredProvider)) throw new Error('unknown provider ' + provider);
    const p = provider as CredProvider;
    const name: KeyName = p === 'openai' ? 'OPENAI_API_KEY' : p === 'gemini' ? 'GEMINI_API_KEY' : 'ANTHROPIC_API_KEY';
    const c = loadSettings().networkMode === 'offline'
      ? { provider: p, status: 'unreachable' as const, detail: 'Offline mode is on, so the key was not sent anywhere.', checkedAt: Date.now() }
      : await checkKey(p, getKey(name));
    keyChecks[p] = c;
    log.info(`API key check for ${p}: ${c.status}${c.httpStatus ? ' (' + c.httpStatus + ')' : ''}`);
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
  // Reference pictures come from the in-app picker. Folder listings and file reads happen here, in the main process,
  // through references.ts, which never lists, enters or reads an excluded folder. The native Windows dialog is not used:
  // it can be navigated anywhere, including an excluded folder.
  ipcMain.handle('ref-roots', async () => {
    const disks = (await telemetry.snapshot().catch(() => null))?.disks.map((d) => d.mount + '\\') ?? [];
    return browseRoots(require('os').homedir(), disks);
  });
  ipcMain.handle('ref-browse', async (_e, dir: string) => browseFolder(String(dir ?? '')));
  ipcMain.handle('ref-pick', async (_e, file: string) => {
    try { purgeReferences(loadSettings().privacy.referenceRetentionHours); } catch { /* best effort */ }
    try {
      const st = addReference(String(file ?? ''));
      log.info(`reference picture stored: ${st.id} (${st.width}x${st.height}, ${st.bytes} bytes)`);
      return { ok: true, ref: st.id, url: st.dataUrl, label: st.name, width: st.width, height: st.height, message: '' };
    } catch (e: any) {
      // the reason category (name / short-name / link) is logged; the path never is
      if (e instanceof ReferenceError) { log.info(`reference refused (${e.reason ?? 'check'}): ${e.message}`); return { ok: false, message: e.message, reason: e.reason }; }
      return { ok: false, message: String(e?.message ?? e).slice(0, 200) };
    }
  });
  ipcMain.handle('image-route', async (_e, q: any) => imageRoute(q));
  ipcMain.handle('image-conditioning', async () => {
    const c = await detectConditioning(loadSettings().media.comfyUrl);
    conditioningCache = c;
    return { ...c, manifest: CONDITIONING_MANIFEST, vramNote: CONDITIONING_VRAM_NOTE, vramMB: engineCal?.vramMB ?? null };
  });
  ipcMain.handle('ref-analyze', async (_e, id: string, roles: string[]) => analyzeReference(String(id ?? ''), Array.isArray(roles) ? roles.map(String).slice(0, 13) : []));
  ipcMain.handle('studio-cancel', async () => { studioAbort?.abort('cancelled'); studioAbort = null; return true; });
  ipcMain.handle('studio-generate', async (_e, q: any) => studioGenerate(q));
  ipcMain.on('hide', () => win?.hide());
  ipcMain.on('shutdown', () => shutdown('hud'));
  ipcMain.on('speaking-done', () => agent.speakingDone());
  ipcMain.on('renderer-ready', () => { rendererReady = true; emit({ type: 'settings', payload: publicSettings() }); });
}

async function applySettingsPatch(patch: Partial<Settings>): Promise<PublicSettings> {
  const allowed: (keyof Settings)[] = ['provider', 'models', 'sttProvider', 'ttsProvider', 'ttsVoice', 'voice', 'wakeWord', 'pushToTalk', 'screenVision', 'cameraVision', 'language', 'hotkey', 'userName', 'addressAs', 'location',
    'networkMode', 'thermalMode', 'ollamaKeepAlive', 'ollamaNumCtx', 'gpuUnloadTempC', 'media', 'remote', 'firstRunDone', 'llamacppUrl', 'llamacpp', 'sttMinConfidence'];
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
  if ('llamacppUrl' in clean && (typeof clean.llamacppUrl !== 'string' || !isLoopbackUrl(clean.llamacppUrl))) delete clean.llamacppUrl; // local server only
  if (clean.provider && !['ollama', 'gemini', 'openai', 'anthropic', 'llamacpp'].includes(clean.provider)) delete clean.provider;
  if (clean.llamacpp) {
    const L: any = {}; const c = clean.llamacpp;
    if ('manage' in c) L.manage = !!c.manage;
    if ('exclusive' in c) L.exclusive = !!c.exclusive;
    if ('gpuLayers' in c && /^(auto|\d{1,3})$/.test(String(c.gpuLayers))) L.gpuLayers = String(c.gpuLayers);
    if ('port' in c) L.port = Math.max(1024, Math.min(65534, Number(c.port) || 8080));
    if ('ctx' in c) L.ctx = Math.max(512, Math.min(32768, Number(c.ctx) || 8192));
    if ('fitMarginMiB' in c) L.fitMarginMiB = Math.max(0, Math.min(4096, Number(c.fitMarginMiB) || 0));
    for (const k of ['dir', 'model']) if (k in c && typeof c[k] === 'string' && !isExcluded(c[k])) L[k] = c[k];
    clean.llamacpp = { ...loadSettings().llamacpp, ...L };
  }
  if ('sttMinConfidence' in clean) clean.sttMinConfidence = Math.max(0, Math.min(1, Number(clean.sttMinConfidence) || 0));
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
  const prev = { hotkey: before.hotkey, thermal: before.thermalMode, mode: before.networkMode, remote: JSON.stringify(before.remote), provider: before.provider, stt: before.sttProvider, llama: JSON.stringify(before.llamacpp), ollamaModel: before.models.ollama };
  updateSettings(clean);
  const now = loadSettings();
  if (clean.hotkey && clean.hotkey !== prev.hotkey) registerHotkeys();
  if (now.thermalMode !== prev.thermal) {
    log.info(`thermal mode ${prev.thermal} → ${now.thermalMode}`);
    applyGpuPreference();
    if ((prev.thermal === 'cool') !== (now.thermalMode === 'cool')) stt.restart().catch(() => {}); // CPU ↔ GPU speech engine
    if (now.thermalMode === 'cool') { unloadOwnOllama().then((n) => { warmedModel = ''; if (n.length) agent.logEntry({ kind: 'system', text: `❄ Cool mode: unloaded ${n.join(', ')} from VRAM; it loads on demand.` }); }).catch(() => {}); }
    telemetry.setInterval(now.thermalMode === 'cool' ? Math.max(3000, now.telemetryIntervalMs) : now.telemetryIntervalMs);
  }
  if (now.networkMode !== prev.mode) {
    log.info(`network mode ${prev.mode} → ${now.networkMode}`);
    agent.logEntry({ kind: 'system', text: now.networkMode === 'offline' ? '🔒 Offline mode: local model, local voice, local vault and local media only — nothing leaves this PC.' : now.networkMode === 'online' ? '🌐 Online mode: cloud models, live web search and cloud media.' : '⚡ Hybrid mode: local model for PC tasks, cloud + web when available.' });
    await refreshModels().catch(() => {});
  }
  if (JSON.stringify(now.remote) !== prev.remote) await applyRemote();
  // v4.7: the orchestrator starts/stops services for the new mode or provider (e.g. llama.cpp ↔ Ollama)
  if (now.provider !== prev.provider || now.networkMode !== prev.mode || now.sttProvider !== prev.stt || JSON.stringify(now.llamacpp) !== prev.llama || now.models.ollama !== prev.ollamaModel || JSON.stringify(now.remote) !== prev.remote) {
    if (JSON.stringify(now.llamacpp) !== prev.llama || now.models.ollama !== prev.ollamaModel) { if (llamaMgr.owned) await llamaMgr.stop(); }
    orchestrator.reconcile('settings changed').then(() => refreshModels(true)).then(() => emit({ type: 'settings', payload: publicSettings() })).catch(() => {});
  }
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
  // v4.7: the orchestrator stops only what S.A.M.M.I. started (reverse dependency order); external servers are left running
  const stopped = await orchestrator.stopOwned().catch(() => [] as string[]);
  await stt.stop();
  await tts.stop();
  try { imageEngine.stop(); } catch { /* ignore */ }
  await llamaMgr.stop().catch(() => {});
  if (ollamaChild?.pid) { try { execFileSync('taskkill', ['/T', '/F', '/PID', String(ollamaChild.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ } }
  log.info('shutdown: stopped own services ' + (stopped.join(', ') || '(none running)'));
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
  if (!CAPTURE_MODE) registerToastIdentity();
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
    const acceptance = process.argv.find((x) => x.startsWith('--verify-acceptance'));
    if (acceptance) {
      // the acceptance run replaces the screenshot demo; phase 1 ends in a real restart into phase 2
      await ensureOllama().catch(() => {});
      for (let i = 0; i < 40 && !(await ollama.available()); i++) await new Promise((r) => setTimeout(r, 500));
      try { await verifyAcceptanceLive(acceptance.endsWith('=phase2') ? 2 : 1); } catch (e: any) { log.error('acceptance run failed: ' + (e?.message ?? e)); }
    } else if (process.argv.includes('--verify-prompts')) {
      try { const v: any = await verifyPromptsLive(); log.info(`prompts verify: before ${v.before.score}/${v.before.of}, after ${v.after.score}/${v.after.of}`); } catch (e: any) { log.error('prompts verify failed: ' + (e?.stack ?? e)); }
    } else if (process.argv.includes('--verify-providers')) {
      try { const v = await verifyProvidersLive(); log.info(`providers verify: ${v.passed}/${v.total}`); } catch (e: any) { log.error('providers verify failed: ' + (e?.stack ?? e)); }
    } else if (process.argv.includes('--verify-services')) {
      try { const v = await verifyServicesLive(); log.info(`services verify: ${v.passed}/${v.total}`); } catch (e: any) { log.error('services verify failed: ' + (e?.stack ?? e)); }
    } else
    await runCaptureDemo(win!, emit, () => ({ ...publicSettings(), sttOnline: stt.installed() }), path.join(paths.guide, 'images'), { media: listMedia().find((m) => m.kind === 'video') ?? listMedia()[0], snoozeState: () => scheduler.ramSnoozedUntil, verifyFile: path.join(paths.logs, 'capture-verify.json') });
    if (process.argv.includes('--verify-picker')) { const v = await verifyPickerLive(); log.info('picker verify: ' + JSON.stringify(v.pass)); }
    if (process.argv.includes('--verify-images')) { const v = await verifyImagesLive(); log.info('image verify: ' + JSON.stringify(v.pass)); }
    if (process.argv.includes('--verify-watchdog')) { const v = await verifyWatchdogLive(); log.info('watchdog verify: ' + JSON.stringify(v.pass)); }
    shuttingDown = true;
    telemetry.stop();
    try { imageEngine.stop(); } catch { /* ignore */ } // only an engine this run started
    await llamaMgr.stop().catch(() => {});
    if (ollamaChild?.pid) { try { await ollama.unloadAll(); execFileSync('taskkill', ['/T', '/F', '/PID', String(ollamaChild.pid)], { windowsHide: true, stdio: 'ignore', timeout: 5000 }); } catch { /* ignore */ } } // only an Ollama this run started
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
    thermalGuard(t.gpu?.temp, t.ram?.percent ?? null).catch(() => {});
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
  scheduler.on('ram-alert', (a: { telemetry: any; level: string }) => { onRamAlert(a).catch((e) => log.warn('ram alert failed: ' + e?.message)); });
  scheduler.on('alert', (msg: string) => {
    new Notification({ title: '⚠ S.A.M.M.I. watchdog', body: msg, icon: iconPath() }).show();
    agent.logEntry({ kind: 'system', text: '⚠ ' + msg });
  });
  scheduler.on('brief', () => agent.handle('Give me my daily brief: today\'s weather, my PC health, any pending reminders, and recent system errors. Keep it short.', 'typed'));

  stt.onChange = tts.onChange = () => emit({ type: 'settings', payload: publicSettings() });
  tts.online = () => internet;
  if (tts.order('en')[0] === 'kokoro') tts.ensureKokoro().catch(() => {}); // offline voice first → warm it up now
  setTimeout(() => { if (tts.order('en')[0] === 'edge') tts.synth('Hi.', 'en', 'edge').catch(() => {}); }, 4000); // first neural sentence is slow cold → warm the path
  // v4.7: one orchestrator starts what the current mode/provider needs (Ollama, llama.cpp, speech) and watches it
  const svcT0 = Date.now();
  orchestrator.reconcile('startup').then((snap) => {
    log.info(`services ready in ${Date.now() - svcT0} ms: ` + snap.map((r) => `${r.id}=${r.state}${r.owner === 'external' ? '(external)' : ''}`).join(' '));
    return refreshModels(true);
  }).then(() => emit({ type: 'settings', payload: publicSettings() })).catch((e) => log.warn('service startup: ' + e?.message));
  orchestrator.startMonitor(20_000);
  calibrateEngine().catch(() => {});
  setInterval(() => { if (remote.running && !remote.pin) refreshPairing(true).catch(() => {}); }, 60_000);
  let bootChecks = 0;
  const boot = setInterval(() => { if (ollamaOnline || ++bootChecks > 12) return clearInterval(boot); refreshModels().then(() => emit({ type: 'settings', payload: publicSettings() })).catch(() => {}); }, 5000);
  setInterval(() => { refreshModels().then(() => emit({ type: 'settings', payload: publicSettings() })).catch(() => {}); }, 30000);

  ensureDir(paths.run);
  fs.writeFileSync(path.join(paths.run, 'ready'), new Date().toISOString());
  log.info(`ready - ${registry.names().length} tools registered (startup ${Date.now() - startedAt} ms)`);
});
