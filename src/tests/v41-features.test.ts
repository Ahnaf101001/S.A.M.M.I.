// v4.1: Forge install option, Studio controls (sampler / steps / CFG / negative / history), inpaint + outpaint,
// manual VRAM profiles, encrypted + revocable phone link, global emergency stop.
import { TMP_DATA } from './_env-v41';
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import * as https from 'https';
import * as tls from 'tls';
import { execFileSync, spawnSync } from 'child_process';
import { applyProfile, profileFlags, cleanTune, a1111Sampler } from '../main/media/profile';
import { planLocal, imageDims } from '../main/media/quality';
import { comfyMaskedGraph, a1111TuneFields, a1111Img2Img, a1111Image, padForOutpaint, cleanPad, editGenSize, ffmpegPath } from '../main/media/local';
import { preferKind, engineEnv, forgeFlags, inspectFolder, findEngines, detectHardware, calibrate, EngineInstall } from '../main/media/engine';
import { editImage, isOwnGeneration, MediaRefusal } from '../main/media';
import { saveMedia } from '../main/media/common';
import { updateSettings, loadSettings } from '../main/config';
import { paths } from '../main/paths';
import { RemoteServer, deviceFor, hashToken, deviceName, RemoteDevice } from '../main/remote';
import { ensureTls, shortFingerprint, compactFingerprint } from '../main/tls';
import { runProcess, haltProcesses, processesBlocked } from '../main/ps';

const ROOT = path.resolve(__dirname, '..', '..');
after(() => { try { fs.rmSync(TMP_DATA, { recursive: true, force: true }); } catch { /* in use */ } });

// ------------------------------------------------------------------ 4. manual profiles
describe('manual generation profiles', () => {
  const cal = { profile: 'lowvram', width: 512, steps: 20 };
  test('auto follows the calibration; low-VRAM caps size, drops the hires pass, ≤ 20 steps', () => {
    assert.deepEqual(applyProfile('auto', cal, 25), { lowMemory: true, baseOverride: 512, noHires: false, steps: 20, label: 'Auto' });
    const lo = applyProfile('lowvram', { profile: 'normal', width: 1024, steps: 30 }, 25);
    assert.equal(lo.lowMemory, true); assert.equal(lo.noHires, true); assert.equal(lo.baseOverride, 832); assert.equal(lo.steps, 20);
    assert.equal(applyProfile('lowvram', { profile: 'normal', width: 1024, steps: 6 }, 25).steps, 6, 'turbo checkpoints keep their few steps');
  });
  test('balanced keeps the calibrated size with low-memory hires; quality lifts limits and steps', () => {
    const b = applyProfile('balanced', { profile: 'high', width: 768, steps: 24 }, 25);
    assert.equal(b.lowMemory, true); assert.equal(b.baseOverride, 768); assert.equal(b.noHires, false);
    const q = applyProfile('quality', cal, 25);
    assert.equal(q.lowMemory, false); assert.equal(q.baseOverride, undefined); assert.equal(q.steps, 28);
    assert.equal(applyProfile('quality', { profile: 'high', width: 1024, steps: 30 }, 25).steps, 40, 'capped at 40');
  });
  test('the hires pass is skipped when the profile says so', () => {
    const t = { width: 1024, height: 1024 };
    assert.ok(planLocal(t, 512, { upscaler: true, lowMemory: true }).hires > 1);
    const p = planLocal(t, 512, { upscaler: true, lowMemory: true, noHires: true });
    assert.equal(p.hires, 1); assert.equal(p.upscale, 'model');
  });
  test('low-VRAM adds the engine flag once and never stacks memory modes', () => {
    assert.deepEqual(profileFlags('lowvram', 'comfyui', ['--fp16-vae']), ['--lowvram']);
    assert.deepEqual(profileFlags('lowvram', 'comfyui', ['--lowvram']), []);
    assert.deepEqual(profileFlags('lowvram', 'comfyui', ['--novram']), []);
    assert.deepEqual(profileFlags('lowvram', 'forge', ['--api']), ['--always-offload-from-vram']);
    assert.deepEqual(profileFlags('quality', 'comfyui', []), []);
  });
});

