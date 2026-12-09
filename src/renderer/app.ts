import type { SammiBridge, HudEvent, CoreState, LogEntry, Telemetry, ApprovalRequest, PublicSettings, ServicesView } from '../shared/types';
import { NeuralCore, STATE_STYLE } from './core';
import { Mic, Speaker } from './audio';
import { initStudio } from './studio';

declare global { interface Window { sammi: SammiBridge } }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const bridge = window.sammi;
const CAPTURE = new URLSearchParams(location.search).has('capture');
if (CAPTURE) document.body.classList.add('capture');

// ------------------------------------------------------------------ core + state
const core = new NeuralCore($<HTMLCanvasElement>('core'));
core.onFps = (f) => { $('chip-fps').textContent = `${f} fps`; };
let mainState: CoreState = 'idle';
let demoCore: CoreState | null = null;
let settings: PublicSettings | null = null;

function renderState() {
  let s: CoreState = mainState;
  if (mic.mode !== 'off' && (mic.pttHeld || recordingNow)) s = 'listening';
  if (speaker.speaking && mainState !== 'approval') s = 'speaking';
  if (demoCore) s = demoCore;
  core.setState(s);
  const lbl = $('state-label');
  lbl.textContent = STATE_STYLE[s].label;
  const [r, g, b] = STATE_STYLE[s].color;
  lbl.style.color = `rgb(${r},${g},${b})`;
  lbl.style.borderColor = `rgba(${r},${g},${b},0.35)`;
}

// ------------------------------------------------------------------ speech output
const speaker = new Speaker(
  (v) => { if (!mic.recordingActive) core.setLevel(v); },
  () => { bridge.speakingDone(); renderState(); },
  () => renderState(),
  () => toast('No Bangla voice installed — showing text only. Use OpenAI TTS in Settings, or add a Bangla voice in Windows Settings › Time & language › Speech.'),
);
speechSynthesis.onvoiceschanged = () => fillVoices();

