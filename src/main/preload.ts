import { contextBridge, ipcRenderer } from 'electron';
import type { SammiBridge, HudEvent } from '../shared/types';

const bridge: SammiBridge = {
  onEvent: (cb) => { ipcRenderer.on('hud', (_e, ev: HudEvent) => cb(ev)); },
  submitText: (text, source) => ipcRenderer.invoke('submit-text', text, source),
  submitAudio: (wav, mode) => ipcRenderer.invoke('submit-audio', wav, mode),
  submitVisionFrame: (kind, dataUrl) => ipcRenderer.invoke('vision-frame', kind, dataUrl),
  resolveApproval: (id, approved) => ipcRenderer.invoke('approval', id, approved),
  cancel: () => ipcRenderer.invoke('cancel'),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  updateSettings: (patch) => ipcRenderer.invoke('update-settings', patch),
  setApiKey: (provider, key) => ipcRenderer.invoke('set-api-key', provider, key),
  refreshModels: () => ipcRenderer.invoke('refresh-models'),
  installImageEngine: (dir?: string, engine?: 'comfyui' | 'forge', acceptUnverified?: boolean) => ipcRenderer.invoke('install-image-engine', dir, engine, acceptUnverified),
  revokeDevice: (id: string) => ipcRenderer.invoke('revoke-device', id),
  emergencyStop: () => ipcRenderer.invoke('emergency-stop'),
  studioGenerate: (req) => ipcRenderer.invoke('studio-generate', req),
  studioCancel: () => ipcRenderer.invoke('studio-cancel'),
  studioHistory: () => ipcRenderer.invoke('studio-history'),
  calibrateImageEngine: () => ipcRenderer.invoke('calibrate-image-engine'),
  newPairingPin: () => ipcRenderer.invoke('new-pairing-pin'),
  memoryAction: (action: 'list' | 'open' | 'export' | 'forget-all') => ipcRenderer.invoke('memory-action', action),
  openMedia: (file, reveal) => ipcRenderer.invoke('open-media', file, reveal),
  completeFirstRun: (patch) => ipcRenderer.invoke('complete-first-run', patch),
  regenerateRemoteKey: () => ipcRenderer.invoke('regenerate-remote-key'),
  installVoice: () => ipcRenderer.invoke('install-voice'),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  unloadModels: () => ipcRenderer.invoke('unload-models'),
  openMediaFolder: () => ipcRenderer.invoke('open-media-folder'),
  previewVoice: (lang?: 'en' | 'bn') => ipcRenderer.invoke('tts-preview', lang ?? 'en'),
  installKokoro: () => ipcRenderer.invoke('install-voice'),
  hide: () => ipcRenderer.send('hide'),
  shutdown: () => ipcRenderer.send('shutdown'),
  speakingDone: () => ipcRenderer.send('speaking-done'),
  rendererReady: () => ipcRenderer.send('renderer-ready'),
};

contextBridge.exposeInMainWorld('sammi', bridge);
