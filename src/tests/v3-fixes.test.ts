// v3 fixes: open_app / CLIXML, zero-friction image pipeline, local engine calibration, persona + user profile, phone pairing.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { cleanPSError, runPS } from '../main/ps';
import { planLaunch, driveOf, resolveApp } from '../main/tools/launcher';
import { routeIntent } from '../main/router';
import { planImage } from '../main/media';
import { checkPrompt, SAFE_NEGATIVE } from '../main/media/safety';
import { calibrate, inspectFolder, detectHardware } from '../main/media/engine';
import { pollinationsUrl } from '../main/media/cloud';
import { offlineSketch, sketchPalette, ffmpegPath } from '../main/media/local';
import { PERSONA, userBlock, addressTerms, withAddress, isCloser, polish, nameBanter } from '../main/persona';
import { DEFAULT_SETTINGS } from '../main/config';
import { RemoteServer } from '../main/remote';
import { Agent } from '../main/agent';
import { ToolRegistry } from '../main/tools/registry';
import { createRegistry } from '../main/tools';
import { ApprovalGate } from '../main/approval';
import { setLoggerQuiet } from '../main/logger';

setLoggerQuiet(true);
const ROOT = path.resolve(__dirname, '..', '..');

// ------------------------------------------------------------------ 1. open_app + CLIXML
describe('Windows launcher ("Open This PC")', () => {
  test('CLIXML error streams are decoded to plain text', () => {
    const clixml = '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Could not find an app named \'This PC\'_x000D__x000A_</S><S S="Error">At line:7 char:76_x000D__x000A_</S><S S="Error">+ ... throw "Could not find"_x000D__x000A_</S><S S="Error">    + CategoryInfo          : OperationStopped_x000D__x000A_</S></Objs>';
    assert.equal(cleanPSError(clixml), "Could not find an app named 'This PC'");
    assert.equal(cleanPSError('plain error\n'), 'plain error');
    assert.equal(cleanPSError(''), '');
  });

  test('a real PowerShell failure comes back as one plain line (no #< CLIXML)', async () => {
    const r = await runPS("throw 'boom from sammi'", 20000);
    assert.notEqual(r.code, 0);
    assert.ok(!r.stderr.includes('CLIXML'), r.stderr);
    assert.match(r.stderr, /boom from sammi/);
    const ok = await runPS("Write-Progress -Activity x -Status y; 'fine'", 20000);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout.trim(), 'fine');
    assert.ok(!ok.stderr.includes('CLIXML'));
  });

  test('shell targets, drives and settings pages resolve without searching', () => {
    for (const n of ['This PC', 'this pc', 'My Computer', 'my computer', 'Computer', 'File Explorer', 'explorer', 'The This PC'.replace('The ', '')]) {
      assert.deepEqual(planLaunch(n, () => false), { kind: 'explorer', target: 'shell:MyComputerFolder', label: /explorer/i.test(n) ? 'File Explorer' : 'This PC' }, n);
    }
    assert.equal(planLaunch('Downloads').target, 'shell:Downloads');
    assert.equal(planLaunch('recycle bin').target, 'shell:RecycleBinFolder');
    for (const [n, d] of [['C:', 'C:\\'], ['e:', 'E:\\'], ['H:\\', 'H:\\'], ['E drive', 'E:\\'], ['drive H', 'H:\\'], ['local disk (C:)', 'C:\\'], ['j drive', 'J:\\']]) {
      assert.equal(driveOf(n), d, n);
      assert.deepEqual(planLaunch(n, () => false).target, d, n);
    }
    assert.equal(driveOf('google drive'), null);
    assert.equal(driveOf('c'), null, 'a bare letter is ambiguous');
    assert.deepEqual(planLaunch('bluetooth settings'), { kind: 'uri', target: 'ms-settings:bluetooth', label: 'bluetooth settings' });
    assert.equal(planLaunch('Settings').target, 'ms-settings:');
    assert.equal(planLaunch('display settings').target, 'ms-settings:display');
    assert.equal(planLaunch('youtube.com').target, 'https://youtube.com');
    assert.equal(planLaunch('chrome').kind, 'exe');
    assert.equal(planLaunch('VS Code').target, 'code');
    assert.equal(planLaunch('task manager').target, 'taskmgr.exe');
    assert.deepEqual(planLaunch('WhatsApp'), { kind: 'search', target: 'WhatsApp', label: 'WhatsApp' }, 'installed apps go through the Start-menu / App Paths / UWP resolver');
    assert.equal(planLaunch('google drive').kind, 'search');
    assert.equal(resolveApp('chrome'), 'chrome.exe');
  });

  test('"Open This PC" takes the fast path (no LLM) with the right target', () => {
    assert.deepEqual(routeIntent('Open This PC'), { tool: 'open_app', args: { name: 'This PC' }, respond: 'direct' });
    assert.deepEqual(routeIntent('open my computer'), { tool: 'open_app', args: { name: 'computer' }, respond: 'direct' });
    assert.equal(planLaunch('computer').target, 'shell:MyComputerFolder');
    assert.equal(routeIntent('Open E drive')?.args.name, 'E drive');
    assert.equal(routeIntent('open the downloads folder')?.args.name, 'downloads folder');
    assert.equal(routeIntent('show my downloads')?.tool, 'open_app');
    assert.equal(routeIntent('Sammy, open bluetooth settings')?.args.name, 'bluetooth settings');
    assert.equal(routeIntent('This PC kholo')?.args.name, 'This PC');
    assert.equal(routeIntent('open this file in notepad'), null, 'ambiguous phrases still go to the LLM');
  });

  test('open_app tier: shell folders / drives / settings are Tier 1, raw executables stay Tier 2', () => {
    const reg = createRegistry();
    assert.equal(reg.tierOf('open_app', { name: 'This PC' }), 1);
    assert.equal(reg.tierOf('open_app', { name: 'E:' }), 1);
    assert.equal(reg.tierOf('open_app', { name: 'bluetooth settings' }), 1);
    assert.equal(reg.tierOf('open_app', { name: 'C:\\temp\\setup.exe' }), 2);
  });
});