// ------------------------------------------------------------------ 2. sampler / steps / CFG
describe('Studio sampler controls', () => {
  test('user values are clamped; unknown samplers are dropped', () => {
    assert.deepEqual(cleanTune({ sampler: 'dpmpp_2m', scheduler: 'karras', cfg: 7.3, steps: 300 }), { sampler: 'dpmpp_2m', scheduler: 'karras', cfg: 7.5, steps: 80 });
    assert.deepEqual(cleanTune({ sampler: 'rm -rf', cfg: 0, steps: 0 }), { cfg: 1, steps: 1 });
  });
  test('ComfyUI names map to Forge / Automatic1111 names', () => {
    assert.equal(a1111Sampler('euler_ancestral'), 'Euler a');
    assert.deepEqual(a1111TuneFields({ sampler: 'dpmpp_2m', scheduler: 'karras', cfg: 5 }), { cfg_scale: 5, sampler_name: 'DPM++ 2M', scheduler: 'Karras' });
    assert.deepEqual(a1111TuneFields(undefined), { cfg_scale: 7, sampler_name: 'Euler a' });
  });
});

// ------------------------------------------------------------------ 3. inpaint / outpaint graphs
describe('inpaint / outpaint (ComfyUI core nodes)', () => {
  const r = { prompt: 'a red scarf', negative: 'blurry', aspect: '1:1', width: 1024, height: 1024, steps: 20, seed: 7, target: { width: 1024, height: 1024 } };
  const gen = { width: 768, height: 768 };
  const classes = (g: Record<string, any>) => Object.values(g).map((n: any) => n.class_type);
  test('full-strength inpaint uses VAEEncodeForInpaint and composites over the original', () => {
    const g = comfyMaskedGraph('DreamShaper_8.safetensors', 'inpaint', { src: 'a.png', mask: 'm.png' }, r, 1, gen, { tune: { sampler: 'dpmpp_2m', cfg: 6 }, upscaler: 'RealESRGAN_x4plus.pth', target: r.target });
    assert.ok(classes(g).includes('VAEEncodeForInpaint'));
    assert.equal(g['22'].inputs.channel, 'red');
    assert.deepEqual(g['24'].inputs.mask, ['27', 0], 'unmasked pixels come back from the original');
    assert.equal(g['26'].class_type, 'ImageBlur', 'the blend mask is feathered');
    assert.equal(g['3'].inputs.denoise, 1); assert.equal(g['3'].inputs.sampler_name, 'dpmpp_2m'); assert.equal(g['3'].inputs.cfg, 6);
    assert.ok(classes(g).includes('ImageUpscaleWithModel'), 'upscaled to the delivered size');
  });
  test('partial-strength inpaint keeps structure with SetLatentNoiseMask', () => {
    const g = comfyMaskedGraph('DreamShaper_8.safetensors', 'inpaint', { src: 'a.png', mask: 'm.png' }, r, 0.5, gen, {});
    assert.ok(classes(g).includes('SetLatentNoiseMask')); assert.ok(!classes(g).includes('VAEEncodeForInpaint'));
    assert.equal(g['3'].inputs.denoise, 0.5);
  });
  test('outpaint pads with ImagePadForOutpaint and needs no mask picture', () => {
    const g = comfyMaskedGraph('DreamShaper_8.safetensors', 'outpaint', { src: 'a.png' }, r, 1, gen, { pad: { left: 0, top: 64, right: 256, bottom: 0 } });
    assert.deepEqual([g['30'].inputs.left, g['30'].inputs.top, g['30'].inputs.right, g['30'].inputs.bottom], [0, 64, 256, 0]);
    assert.deepEqual(g['31'].inputs.mask, ['30', 1]);
    assert.ok(!classes(g).includes('LoadImageMask'));
    assert.throws(() => comfyMaskedGraph('x.safetensors', 'inpaint', { src: 'a.png' }, r, 1, gen, {}), /mask/);
  });
  test('margins are clamped to multiples of 8 (0–1024); edit size stays within ~1.5× native', () => {
    assert.deepEqual(cleanPad({ left: 13, top: -5, right: 5000, bottom: '64' as any }), { left: 16, top: 0, right: 1024, bottom: 64 });
    const g = editGenSize({ width: 3840, height: 2160 }, 512);
    assert.ok(g.width * g.height <= (512 * 1.5) ** 2 * 1.1 && g.width % 64 === 0 && g.height % 64 === 0);
  });
  test('outpaint canvas + mask for WebUIs are made with FFmpeg at the padded size', { skip: !ffmpegPath() && 'FFmpeg missing' }, async () => {
    const src = path.join(TMP_DATA, 'src.png');
    execFileSync(ffmpegPath()!, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x336699:s=320x200', '-frames:v', '1', src]);
    const p = await padForOutpaint({ buf: fs.readFileSync(src), ext: 'png' }, { left: 64, top: 0, right: 128, bottom: 40 }, 16);
    assert.deepEqual(imageDims(p.image), { width: 512, height: 240 });
    assert.deepEqual(imageDims(p.mask), { width: 512, height: 240 });
    // read single mask pixels back: new border white, old centre black
    const px = (x: number, y: number) => spawnSync(ffmpegPath()!, ['-loglevel', 'error', '-i', 'pipe:0', '-vf', `crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { input: p.mask }).stdout[0];
    assert.ok(px(10, 100) > 200, 'left border repainted');
    assert.ok(px(200, 100) < 50, 'original centre kept');
    assert.ok(px(500, 100) > 200, 'right border repainted');
    assert.ok(px(200, 230) > 200, 'bottom border repainted');
  });
});

// ------------------------------------------------------------------ WebUI (Forge / A1111) requests
describe('Forge / Automatic1111 requests', () => {
  let srv: http.Server; let url = ''; const seen: any[] = [];
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  test('start a fake WebUI', async () => {
    srv = http.createServer((req, res) => {
      let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/sdapi/v1/options') return res.end(JSON.stringify({ sd_model_checkpoint: 'DreamShaper_8_pruned.safetensors' }));
        seen.push({ url: req.url, body: JSON.parse(b || '{}') });
        if (req.url === '/sdapi/v1/extra-single-image') return res.end(JSON.stringify({ image: png.toString('base64') }));
        res.end(JSON.stringify({ images: [png.toString('base64')], info: '{}' }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(srv.address() as any).port}`;
  });
  test('txt2img sends the chosen sampler, scheduler and CFG (no more hard-coded Euler a / 7)', async () => {
    await a1111Image(url, { prompt: 'p', negative: 'n', aspect: '1:1', width: 512, height: 512, steps: 18, seed: 3 }, { tune: { sampler: 'dpmpp_2m', scheduler: 'karras', cfg: 4.5 }, label: 'Forge' });
    const b = seen.find((s) => s.url === '/sdapi/v1/txt2img')!.body;
    assert.equal(b.sampler_name, 'DPM++ 2M'); assert.equal(b.scheduler, 'Karras'); assert.equal(b.cfg_scale, 4.5); assert.equal(b.steps, 18);
  });
  test('inpaint posts the mask with original-pixel fill; plain img2img has no mask', async () => {
    seen.length = 0;
    const r = { prompt: 'p', negative: 'n', aspect: '1:1', width: 1024, height: 1024, steps: 20, seed: 1, target: { width: 1024, height: 1024 } };
    const out = await a1111Img2Img(url, { buf: png, ext: 'png' }, r, 0.8, { mask: png, label: 'Forge' });
    const b = seen.find((s) => s.url === '/sdapi/v1/img2img')!.body;
    assert.equal(b.mask, png.toString('base64')); assert.equal(b.inpainting_fill, 1); assert.equal(b.denoising_strength, 0.8);
    assert.match(out.engine, /^Forge inpaint/);
    seen.length = 0;
    await a1111Img2Img(url, { buf: png, ext: 'png' }, r, 0.4, {});
    assert.equal(seen.find((s) => s.url === '/sdapi/v1/img2img')!.body.mask, undefined);
  });
  test('stop the fake WebUI', () => { srv.close(); });
});

// ------------------------------------------------------------------ safety for edits
describe('edits keep the same safety rules', () => {
  test('mature mode never applies to an uploaded / outside picture (it may show a real person)', async () => {
    updateSettings({ media: { ...loadSettings().media, mature: true, matureConfirmedAt: new Date().toISOString() } });
    const env = { mode: 'offline' as const, internet: false, note: () => {} };
    const png = Buffer.from('89504e470d0a1a0a0000000d494844520000004000000040080200000000', 'hex');
    await assert.rejects(editImage({ mode: 'inpaint', prompt: 'woman in black lingerie, boudoir', data: png, mask: png }, env), (e: any) => e instanceof MediaRefusal);
    await assert.rejects(editImage({ mode: 'img2img', prompt: 'nude', data: png }, env), (e: any) => e instanceof MediaRefusal && e.reason === 'explicit');
    updateSettings({ media: { ...loadSettings().media, mature: false } });
  });
  test('only pictures S.A.M.M.I. generated count as its own', () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d494844520000004000000040080200000000', 'hex');
    const item = saveMedia('image', { buf: png, ext: 'png', engine: 'ComfyUI · DreamShaper_8', width: 64, height: 64 }, 'a lighthouse', { mode: 'txt2img', sampler: 'dpmpp_2m', steps: 20, cfg: 6, seed: 42 });
    assert.ok(item.path.startsWith(paths.media));
    assert.equal(isOwnGeneration(item.file), true);
    const meta = JSON.parse(fs.readFileSync(item.path + '.json', 'utf8'));
    assert.deepEqual(meta.params, { mode: 'txt2img', sampler: 'dpmpp_2m', steps: 20, cfg: 6, seed: 42 }, 'history keeps the settings');
    fs.writeFileSync(path.join(paths.media, 'outside.png'), png);
    assert.equal(isOwnGeneration('outside.png'), false, 'no sidecar → not ours');
    assert.equal(isOwnGeneration('../../etc/passwd'), false);
  });
});

// ------------------------------------------------------------------ 1. Forge
describe('Forge engine option', () => {
  test('Forge launch flags match Setup-ImageEngine.ps1 -Engine forge', async () => {
    const script = path.join(ROOT, 'scripts', 'Setup-ImageEngine.ps1');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-CalibrateOnly', '-Json', '-Engine', 'forge', '-InstallDir', path.join(os.tmpdir(), 'sammi-cal-forge')], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    const ps = JSON.parse(out.trim().split(/\r?\n/).pop()!);
    const app = calibrate(await detectHardware());
    assert.equal(ps.kind, 'forge');
    assert.deepEqual(ps.args, forgeFlags(app.profile));
    assert.match(ps.main, /webui\\launch\.py$/); assert.match(ps.cwd, /webui$/); assert.match(ps.root, /\\Forge\\webui_forge_/);
    assert.equal(ps.checkpoint, app.checkpoint);
  });
  test('the Forge setup stops before downloading without the explicit "unverified" acceptance', () => {
    const script = fs.readFileSync(path.join(ROOT, 'scripts', 'Setup-ImageEngine.ps1'), 'utf8');
    const stop = script.indexOf('-not $AcceptUnverifiedForge'), fetch = script.indexOf('Fetch $url $archive');
    assert.ok(stop > 0 && fetch > stop, 'refusal comes before any download');
    assert.match(script, /size mismatch/); assert.match(script, /Test-Sha \$archive \$Matches\[1\] 'ComfyUI package'/);
    const nsh = fs.readFileSync(path.join(ROOT, 'build', 'installer.nsh'), 'utf8');
    assert.match(nsh, /-Engine forge -AcceptUnverifiedForge/); assert.match(nsh, /no published checksum/);
  });
  test('a Forge manifest runs from webui with its bundled git + Python on PATH', () => {
    const dir = path.join(TMP_DATA, 'Engines', 'Forge');
    const root = path.join(dir, 'webui_forge_cu121_torch231');
    for (const f of ['system/python/python.exe', 'webui/launch.py', 'system/git/bin/git.exe']) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), ''); }
    fs.writeFileSync(path.join(dir, 'sammi-engine.json'), JSON.stringify({ kind: 'forge', root, python: path.join(root, 'system', 'python', 'python.exe'), main: path.join(root, 'webui', 'launch.py'), args: forgeFlags('lowvram'), url: 'http://127.0.0.1:7860' }));
    const e = findEngines([dir]).find((x) => x.kind === 'forge')!;
    assert.ok(e, 'found'); assert.equal(e.cwd, path.join(root, 'webui')); assert.equal(e.url, 'http://127.0.0.1:7860');
    const env = engineEnv(e, { PATH: 'C:\\Windows' });
    assert.ok(String(env.PATH).startsWith(path.join(root, 'system', 'git', 'bin')));
    assert.equal(env.COMMANDLINE_ARGS, forgeFlags('lowvram').join(' '));
    // v4.6: the user's own %APPDATA%\Python site-packages must not shadow the engine's bundled torch
    assert.equal(env.PYTHONNOUSERSITE, '1');
  });
  test('the user can put ComfyUI or Forge first', () => {
    const c = { kind: 'comfyui' } as EngineInstall, f = { kind: 'forge' } as EngineInstall;
    assert.deepEqual(preferKind([c, f], 'a1111').map((x) => x.kind), ['forge', 'comfyui']);
    assert.deepEqual(preferKind([f, c], 'comfyui').map((x) => x.kind), ['comfyui', 'forge']);
    assert.deepEqual(preferKind([c, f], 'auto').map((x) => x.kind), ['comfyui', 'forge']);
    assert.equal(inspectFolder('X:\\none', () => false), null);
  });
});

