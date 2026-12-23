import * as fs from 'fs';
import * as path from 'path';
import { paths, ensureDir } from './paths';
import { setExcludedPaths } from './exclusion';
import type { ProviderId } from '../shared/types';
import * as crypto from 'crypto';

export interface Settings {
  provider: ProviderId;
  models: Record<ProviderId, string>;
  visionModels: Record<ProviderId, string>;
  embedModel: string;
  sttProvider: 'local' | 'openai' | 'gemini';
  sttModel: string; // faster-whisper size for local
  /** auto = best available (ElevenLabs/OpenAI key → Edge neural online → Kokoro offline → Windows) */
  ttsProvider: TtsEngine;
  ttsVoice: string;            // Windows voice name (system engine)
  voice: VoiceSettings;
  wakeWord: boolean;
  pushToTalk: boolean;
  screenVision: boolean;
  cameraVision: boolean;
  language: 'auto' | 'en' | 'bn';
  hotkey: string;
  approvalTimeoutSec: number;
  maxAgentSteps: number;
  ollamaUrl: string;
  /** llama.cpp llama-server address (loopback only). */
  llamacppUrl: string;
  /** v4.7: a llama-server that S.A.M.M.I. starts, monitors and stops itself (llamaserver.ts). */
  llamacpp: LlamaCppSettings;
  /** v4.7: transcripts below this confidence (0–1) are shown for review instead of being acted on. 0 = never. */
  sttMinConfidence: number;
  controlPort: number;
  sttPort: number;
  userName: string;
  /** How Sammy addresses the user, comma-separated — picked by mood (e.g. "Ahnaf, Boss, Babe"). */
  addressAs: string;
  location: string; // for weather default
  watchdog: { cpuTempC: number; gpuTempC: number; ramPercent: number; /** At ≥95 % and while Sammy is idle, unload her own local models automatically (never touches other apps). */ ramAutoOptimize: boolean };
  routines: { thermalWatchdog: boolean; ramWatchdog: boolean; dailyBrief: boolean; dailyBriefTime: string };
  /** Folders S.A.M.M.I. must never open, list, read, index or upload from. Enforced in the main process (exclusion.ts); built-in entries cannot be removed here. */
  privacy: { excludedPaths: string[]; /** Hours an uploaded reference picture is kept in the temporary reference store. */ referenceRetentionHours: number };
  safeApps: string[];
  /** offline = local only · online = cloud LLM + web + cloud media · hybrid = local for system tasks, cloud/web when available */
  networkMode: NetworkMode;
  /** cool / balanced / performance — HUD frame rate, model memory, GPU auto-unload */
  thermalMode: ThermalMode;
  ollamaKeepAlive: string;   // e.g. "5m" (balanced); cool/performance derive from it
  ollamaNumCtx: number;      // context window for local models (2048 keeps VRAM low)
  gpuUnloadTempC: number;    // unload local models from VRAM above this GPU temperature
  telemetryIntervalMs: number;
  media: MediaSettings;
  remote: RemoteSettings;
  firstRunDone: boolean;
  /** One-time switch from plain qwen2.5:3b to the custom sammi-qwen2.5:3b model once it is installed (never repeated, so a manual choice sticks). */
  sammiModelAdopted: boolean;
}

export interface LlamaCppSettings {
  /** Start llama-server automatically when llama.cpp is the chosen provider, and stop it when it is not. */
  manage: boolean;
  /** Folder with llama-server.exe ('' = H:\S.A.M.M.I\Engines\llama.cpp or the data folder's Engines\llama.cpp). */
  dir: string;
  /** GGUF file ('' = the GGUF of the Ollama chat model, so nothing is downloaded twice). */
  model: string;
  port: number;
  ctx: number;
  /** 'auto' = fit to free VRAM (llama-server --fit), or a fixed layer count. */
  gpuLayers: string;
  /** VRAM (MiB) kept free for Windows and other work when fitting; 0 = from the thermal profile. */
  fitMarginMiB: number;
  /** Never keep the same model loaded in both Ollama and llama.cpp. */
  exclusive: boolean;
}

