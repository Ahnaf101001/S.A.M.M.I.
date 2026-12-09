// Shared types between the S.A.M.M.I. backend (Electron main) and the HUD renderer.

export type CoreState = 'idle' | 'listening' | 'thinking' | 'tool' | 'speaking' | 'approval';

export type ProviderId = 'ollama' | 'gemini' | 'openai' | 'anthropic' | 'llamacpp';
/** Providers that run on this computer (allowed in Offline mode). */
export const LOCAL_PROVIDERS: readonly ProviderId[] = ['ollama', 'llamacpp'];
export const isLocalProvider = (p: ProviderId | null | undefined) => !!p && (LOCAL_PROVIDERS as readonly string[]).includes(p);

export type Lang = 'en' | 'bn';

export interface RamMeta { source: string; definition: string; intervalMs: number }

export interface Telemetry {
  ts: number;
  cpu: { load: number; temp: number | null; cores: number; model: string };
  ram: { usedGB: number; totalGB: number; percent: number };
  /** How the RAM numbers were measured (shown in the dashboard tooltip and the memory report). */
  ramMeta?: RamMeta;
  gpu: { name: string; load: number | null; vramUsedMB: number | null; vramTotalMB: number | null; temp: number | null } | null;
  disks: { mount: string; freeGB: number; totalGB: number }[];
  net: { rxKBps: number; txKBps: number };
}

export type LogKind = 'user' | 'assistant' | 'tool' | 'approval' | 'system' | 'error' | 'citation';

export interface LogEntry {
  id: string;
  ts: number;
  kind: LogKind;
  text: string;
  tool?: string;
  status?: 'running' | 'ok' | 'error' | 'pending' | 'approved' | 'denied';
  durationMs?: number;
  citations?: { title: string; url: string }[];
  lang?: Lang;
  /** Media Studio card: generated image / video preview */
  media?: MediaItem;
}

export interface MediaItem {
  kind: 'image' | 'video';
  file: string;        // file name inside outputs/media
  path: string;        // absolute path on disk
  url: string;         // sammi-media://… URL the HUD can render
  prompt: string;
  engine: string;      // e.g. "ComfyUI · sdxl.safetensors", "OpenAI gpt-image-1", "FFmpeg storyboard"
  width?: number; height?: number; seconds?: number;
  /** ISO time it was made (from the sidecar) */
  created?: string;
  /** Studio settings it was made with (generation history) */
  params?: { mode?: string; negative?: string; sampler?: string; scheduler?: string; steps?: number; cfg?: number; seed?: number; strength?: number; aspect?: string; quality?: string; profile?: string; source?: string; pad?: { left: number; top: number; right: number; bottom: number } };
}

export type NetworkMode = 'offline' | 'online' | 'hybrid';
export type ThermalMode = 'cool' | 'balanced' | 'performance';

/** Renderer performance budget derived from the thermal mode. */
export interface PerfProfile { fps: number; idleFps: number; particles: number; maxDpr: number }

export interface ApprovalRequest {
  id: string;
  tool: string;
  summary: string; // exact read-back of the action & target
  args: Record<string, unknown>;
  expiresAt: number;
}

export type TtsEngine = 'auto' | 'kokoro' | 'edge' | 'openai' | 'elevenlabs' | 'system';
export interface VoiceSettings { pitch: number; rate: number; kokoroVoice: string; edgeVoice: string; edgeVoiceBn: string; openaiVoice: string; elevenVoiceId: string; elevenModel: string }