// ------------------------------------------------------------------ 5. encrypted, revocable phone link
describe('encrypted companion API with per-phone keys', () => {
  const certDir = path.join(TMP_DATA, 'tls');
  let material: Awaited<ReturnType<typeof ensureTls>>;
  const devices: RemoteDevice[] = [];
  const master = 'master-key-123';
  const srv = new RemoteServer({
    key: () => master, allowApprovals: () => true, status: () => ({ name: 'S.A.M.M.I.' }), ask: () => {}, approve: () => false, cancel: () => {},
    listMedia: () => [], resolveMedia: () => null, devices: () => devices, addDevice: (d) => devices.push(d), allowPlain: () => false,
  });
  const plain = (p: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => new Promise<{ status: number; json: any; text: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, method, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => { let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => { let j = null; try { j = JSON.parse(t); } catch { /* html */ } resolve({ status: res.statusCode!, json: j, text: t }); }); });
    req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
  });
  // pinned client: accept only the certificate whose SHA-256 matches (what the Android app does)
  const pinned = (p: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, fp = material.fingerprint) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = https.request({ host: '127.0.0.1', port: srv.tlsPort, path: p, method, headers: { 'Content-Type': 'application/json', ...headers }, rejectUnauthorized: false, agent: false,
      checkServerIdentity: (_h: string, cert: tls.PeerCertificate) => compactFingerprint(cert.fingerprint256) === fp ? undefined : new Error('fingerprint mismatch') }, (res) => {
      const sock = res.socket as tls.TLSSocket;
      const got = compactFingerprint(sock.getPeerCertificate().fingerprint256);
      if (got !== fp) { res.destroy(); return reject(new Error('fingerprint mismatch')); }
      let t = ''; res.on('data', (d) => (t += d)); res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(t || 'null') }));
    });
    req.on('error', reject); if (body) req.write(JSON.stringify(body)); req.end();
  });

  test('a certificate is created with Windows tools, then reused', async () => {
    material = await ensureTls(certDir);
    assert.match(material.fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(shortFingerprint(material.fingerprint).length, 19);
    const again = await ensureTls(certDir);
    assert.equal(again.fingerprint, material.fingerprint, 'same certificate on the next start');
    assert.ok(fs.existsSync(path.join(certDir, 'remote-tls.pfx')));
    const store = execFileSync('powershell.exe', ['-NoProfile', '-Command', "@(Get-ChildItem Cert:\\CurrentUser\\My | Where-Object FriendlyName -eq 'S.A.M.M.I. companion (temporary)').Count"], { encoding: 'utf8' }).trim();
    assert.equal(store, '0', 'nothing left behind in the Windows certificate store');
  });
  test('servers start: plain port + HTTPS on another port', async () => {
    await srv.start(0, '127.0.0.1', material);
    assert.ok(srv.encrypted); assert.ok(srv.tlsPort > 0 && srv.tlsPort !== srv.port);
  });
  test('plain HTTP only offers the ping and the pairing page; everything else needs HTTPS', async () => {
    const ping = await plain('/api/ping');
    assert.equal(ping.json.tls.port, srv.tlsPort); assert.equal(ping.json.tls.fp, material.fingerprint);
    assert.equal((await plain('/api/status', 'GET', undefined, { Authorization: 'Bearer ' + master })).status, 426);
    assert.equal((await plain('/api/pair', 'POST', { pin: '000000' })).status, 426, 'the PIN never travels unencrypted');
    srv.newPin();
    const page = await plain(`/pair?p=${srv.pin!.pin}`);
    assert.match(page.text, new RegExp(`u=https%3A%2F%2F127\\.0\\.0\\.1%3A${srv.tlsPort}`));
    assert.match(page.text, new RegExp(`fp=${material.fingerprint}`));
  });
  test('a pinned client refuses a different certificate', async () => {
    await assert.rejects(pinned('/api/ping', 'GET', undefined, {}, 'f'.repeat(64)), /fingerprint mismatch/);
  });
  let token = '';
  test('PIN pairing over HTTPS gives this phone its own key (only its hash is stored)', async () => {
    const pin = srv.pin!.pin;
    const r = await pinned('/api/pair', 'POST', { pin, name: 'Pixel 8' });
    assert.equal(r.status, 200); assert.equal(r.json.secure, true);
    token = r.json.key;
    assert.notEqual(token, master);
    assert.equal(devices.length, 1); assert.equal(devices[0].name, 'Pixel 8');
    assert.equal(devices[0].tokenHash, hashToken(token)); assert.ok(!JSON.stringify(devices).includes(token));
    assert.equal((await pinned('/api/status', 'GET', undefined, { Authorization: 'Bearer ' + token })).status, 200);
    assert.ok(srv.lastSeen(devices[0].id) > 0);
    assert.equal((await pinned('/api/pair', 'POST', { pin })).status, 410, 'PIN is single-use');
  });
  test('revoking the phone ends its key immediately; the PC access key still works', async () => {
    devices.length = 0; // what Settings → Phone App → Revoke does
    assert.equal((await pinned('/api/status', 'GET', undefined, { Authorization: 'Bearer ' + token })).status, 401);
    assert.equal((await pinned('/api/status', 'GET', undefined, { Authorization: 'Bearer ' + master })).status, 200);
  });
  test('device helpers', () => {
    const d = { id: 'dev_1', name: 'x', tokenHash: hashToken('abc'), createdAt: '', ip: '' };
    assert.equal(deviceFor('abc', [d]), d); assert.equal(deviceFor('abd', [d]), null); assert.equal(deviceFor('', [d]), null);
    assert.equal(deviceName('', 'Dalvik/2.1.0 (Linux; U; Android 14; Pixel 7 Build/UQ1A)', 1), 'Pixel 7');
    assert.equal(deviceName('<b>Mine</b>', '', 1), 'bMineb', 'markup characters are stripped');
    assert.equal(deviceName('', 'curl/8', 3), 'Phone 3');
  });
  test('stop', () => { srv.stop(); assert.equal(srv.encrypted, false); });
});