/** A phone paired with a one-time PIN. Only a SHA-256 of its token is stored; revoking deletes it. */
export interface PairedDevice { id: string; name: string; tokenHash: string; createdAt: string; ip: string }
export interface RemoteSettings {
  enabled: boolean; port: number; key: string; allowApprovals: boolean;
  /** Encrypted companion API (self-signed certificate pinned by the app) on port + 1. */
  tls: boolean;
  /** Also accept the old unencrypted API (app 1.3.1 and earlier) on the plain port. Off by default. */
  allowPlain: boolean;
  devices: PairedDevice[];
}

export type TtsEngine = 'auto' | 'kokoro' | 'edge' | 'openai' | 'elevenlabs' | 'system';
export interface VoiceSettings {
  pitch: number;               // % relative, e.g. -10 = lower / huskier
  rate: number;                // % relative, e.g. -8 = slightly unhurried
  kokoroVoice: string;         // Kokoro id or blend, e.g. "af_bella:60,af_nicole:40"
  edgeVoice: string;           // e.g. en-US-AvaNeural
  edgeVoiceBn: string;         // Bangla neural voice
  openaiVoice: string;         // shimmer / nova / sage …
  elevenVoiceId: string;
  elevenModel: string;
}

export type NetworkMode = 'offline' | 'online' | 'hybrid';
export type ThermalMode = 'cool' | 'balanced' | 'performance';
export type CloudImageProvider = 'openai' | 'gemini' | 'stability' | 'fal' | 'replicate' | 'luma';
export type CloudVideoProvider = 'gemini' | 'fal' | 'replicate' | 'luma' | 'runway';

export interface MediaSettings {
  /** local = ComfyUI/A1111/FFmpeg only · cloud = API providers only · auto = local when running, else cloud */
  engine: 'auto' | 'local' | 'cloud';
  localImage: 'auto' | 'comfyui' | 'a1111';
  comfyUrl: string;
  a1111Url: string;
  comfyCheckpoint: string;         // blank = first checkpoint ComfyUI reports
  comfyImageWorkflow: string;      // optional API-format workflow JSON (SDXL/Flux…) with {{prompt}} placeholders
  comfyVideoWorkflow: string;      // optional API-format workflow JSON (AnimateDiff/SVD/Wan/CogVideoX)
  cloudImage: CloudImageProvider;
  cloudVideo: CloudVideoProvider;
  imageModels: Record<CloudImageProvider, string>;
  videoModels: Record<CloudVideoProvider, string>;
  negativePrompt: string;
  style: string;                   // appended style preset, e.g. "cinematic, 35mm"
  width: number;
  height: number;
  steps: number;
  videoSeconds: number;
  /** Start an installed ComfyUI / Forge automatically when an image is requested (and stop it when idle / on exit). */
  autoStartLocal: boolean;
  /** Use the free, key-less Pollinations engine online when no cloud key is configured. */
  freeOnline: boolean;
  /** Where Setup-ImageEngine.ps1 installed the local engine ('' = default Engines folder, plus C:\ and H:\ scan). */
  localEngineDir: string;
  /** Delivered resolution, identical in Offline / Hybrid / Online: draft (native) · standard 1024 · high 2048 · ultra 4K. */
  quality: 'draft' | 'standard' | 'high' | 'ultra';
  /** Default aspect ratio "W:H" when a request does not name one. */
  aspect: string;
  /** Opt-in mature mode (adult fashion, swimwear, lingerie, boudoir-style art of fictional adults) — local engine only, never explicit. */
  mature: boolean;
  /** ISO time the user confirmed they are 18+ when turning mature mode on. */
  matureConfirmedAt: string;
  /** Manual generation profile: auto (calibration) · lowvram · balanced · quality. */
  profile: 'auto' | 'lowvram' | 'balanced' | 'quality';
  /** Engine the installer / Settings button sets up: ComfyUI (recommended on 4 GB cards) or Stable Diffusion WebUI Forge. */
  installEngine: 'comfyui' | 'forge';
}