// ------------------------------------------------------------------ 2. image pipeline
describe('zero-friction image generation', () => {
  const base = { localUp: false, localInstalled: false, autoStart: true, cloudReady: false, internet: true, freeOnline: true };
  test('the plan never dead-ends and respects the network mode', () => {
    assert.deepEqual(planImage('hybrid', 'auto', base), ['free', 'sketch'], 'no key, no engine → free online engine');
    assert.deepEqual(planImage('hybrid', 'auto', { ...base, localInstalled: true }), ['local-start', 'free', 'sketch'], 'installed engine auto-starts first');
    assert.deepEqual(planImage('hybrid', 'auto', { ...base, localUp: true, cloudReady: true }), ['local', 'cloud', 'free', 'sketch']);
    assert.deepEqual(planImage('hybrid', 'auto', { ...base, cloudReady: true, localInstalled: true }), ['cloud', 'local-start', 'free', 'sketch']);
    assert.deepEqual(planImage('online', 'auto', { ...base, localUp: true }), ['free', 'local', 'sketch']);
    assert.deepEqual(planImage('offline', 'auto', { ...base, cloudReady: true }), ['sketch'], 'offline never touches the network');
    assert.deepEqual(planImage('offline', 'auto', { ...base, localInstalled: true }), ['local-start', 'sketch']);
    assert.deepEqual(planImage('hybrid', 'local', { ...base, cloudReady: true }), ['sketch'], 'forced local never goes online');
    assert.deepEqual(planImage('hybrid', 'auto', { ...base, internet: false }), ['sketch']);
    assert.deepEqual(planImage('hybrid', 'auto', { ...base, freeOnline: false }), ['sketch']);
    assert.deepEqual(planImage('hybrid', 'auto', { ...base, autoStart: false, localInstalled: true }), ['free', 'sketch']);
  });

  test('content safety: no sexual / NSFW generation', () => {
    for (const bad of ['a nude woman', 'sexy microbikini pin-up', 'naked man on a beach', 'NSFW anime girl', 'hentai', 'woman in lingerie, seductive', 'sexy teen', 'erotic art']) assert.equal(checkPrompt(bad).ok, false, bad);
    for (const ok of ['a red lighthouse on a cliff at sunset', 'a cat wearing sunglasses', 'woman in a summer dress at the beach', 'a family having a picnic', 'a tiger in the jungle, photorealistic', 'swimmer in a racing swimsuit at the olympics']) assert.equal(checkPrompt(ok).ok, true, ok);
    assert.equal(checkPrompt('sexy teen').reason, 'minor');
    assert.match(SAFE_NEGATIVE, /nsfw/);
  });

  test('free online engine URL is safe-mode, private and size-clamped', () => {
    const u = new URL(pollinationsUrl({ prompt: 'a misty lake at dawn', negative: 'blurry', width: 4000, height: 512, seed: 99 }));
    assert.equal(u.hostname, 'image.pollinations.ai');
    assert.equal(decodeURIComponent(u.pathname), '/prompt/a misty lake at dawn');
    assert.equal(u.searchParams.get('safe'), 'true');
    assert.equal(u.searchParams.get('private'), 'true');
    assert.equal(u.searchParams.get('width'), '1440');
    assert.equal(u.searchParams.get('nologo'), 'true');
  });

  test('offline sketch renders a real PNG with FFmpeg (no AI engine needed)', { skip: !ffmpegPath() }, async () => {
    assert.deepEqual(sketchPalette('sunset over the desert')[1], '0xff7a45');
    const r = await offlineSketch({ prompt: 'a misty mountain lake at sunrise', negative: '', width: 768, height: 512, aspect: '16:9', steps: 20, seed: 7 });
    assert.equal(r.ext, 'png');
    assert.equal(r.buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(r.buf.length > 10_000);
    assert.match(r.engine, /Offline sketch/);
  });

  test('generate_image never returns a raw "No local image engine" error offline', async () => {
    const reg = createRegistry();
    const tool = reg.get('generate_image')!;
    const { loadSettings, updateSettings } = await import('../main/config');
    const before = loadSettings().networkMode;
    const prevFree = loadSettings().media.freeOnline, prevAuto = loadSettings().media.autoStartLocal;
    updateSettings({ networkMode: 'offline', media: { ...loadSettings().media, autoStartLocal: false } });
    const media: any[] = [];
    try {
      const res = await tool.run({ prompt: 'a lighthouse on a cliff, test render', aspect: '1:1' }, { note: () => {}, cite: () => {}, media: (m) => media.push(m), lang: 'en' });
      if (ffmpegPath()) {
        assert.equal(res.ok, true, res.summary);
        assert.match(res.summary, /Offline sketch/);
        assert.match(res.say ?? '', /offline concept|sketched/i);
        assert.equal(media.length, 1);
        fs.rmSync(media[0].path, { force: true }); fs.rmSync(media[0].path + '.json', { force: true });
      }
      const refused = await tool.run({ prompt: 'a nude figure' }, { note: () => {}, cite: () => {}, lang: 'en' });
      assert.equal(refused.ok, false);
      assert.match(refused.say ?? '', /classy|PG-13/);
    } finally { updateSettings({ networkMode: before, media: { ...loadSettings().media, freeOnline: prevFree, autoStartLocal: prevAuto } }); }
  });
});

// ------------------------------------------------------------------ 3. local engine calibration
describe('local image engine calibration', () => {
  test('4 GB NVIDIA laptop GPU → low-VRAM profile with fp16 VAE and a compact SD1.5 checkpoint', () => {
    const c = calibrate({ gpu: 'NVIDIA GeForce RTX 3050 Ti Laptop GPU', vendor: 'nvidia', vramMB: 4096, ramGB: 15.7 });
    assert.equal(c.profile, 'lowvram');
    assert.ok(c.flags.includes('--lowvram') && c.flags.includes('--fp16-vae'));
    assert.equal(c.checkpoint, 'DreamShaper_8_pruned.safetensors');
    assert.equal(c.width, 512);
    assert.ok(c.idleUnloadMin <= 3, 'unloads VRAM quickly on small GPUs');
  });
  test('other hardware classes', () => {
    assert.equal(calibrate({ gpu: 'RTX 4090', vendor: 'nvidia', vramMB: 24576, ramGB: 64 }).model, 'sdxl');
    assert.equal(calibrate({ gpu: 'RTX 3060', vendor: 'nvidia', vramMB: 12288, ramGB: 32 }).profile, 'high');
    assert.equal(calibrate({ gpu: 'GTX 1050', vendor: 'nvidia', vramMB: 2048, ramGB: 8 }).profile, 'novram');
    const cpu = calibrate({ gpu: 'Intel Iris Xe', vendor: 'none', vramMB: 1024, ramGB: 8 });
    assert.equal(cpu.profile, 'cpu'); assert.ok(cpu.flags.includes('--cpu'));
    assert.ok(calibrate({ gpu: 'RX 6600', vendor: 'amd', vramMB: 8192, ramGB: 16 }).flags.includes('--use-split-cross-attention'));
  });
  test('the installer script and the app calibrate this PC identically', async () => {
    const script = path.join(ROOT, 'scripts', 'Setup-ImageEngine.ps1');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-CalibrateOnly', '-Json', '-InstallDir', path.join(os.tmpdir(), 'sammi-cal-test')], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    const ps = JSON.parse(out.trim().split(/\r?\n/).pop()!);
    const app = calibrate(await detectHardware());
    assert.equal(ps.profile, app.profile);
    assert.deepEqual(ps.args, app.flags);
    assert.equal(ps.checkpoint, app.checkpoint);
    assert.equal(ps.steps, app.steps);
    assert.equal(ps.width, app.width);
  });
  test('recognises ComfyUI portable, git ComfyUI and Forge installs', () => {
    const has = (set: string[]) => (p: string) => set.some((s) => path.normalize(p).toLowerCase() === path.normalize(s).toLowerCase());
    const portable = inspectFolder('H:\\AI\\ComfyUI_windows_portable', has(['H:\\AI\\ComfyUI_windows_portable\\ComfyUI\\main.py', 'H:\\AI\\ComfyUI_windows_portable\\python_embeded\\python.exe']));
    assert.equal(portable?.kind, 'comfyui'); assert.match(portable!.python, /python_embeded/);
    const git = inspectFolder('C:\\ComfyUI', has(['C:\\ComfyUI\\main.py', 'C:\\ComfyUI\\comfy', 'C:\\ComfyUI\\venv\\Scripts\\python.exe']));
    assert.equal(git?.kind, 'comfyui');
    const forge = inspectFolder('C:\\webui_forge_cu121_torch231', has(['C:\\webui_forge_cu121_torch231\\webui\\launch.py', 'C:\\webui_forge_cu121_torch231\\system\\python\\python.exe']));
    assert.equal(forge?.kind, 'forge'); assert.ok(forge!.args.includes('--api'));
    assert.equal(inspectFolder('C:\\Games', has([])), null);
  });
});

// ------------------------------------------------------------------ 4. persona + user profile
describe('Sammy persona and the user profile', () => {
  test('default profile is Ahnaf Khan Sadaf, addressed as Ahnaf / Boss / Babe', () => {
    assert.equal(DEFAULT_SETTINGS.userName, 'Ahnaf Khan Sadaf');
    assert.deepEqual(addressTerms(DEFAULT_SETTINGS.userName, DEFAULT_SETTINGS.addressAs), ['Ahnaf', 'Boss', 'Babe']);
    const b = userBlock('Ahnaf Khan Sadaf', 'Ahnaf, Boss, Babe');
    assert.match(b, /Ahnaf Khan Sadaf/);
    assert.match(b, /"Ahnaf" for everyday chat/);
    assert.match(b, /"Boss" when taking orders/);
    assert.match(b, /"Babe" only in light, playful/);
    assert.match(b, /never during errors/);
  });
  test('system prompt (Ollama / Gemini / OpenAI) carries persona, user block and safety rules', () => {
    const agent = new Agent({ registry: new ToolRegistry(), gate: new ApprovalGate(5), emit: () => {} });
    const p = agent.systemPrompt('en');
    assert.ok(p.includes(PERSONA));
    assert.match(p, /USER\n- The user is/);
    assert.match(p, /Boss/); assert.match(p, /Babe/);
    assert.match(p, /never end with an offer of more help/i);
    assert.match(p, /Never request sexual, nude or fetish imagery/);
    assert.match(PERSONA, /Tool results: report them in your own voice/);
  });
  test('stiff fallback lines from the screenshots are stripped', () => {
    assert.equal(isCloser('Is there anything else I can help you with for now?'), true);
    assert.equal(isCloser('Is there anything else you need assistance with?'), true);
    assert.equal(isCloser("Let's try this again later."), true);
    assert.equal(isCloser('How about I help you find a different type of image instead?'), false);
    assert.equal(isCloser('Is there anything else on the drive?'), false);
    assert.equal(polish('It appears there was an issue opening "This PC". Let\'s try this again later. Is there anything else you need assistance with?'), 'It appears there was an issue opening "This PC".');
  });
  test('names slip into instant replies naturally', () => {
    const terms = ['Ahnaf', 'Boss', 'Babe'];
    assert.equal(withAddress('Right here. What do you need?', terms, 'task', 1), 'Right here, Boss. What do you need?');
    assert.equal(withAddress("Mm? I'm listening.", terms, 'playful', 1), "Mm, Babe? I'm listening.");
    assert.equal(withAddress("Mm? I'm listening.", ['Ahnaf'], 'plain', 1), "Mm, Ahnaf? I'm listening.");
    assert.equal(withAddress('Yes, you?', [], 'task', 1), 'Yes, you?');
    for (let i = 0; i < 20; i++) { const r = nameBanter('Hey Sammy', 'en', terms)!; assert.ok(r && !/S\.A\.M\.M\.I\., not Sammy/.test(r)); }
  });
});

// ------------------------------------------------------------------ 5. phone pairing + remote screen
describe('PC ↔ phone pairing (QR + PIN) and remote screen', () => {
  const KEY = 'pair-key-abcdef';
  const pairedFrom: string[] = [];
  const srv = new RemoteServer({
    key: () => KEY, allowApprovals: () => true, status: () => ({ name: 'S.A.M.M.I.', telemetry: { cpu: { load: 5 } } }), ask: () => {}, approve: () => false, cancel: () => {},
    listMedia: () => [], resolveMedia: () => null, screen: async () => 'data:image/jpeg;base64,AAAA', paired: (ip) => pairedFrom.push(ip),
  });
  let base = '';
  before(async () => { base = `http://127.0.0.1:${await srv.start(0, '127.0.0.1')}`; });
  after(() => srv.stop());
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  test('PIN pairing: wrong PIN rejected, right PIN returns the key once, then it is used up', async () => {
    assert.equal((await post('/api/pair', { pin: '123456' })).status, 410, 'no PIN issued yet');
    const { pin } = srv.newPin();
    assert.match(pin, /^\d{6}$/);
    const wrong = pin === '000000' ? '000001' : '000000';
    assert.equal((await post('/api/pair', { pin: wrong })).status, 401);
    const ok = await post('/api/pair', { pin });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).key, KEY);
    assert.equal(pairedFrom.length, 1);
    assert.equal((await post('/api/pair', { pin })).status, 410, 'single use');
  });
  test('QR link opens a pairing page that never shows the access key', async () => {
    const { pin } = srv.newPin();
    const link = RemoteServer.pairLink(base, pin);
    assert.equal(link, `${base}/pair?p=${pin}`);
    const html = await (await fetch(link)).text();
    assert.ok(html.includes('intent://pair'));
    assert.ok(html.includes(pin));
    assert.ok(!html.includes(KEY));
    assert.match(RemoteServer.appLink(base, pin), /^sammi:\/\/pair\?u=http%3A%2F%2F127\.0\.0\.1%3A\d+&p=\d{6}$/);
  });
  test('screen capture and telemetry need the key', async () => {
    assert.equal((await post('/api/screen', {})).status, 401);
    const r = await post('/api/screen', {}, { Authorization: `Bearer ${KEY}` });
    assert.equal(r.status, 200);
    assert.match(((await r.json()) as any).image, /^data:image\/jpeg;base64,/);
    const st: any = await (await fetch(base + '/api/status', { headers: { Authorization: `Bearer ${KEY}` } })).json();
    assert.equal(st.telemetry.cpu.load, 5);
  });
  test('brute force is locked out', async () => {
    srv.newPin();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await post('/api/pair', { pin: String(100000 + i) })).status);
    assert.ok(codes.includes(429), codes.join(','));
  });
  test('Android app: QR deep link, PIN pairing, screen viewer, user profile, free images', () => {
    const app = fs.readFileSync(path.join(ROOT, 'mobile', 'assets', 'www', 'app.js'), 'utf8');
    const html = fs.readFileSync(path.join(ROOT, 'mobile', 'assets', 'www', 'index.html'), 'utf8');
    const manifest = fs.readFileSync(path.join(ROOT, 'mobile', 'AndroidManifest.xml'), 'utf8');
    const java = fs.readFileSync(path.join(ROOT, 'mobile', 'java', 'ai', 'sammi', 'mobile', 'MainActivity.java'), 'utf8');
    assert.ok(app.includes('const PERSONA = ' + JSON.stringify(PERSONA) + ';'));
    for (const s of ['window.__pairLink', "'/api/pair'", "'/api/screen'", 'function userBlock', 'freeImageUrl', 'safe=true', 'UNSAFE.test']) assert.ok(app.includes(s), s);
    for (const id of ['s-pin', 's-pair', 'btn-screen', 'screen-view', 's-uname', 's-addr']) assert.ok(html.includes(`id="${id}"`), id);
    assert.match(manifest, /android:scheme="sammi"/);
    assert.match(java, /onNewIntent/);
  });
});