// ------------------------------------------------------------------ 6. emergency stop
describe('emergency stop', () => {
  test('kills running automation commands and blocks new ones for a moment', async () => {
    const t0 = Date.now();
    const running = runProcess('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Seconds 30'], 60_000);
    await new Promise((r) => setTimeout(r, 1500));
    const killed = haltProcesses(1500);
    assert.ok(killed >= 1);
    const r = await running;
    assert.notEqual(r.code, 0);
    assert.ok(Date.now() - t0 < 15_000, 'the 30 s command was cut short');
    assert.ok(processesBlocked());
    const blocked = await runProcess('cmd.exe', ['/c', 'echo hi'], 5000);
    assert.equal(blocked.code, -1); assert.match(blocked.stderr, /emergency stop/);
    await new Promise((r) => setTimeout(r, 1600));
    assert.equal(processesBlocked(), false);
    assert.equal((await runProcess('cmd.exe', ['/c', 'echo hi'], 5000)).code, 0, 'normal again afterwards');
  });
  test('the hotkey, tray item and HUD action are wired in the main process', () => {
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'main.ts'), 'utf8');
    assert.match(main, /ESTOP_KEYS = \['Control\+Alt\+Shift\+X', 'Control\+Alt\+F12'\]/);
    assert.match(main, /emergencyStop\('tray'\)/); assert.match(main, /ipcMain\.handle\('emergency-stop'/);
    assert.match(main, /haltProcesses\(5000\)/); assert.match(main, /agent\.cancel\('emergency stop'\)/);
  });
});