/**
 * S.A.M.M.I.'s own local model: qwen2.5:3b with her identity, tool rules and 4 GB-GPU parameters baked in
 * (ollama/Modelfile; `ollama create sammi-qwen2.5:3b -f ollama/Modelfile`). The ":3b" tag keeps the small-model prompt.
 */
export const SAMMI_LOCAL_MODEL = 'sammi-qwen2.5:3b';
export const SAMMI_LOCAL_BASE = 'qwen2.5:3b';
/** Stock model behind a custom "sammi-…" model ("sammi-qwen2.5:3b" → "qwen2.5:3b"), or null for any other name. */
export function ollamaFallbackModel(name: string): string | null {
  const m = /^sammi-(.+)$/i.exec(name || '');
  return m ? m[1] : null;
}

export const DEFAULT_SETTINGS: Settings = {
  provider: 'ollama',
  models: { ollama: SAMMI_LOCAL_MODEL, gemini: 'gemini-2.5-flash', openai: 'gpt-4o-mini', anthropic: 'claude-opus-5-5', llamacpp: '' },
  visionModels: { ollama: 'qwen2.5vl:3b', gemini: 'gemini-2.5-flash', openai: 'gpt-4o-mini', anthropic: 'claude-opus-5-5', llamacpp: '' },
  embedModel: 'nomic-embed-text',
  sttProvider: 'local',
  sttModel: 'small',
  ttsProvider: 'auto',
  ttsVoice: '',
  voice: { pitch: -10, rate: -8, kokoroVoice: 'af_bella:60,af_nicole:40', edgeVoice: 'en-US-AvaNeural', edgeVoiceBn: 'bn-BD-NabanitaNeural', openaiVoice: 'shimmer', elevenVoiceId: 'EXAVITQu4vr4xnSDxMaL', elevenModel: 'eleven_flash_v2_5' },
  wakeWord: false,
  pushToTalk: true,
  screenVision: false,
  cameraVision: false,
  language: 'auto',
  hotkey: 'Alt+Space',
  approvalTimeoutSec: 90,
  maxAgentSteps: 6,
  ollamaUrl: 'http://127.0.0.1:11434',
  llamacppUrl: 'http://127.0.0.1:8080',
  llamacpp: { manage: true, dir: '', model: '', port: 8080, ctx: 8192, gpuLayers: 'auto', fitMarginMiB: 0, exclusive: true },
  sttMinConfidence: 0.55,
  controlPort: 47823,
  sttPort: 47824,
  userName: 'Ahnaf Khan Sadaf',
  addressAs: 'Ahnaf, Boss, Babe',
  location: 'Dhaka',
  watchdog: { cpuTempC: 90, gpuTempC: 85, ramPercent: 90, ramAutoOptimize: true },
  routines: { thermalWatchdog: true, ramWatchdog: true, dailyBrief: false, dailyBriefTime: '09:00' },
  privacy: { excludedPaths: ['H:\\IMG\\AI Made'], referenceRetentionHours: 24 },
  networkMode: 'hybrid',
  thermalMode: 'balanced',
  ollamaKeepAlive: '5m',
  ollamaNumCtx: 2048,
  gpuUnloadTempC: 80,
  telemetryIntervalMs: 2000,
  media: {
    engine: 'auto', localImage: 'auto', comfyUrl: 'http://127.0.0.1:8188', a1111Url: 'http://127.0.0.1:7860',
    comfyCheckpoint: '', comfyImageWorkflow: '', comfyVideoWorkflow: '',
    cloudImage: 'openai', cloudVideo: 'fal',
    imageModels: { openai: 'gpt-image-1', gemini: 'imagen-4.0-generate-001', stability: 'core', fal: 'fal-ai/flux/schnell', replicate: 'black-forest-labs/flux-schnell', luma: 'photon-1' },
    videoModels: { gemini: 'veo-3.0-fast-generate-001', fal: 'fal-ai/ltx-video', replicate: 'minimax/video-01', luma: 'ray-2', runway: 'gen4_turbo' },
    negativePrompt: 'blurry, low quality, distorted, watermark, text artifacts',
    style: '', width: 1024, height: 1024, steps: 25, videoSeconds: 5,
    autoStartLocal: true, freeOnline: true, localEngineDir: '',
    quality: 'standard', aspect: '1:1', mature: false, matureConfirmedAt: '', profile: 'auto', installEngine: 'comfyui',
  },
  remote: { enabled: false, port: 47825, key: '', allowApprovals: true, tls: true, allowPlain: false, devices: [] },
  firstRunDone: false,
  sammiModelAdopted: false,
  safeApps: ['notepad', 'calc', 'calculator', 'explorer', 'chrome', 'msedge', 'edge', 'firefox', 'code', 'vscode', 'spotify', 'paint', 'mspaint', 'terminal', 'wt', 'cmd', 'powershell', 'taskmgr', 'settings', 'snippingtool', 'obsidian', 'discord', 'slack', 'teams', 'word', 'excel', 'powerpoint', 'outlook', 'vlc', 'steam'],
};