export interface PublicSettings {
  provider: ProviderId;
  models: Record<ProviderId, string>;
  availableModels: Record<ProviderId, string[]>;
  hasKey: { gemini: boolean; openai: boolean; anthropic: boolean };
  /** Masked form of each saved key ("sk-…wxyz"); the key itself never reaches the renderer. */
  keyHints: { gemini: string; openai: string; anthropic: string };
  /** Keys are stored encrypted with Windows DPAPI (false only outside Electron / developer .env setups). */
  keysEncrypted: boolean;
  /** Result of the last "Test" (a real authenticated model-list request), per provider. */
  keyChecks: Partial<Record<'gemini' | 'openai' | 'anthropic', { status: 'valid' | 'invalid' | 'limited' | 'unreachable' | 'missing' | 'error'; httpStatus?: number; detail: string; checkedAt: number }>>;
  llamacppOnline?: boolean;
  llamacppUrl?: string;
  llamacpp?: { manage: boolean; gpuLayers: string; exclusive: boolean; port: number; ctx: number; model: string; installed: boolean; cuda: boolean };
  sttMinConfidence?: number;
  sttProvider: 'local' | 'openai' | 'gemini';
  ttsProvider: TtsEngine;
  ttsVoice: string;
  voice: VoiceSettings;
  ttsStatus: { kokoro: 'missing' | 'off' | 'loading' | 'ready' | 'error'; openai: boolean; elevenlabs: boolean; order: string[] };
  wakeWord: boolean;
  pushToTalk: boolean;
  screenVision: boolean;
  cameraVision: boolean;
  language: 'auto' | 'en' | 'bn';
  hotkey: string;
  ollamaOnline: boolean;
  sttOnline: boolean;
  sttError?: string;
  /** last speech engine that really produced audio: edge | kokoro | openai | elevenlabs | system | '' (none yet) */
  ttsEngine?: string;
  ttsError?: string;
  networkMode: NetworkMode;
  thermalMode: ThermalMode;
  /** Provider actually used for the next chat request after applying the network mode. */
  effectiveProvider: ProviderId | null;
  internet: boolean;
  perf: PerfProfile;
  ollamaKeepAlive: string;
  ollamaNumCtx: number;
  gpuUnloadTempC: number;
  mediaKeys: Record<string, boolean>;
  media: {
    engine: 'auto' | 'local' | 'cloud'; localImage: 'auto' | 'comfyui' | 'a1111'; comfyUrl: string; a1111Url: string;
    cloudImage: string; cloudVideo: string; negativePrompt: string; style: string; width: number; height: number; videoSeconds: number;
    localStatus: { comfyui: boolean; a1111: boolean; ffmpeg: boolean; installed?: boolean; engineKind?: string | null; engineDir?: string | null; autoStart?: boolean };
    autoStartLocal: boolean; freeOnline: boolean; localEngineDir: string; defaultEngineDir: string;
    quality: 'draft' | 'standard' | 'high' | 'ultra'; aspect: string; mature: boolean; matureConfirmedAt: string;
    profile: 'auto' | 'lowvram' | 'balanced' | 'quality'; installEngine: 'comfyui' | 'forge'; steps: number;
    calibration?: { gpu: string; vramMB: number; ramGB: number; profile: string; checkpoint: string; width: number; height: number; steps: number; flags: string[] } | null;
    installing?: boolean;
  };
  remote: {
    enabled: boolean; port: number; key: string; allowApprovals: boolean; addresses: string[]; pin?: string; pinExpiresAt?: number; qr?: string;
    /** encryption wanted · actually running · HTTPS port · short certificate fingerprint · why TLS could not start */
    tls: boolean; allowPlain: boolean; encrypted: boolean; tlsPort: number; fingerprint: string; tlsError: string;
    devices: { id: string; name: string; createdAt: string; ip: string; lastSeen?: number }[];
  };
  /** the global emergency-stop hotkey that was registered ('' = none available) */
  estopHotkey: string;
  userName: string;
  addressAs: string;
  location: string;
  firstRunDone: boolean;
  packaged: boolean;
  voiceInstalled: boolean;
  mediaDir: string;
}

export interface HudEvent {
  type: 'state' | 'log' | 'log-update' | 'telemetry' | 'approval' | 'approval-clear' | 'speak' | 'speak-audio' | 'stop-speaking' | 'settings' | 'toast' | 'demo' | 'camera-request' | 'listen' | 'visibility' | 'media' | 'studio' | 'memory' | 'services';
  payload: unknown;
}