// ------------------------------------------------------------------ mic
let recordingNow = false;
const mic = Object.assign(new Mic({
  onLevel: (v) => { if (recordingNow || mic.mode === 'wake') core.setLevel(v); },
  onSpeechStart: () => { recordingNow = true; renderState(); },
  onUtterance: async (wav, mode) => {
    recordingNow = false; renderState();
    $('transcript').textContent = '… transcribing';
    try {
      const r = await bridge.submitAudio(wav, mode);
      $('transcript').textContent = r.text ? `“${r.text}”` : '';
      if (mode === 'ptt' && !r.text) toast('I didn’t catch that.');
      if (r.review && r.text) { // low-confidence transcript: let the user check it before anything runs
        const ask = $<HTMLInputElement>('ask'); ask.value = r.text; ask.focus(); ask.select();
        toast(`I may have misheard (${Math.round((r.confidence ?? 0) * 100)}% sure) — check the text and press Enter.`);
      }
    } catch (e: any) {
      $('transcript').textContent = '';
      toast('Voice error: ' + (e?.message ?? e).toString().replace(/^Error invoking remote method '[^']+': /, '').slice(0, 160));
    }
    if (mic.mode === 'off' && !settings?.wakeWord) { mic.close(); $('btn-mic').classList.remove('live'); }
  },
  onBargeIn: () => { speaker.stop(); bridge.cancel(); toast('⏹ Interrupted'); renderState(); },
  isSpeaking: () => speaker.speaking,
}), { recordingActive: false });
Object.defineProperty(mic, 'recordingActive', { get: () => recordingNow });

async function pttDown() {
  if (mic.pttHeld) return;
  speaker.stop(); // pressing to talk always interrupts
  try { await mic.startPtt(); $('btn-mic').classList.add('live'); renderState(); }
  catch { toast('Microphone unavailable — check Windows Settings › Privacy › Microphone.'); }
}
function pttUp() { mic.stopPtt(); if (!settings?.wakeWord) $('btn-mic').classList.remove('live'); renderState(); }

let clickPtt = false;
$('btn-mic').addEventListener('mousedown', () => { pttDown(); clickPtt = true; });
window.addEventListener('mouseup', () => { if (clickPtt) { clickPtt = false; pttUp(); } });

// Space = push-to-talk when not typing
window.addEventListener('keydown', (e) => {
  const typing = document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLSelectElement || document.activeElement instanceof HTMLTextAreaElement;
  if (e.code === 'Space' && !typing && !e.repeat) { e.preventDefault(); pttDown(); }
  if (e.key === 'Escape') {
    if (studio.isOpen()) { studio.close(); return; }
    if (!$('settings').classList.contains('hidden')) { $('settings').classList.add('hidden'); return; }
    if (currentApproval) { bridge.resolveApproval(currentApproval.id, false); return; }
    speaker.stop(); bridge.cancel();
  }
  if (currentApproval && !typing) {
    if (e.key === 'y' || e.key === 'Y' || (e.key === 'Enter' && e.ctrlKey)) bridge.resolveApproval(currentApproval.id, true);
    if (e.key === 'n' || e.key === 'N') bridge.resolveApproval(currentApproval.id, false);
  }
  if (e.key === ',' && e.ctrlKey) openSettings();
  if ((e.key === 'M' || e.key === 'm') && e.ctrlKey && e.shiftKey) { e.preventDefault(); $('settings').classList.add('hidden'); studio.open(); }
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space' && mic.pttHeld) { e.preventDefault(); pttUp(); } });

// ------------------------------------------------------------------ text input
$('ask-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const inp = $<HTMLInputElement>('ask');
  const t = inp.value.trim();
  if (!t) return;
  inp.value = '';
  speaker.stop();
  bridge.submitText(t, 'typed');
});

// ------------------------------------------------------------------ activity log
const logEl = $('log');
const entries = new Map<string, HTMLElement>();
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const KIND_LABEL: Record<string, string> = { user: 'You', assistant: 'S.A.M.M.I.', tool: 'Tool', approval: 'Approval', system: 'System', error: 'Error', citation: 'Sources' };

function fmtText(s: string) {
  return esc(s).replace(/```([\s\S]*?)```/g, '<pre class="mt-1 whitespace-pre-wrap rounded bg-black/40 p-2 font-mono text-[11px]">$1</pre>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code class="rounded bg-black/30 px-1 font-mono text-[12px]">$1</code>').replace(/\n/g, '<br>');
}

function mediaCard(m: NonNullable<LogEntry['media']>) {
  const tag = m.kind === 'video'
    ? `<video src="${esc(m.url)}" controls loop muted playsinline preload="metadata" data-file="${esc(m.file)}"></video>`
    : `<img src="${esc(m.url)}" alt="${esc(m.prompt)}" loading="lazy" data-file="${esc(m.file)}" />`;
  const dims = m.width && m.height ? ` · ${m.width}×${m.height}` : '';
  const secs = m.seconds ? ` · ${m.seconds}s` : '';
  return `<div class="media-card">${tag}</div>
    <div class="media-actions"><span class="truncate text-slate-500" title="${esc(m.engine)}">${esc(m.engine)}${dims}${secs}</span>
    <button data-open="${esc(m.file)}" class="ml-auto">Open</button><button data-reveal="${esc(m.file)}">Show in folder</button></div>`;
}

function renderEntry(el: HTMLElement, e: Partial<LogEntry> & { kind: string }) {
  const status = e.status ? `<span class="badge ${e.status}">${e.status.toUpperCase()}</span>` : '';
  const dur = e.durationMs ? `<span class="ml-auto normal-case tracking-normal text-slate-600">${(e.durationMs / 1000).toFixed(2)}s</span>` : '';
  const time = new Date(e.ts ?? Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const head = `<div class="meta"><span>${e.kind === 'assistant' ? '<img class="avatar-xs" src="../../assets/character/sammi-avatar.png" alt="" />' : ''}${KIND_LABEL[e.kind] ?? e.kind}${e.tool ? ' · ' + esc(e.tool) : ''}</span>${status}<span class="text-slate-600">${time}</span>${dur}</div>`;
  if (e.media) {
    el.innerHTML = head + `<div class="body text-[12px] text-slate-300">“${esc(e.media.prompt)}”</div>` + mediaCard(e.media);
    el.className = 'log-item media';
    return;
  }
  if (e.kind === 'citation') {
    el.innerHTML = head + (e.citations ?? []).map((c, i) => `<a class="cite" href="${esc(c.url)}" target="_blank" title="${esc(c.url)}">[${i + 1}] ${esc(c.title || c.url)}</a>`).join('');
  } else {
    el.innerHTML = head + `<div class="body">${fmtText(e.text ?? '')}</div>`;
  }
  el.className = `log-item ${e.kind} ${e.status ?? ''}`;
}

function addLog(e: LogEntry) {
  const li = document.createElement('li');
  (li as any)._entry = e;
  renderEntry(li, e);
  entries.set(e.id, li);
  logEl.appendChild(li);
  while (logEl.children.length > 250) { const f = logEl.firstElementChild as HTMLElement; entries.forEach((v, k) => v === f && entries.delete(k)); f.remove(); }
  logEl.scrollTop = logEl.scrollHeight;
}

function updateLog(p: Partial<LogEntry> & { id: string; note?: string }) {
  const li = entries.get(p.id);
  if (!li) return;
  const e = (li as any)._entry as LogEntry;
  for (const [k, v] of Object.entries(p)) if (v !== undefined && k !== 'note') (e as any)[k] = v;
  if (p.note) e.text = `${e.text} (${p.note})`;
  renderEntry(li, e);
  const nearBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 120;
  if (nearBottom) logEl.scrollTop = logEl.scrollHeight;
}
$('btn-clear-log').addEventListener('click', () => { logEl.innerHTML = ''; entries.clear(); });
logEl.addEventListener('click', (ev) => {
  const t = ev.target as HTMLElement;
  if (t.dataset.open) bridge.openMedia(t.dataset.open, false);
  else if (t.dataset.reveal) bridge.openMedia(t.dataset.reveal, true);
  else if (t.tagName === 'IMG' && t.dataset.file) bridge.openMedia(t.dataset.file, false);
});

// ------------------------------------------------------------------ telemetry
const hist: Record<string, number[]> = { cpu: [], ram: [], gpu: [], rx: [], tx: [] };
function push(k: string, v: number) { const h = hist[k]; h.push(v); if (h.length > 60) h.shift(); }

function spark(id: string, series: number[][], colors: string[], max?: number) {
  const c = $<HTMLCanvasElement>(id);
  const dpr = devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== w * dpr) { c.width = w * dpr; c.height = h * dpr; }
  const ctx = c.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const m = max ?? Math.max(1, ...series.flat());
  series.forEach((s, si) => {
    if (s.length < 2) return;
    ctx.beginPath();
    s.forEach((v, i) => { const x = (i / 59) * w, y = h - 2 - (v / m) * (h - 4); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = colors[si]; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.lineTo(((s.length - 1) / 59) * w, h); ctx.lineTo(0, h); ctx.closePath();
    const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, colors[si].replace('1)', '0.25)')); g.addColorStop(1, colors[si].replace('1)', '0)'));
    ctx.fillStyle = g; ctx.fill();
  });
}

const fmtRate = (k: number) => (k >= 1024 ? `${(k / 1024).toFixed(1)} MB/s` : `${k.toFixed(0)} KB/s`);
function renderTelemetry(t: Telemetry) {
  push('cpu', t.cpu.load); push('ram', t.ram.percent); push('gpu', t.gpu?.load ?? 0); push('rx', t.net.rxKBps); push('tx', t.net.txKBps);
  $('m-cpu').textContent = `${t.cpu.load.toFixed(0)}%`;
  $('m-cpu-sub').textContent = `${t.cpu.cores} threads · ${t.cpu.temp != null ? t.cpu.temp.toFixed(0) + '°C' : 'temp n/a'}`;
  $('m-ram').textContent = `${t.ram.percent.toFixed(1)}%`;
  $('m-ram-sub').textContent = `${t.ram.usedGB.toFixed(1)} / ${t.ram.totalGB.toFixed(1)} GB`;
  if (t.ramMeta) $('ram-card').title = `Measured ${new Date(t.ts).toLocaleTimeString()} · every ${(t.ramMeta.intervalMs / 1000).toFixed(1)} s
Source: ${t.ramMeta.source}
${t.ramMeta.definition}
Click for the memory report.`;
  if (t.gpu) {
    $('m-gpu').textContent = t.gpu.load != null ? `${t.gpu.load}%` : '–';
    $('m-gpu-sub').textContent = `${t.gpu.temp != null ? t.gpu.temp + '°C · ' : ''}${t.gpu.vramUsedMB != null ? (t.gpu.vramUsedMB / 1024).toFixed(1) + '/' + ((t.gpu.vramTotalMB ?? 0) / 1024).toFixed(1) + ' GB VRAM' : ''}`;
    $('m-gpu-sub').title = t.gpu.name;
  } else { $('m-gpu').textContent = 'n/a'; $('m-gpu-sub').textContent = 'No GPU sensor (NVIDIA only)'; }
  $('m-net').innerHTML = `<span class="text-emerald-300">↓${fmtRate(t.net.rxKBps)}</span> <span class="text-cyan-300">↑${fmtRate(t.net.txKBps)}</span>`;
  $('m-disks').innerHTML = t.disks.map((d) => {
    const used = 100 - (d.freeGB / d.totalGB) * 100;
    return `<div class="disk-row" title="${d.mount} ${d.freeGB} GB free of ${d.totalGB} GB"><div class="flex justify-between"><span class="font-mono text-slate-300">${d.mount}</span><span>${d.freeGB.toFixed(0)}/${d.totalGB.toFixed(0)} GB</span></div><div class="bar"><i style="width:${used.toFixed(1)}%;${used > 90 ? 'background:#f43f5e' : ''}"></i></div></div>`;
  }).join('');
  spark('s-cpu', [hist.cpu], ['rgba(34,211,238,1)'], 100);
  spark('s-ram', [hist.ram], ['rgba(52,211,153,1)'], 100);
  spark('s-gpu', [hist.gpu], ['rgba(129,140,248,1)'], 100);
  spark('s-net', [hist.rx, hist.tx], ['rgba(52,211,153,1)', 'rgba(34,211,238,1)']);
  $('tele-clock').textContent = new Date(t.ts).toLocaleTimeString();
}

// ------------------------------------------------------------------ approval
let currentApproval: ApprovalRequest | null = null;
let approvalTimer: number | null = null;
function showApproval(a: ApprovalRequest) {
  currentApproval = a;
  $('approval-tool').textContent = `${a.tool}  ${JSON.stringify(a.args)}`.slice(0, 220);
  $('approval-summary').textContent = a.summary;
  $('approval').classList.remove('hidden');
  if (approvalTimer) clearInterval(approvalTimer);
  const tick = () => { const s = Math.max(0, Math.round((a.expiresAt - Date.now()) / 1000)); $('approval-timer').textContent = `auto-deny in ${s}s`; };
  tick(); approvalTimer = window.setInterval(tick, 500);
}
function hideApproval(id?: string) {
  if (id && currentApproval && currentApproval.id !== id) return;
  currentApproval = null;
  $('approval').classList.add('hidden');
  if (approvalTimer) clearInterval(approvalTimer);
}
$('btn-approve').addEventListener('click', () => currentApproval && bridge.resolveApproval(currentApproval.id, true));
$('btn-deny').addEventListener('click', () => currentApproval && bridge.resolveApproval(currentApproval.id, false));

// ------------------------------------------------------------------ toggles / controls
function setToggle(id: string, on: boolean) { $(id).classList.toggle('on', on); }

$('tg-wake').addEventListener('click', async () => {
  const on = !settings?.wakeWord;
  await applySettings({ wakeWord: on });
  if (on) { try { await mic.startWake(); $('btn-mic').classList.add('live'); toast('Listening for “Hey Sammi…”'); } catch { toast('Microphone unavailable'); } }
  else { mic.close(); $('btn-mic').classList.remove('live'); }
});
$('tg-screen').addEventListener('click', () => applySettings({ screenVision: !settings?.screenVision }));
$('tg-camera').addEventListener('click', () => applySettings({ cameraVision: !settings?.cameraVision }));
$<HTMLSelectElement>('sel-provider').addEventListener('change', (e) => applySettings({ provider: (e.target as HTMLSelectElement).value }));
$<HTMLSelectElement>('sel-lang').addEventListener('change', (e) => applySettings({ language: (e.target as HTMLSelectElement).value }));
$('btn-stop').addEventListener('click', () => { speaker.stop(); bridge.cancel(); renderState(); });
$('btn-hide').addEventListener('click', () => bridge.hide());
$('btn-shutdown').addEventListener('click', () => { if (confirm('Shut down S.A.M.M.I. completely (HUD, voice, scheduler, workers)?')) bridge.shutdown(); });
$('btn-settings').addEventListener('click', () => openSettings());
$('btn-settings-close').addEventListener('click', () => $('settings').classList.add('hidden'));
$('settings').addEventListener('mousedown', (e) => { if (e.target === $('settings')) $('settings').classList.add('hidden'); });

// ------------------------------------------------------------------ camera vision
let camStream: MediaStream | null = null;
let camTimer: number | null = null;
async function startCamera() {
  if (camStream) return;
  camStream = await navigator.mediaDevices.getUserMedia({ video: { width: 960, height: 540 } });
  const v = $<HTMLVideoElement>('cam');
  v.srcObject = camStream; await v.play();
  camTimer = window.setInterval(sendFrame, 1500);
  setTimeout(sendFrame, 600);
}
function stopCamera() { camStream?.getTracks().forEach((t) => t.stop()); camStream = null; if (camTimer) clearInterval(camTimer); camTimer = null; }
function sendFrame() {
  const v = $<HTMLVideoElement>('cam');
  if (!v.videoWidth) return;
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d')!.drawImage(v, 0, 0);
  bridge.submitVisionFrame('camera', c.toDataURL('image/jpeg', 0.82));
}

// ------------------------------------------------------------------ settings modal
async function applySettings(patch: Record<string, unknown>) { settings = await bridge.updateSettings(patch); syncSettings(); }

function opt(sel: HTMLSelectElement, values: string[], current: string) {
  const vals = values.includes(current) || !current ? values : [current, ...values];
  sel.innerHTML = vals.length ? vals.map((v) => `<option ${v === current ? 'selected' : ''}>${esc(v)}</option>`).join('') : `<option value="">(none detected)</option>`;
}

const VOICE_PRESETS: Record<string, [string, string][]> = {
  kokoro: [
    ['af_bella:60,af_nicole:40', 'Husky blend — Bella + Nicole (default)'],
    ['af_nicole', 'Nicole — breathy, intimate'],
    ['af_bella', 'Bella — warm, rich'],
    ['af_bella:50,af_sarah:50', 'Smoky blend — Bella + Sarah'],
    ['af_heart', 'Heart — soft, expressive'],
    ['af_sarah', 'Sarah — smooth, low'],
    ['af_sky', 'Sky — light, playful'],
    ['bf_emma', 'Emma — British, velvety'],
  ],
  edge: [
    ['en-US-AvaNeural', 'Ava — warm, expressive (default)'],
    ['en-US-AriaNeural', 'Aria — confident, smooth'],
    ['en-US-EmmaNeural', 'Emma — friendly, relaxed'],
    ['en-US-JennyNeural', 'Jenny — clear, bright'],
    ['en-GB-SoniaNeural', 'Sonia — British, cool'],
    ['en-AU-NatashaNeural', 'Natasha — Australian'],
  ],
  openai: [['shimmer', 'Shimmer — smooth (default)'], ['nova', 'Nova — warm, bright'], ['sage', 'Sage — calm, low'], ['coral', 'Coral — playful'], ['ballad', 'Ballad — soft']],
};
const VOICE_KEY: Record<string, 'kokoroVoice' | 'edgeVoice' | 'openaiVoice'> = { kokoro: 'kokoroVoice', edge: 'edgeVoice', openai: 'openaiVoice' };
/** Engine whose voice list the Voice dropdown shows ('auto' → the engine that will actually speak). */
function voiceEngine(s: PublicSettings) { return s.ttsProvider === 'auto' ? (s.ttsStatus.order[0] ?? 'system') : s.ttsProvider; }

function fillVoices() {
  if (!settings) return;
  const s = settings;
  const sel = $<HTMLSelectElement>('set-voice'), eleven = $<HTMLInputElement>('set-elevenvoice');
  const eng = voiceEngine(s);
  sel.classList.toggle('hidden', eng === 'elevenlabs'); eleven.classList.toggle('hidden', eng !== 'elevenlabs');
  $('voice-label').textContent = `Voice · ${({ kokoro: 'Kokoro', edge: 'Microsoft neural', openai: 'OpenAI', elevenlabs: 'ElevenLabs', system: 'Windows' } as Record<string, string>)[eng] ?? eng}`;
  speaker.voiceName = s.ttsVoice ?? '';
  speaker.prosody = { pitch: s.voice.pitch, rate: s.voice.rate };
  if (eng === 'elevenlabs') { if (document.activeElement !== eleven) eleven.value = s.voice.elevenVoiceId; return; }
  if (eng === 'system') {
    const vs = speechSynthesis.getVoices();
    sel.innerHTML = `<option value="">Auto (best female English)</option>` + vs.map((v) => `<option value="${esc(v.name)}" ${v.name === s.ttsVoice ? 'selected' : ''}>${esc(v.name)} — ${v.lang}</option>`).join('');
    return;
  }
  const cur = s.voice[VOICE_KEY[eng]];
  const list = VOICE_PRESETS[eng] ?? [];
  const all = list.some(([v]) => v === cur) ? list : [[cur, cur] as [string, string], ...list];
  sel.innerHTML = all.map(([v, l]) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('');
}
const THERMAL_LABEL: Record<string, string> = { cool: '❄ Cool', balanced: '◐ Balanced', performance: '⚡ Performance' };
const PROVIDER_LABEL: Record<string, string> = { ollama: 'Local', gemini: 'Gemini', openai: 'OpenAI', anthropic: 'Claude', llamacpp: 'llama.cpp' };

function setSeg(id: string, v: string) { document.querySelectorAll<HTMLButtonElement>(`#${id} button`).forEach((b) => b.classList.toggle('active', b.dataset.v === v)); }
function val(id: string, v: string | number) { const el = $<HTMLInputElement>(id); if (document.activeElement !== el) el.value = String(v); }

const KEY_STATUS_TEXT: Record<string, string> = { valid: '✓ key works', invalid: '✗ key rejected', limited: '⚠ key accepted, limited', unreachable: '⚠ could not reach the provider', missing: 'no key', error: '⚠ check failed' };
/** Saved / masked / last real check — the key itself is never in the renderer. */
function renderKeyRow(s: PublicSettings, p: 'gemini' | 'openai' | 'anthropic') {
  $(`key-${p}-status`).textContent = s.hasKey[p] ? `✓ saved ${s.keyHints?.[p] ?? ''}` : '';
  const c = s.keyChecks?.[p];
  $(`key-${p}-check`).textContent = c && s.hasKey[p] ? `${KEY_STATUS_TEXT[c.status] ?? c.status} — ${c.detail} (${new Date(c.checkedAt).toLocaleTimeString()})` : (s.hasKey[p] ? 'Not tested yet.' : '');
}
function syncSettings() {
  if (!settings) return;
  const s = settings;
  core.setPerf(s.perf);
  document.querySelectorAll<HTMLButtonElement>('#mode-switch button').forEach((b) => b.classList.toggle('active', b.dataset.mode === s.networkMode));
  const tc = $('chip-thermal');
  tc.className = 'chip ' + (s.thermalMode === 'performance' ? 'warn' : 'ok');
  tc.querySelector('span')!.textContent = THERMAL_LABEL[s.thermalMode];
  setSeg('seg-mode', s.networkMode); setSeg('seg-thermal', s.thermalMode); setSeg('seg-media', s.media.engine);
  const eff = s.effectiveProvider;
  $('route-label').textContent = `${s.networkMode} · ${eff ? PROVIDER_LABEL[eff] + ' ' + (s.models[eff] ?? '') : 'no model reachable'}${s.networkMode !== 'offline' && !s.internet ? ' · no internet' : ''}`;
  $('route-status').textContent = eff ? `→ now using ${PROVIDER_LABEL[eff]}` : '→ nothing reachable';
  // performance tab
  $<HTMLSelectElement>('set-keepalive').value = s.ollamaKeepAlive === '0' || s.ollamaKeepAlive === '0s' ? '0' : s.ollamaKeepAlive;
  $<HTMLSelectElement>('set-numctx').value = String(s.ollamaNumCtx);
  val('set-unloadtemp', s.gpuUnloadTempC);
  // media tab
  const ms = s.media.localStatus;
  $('media-status').textContent = `ComfyUI ${ms.comfyui ? '●' : '○'}  A1111 ${ms.a1111 ? '●' : '○'}  FFmpeg ${ms.ffmpeg ? '●' : '○'}  · keys: ${Object.entries(s.mediaKeys).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none'}`;
  $<HTMLSelectElement>('set-localimage').value = s.media.localImage;
  val('set-comfyurl', s.media.comfyUrl); val('set-a1111url', s.media.a1111Url); val('set-videosec', s.media.videoSeconds);
  $<HTMLSelectElement>('set-cloudimage').value = s.media.cloudImage; $<HTMLSelectElement>('set-cloudvideo').value = s.media.cloudVideo;
  val('set-negative', s.media.negativePrompt); val('set-style', s.media.style);
  $('media-dir').textContent = s.mediaDir;
  $('mkey-status').textContent = s.mediaKeys[$<HTMLSelectElement>('mkey-provider').value] ? '✓ saved' : '';
  const kindLabel: Record<string, string> = { comfyui: 'ComfyUI', forge: 'Forge', a1111: 'Automatic1111' };
  $('engine-status').textContent = s.media.installing ? '… installing (see the setup window)'
    : ms.comfyui || ms.a1111 ? `● running${ms.engineKind ? ' · ' + kindLabel[ms.engineKind] : ''}`
    : ms.installed ? `● installed · ${kindLabel[ms.engineKind ?? 'comfyui'] ?? ms.engineKind} (starts on demand)` : '○ not installed — free online + offline sketch still work';
  $('btn-install-engine').textContent = ms.installed ? '⚡ Re-calibrate / Repair Local Image Engine' : '⚡ Install & Calibrate Local Image Engine';
  ($('btn-install-engine') as HTMLButtonElement).disabled = !!s.media.installing;
  val('set-enginedir', s.media.localEngineDir || s.media.defaultEngineDir);
  $<HTMLInputElement>('set-enginedir').title = ms.engineDir ? 'Detected install: ' + ms.engineDir : 'Where ComfyUI will be installed (about 6–9 GB)';
  const cal = s.media.calibration;
  $('engine-cal').textContent = cal ? `${cal.gpu} · ${(cal.vramMB / 1024).toFixed(1)} GB VRAM · ${cal.ramGB} GB RAM → ${cal.profile} profile · ${cal.checkpoint.replace(/\.safetensors$/, '')} · ${cal.width}px · ${cal.steps} steps · ${cal.flags.filter((f) => /vram|fp16|cpu|smart/.test(f)).join(' ')}` : 'Detecting GPU…';
  const ta = $('tg-autostart'); ta.classList.toggle('on', s.media.autoStartLocal); ta.querySelector('span')!.textContent = s.media.autoStartLocal ? 'On' : 'Off';
  const tf = $('tg-freeonline'); tf.classList.toggle('on', s.media.freeOnline); tf.querySelector('span')!.textContent = s.media.freeOnline ? 'On' : 'Off';
  $<HTMLSelectElement>('set-quality').value = s.media.quality ?? 'standard';
  $<HTMLSelectElement>('set-aspect').value = s.media.aspect ?? '1:1';
  $<HTMLSelectElement>('set-profile').value = s.media.profile ?? 'auto';
  $('profile-note').textContent = ({ auto: cal ? `${cal.profile} for this GPU` : 'as calibrated', lowvram: 'smallest VRAM use', balanced: 'calibrated size', quality: 'may run out of memory on 4 GB' } as Record<string, string>)[s.media.profile ?? 'auto'] ?? '';
  $<HTMLSelectElement>('set-install-engine').value = s.media.installEngine ?? 'comfyui';
  $('estop-key').textContent = s.estopHotkey ? s.estopHotkey.replace(/Control/g, 'Ctrl') : 'unavailable (taken by another app) — use the tray menu';
  const tm = $('tg-mature'); tm.classList.toggle('on', !!s.media.mature); tm.querySelector('span')!.textContent = s.media.mature ? 'On' : 'Off';
  $('mature-note').textContent = s.media.mature ? `on since ${s.media.matureConfirmedAt ? new Date(s.media.matureConfirmedAt).toLocaleDateString() : 'now'} · local engine only` : 'adults only · local engine only';
  val('set-name', s.userName); val('set-address', s.addressAs); val('set-location', s.location);
  // voice tab
  $('voice-status').textContent = (s.voiceInstalled ? (s.sttOnline ? 'Whisper ● running' : 'Whisper ● installed') : 'Whisper ○ missing') + ' · ' + ({ missing: 'Kokoro ○ missing', off: 'Kokoro ● installed', loading: 'Kokoro … loading', ready: 'Kokoro ● ready', error: 'Kokoro ✕ error' } as Record<string, string>)[s.ttsStatus.kokoro];
  $('tts-status').textContent = s.ttsStatus.order.length ? '→ ' + s.ttsStatus.order.join(' › ') + ' › windows' : '→ windows';
  $('key-eleven-status').textContent = s.ttsStatus.elevenlabs ? '✓ saved' : '';
  if (document.activeElement !== $('set-pitch')) $<HTMLInputElement>('set-pitch').value = String(s.voice.pitch);
  if (document.activeElement !== $('set-rate')) $<HTMLInputElement>('set-rate').value = String(s.voice.rate);
  showProsody();
  // remote tab
  const rt = $('tg-remote'); rt.classList.toggle('on', s.remote.enabled); rt.querySelector('span')!.textContent = s.remote.enabled ? 'Enabled' : 'Disabled';
  const ra = $('tg-remote-approve'); ra.classList.toggle('on', s.remote.allowApprovals); ra.querySelector('span')!.textContent = s.remote.allowApprovals ? 'Allowed' : 'PC only';
  val('set-remoteport', s.remote.port);
  $('remote-key').textContent = s.remote.key;
  $('remote-addrs').innerHTML = s.remote.addresses.length ? s.remote.addresses.map((a) => `http://${a}:${s.remote.port}`).join('<br>') : 'No network connection';
  $('pair-card').classList.toggle('hidden', !s.remote.enabled || !s.remote.qr);
  if (s.remote.qr) $<HTMLImageElement>('remote-qr').src = s.remote.qr;
  $('remote-pin').textContent = s.remote.pin ?? '------';
  const tl = $('tg-remote-tls'); tl.classList.toggle('on', s.remote.tls); tl.querySelector('span')!.textContent = s.remote.tls ? 'On' : 'Off';
  const tp = $('tg-remote-plain'); tp.classList.toggle('on', s.remote.allowPlain); tp.querySelector('span')!.textContent = s.remote.allowPlain ? 'Allowed' : 'Off';
  $('tls-status').innerHTML = !s.remote.enabled ? '<span class="text-slate-500">phone access is off</span>'
    : s.remote.encrypted ? `<span class="text-emerald-300">● encrypted · HTTPS port ${s.remote.tlsPort} · certificate ${esc(s.remote.fingerprint)}</span>`
    : s.remote.tls && s.remote.tlsError ? `<span class="text-rose-300">○ unavailable: ${esc(s.remote.tlsError.slice(0, 90))}</span>` : '<span class="text-amber-300">○ NOT encrypted</span>';
  if (s.remote.encrypted) $('remote-addrs').innerHTML = s.remote.addresses.length ? s.remote.addresses.map((a) => `https://${a}:${s.remote.tlsPort} <span class="text-slate-500">(pair page: http://${a}:${s.remote.port})</span>`).join('<br>') : 'No network connection';
  const devs = s.remote.devices ?? [];
  $('dev-count').textContent = devs.length ? `${devs.length} paired` : 'none yet';
  $('remote-devices').innerHTML = devs.length ? devs.map((dv) => `<li class="flex items-center gap-2"><span class="text-cyan-100">📱 ${esc(dv.name)}</span><span class="text-slate-500">paired ${new Date(dv.createdAt).toLocaleDateString()} · ${esc(dv.ip.replace(/^::ffff:/, ''))}${dv.lastSeen ? ' · last seen ' + new Date(dv.lastSeen).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</span><button data-revoke="${esc(dv.id)}" class="ghost-btn ml-auto text-rose-300">Revoke</button></li>`).join('') : '<li class="text-slate-500">No phone has paired with a PIN yet.</li>';
  $('remote-devices').querySelectorAll<HTMLButtonElement>('[data-revoke]').forEach((b) => b.addEventListener('click', async (e) => { e.preventDefault(); const r = await bridge.revokeDevice(b.dataset.revoke!); settings = r.settings; syncSettings(); toast(r.ok ? 'Phone revoked — it can no longer connect' : 'Already removed'); }));
  ($('btn-revoke-all') as HTMLButtonElement).disabled = !devs.length;
  $('pin-expiry').textContent = s.remote.pinExpiresAt ? `· valid until ${new Date(s.remote.pinExpiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  if (!s.firstRunDone && !CAPTURE && !wizardShown) openWizard();
  setToggle('tg-wake', s.wakeWord); setToggle('tg-screen', s.screenVision); setToggle('tg-camera', s.cameraVision);
  $<HTMLSelectElement>('sel-provider').value = s.provider;
  $<HTMLSelectElement>('sel-lang').value = s.language;
  const pc = $('chip-provider');
  const provOk = s.provider === 'ollama' ? s.ollamaOnline : s.provider === 'llamacpp' ? !!s.llamacppOnline : s.hasKey[s.provider];
  pc.className = 'chip ' + (provOk ? 'ok' : 'bad');
  const shown = s.effectiveProvider ?? s.provider;
  pc.className = 'chip ' + (s.effectiveProvider ? 'ok' : 'bad');
  pc.querySelector('span')!.textContent = `${PROVIDER_LABEL[shown]} · ${s.models[shown] || '—'}`;
  const sc = $('chip-stt');
  const sttOk = s.sttOnline || (s.sttProvider !== 'local' && s.hasKey[s.sttProvider as 'gemini' | 'openai']);
  // honest status: listening needs a loaded recogniser; speaking is confirmed once an engine has produced audio
  const ttsLabel: Record<string, string> = { edge: 'Microsoft Neural', kokoro: 'Kokoro (offline)', openai: 'OpenAI', elevenlabs: 'ElevenLabs', system: 'Windows voice' };
  const speak = s.ttsEngine ? ttsLabel[s.ttsEngine] ?? s.ttsEngine : 'not tested yet';
  sc.className = 'chip ' + (s.sttError ? 'bad' : sttOk ? 'ok' : 'warn');
  sc.querySelector('span')!.textContent = s.sttError ? 'Voice error' : sttOk ? 'Voice ready' : 'Voice loading…';
  sc.title = `Listening: ${s.sttError ? 'failed — ' + s.sttError : sttOk ? (s.sttProvider === 'local' ? 'Whisper loaded' : s.sttProvider) : 'Whisper still loading (≈30–60 s on first start)'}
Speaking: ${speak}${s.ttsError && s.ttsEngine === 'system' ? ' — ' + s.ttsError : ''}`;
  document.querySelectorAll<HTMLButtonElement>('#seg-provider button').forEach((b) => b.classList.toggle('active', b.dataset.v === s.provider));
  opt($('m-ollama'), s.availableModels.ollama, s.models.ollama);
  opt($('m-gemini'), s.availableModels.gemini.length ? s.availableModels.gemini : [s.models.gemini], s.models.gemini); // live list only — retired ids are never offered
  opt($('m-openai'), s.availableModels.openai.length ? s.availableModels.openai : ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini'], s.models.openai);
  opt($('m-anthropic'), s.availableModels.anthropic?.length ? s.availableModels.anthropic : ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], s.models.anthropic);
  renderKeyRow(s, 'anthropic');
  $('llamacpp-status').textContent = s.llamacppOnline ? `● online · ${s.models.llamacpp || 'model loaded'}` : '● not running';
  $('llamacpp-status').style.color = s.llamacppOnline ? '#6ee7b7' : '#94a3b8';
  if (document.activeElement !== $('set-llamacpp-url')) $<HTMLInputElement>('set-llamacpp-url').value = s.llamacppUrl ?? '';
  if (s.llamacpp) { setToggle('tg-llama-manage', s.llamacpp.manage); if (document.activeElement !== $('sel-llama-ngl')) $<HTMLSelectElement>('sel-llama-ngl').value = s.llamacpp.gpuLayers; }
  $('ollama-status').textContent = s.ollamaOnline ? `● online · ${s.availableModels.ollama.length} models` : '● offline';
  $('ollama-status').style.color = s.ollamaOnline ? '#6ee7b7' : '#fb7185';
  renderKeyRow(s, 'gemini');
  renderKeyRow(s, 'openai');
  $<HTMLSelectElement>('set-stt').value = s.sttProvider;
  $<HTMLSelectElement>('set-tts').value = s.ttsProvider;
  $<HTMLSelectElement>('set-lang').value = s.language;
  $<HTMLInputElement>('set-hotkey').value = s.hotkey;
  fillVoices();
  // vision panel
  const vis = s.cameraVision || s.screenVision;
  $('vision-panel').classList.toggle('hidden', !vis);
  $('cam').classList.toggle('hidden', !s.cameraVision);
  $('screen-indicator').classList.toggle('hidden', !s.screenVision);
  $('vision-mode').textContent = [s.screenVision && 'SCREEN', s.cameraVision && 'CAMERA'].filter(Boolean).join(' + ');
  if (s.cameraVision && !CAPTURE) startCamera().catch(() => toast('Camera unavailable')); else if (!s.cameraVision) stopCamera();
}

function openSettings(tab?: string) { $('settings').classList.remove('hidden'); if (tab) showTab(tab); bridge.refreshModels().then((s) => { settings = s; syncSettings(); }); }
function showTab(tab: string) {
  document.querySelectorAll<HTMLButtonElement>('#settings-tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll<HTMLElement>('.tab-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== tab));
}
document.querySelectorAll<HTMLButtonElement>('#settings-tabs .tab').forEach((b) => b.addEventListener('click', () => { showTab(b.dataset.tab!); if (b.dataset.tab === 'services') refreshServices(); }));

// ---- v4.7 services panel
const SVC_COLOR: Record<string, string> = { healthy: '#6ee7b7', running: '#6ee7b7', degraded: '#fbbf24', starting: '#7dd3fc', stopping: '#94a3b8', stopped: '#94a3b8', disabled: '#64748b', 'not-installed': '#64748b', unavailable: '#fb7185', failed: '#fb7185' };
async function refreshServices() {
  let v: ServicesView;
  try { v = await bridge.servicesStatus(); } catch (e: any) { $('svc-rows').innerHTML = `<tr><td colspan="7" class="py-2 text-rose-300">${esc(String(e?.message ?? e))}</td></tr>`; return; }
  $('svc-rows').innerHTML = v.services.map((r) => `<tr class="border-t border-white/5">
    <td class="py-1">${esc(r.name)}${r.required ? '' : ' <span class="text-slate-500">(not needed now)</span>'}<div class="text-[10px] text-slate-500">${esc(r.reason)}</div></td>
    <td style="color:${SVC_COLOR[r.state] ?? '#cbd5e1'}">● ${esc(r.state)}${r.restarts ? ` · ${r.restarts} restart${r.restarts > 1 ? 's' : ''}` : ''}</td>
    <td>${r.owner === 'sammi' ? 'S.A.M.M.I.' : r.owner === 'external' ? 'already running' : '—'}</td>
    <td>${[r.port, r.pid && 'pid ' + r.pid].filter(Boolean).join(' · ') || '—'}</td>
    <td>${esc([r.model, r.detail, r.lastError && '⚠ ' + r.lastError].filter(Boolean).join(' · ') || '—')}</td>
    <td>${r.ramMB ? r.ramMB + ' MB' : '—'}${r.vramMB ? ` · ${r.vramMB} MiB VRAM` : ''}</td>
    <td>${r.state === 'failed' ? `<button class="ghost-btn" data-svc-retry="${esc(r.id)}">Retry</button>` : ''}</td></tr>`).join('');
  $('svc-rows').querySelectorAll<HTMLButtonElement>('[data-svc-retry]').forEach((b) => b.addEventListener('click', async () => { b.disabled = true; await bridge.servicesRetry(b.dataset.svcRetry!); refreshServices(); }));
  const vram = v.vram ? `GPU memory: ${v.vram.usedMiB} / ${v.vram.totalMiB} MiB used (${v.vram.freeMiB} free).` : '';
  const hold = v.hold.reason ? ` <span class="text-amber-300">Model preloading paused (${v.hold.reason === 'thermal' ? 'GPU heat' : 'RAM'}) since ${new Date(v.hold.since).toLocaleTimeString()}.</span>` : '';
  $('svc-models').innerHTML = `<div class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">Loaded models</div>${v.models.length ? v.models.map((m) => `${esc(m.service)}: <b>${esc(m.model)}</b> — ${esc(m.owner)}${m.vramMB ? ` · ${m.vramMB} MiB VRAM` : ''}${m.ramMB ? ` · ${m.ramMB} MB RAM` : ''}`).join('<br>') : 'none'}${v.duplicates.map((d) => `<div class="text-amber-300">⚠ ${esc(d)}</div>`).join('')}<div class="mt-1 text-slate-400">${vram}${hold}</div>`;
  $('svc-providers').innerHTML = `<div class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">Cloud providers (free checks only)</div>` + v.providers.map((p) => `${esc(p.provider)}: <b>${esc(p.status)}</b>${p.models ? ` · ${p.models} models` : ''}${p.latencyMs ? ` · last answer ${p.latencyMs} ms` : ''}${p.lastError ? `<div class="text-[11px] text-slate-400">${esc(p.lastError)}</div>` : ''}`).join('<br>');
}
$('btn-svc-refresh').addEventListener('click', () => refreshServices());
$('tg-llama-manage').addEventListener('click', () => applySettings({ llamacpp: { manage: !(settings?.llamacpp?.manage ?? true) } }).then(() => refreshServices()));
$<HTMLSelectElement>('sel-llama-ngl').addEventListener('change', (e) => applySettings({ llamacpp: { gpuLayers: (e.target as HTMLSelectElement).value } }).then(() => toast('llama.cpp restarts with the new GPU setting')));

// ---- network mode / thermal
document.querySelectorAll<HTMLButtonElement>('#mode-switch button').forEach((b) => b.addEventListener('click', () => applySettings({ networkMode: b.dataset.mode })));
document.querySelectorAll<HTMLButtonElement>('#seg-mode button').forEach((b) => b.addEventListener('click', () => applySettings({ networkMode: b.dataset.v })));
document.querySelectorAll<HTMLButtonElement>('#seg-thermal button').forEach((b) => b.addEventListener('click', () => applySettings({ thermalMode: b.dataset.v })));
$('chip-thermal').addEventListener('click', () => { const order = ['cool', 'balanced', 'performance']; const next = order[(order.indexOf(settings?.thermalMode ?? 'balanced') + 1) % 3]; applySettings({ thermalMode: next }).then(() => toast(`Thermal mode: ${THERMAL_LABEL[next]}`)); });
$<HTMLSelectElement>('set-keepalive').addEventListener('change', (e) => applySettings({ ollamaKeepAlive: (e.target as HTMLSelectElement).value }));
$<HTMLSelectElement>('set-numctx').addEventListener('change', (e) => applySettings({ ollamaNumCtx: Number((e.target as HTMLSelectElement).value) }));
$<HTMLInputElement>('set-unloadtemp').addEventListener('change', (e) => applySettings({ gpuUnloadTempC: Math.max(60, Math.min(95, Number((e.target as HTMLInputElement).value) || 80)) }));
$('btn-unload').addEventListener('click', async (e) => { e.preventDefault(); const n = await bridge.unloadModels(); toast(n.length ? `Unloaded ${n.join(', ')}` : 'No models were loaded'); });

// ---- media studio
const mediaPatch = (p: Record<string, unknown>) => applySettings({ media: { ...p } });
document.querySelectorAll<HTMLButtonElement>('#seg-media button').forEach((b) => b.addEventListener('click', () => mediaPatch({ engine: b.dataset.v })));
$<HTMLSelectElement>('set-localimage').addEventListener('change', (e) => mediaPatch({ localImage: (e.target as HTMLSelectElement).value }));
$<HTMLInputElement>('set-comfyurl').addEventListener('change', (e) => mediaPatch({ comfyUrl: (e.target as HTMLInputElement).value.trim() || 'http://127.0.0.1:8188' }));
$<HTMLInputElement>('set-a1111url').addEventListener('change', (e) => mediaPatch({ a1111Url: (e.target as HTMLInputElement).value.trim() || 'http://127.0.0.1:7860' }));
$<HTMLInputElement>('set-videosec').addEventListener('change', (e) => mediaPatch({ videoSeconds: Math.max(2, Math.min(20, Number((e.target as HTMLInputElement).value) || 5)) }));
$<HTMLSelectElement>('set-cloudimage').addEventListener('change', (e) => mediaPatch({ cloudImage: (e.target as HTMLSelectElement).value }));
$<HTMLSelectElement>('set-cloudvideo').addEventListener('change', (e) => mediaPatch({ cloudVideo: (e.target as HTMLSelectElement).value }));
$<HTMLInputElement>('set-negative').addEventListener('change', (e) => mediaPatch({ negativePrompt: (e.target as HTMLInputElement).value }));
$<HTMLInputElement>('set-style').addEventListener('change', (e) => mediaPatch({ style: (e.target as HTMLInputElement).value }));
$<HTMLSelectElement>('mkey-provider').addEventListener('change', () => syncSettings());
$('mkey-save').addEventListener('click', async (e) => {
  e.preventDefault();
  const p = $<HTMLSelectElement>('mkey-provider').value, inp = $<HTMLInputElement>('mkey-value');
  if (!inp.value.trim()) return;
  settings = await bridge.setApiKey(p, inp.value.trim()); inp.value = ''; syncSettings(); toast(`${p} key saved (encrypted)`);
});
$('btn-media-folder').addEventListener('click', (e) => { e.preventDefault(); bridge.openMediaFolder(); });
$('btn-install-engine').addEventListener('click', async (e) => {
  e.preventDefault();
  const dir = $<HTMLInputElement>('set-enginedir').value.trim();
  const cal = settings?.media.calibration;
  const model = cal ? `${cal.checkpoint.replace(/\.safetensors$/, '')} (${/xl/i.test(cal.checkpoint) ? '6.9' : '2.1'} GB)` : 'a compact image model (2–7 GB)';
  const repair = !!settings?.media.localStatus.installed;
  const engine = ($<HTMLSelectElement>('set-install-engine').value === 'forge' ? 'forge' : 'comfyui') as 'comfyui' | 'forge';
  // large downloads only with explicit consent
  if (engine === 'comfyui') {
    if (!confirm(`${repair ? 'Re-calibrate / repair' : 'Install'} the local image engine (ComfyUI)?\n\n• Folder: ${dir || 'default'}\n• Downloads: ${repair ? 'only missing or corrupt files' : `ComfyUI portable (~2 GB, ~6 GB unpacked) + ${model} + Real-ESRGAN upscaler (64 MB)`}\n• The ComfyUI package and the model are checked against their published SHA-256; a test image is rendered at the end.\n\nContinue?`)) return;
    const r = await bridge.installImageEngine(dir, 'comfyui'); toast(r.message); return;
  }
  if (!confirm(`Install Stable Diffusion WebUI Forge?\n\n• Folder: ${(dir || 'default') + '\\Forge'}\n• Downloads: Forge one-click package (~1.9 GB, ~6 GB unpacked) + ${model} + Real-ESRGAN upscaler (64 MB). Its first start also installs some Python packages.\n• NVIDIA graphics only.\n\nIMPORTANT: the official Forge package has NO published checksum, so it cannot be verified. S.A.M.M.I. downloads it only from the official GitHub release, checks its exact size, and records the SHA-256 it computed. The model and upscaler are checksum-verified.\n\nComfyUI is the checksum-verified choice. Install Forge anyway?`)) return;
  const r = await bridge.installImageEngine(dir, 'forge', true); toast(r.message);
});
$('btn-calibrate').addEventListener('click', async (e) => { e.preventDefault(); settings = await bridge.calibrateImageEngine(); syncSettings(); toast(settings.media.calibration ? `Calibrated: ${settings.media.calibration.profile} profile for ${settings.media.calibration.gpu}` : 'No GPU detected — CPU profile'); });
$<HTMLInputElement>('set-enginedir').addEventListener('change', (e) => mediaPatch({ localEngineDir: (e.target as HTMLInputElement).value.trim() }));
$('tg-autostart').addEventListener('click', (e) => { e.preventDefault(); mediaPatch({ autoStartLocal: !settings!.media.autoStartLocal }); });
$('tg-freeonline').addEventListener('click', (e) => { e.preventDefault(); mediaPatch({ freeOnline: !settings!.media.freeOnline }); });
$<HTMLSelectElement>('set-quality').addEventListener('change', (e) => mediaPatch({ quality: (e.target as HTMLSelectElement).value }));
$<HTMLSelectElement>('set-aspect').addEventListener('change', (e) => mediaPatch({ aspect: (e.target as HTMLSelectElement).value }));
$<HTMLSelectElement>('set-profile').addEventListener('change', (e) => { const v = (e.target as HTMLSelectElement).value; mediaPatch({ profile: v }); if (v === 'lowvram') toast('Low-VRAM profile: smaller first pass, no hires pass; the engine gets its low-VRAM flag the next time it starts.'); if (v === 'quality') toast('Quality profile: slower, and it may run out of memory on a 4 GB card.'); });
$<HTMLSelectElement>('set-install-engine').addEventListener('change', (e) => mediaPatch({ installEngine: (e.target as HTMLSelectElement).value }));
$('tg-mature').addEventListener('click', (e) => {
  e.preventDefault();
  if (settings!.media.mature) return mediaPatch({ mature: false });
  // explicit, informed opt-in every time it is switched on
  if (!confirm('Turn on Mature mode?\n\n• You confirm you are 18 or older.\n• Allows adult fashion / swimwear / lingerie / boudoir-style art of FICTIONAL ADULTS, on your local engine only.\n• Still blocked: nudity and explicit content, anyone who could be under 18, and real people.')) return;
  mediaPatch({ mature: true, matureConfirmedAt: new Date().toISOString() });
});
$<HTMLInputElement>('set-address').addEventListener('change', (e) => applySettings({ addressAs: (e.target as HTMLInputElement).value }));

// ---- voice engine
$('btn-install-voice').addEventListener('click', async (e) => { e.preventDefault(); const r = await bridge.installVoice(); toast(r.message); });

// ---- companion phone app
$('tg-remote').addEventListener('click', (e) => { e.preventDefault(); applySettings({ remote: { ...settings!.remote, enabled: !settings!.remote.enabled } }); });
$('tg-remote-approve').addEventListener('click', (e) => { e.preventDefault(); applySettings({ remote: { ...settings!.remote, allowApprovals: !settings!.remote.allowApprovals } }); });
$<HTMLInputElement>('set-remoteport').addEventListener('change', (e) => applySettings({ remote: { ...settings!.remote, port: Number((e.target as HTMLInputElement).value) || 47825 } }));
$('tg-remote-tls').addEventListener('click', (e) => {
  e.preventDefault();
  if (settings!.remote.tls && !confirm('Turn OFF encryption for the phone link?\n\nEveryone on the same Wi-Fi could then read your chats, screenshots and keys. Keep it on unless you are troubleshooting.')) return;
  applySettings({ remote: { ...settings!.remote, tls: !settings!.remote.tls } });
});
$('tg-remote-plain').addEventListener('click', (e) => {
  e.preventDefault();
  if (!settings!.remote.allowPlain && !confirm('Allow old unencrypted app versions (1.3.1 and earlier)?\n\nTheir traffic, including the access key, travels as plain text on your Wi-Fi. Updating the app is the safer fix.')) return;
  applySettings({ remote: { ...settings!.remote, allowPlain: !settings!.remote.allowPlain } });
});
$('btn-revoke-all').addEventListener('click', async (e) => { e.preventDefault(); if (!confirm('Revoke every paired phone? They will need to pair again with a new PIN.')) return; const r = await bridge.revokeDevice('*'); settings = r.settings; syncSettings(); toast(`Revoked ${r.removed} phone(s)`); });
$('btn-remote-key').addEventListener('click', async (e) => { e.preventDefault(); settings = await bridge.regenerateRemoteKey(); syncSettings(); toast('New access key — pair the phone again (QR or PIN)'); });
$('btn-remote-pin').addEventListener('click', async (e) => { e.preventDefault(); settings = await bridge.newPairingPin(); syncSettings(); toast('New pairing PIN'); });

// ------------------------------------------------------------------ first-run wizard
let wizardShown = false;
let wizPage = 0;
const wiz: { provider: string; networkMode: string; thermalMode: string } = { provider: 'ollama', networkMode: 'hybrid', thermalMode: 'balanced' };
function openWizard() {
  wizardShown = true;
  wiz.provider = settings?.provider ?? 'ollama';
  $('wizard').classList.remove('hidden');
  renderWizard();
}
function renderWizard() {
  const s = settings!;
  document.querySelectorAll<HTMLElement>('.wiz-page').forEach((p) => p.classList.toggle('hidden', Number(p.dataset.page) !== wizPage));
  $('wiz-step').textContent = `${wizPage + 1} / 3`;
  setSeg('wiz-brain', wiz.provider); setSeg('wiz-mode', wiz.networkMode); setSeg('wiz-thermal', wiz.thermalMode);
  $('wiz-ollama').innerHTML = s.ollamaOnline
    ? `<b class="text-emerald-300">● Ollama is running</b> — ${s.availableModels.ollama.length} model(s): ${esc(s.availableModels.ollama.slice(0, 6).join(', ') || 'none yet')}. ${s.availableModels.ollama.length ? '' : 'Open a terminal and run <code>ollama pull qwen2.5:3b</code>.'}`
    : `<b class="text-amber-300">○ Ollama not detected.</b> For free, private, offline AI install it from <a href="#" id="wiz-dl" class="text-cyan-300 underline">ollama.com/download</a>, then run <code>ollama pull qwen2.5:3b</code>. Or pick Gemini/OpenAI and paste a key.`;
  $('wiz-dl')?.addEventListener('click', (e) => { e.preventDefault(); bridge.openExternal('https://ollama.com/download'); });
  $('wiz-key').classList.toggle('hidden', wiz.provider === 'ollama');
  $('wiz-key-label').textContent = wiz.provider === 'gemini' ? 'Gemini API key (aistudio.google.com/apikey)' : 'OpenAI API key (platform.openai.com/api-keys)';
  $('wiz-voice').innerHTML = s.voiceInstalled ? '<b class="text-emerald-300">● Local voice engine installed</b> — speech recognition works offline.' : `<b class="text-amber-300">○ Local voice engine not installed.</b> Voice input will use your cloud key if you added one. <a href="#" id="wiz-voice-install" class="text-cyan-300 underline">Install local Whisper</a> (needs Python 3.10–3.12, ~1 GB).`;
  $('wiz-voice-install')?.addEventListener('click', async (e) => { e.preventDefault(); toast((await bridge.installVoice()).message); });
  $('wiz-back').classList.toggle('invisible', wizPage === 0);
  $('wiz-next').textContent = wizPage === 2 ? 'Finish' : 'Next';
}
(['wiz-brain', 'wiz-mode', 'wiz-thermal'] as const).forEach((id) => document.querySelectorAll<HTMLButtonElement>(`#${id} button`).forEach((b) => b.addEventListener('click', () => {
  if (id === 'wiz-brain') wiz.provider = b.dataset.v!; else if (id === 'wiz-mode') wiz.networkMode = b.dataset.v!; else wiz.thermalMode = b.dataset.v!;
  renderWizard();
})));
$('wiz-back').addEventListener('click', () => { wizPage = Math.max(0, wizPage - 1); renderWizard(); });
$('wiz-skip').addEventListener('click', async () => { settings = await bridge.completeFirstRun({}); $('wizard').classList.add('hidden'); syncSettings(); });
$('wiz-next').addEventListener('click', async () => {
  if (wizPage === 0 && wiz.provider !== 'ollama') {
    const key = $<HTMLInputElement>('wiz-key-input').value.trim();
    if (key) { settings = await bridge.setApiKey(wiz.provider, key); $<HTMLInputElement>('wiz-key-input').value = ''; }
    else if (!settings?.hasKey[wiz.provider as 'gemini' | 'openai']) { toast('Paste your API key, or choose Local Ollama.'); return; }
  }
  if (wizPage < 2) { wizPage++; renderWizard(); return; }
  const patch: Record<string, unknown> = { provider: wiz.provider, networkMode: wiz.provider !== 'ollama' && wiz.networkMode === 'offline' ? 'hybrid' : wiz.networkMode, thermalMode: wiz.thermalMode };
  const name = $<HTMLInputElement>('wiz-name').value.trim(), city = $<HTMLInputElement>('wiz-city').value.trim();
  if (name) patch.userName = name;
  if (city) patch.location = city;
  settings = await bridge.completeFirstRun(patch);
  $('wizard').classList.add('hidden');
  syncSettings();
  toast('All set — press Alt+Space any time. Try “create an image of a sunset over Dhaka”.');
});

document.querySelectorAll<HTMLButtonElement>('#seg-provider button').forEach((b) => b.addEventListener('click', () => applySettings({ provider: b.dataset.v })));
(['ollama', 'gemini', 'openai', 'anthropic'] as const).forEach((p) => $<HTMLSelectElement>(`m-${p}`).addEventListener('change', (e) => applySettings({ models: { ...settings!.models, [p]: (e.target as HTMLSelectElement).value } })));
document.querySelectorAll<HTMLButtonElement>('.save-key').forEach((b) => b.addEventListener('click', async (e) => {
  e.preventDefault();
  const p = b.dataset.key as 'gemini' | 'openai' | 'anthropic';
  const inp = $<HTMLInputElement>(`key-${p}`);
  if (!inp.value.trim()) return;
  settings = await bridge.setApiKey(p, inp.value.trim()); inp.value = ''; syncSettings(); toast(`${p} key saved${settings.keysEncrypted ? ' (encrypted for your Windows account)' : ' to .env'} — press Test to check it`);
}));
document.querySelectorAll<HTMLButtonElement>('.test-key').forEach((b) => b.addEventListener('click', async (e) => {
  e.preventDefault();
  const p = b.dataset.key as 'gemini' | 'openai' | 'anthropic';
  if (!settings?.hasKey[p]) { toast(`No ${p} key saved yet.`); return; }
  $(`key-${p}-check`).textContent = 'Checking with the provider…';
  settings = await bridge.checkApiKey(p); syncSettings();
}));
document.querySelectorAll<HTMLButtonElement>('.del-key').forEach((b) => b.addEventListener('click', async (e) => {
  e.preventDefault();
  const p = b.dataset.key as 'gemini' | 'openai' | 'anthropic';
  if (!settings?.hasKey[p]) return;
  if (!confirm(`Delete the saved ${p} key from this PC?`)) return;
  settings = await bridge.deleteApiKey(p); syncSettings(); toast(`${p} key deleted`);
}));
$<HTMLInputElement>('set-llamacpp-url').addEventListener('change', async (e) => { await applySettings({ llamacppUrl: (e.target as HTMLInputElement).value.trim() || 'http://127.0.0.1:8080' }); settings = await bridge.refreshModels(); syncSettings(); });
$('btn-refresh-models').addEventListener('click', async (e) => { e.preventDefault(); settings = await bridge.refreshModels(); syncSettings(); toast('Models re-detected'); });
$<HTMLSelectElement>('set-stt').addEventListener('change', (e) => applySettings({ sttProvider: (e.target as HTMLSelectElement).value }));
$<HTMLSelectElement>('set-tts').addEventListener('change', (e) => applySettings({ ttsProvider: (e.target as HTMLSelectElement).value }));
$<HTMLSelectElement>('set-voice').addEventListener('change', (e) => {
  const v = (e.target as HTMLSelectElement).value, eng = settings ? voiceEngine(settings) : 'system';
  applySettings(eng === 'system' ? { ttsVoice: v } : { voice: { [VOICE_KEY[eng]]: v } });
});
$<HTMLInputElement>('set-elevenvoice').addEventListener('change', (e) => applySettings({ voice: { elevenVoiceId: (e.target as HTMLInputElement).value.trim() } }));
function showProsody() {
  const p = Number($<HTMLInputElement>('set-pitch').value), r = Number($<HTMLInputElement>('set-rate').value);
  $('pitch-val').textContent = `${p > 0 ? '+' : ''}${p}%`; $('rate-val').textContent = `${r > 0 ? '+' : ''}${r}%`;
}
for (const k of ['pitch', 'rate'] as const) {
  $(`set-${k}`).addEventListener('input', showProsody);
  $(`set-${k}`).addEventListener('change', (e) => applySettings({ voice: { [k]: Number((e.target as HTMLInputElement).value) } }));
}
async function previewVoice(lang: 'en' | 'bn') {
  $('tts-engine-used').textContent = 'synthesising…';
  const r = await bridge.previewVoice(lang);
  $('tts-engine-used').textContent = `spoke with: ${({ kokoro: 'Kokoro (offline neural)', edge: 'Microsoft neural (online)', openai: 'OpenAI', elevenlabs: 'ElevenLabs', system: 'Windows voice' } as Record<string, string>)[r.engine] ?? r.engine}`;
}
$('btn-tts-preview').addEventListener('click', (e) => { e.preventDefault(); previewVoice('en'); });
$('btn-tts-preview-bn').addEventListener('click', (e) => { e.preventDefault(); previewVoice('bn'); });
$('btn-tts-reset').addEventListener('click', (e) => { e.preventDefault(); applySettings({ voice: { pitch: -10, rate: -8, kokoroVoice: 'af_bella:60,af_nicole:40', edgeVoice: 'en-US-AvaNeural', openaiVoice: 'shimmer' } }); });
$('btn-key-eleven').addEventListener('click', async (e) => { e.preventDefault(); const v = $<HTMLInputElement>('key-eleven').value.trim(); if (!v) return; settings = await bridge.setApiKey('elevenlabs', v); $<HTMLInputElement>('key-eleven').value = ''; syncSettings(); toast('ElevenLabs key saved'); });
$<HTMLSelectElement>('set-lang').addEventListener('change', (e) => applySettings({ language: (e.target as HTMLSelectElement).value }));
$<HTMLInputElement>('set-name').addEventListener('change', (e) => applySettings({ userName: (e.target as HTMLInputElement).value }));
$<HTMLInputElement>('set-location').addEventListener('change', (e) => applySettings({ location: (e.target as HTMLInputElement).value }));
$<HTMLInputElement>('set-hotkey').addEventListener('change', (e) => applySettings({ hotkey: (e.target as HTMLInputElement).value }));

// ------------------------------------------------------------------ toast
let toastT: number | null = null;
function toast(msg: string) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  if (toastT) clearTimeout(toastT);
  toastT = window.setTimeout(() => t.classList.add('hidden'), 3800);
}

// ------------------------------------------------------------------ Studio panel
const studio = initStudio({ bridge, toast, esc, settings: () => settings });
$('btn-studio').addEventListener('click', () => { $('settings').classList.add('hidden'); studio.open(); });
$('btn-open-studio').addEventListener('click', (e) => { e.preventDefault(); $('settings').classList.add('hidden'); studio.open(); });

// ------------------------------------------------------------------ Memory diagnostics panel (RAM watchdog)
const KIND: Record<string, string> = { sammi: 'S.A.M.M.I.', ai: 'AI model', browser: 'Browser', system: 'Windows', dev: 'Developer tool', app: 'App' };
const LEVEL_CLS: Record<string, string> = { normal: 'border-emerald-400/40 text-emerald-300', elevated: 'border-cyan-400/40 text-cyan-300', high: 'border-amber-400/40 text-amber-300', critical: 'border-rose-400/50 text-rose-300', severe: 'border-rose-500 text-rose-200' };
const gbs = (mb: number) => (mb / 1024).toFixed(1) + ' GB';
function renderMemory(r: any) {
  $('memory').classList.remove('hidden');
  const lv = $('mem-level'); lv.textContent = r.ram.level; lv.className = 'rounded-full border px-2 py-0.5 text-[10px] uppercase tracking-widest ' + (LEVEL_CLS[r.ram.level] ?? '');
  $('mem-time').textContent = 'measured ' + new Date(r.measure?.sampledAt ?? r.ts).toLocaleTimeString();
  if (r.measure) $('mem-time').title = `Source: ${r.measure.source}
${r.measure.definition}`;
  if (r.snoozedUntil !== undefined) { snoozedUntil = r.snoozedUntil; syncSnooze(); }
  const cell = (k: string, v: string) => `<div class="rounded-lg border border-cyan-400/10 bg-black/30 px-2 py-1.5"><div class="text-[9px] uppercase tracking-widest text-slate-500">${k}</div><div class="text-white">${v}</div></div>`;
  $('mem-summary').innerHTML = cell('Used', `${r.ram.usedGB} / ${r.ram.totalGB} GB`) + cell('Free', `${r.ram.availGB} GB`) + cell('Usage', `${r.ram.percent}%`) +
    cell(r.commit ? 'Committed' : 'Peak', r.commit ? `${r.commit.usedGB} / ${r.commit.limitGB} GB` : `${r.stats.peakPercent}%`);
  $('mem-rows').innerHTML = r.groups.slice(0, 12).map((g: any) => `<tr class="border-t border-white/5"><td class="py-1 text-white">${esc(g.label)}</td><td class="text-slate-400">${KIND[g.category] ?? g.category}</td><td class="text-right font-mono">${g.count}</td><td class="text-right font-mono">${gbs(g.wsMB)}</td><td class="text-right font-mono text-slate-400">${gbs(g.privMB)}</td></tr>`).join('');
  $('mem-models').innerHTML = r.models.length ? 'Loaded local models: ' + r.models.map((m: any) => `<b>${esc(m.name)}</b> ${gbs(m.sizeMB)}${m.vramMB ? ` (${gbs(m.vramMB)} on GPU)` : ''}`).join(', ') : 'No local language model is loaded right now.';
  $('mem-advice').innerHTML = (r.advice.length ? r.advice : ['Memory use looks normal.']).map((a: string) => `<li>${esc(a)}</li>`).join('') +
    (r.stats.samples ? `<li>Peak this session ${r.stats.peakPercent}%${r.stats.avg1hPercent != null ? `, last-hour average ${r.stats.avg1hPercent}%` : ''}.</li>` : '');
  const c = $('mem-chart') as HTMLCanvasElement, pts: { percent: number }[] = r.series ?? [];
  const w = (c.width = c.clientWidth * devicePixelRatio), h = (c.height = c.clientHeight * devicePixelRatio), g2 = c.getContext('2d')!;
  g2.clearRect(0, 0, w, h);
  g2.strokeStyle = 'rgba(244,63,94,0.35)'; g2.setLineDash([4, 4]); g2.beginPath(); const y90 = h - (90 / 100) * h; g2.moveTo(0, y90); g2.lineTo(w, y90); g2.stroke(); g2.setLineDash([]);
  if (pts.length > 1) { g2.strokeStyle = '#22d3ee'; g2.lineWidth = 1.5 * devicePixelRatio; g2.beginPath(); pts.forEach((p, i) => { const x = (i / (pts.length - 1)) * w, y = h - (p.percent / 100) * h; if (i) g2.lineTo(x, y); else g2.moveTo(x, y); }); g2.stroke(); }
  else { g2.fillStyle = '#64748b'; g2.font = `${11 * devicePixelRatio}px monospace`; g2.fillText('history builds up while S.A.M.M.I. runs (one point per minute)', 8 * devicePixelRatio, h / 2); }
}
async function openMemory() {
  $('memory').classList.remove('hidden'); $('mem-advice').innerHTML = '<li>Measuring…</li>';
  try { renderMemory(await bridge.memoryReport()); } catch (e: any) { toast('Memory report failed: ' + (e?.message ?? e)); }
}
let snoozedUntil = 0;
function syncSnooze() { $('mem-snooze').textContent = snoozedUntil > Date.now() ? `Alerts off until ${new Date(snoozedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · resume` : 'Snooze 1 h'; }
$('mem-snooze').addEventListener('click', async () => { snoozedUntil = await bridge.snoozeRam(snoozedUntil > Date.now() ? 0 : 60); syncSnooze(); });
$('ram-card').addEventListener('click', openMemory);
$('mem-refresh').addEventListener('click', openMemory);
$('mem-close').addEventListener('click', () => $('memory').classList.add('hidden'));
$('memory').addEventListener('mousedown', (e) => { if (e.target === $('memory')) $('memory').classList.add('hidden'); });
$('mem-resmon').addEventListener('click', () => bridge.submitText ? bridge.submitText('open resource monitor', 'typed') : undefined);
$('mem-optimize').addEventListener('click', async () => {
  const b = $('mem-optimize') as HTMLButtonElement; b.disabled = true; b.textContent = 'Optimizing…';
  try { const r = await bridge.optimizeMemory(); renderMemory(r); toast(r.unloaded?.length ? `Unloaded ${r.unloaded.join(', ')}` : 'Nothing of mine was loaded'); }
  catch (e: any) { toast('Optimize failed: ' + (e?.message ?? e)); }
  finally { b.disabled = false; b.textContent = 'Optimize S.A.M.M.I.'; }
});

// ------------------------------------------------------------------ events from main
bridge.onEvent((ev: HudEvent) => {
  switch (ev.type) {
    case 'state': mainState = ev.payload as CoreState; renderState(); break;
    case 'log': addLog(ev.payload as LogEntry); break;
    case 'log-update': updateLog(ev.payload as any); break;
    case 'telemetry': renderTelemetry(ev.payload as Telemetry); break;
    case 'approval': showApproval(ev.payload as ApprovalRequest); break;
    case 'approval-clear': hideApproval((ev.payload as any)?.id); break;
    case 'speak': { const p = ev.payload as any; speaker.enqueue(p.text, p.lang); break; }
    case 'speak-audio': { const p = ev.payload as any; speaker.enqueue(p.text, p.lang, { b64: p.b64, mime: p.mime, playbackRate: p.playbackRate, engine: p.engine }); break; }
    case 'stop-speaking': speaker.stop(); renderState(); break;
    case 'services': if (!$('settings').classList.contains('hidden') && !document.querySelector('[data-pane="services"]')!.classList.contains('hidden')) refreshServices(); break;
    case 'settings': {
      const first = !settings;
      settings = ev.payload as PublicSettings; syncSettings(); if (studio.isOpen()) studio.refresh();
      if (first && settings.wakeWord && !CAPTURE) mic.startWake().then(() => $('btn-mic').classList.add('live')).catch(() => {});
      break;
    }
    case 'toast': toast(String(ev.payload)); break;
    case 'memory': renderMemory(ev.payload); break;
    case 'studio': { const sp = ev.payload as any; if (sp?.progress) studio.progress(sp.progress); else studio.status(String(sp?.status ?? '')); break; }
    case 'visibility': core.setVisible(!!ev.payload); break;
    case 'listen': if (mic.pttHeld || recordingNow) pttUp(); else { pttDown().then(() => { mic.pttHeld = false; }); } break; // global hotkey: auto-stop on silence
    case 'camera-request': (camStream ? Promise.resolve() : startCamera()).then(() => setTimeout(() => { sendFrame(); if (!settings?.cameraVision) setTimeout(stopCamera, 4000); }, 700)).catch(() => toast('Camera unavailable')); break;
    case 'demo': {
      const p = ev.payload as any;
      if ('core' in p) {
        demoCore = p.core; renderState();
        const lv = p.core === 'listening' ? 0.75 : p.core === 'speaking' ? 0.6 : 0;
        core.setLevel(lv);
        if (CAPTURE && p.core === 'speaking') speaker.speaking = false;
      }
      if ('open' in p) {
        $('settings').classList.add('hidden'); $('wizard').classList.add('hidden'); studio.close();
        if (p.open === 'studio') studio.open();
        if (typeof p.open === 'string' && p.open.startsWith('settings')) { $('settings').classList.remove('hidden'); showTab(p.open.split(':')[1] ?? 'ai'); }
        if (p.open === 'wizard') { wizPage = p.page ?? 0; openWizard(); }
      }
      break;
    }
  }
});

bridge.getSettings().then((s) => { settings = s; syncSettings(); });
bridge.rendererReady();
renderState();

// ---------------------------------------------------------------- memory controls
async function showMemories() {
  const r = await bridge.memoryAction('list');
  const ul = $('mem-list'); ul.classList.remove('hidden');
  const facts = r.facts ?? [];
  $('mem-count').textContent = facts.length ? `${facts.length} remembered fact(s) · say "forget that …" to remove one` : 'nothing remembered yet';
  ul.innerHTML = facts.length
    ? facts.map((f) => `<li class="py-0.5">• ${esc(f.text)} <span class="text-slate-600">— ${esc(f.note.replace(/^preferences\//, ''))}</span></li>`).join('')
    : '<li class="text-slate-500">Nothing yet — tell her "remember that …".</li>';
}
$('btn-mem-list').addEventListener('click', (e) => { e.preventDefault(); showMemories(); });
$('btn-mem-open').addEventListener('click', async (e) => { e.preventDefault(); toast((await bridge.memoryAction('open')).message ?? ''); });
$('btn-mem-export').addEventListener('click', async (e) => { e.preventDefault(); toast((await bridge.memoryAction('export')).message ?? ''); });
$('btn-mem-forget').addEventListener('click', async (e) => {
  e.preventDefault();
  if (!confirm('Forget everything Sammy remembers about you?\n\nThe facts are moved to vault/archive/forgotten-<date>.md, so you can restore them by hand.')) return;
  toast((await bridge.memoryAction('forget-all')).message ?? ''); showMemories();
});