function deepMerge<T>(base: T, over: Partial<T>): T {
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...base };
  for (const [k, v] of Object.entries(over ?? {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof (base as any)[k] === 'object') out[k] = deepMerge((base as any)[k], v as any);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

let current: Settings | null = null;

export function loadSettings(): Settings {
  if (current) return current;
  ensureDir(paths.config);
  let file: Partial<Settings> = {};
  const existed = fs.existsSync(paths.settingsFile);
  if (existed) {
    const raw = fs.readFileSync(paths.settingsFile, 'utf8').replace(/^\uFEFF/, ''); // tolerate a BOM (PowerShell 5 Set-Content)
    try { file = JSON.parse(raw); }
    catch {
      // Never silently replace a user's settings: keep the unreadable file next to the new defaults.
      const bak = paths.settingsFile + '.broken-' + Date.now();
      try { fs.copyFileSync(paths.settingsFile, bak); } catch { /* ignore */ }
      console.error(`settings.json could not be parsed — saved a copy as ${bak} and loaded defaults`);
    }
  }
  current = deepMerge(DEFAULT_SETTINGS, file);
  setExcludedPaths(current.privacy?.excludedPaths);
  let dirty = !existed;
  // Upgrading an existing install: don't show the first-run wizard again.
  if (existed && (file as any).firstRunDone === undefined) { current.firstRunDone = true; dirty = true; }
  // Upgrading from the old Windows-only voice: switch to the new husky neural pipeline (still falls back to Windows voices).
  if (existed && !(file as any).voice && current.ttsProvider === 'system') { current.ttsProvider = 'auto'; dirty = true; }
  // Profile upgrade: an empty name from older versions becomes the owner's profile (editable in Settings → Voice & You).
  if (existed && (file as any).addressAs === undefined) { if (!current.userName) current.userName = DEFAULT_SETTINGS.userName; dirty = true; }
  if (!current.remote.key) { current.remote.key = crypto.randomBytes(9).toString('base64url'); dirty = true; }
  if (dirty) saveSettings(current);
  return current;
}

export function saveSettings(s: Settings) {
  current = s;
  setExcludedPaths(s.privacy?.excludedPaths);
  ensureDir(paths.config);
  fs.writeFileSync(paths.settingsFile, JSON.stringify(s, null, 2), 'utf8');
}

export function updateSettings(patch: Partial<Settings>): Settings {
  const s = deepMerge(loadSettings(), patch);
  saveSettings(s);
  return s;
}

// ---------- .env (API keys) ----------
export function loadEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  try {
    for (const line of fs.readFileSync(paths.envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env */ }
  return env;
}

export type KeyName = 'GEMINI_API_KEY' | 'OPENAI_API_KEY' | 'ANTHROPIC_API_KEY' | 'BRAVE_API_KEY' | 'STABILITY_API_KEY' | 'FAL_KEY' | 'REPLICATE_API_TOKEN' | 'LUMA_API_KEY' | 'RUNWAYML_API_SECRET' | 'ELEVENLABS_API_KEY';
export const MEDIA_KEYS: Record<string, KeyName> = { openai: 'OPENAI_API_KEY', gemini: 'GEMINI_API_KEY', stability: 'STABILITY_API_KEY', fal: 'FAL_KEY', replicate: 'REPLICATE_API_TOKEN', luma: 'LUMA_API_KEY', runway: 'RUNWAYML_API_SECRET' };

// ---------- encrypted key store: Windows DPAPI via Electron safeStorage (config/secrets.dat) ----------
// Keys typed into the HUD are encrypted for the current Windows user; a plain .env still works as a
// read-only fallback (developer setups, tests), and is migrated into the encrypted store at startup.
type Crypt = { enc: (s: string) => Buffer; dec: (b: Buffer) => string };
function crypt(): Crypt | null {
  try {
    const { safeStorage } = require('electron');
    if (safeStorage?.isEncryptionAvailable?.()) return { enc: (s) => safeStorage.encryptString(s), dec: (b) => safeStorage.decryptString(b) };
  } catch { /* not running inside Electron */ }
  return null;
}
const secretsFile = () => path.join(paths.config, 'secrets.dat');
let secretsCache: Record<string, string> | null = null;
function loadSecrets(): Record<string, string> {
  if (secretsCache) return secretsCache;
  const c = crypt();
  if (!c || !fs.existsSync(secretsFile())) return {};
  try { secretsCache = JSON.parse(c.dec(fs.readFileSync(secretsFile()))); } catch { secretsCache = {}; }
  return secretsCache!;
}
function saveSecrets(o: Record<string, string>) {
  const c = crypt();
  if (!c) throw new Error('encrypted storage unavailable');
  fs.mkdirSync(paths.config, { recursive: true });
  fs.writeFileSync(secretsFile(), c.enc(JSON.stringify(o)));
  secretsCache = { ...o };
}
/** True when keys are stored encrypted (DPAPI) rather than in a plain-text .env. */
export function keysEncrypted() { return !!crypt(); }

/** Move API keys from a plain .env into the encrypted store (other .env lines are kept). Returns how many moved. */
export function migrateEnvKeys(): number {
  if (!crypt() || !fs.existsSync(paths.envFile)) return 0;
  const names = new Set<string>(['GEMINI_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'BRAVE_API_KEY', 'STABILITY_API_KEY', 'FAL_KEY', 'REPLICATE_API_TOKEN', 'LUMA_API_KEY', 'RUNWAYML_API_SECRET', 'ELEVENLABS_API_KEY']);
  const env = loadEnv();
  const moving = Object.entries(env).filter(([k, v]) => names.has(k) && v);
  if (!moving.length) return 0;
  const s = { ...loadSecrets() };
  for (const [k, v] of moving) s[k] = v;
  saveSecrets(s);
  const kept = fs.readFileSync(paths.envFile, 'utf8').split(/\r?\n/).filter((l) => { const m = l.match(/^\s*([A-Z0-9_]+)\s*=/); return !(m && names.has(m[1])); });
  fs.writeFileSync(paths.envFile, kept.join('\n'), 'utf8');
  return moving.length;
}

export function getKey(name: KeyName): string {
  return process.env[name] || loadSecrets()[name] || loadEnv()[name] || '';
}

export function setEnvKey(name: string, value: string) {
  if (crypt()) {
    const s = { ...loadSecrets() };
    if (value) s[name] = value; else delete s[name];
    saveSecrets(s);
    if (value) process.env[name] = value; else delete process.env[name];
    return;
  }
  let text = '';
  try { text = fs.readFileSync(paths.envFile, 'utf8'); } catch { /* new */ }
  const re = new RegExp(`^${name}=.*$`, 'm');
  const line = `${name}=${value}`;
  text = re.test(text) ? text.replace(re, line) : (text.trimEnd() + (text ? '\n' : '') + line + '\n');
  fs.writeFileSync(paths.envFile, text, 'utf8');
  process.env[name] = value;
}