export interface SammiBridge {
  onEvent(cb: (ev: HudEvent) => void): void;
  submitText(text: string, source: 'typed' | 'voice'): Promise<void>;
  submitAudio(wav: ArrayBuffer, mode: 'ptt' | 'wake'): Promise<{ text: string; lang: Lang; triggered: boolean; review?: boolean; confidence?: number }>;
  /** v4.7 service orchestrator: live status of every service (+ RAM, model ownership, provider health). */
  servicesStatus(): Promise<ServicesView>;
  servicesRetry(id: string): Promise<ServicesView>;
  submitVisionFrame(kind: 'camera', dataUrl: string): Promise<void>;
  resolveApproval(id: string, approved: boolean): Promise<void>;
  cancel(): Promise<void>;
  getSettings(): Promise<PublicSettings>;
  updateSettings(patch: Record<string, unknown>): Promise<PublicSettings>;
  setApiKey(provider: string, key: string): Promise<PublicSettings>;
  deleteApiKey(provider: string): Promise<PublicSettings>;
  checkApiKey(provider: 'gemini' | 'openai' | 'anthropic'): Promise<PublicSettings>;
  openMedia(file: string, reveal: boolean): Promise<void>;
  completeFirstRun(patch: Record<string, unknown>): Promise<PublicSettings>;
  regenerateRemoteKey(): Promise<PublicSettings>;
  installVoice(): Promise<{ ok: boolean; message: string }>;
  openExternal(url: string): Promise<void>;
  unloadModels(): Promise<string[]>;
  memoryReport(): Promise<any>;
  optimizeMemory(): Promise<any>;
  snoozeRam(minutes: number): Promise<number>;
  openMediaFolder(): Promise<void>;
  previewVoice(lang?: 'en' | 'bn'): Promise<{ engine: string }>;
  installKokoro(): Promise<{ ok: boolean; message: string }>;
  refreshModels(): Promise<PublicSettings>;
  installImageEngine(dir?: string, engine?: 'comfyui' | 'forge', acceptUnverified?: boolean): Promise<{ ok: boolean; message: string }>;
  revokeDevice(id: string): Promise<{ ok: boolean; removed: number; settings: PublicSettings }>;
  emergencyStop(): Promise<boolean>;
  studioGenerate(req: StudioRequest): Promise<{ ok: boolean; item?: MediaItem; message: string; refused?: boolean }>;
  studioCancel(): Promise<boolean>;
  studioHistory(): Promise<MediaItem[]>;
  /** In-app reference picker: start folders, one folder's sub-folders and pictures (excluded folders never appear), and picking one picture. */
  refRoots(): Promise<{ label: string; path: string }[]>;
  imageRoute(q: { op: string; refs?: number; mask?: boolean; width?: number; height?: number; preferred?: string; cloudConsent?: boolean }): Promise<{ engine: string | null; reason: string; upscale: boolean; native: number; considered: { id: string; ok: boolean; why: string }[] }>;
  imageConditioning(): Promise<{ reachable: boolean; refsSupported: boolean; faceSupported?: boolean; poseSupported?: boolean; poseControlnet?: string; missing: string[]; missingPose?: string[]; ipadapterModels: string[]; clipVisionModels: string[]; controlnetModels: string[]; manifest: { id: string; what: string; source: string; licence: string; approxSize: string; folder: string; needed: string }[]; vramNote: string; vramMB: number | null }>;
  refAnalyze(id: string, roles: string[]): Promise<{ ok: boolean; text: string; model?: string }>;
  refBrowse(dir: string): Promise<{ ok: boolean; dir: string; parent: string | null; entries: { name: string; path: string; kind: 'dir' | 'image'; bytes?: number }[]; truncated: boolean; message?: string }>;
  refPick(file: string): Promise<{ ok: boolean; ref?: string; url?: string; label?: string; width?: number; height?: number; message: string; reason?: string }>;
  calibrateImageEngine(): Promise<PublicSettings>;
  newPairingPin(): Promise<PublicSettings>;
  memoryAction(action: 'list' | 'open' | 'export' | 'forget-all'): Promise<{ ok: boolean; message?: string; facts?: { text: string; note: string }[] }>;
  hide(): void;
  shutdown(): void;
  speakingDone(): void;
  rendererReady(): void;
}

/** One job from the Studio panel. Images travel as data URLs (reference picture, inpaint mask). */
export interface StudioRequest {
  mode: 'txt2img' | 'img2img' | 'inpaint' | 'outpaint' | 'references' | 'variation';
  /** References mode: stored reference ids with one or more roles, the engine, and the user's consent to send them (cloud only). */
  refs?: { ref: string; role?: string; roles?: string[] }[]; provider?: 'openai' | 'gemini' | 'local'; cloudConsent?: boolean;
  /** Edit modes: where to edit (local by default). Cloud needs cloudConsent for this request. */
  editEngine?: 'local' | 'openai' | 'gemini';
  prompt: string; negative?: string; sampler?: string; scheduler?: string; steps?: number | ''; cfg?: number | ''; seed?: number | '';
  aspect?: string; quality?: string; profile?: string; engine?: 'auto' | 'local' | 'cloud';
  file?: string; /** Id from pickReference (temporary reference store). */ ref?: string; mask?: string; strength?: number; pad?: { left: number; top: number; right: number; bottom: number };
}

/** v4.7 Settings → Services. */
export interface ServiceRow {
  id: string; name: string; state: string; installed: boolean; required: boolean; reason: string;
  port?: number; pid?: number; model?: string; ramMB?: number; vramMB?: number; startMs?: number; lastError?: string;
  owner: 'sammi' | 'external' | 'none'; restarts: number; checkedAt: number; detail?: string;
}
export interface ServicesView {
  services: ServiceRow[];
  models: { service: string; model: string; digest?: string; ramMB?: number; vramMB?: number; owner: string }[];
  duplicates: string[];
  providers: { provider: string; status: string; lastError: string; lastOk: number; models: number; latencyMs: number }[];
  vram: { totalMiB: number; usedMiB: number; freeMiB: number } | null;
  hold: { reason: string; since: number };
}
