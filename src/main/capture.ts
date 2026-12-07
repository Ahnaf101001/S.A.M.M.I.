import type { BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as QRCode from 'qrcode';
import type { HudEvent, PublicSettings, CoreState, MediaItem } from '../shared/types';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Drive the real HUD through every state and save annotated-ready screenshots for the manuals. */
export async function runCaptureDemo(win: BrowserWindow, emit: (e: HudEvent) => void, settings: () => PublicSettings, outDir: string, opts: { media?: MediaItem } = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  win.show();
  win.setSize(1360, 840);
  win.center();
  await wait(2500); // let telemetry + animation settle
  emit({ type: 'settings', payload: settings() });

  const snap = async (name: string, selector?: string) => {
    await wait(350);
    let rect: Electron.Rectangle | undefined;
    if (selector) {
      const r = await win.webContents.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)return null;const b=e.getBoundingClientRect();return {x:Math.floor(b.x)-6,y:Math.floor(b.y)-6,width:Math.ceil(b.width)+12,height:Math.ceil(b.height)+12};})()`);
      if (r) rect = { x: Math.max(0, r.x), y: Math.max(0, r.y), width: r.width, height: r.height };
    }
    const img = await win.webContents.capturePage(rect);
    fs.writeFileSync(path.join(outDir, name + '.png'), img.toPNG());
  };

  const now = Date.now();
  const log = (p: any) => emit({ type: 'log', payload: { ts: now, ...p } });
  log({ id: 'd1', kind: 'user', text: '🎙 Hey Sammi, how is my PC doing?', lang: 'en' });
  log({ id: 'd2', kind: 'tool', tool: 'system_telemetry', status: 'ok', durationMs: 412, text: 'Read live system telemetry → CPU 14% load, RAM 9.8/15.7 GB (62%), GPU RTX 3050 Ti 3% load' });
  log({ id: 'd3', kind: 'assistant', text: 'Your PC is healthy: CPU at 14%, RAM 62% used, GPU idle at 52°C. Chrome is the biggest memory user.', lang: 'en', durationMs: 980 });
  log({ id: 'd4', kind: 'user', text: 'ajke Dhaka te weather kemon?', lang: 'bn' });
  log({ id: 'd5', kind: 'tool', tool: 'weather', status: 'ok', durationMs: 640, text: 'Weather for Dhaka → now 24°C, partly cloudy, humidity 61%' });
  log({ id: 'd6', kind: 'citation', text: 'Sources', citations: [{ title: 'Open-Meteo forecast', url: 'https://open-meteo.com/' }] });
  log({ id: 'd7', kind: 'assistant', text: 'আজ ঢাকায় আংশিক মেঘলা, তাপমাত্রা ২৪°C, বৃষ্টির সম্ভাবনা কম।', lang: 'bn', durationMs: 1210 });
  log({ id: 'd8', kind: 'user', text: 'Search the web for the latest Ollama release', lang: 'en' });
  log({ id: 'd9', kind: 'tool', tool: 'web_search', status: 'ok', durationMs: 830, text: 'Web search "latest Ollama release" → 6 results' });
  log({ id: 'd10', kind: 'citation', text: 'Sources', citations: [{ title: 'Releases · ollama/ollama · GitHub', url: 'https://github.com/ollama/ollama/releases' }, { title: 'Ollama Blog', url: 'https://ollama.com/blog' }] });
  log({ id: 'd11', kind: 'assistant', text: 'The newest Ollama release adds faster model loading and new vision models [1][2].', lang: 'en', durationMs: 1640 });
  emit({ type: 'state', payload: 'idle' });
  await wait(800);
  await snap('hud-overview');
  await snap('telemetry-panel', '#telemetry');
  await snap('activity-log', '#log-panel');
  await snap('control-bar', '#controls');

  const states: CoreState[] = ['idle', 'listening', 'thinking', 'tool', 'speaking', 'approval'];
  for (const s of states) {
    emit({ type: 'demo', payload: { core: s } });
    emit({ type: 'state', payload: s });
    await wait(1100);
    await snap(`core-${s}`, '#core-wrap');
  }
  emit({ type: 'demo', payload: { core: null } });

  emit({ type: 'state', payload: 'approval' });
  log({ id: 'd12', kind: 'user', text: 'Clean my temp files', lang: 'en' });
  log({ id: 'apr_demo', kind: 'approval', tool: 'clean_temp_files', status: 'pending', text: 'PERMANENTLY DELETE 1,284 temp files (612.4 MB) older than 24h from: c:\\users\\you\\appdata\\local\\temp' });
  emit({ type: 'approval', payload: { id: 'apr_demo', tool: 'clean_temp_files', args: { action: 'clean', minAgeHours: 24 }, summary: 'PERMANENTLY DELETE 1,284 temp files (612.4 MB) older than 24h from: c:\\users\\you\\appdata\\local\\temp', expiresAt: Date.now() + 90000 } });
  await wait(1200);
  await snap('approval-gate');
  emit({ type: 'approval-clear', payload: { id: 'apr_demo' } });
  emit({ type: 'state', payload: 'idle' });

  emit({ type: 'demo', payload: { open: 'settings' } });
  await wait(900);
  await snap('settings-modal');
  await snap('settings-panel', '#settings-card');
  for (const tab of ['perf', 'media', 'voice', 'remote']) {
    emit({ type: 'demo', payload: { open: `settings:${tab}` } });
    await wait(700);
    if (tab === 'remote') {
      // never publish the real access key or LAN addresses in the manuals
      await win.webContents.executeJavaScript(`(()=>{const k=document.getElementById('remote-key');if(k)k.textContent='Xy7k2Qp9LmA4';const a=document.getElementById('remote-addrs');if(a)a.innerHTML='<div>http://192.168.1.20:47825</div>';})()`);
      const qr = await QRCode.toDataURL('http://192.168.1.20:47825/pair?p=482913', { margin: 1, width: 220, color: { dark: '#031018', light: '#e0f7ff' } });
      await win.webContents.executeJavaScript(`(()=>{const c=document.getElementById('pair-card');if(c)c.classList.remove('hidden');const q=document.getElementById('remote-qr');if(q)q.src=${JSON.stringify(qr)};const p=document.getElementById('remote-pin');if(p)p.textContent='482 913';const e=document.getElementById('pin-expiry');if(e)e.textContent='· valid until 10:30';})()`);
      await wait(200);
    }
    await snap(`settings-${tab}`, '#settings-card');
  }
  emit({ type: 'demo', payload: { open: null } });
  await wait(300);

  // Media Studio card (uses a real file from the media folder when one exists)
  if (opts.media) {
    log({ id: 'm1', kind: 'user', text: `Make a ${opts.media.kind} of ${opts.media.prompt}`, lang: 'en' });
    log({ id: 'm2', kind: 'tool', tool: 'generate_video', status: 'ok', durationMs: 4630, text: `Video created → ${opts.media.file} (${opts.media.engine})` });
    log({ id: 'm3', kind: 'system', tool: `Media Studio · ${opts.media.kind}`, text: opts.media.prompt, media: opts.media });
    await wait(2200);
    await snap('media-card', '.log-item.media');
    await snap('hud-media');
  }

  for (const page of [0, 1, 2]) {
    emit({ type: 'demo', payload: { open: 'wizard', page } });
    await wait(800);
    await snap(`wizard-${page + 1}`, '#wizard-card');
  }
  emit({ type: 'demo', payload: { open: null } });
  await wait(300);
}
