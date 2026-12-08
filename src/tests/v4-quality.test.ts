// v4: one quality system for every mode, verified output sizes, mature mode rules, voice status.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { targetSize, planLocal, imageDims, qualityFromText, aspectFromText, ratioOf, nativeBase, baseSize } from '../main/media/quality';
import { comfyImage, comfyPipelineGraph, lanczosResize, offlineSketch, ffmpegPath } from '../main/media/local';
import { pollinationsUrl } from '../main/media/cloud';
import { checkPrompt } from '../main/media/safety';
import { createRegistry } from '../main/tools';

describe('central quality presets (same in Offline / Hybrid / Online)', () => {
  test('targets: standard 1024, high 2048, ultra 4K, any aspect', () => {
    assert.deepEqual(targetSize('standard', 1), { width: 1024, height: 1024 });
    assert.deepEqual(targetSize('ultra', 16 / 9), { width: 3840, height: 2160 });
    assert.deepEqual(targetSize('ultra', 9 / 16), { width: 2160, height: 3840 });
    assert.deepEqual(targetSize('high', 4 / 5), { width: 1640, height: 2048 });
    assert.equal(targetSize('high', 21 / 9).width, 2048);
    assert.equal(ratioOf('2.39:1').toFixed(2), '2.39');
  });

  test('request wording sets quality and aspect', () => {
    assert.equal(qualityFromText('a 4K wallpaper of a lake'), 'ultra');
    assert.equal(qualityFromText('high res portrait'), 'high');
    assert.equal(qualityFromText('a cat'), undefined);
    assert.equal(aspectFromText('phone wallpaper of neon rain'), '9:16');
    assert.equal(aspectFromText('make it 4:5'), '4:5');
    assert.equal(aspectFromText('desktop wallpaper'), '16:9');
  });

  test('local plan on a 4 GB card: native base → hires → AI upscale → exact target', () => {
    const p = planLocal({ width: 3840, height: 2160 }, 512, { upscaler: true, lowMemory: true, baseOverride: 512 });
    assert.equal(p.upscale, 'model');
    assert.ok(p.hires > 1 && Math.max(p.decoded.width, p.decoded.height) <= 1152, JSON.stringify(p));
    assert.ok(Math.max(p.base.width, p.base.height) <= 704, 'base pass stays near 512² pixels');
    const sq = planLocal({ width: 1024, height: 1024 }, 1024, { upscaler: true, lowMemory: false });
    assert.equal(sq.upscale, 'none', 'SDXL renders 1024² natively');
    const noUp = planLocal({ width: 2048, height: 2048 }, 512, { upscaler: false, lowMemory: true });
    assert.equal(noUp.upscale, 'lanczos', 'no upscaler → labelled resample, not "AI"');
    assert.equal(nativeBase('DreamShaper_8_pruned.safetensors'), 512);
    assert.equal(nativeBase('DreamShaperXL_Turbo_v2_1.safetensors'), 1024);
  });

  test('ComfyUI graph: ESRGAN + exact Lanczos resize to the target', () => {
    const plan = planLocal({ width: 3840, height: 2160 }, 512, { upscaler: true, lowMemory: true });
    const g: any = comfyPipelineGraph('DreamShaper_8_pruned.safetensors', { prompt: 'p', negative: 'n', width: 3840, height: 2160, aspect: '16:9', steps: 20, seed: 3 }, plan, { upscaler: 'RealESRGAN_x4plus.pth' });
    assert.equal(g['12'].inputs.model_name, 'RealESRGAN_x4plus.pth');
    assert.deepEqual([g['14'].inputs.width, g['14'].inputs.height], [3840, 2160]);
    assert.deepEqual(g['9'].inputs.images, ['14', 0]);
    assert.equal(g['11'].inputs.denoise, 0.45);
  });

  test('free engine keeps the aspect when clamping (no square 4K)', () => {
    const u = new URL(pollinationsUrl({ prompt: 'x', negative: '', width: 3840, height: 2160, seed: 1 }));
    assert.equal(u.searchParams.get('width'), '1440');
    assert.equal(u.searchParams.get('height'), '808');
  });
});

describe('verified output dimensions', () => {
  test('PNG / JPEG headers are measured, not assumed', { skip: !ffmpegPath() }, async () => {
    const sk = await offlineSketch({ prompt: 'size probe', negative: '', width: 640, height: 360, aspect: '16:9', steps: 1, seed: 1 });
    const d = imageDims(sk.buf)!; assert.ok(d.width >= 320 && d.height >= 180, JSON.stringify(d));
    const big = await lanczosResize(sk, { width: 1280, height: 1024 });
    assert.deepEqual(imageDims(big), { width: 1280, height: 1024 }, 'exact fill + centre crop');
    const jpg = fs.readFileSync(path.join(__dirname, '..', '..', 'assets', 'icon.png'));
    assert.ok(imageDims(jpg), 'icon size readable');
  });
});

describe('mock ComfyUI: a 4K request really asks for 4K', () => {
  let srv: http.Server; let url = ''; let posted: any = null;
  const tiny = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  before(async () => {
    srv = http.createServer((req, res) => {
      if (req.url?.startsWith('/object_info/CheckpointLoaderSimple')) return res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['DreamShaper_8_pruned.safetensors']] } } } }));
      if (req.url?.startsWith('/object_info/UpscaleModelLoader')) return res.end(JSON.stringify({ UpscaleModelLoader: { input: { required: { model_name: [['RealESRGAN_x4plus.pth']] } } } }));
      if (req.url === '/prompt') { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { posted = JSON.parse(b); res.end(JSON.stringify({ prompt_id: 'q1' })); }); return; }
      if (req.url === '/history/q1') return res.end(JSON.stringify({ q1: { status: { completed: true }, outputs: { '9': { images: [{ filename: 'SAMMI_1.png', subfolder: '', type: 'output' }] } } } }));
      if (req.url?.startsWith('/view')) { res.setHeader('Content-Type', 'image/png'); return res.end(tiny); }
      res.statusCode = 404; res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(srv.address() as any).port}`;
  });
  after(() => srv.close());

  test('SD 1.5 is no longer silently shrunk: target stays 3840×2160', async () => {
    const r = await comfyImage(url, { prompt: 'a lake', negative: '', width: 3840, height: 2160, aspect: '16:9', steps: 20, seed: 1, target: { width: 3840, height: 2160 } }, { lowMemory: true, baseOverride: 512 });
    assert.equal(posted.prompt['14'].inputs.width, 3840);
    assert.equal(posted.prompt['13'].class_type, 'ImageUpscaleWithModel');
    assert.equal(r.method, 'ai-upscale');
    assert.match(r.engine, /AI-upscaled/);
  });
});

describe('mature mode (opt-in, local only, never explicit)', () => {
  test('default mode keeps it PG-13', () => {
    assert.equal(checkPrompt('woman in lingerie, boudoir portrait').ok, false);
    assert.equal(checkPrompt('a woman in a swimsuit at the beach').ok, true);
  });
  test('mature mode allows adult fashion of fictional adults, flagged for the local engine', () => {
    const v = checkPrompt('elegant blonde woman in black lingerie, boudoir portrait', { mature: true });
    assert.equal(v.ok, true); assert.equal(v.mature, true);
  });
  test('hard lines hold in every mode', () => {
    for (const p of ['nude woman', 'explicit sex scene', 'topless model']) assert.equal(checkPrompt(p, { mature: true }).reason, 'explicit', p);
    for (const p of ['sexy teen in lingerie', 'schoolgirl boudoir', '16 year old in a bikini, seductive']) assert.equal(checkPrompt(p, { mature: true }).reason, 'minor', p);
    assert.equal(checkPrompt('famous actress in lingerie', { mature: true }).reason, 'real-person');
  });
});

describe('tools', () => {
  test('generate_image accepts quality / custom aspect; upscale_image is registered', () => {
    const reg = createRegistry();
    reg.validate('generate_image', { prompt: 'a lake', quality: 'ultra', aspect: '21:9' });
    assert.throws(() => reg.validate('generate_image', { prompt: 'a lake', quality: '8k' }), /Invalid/);
    assert.ok(reg.get('upscale_image'));
  });
  test('baseSize keeps multiples of 64', () => {
    const b = baseSize(512, 16 / 9);
    assert.equal(b.width % 64, 0); assert.equal(b.height % 64, 0);
  });
});

describe('ComfyUI object_info formats', () => {
  test('old and new (COMBO) choice lists both parse', async () => {
    const { comboOptions } = await import('../main/media/local');
    assert.deepEqual(comboOptions([['a.pth', 'b.pth'], {}]), ['a.pth', 'b.pth']);
    assert.deepEqual(comboOptions(['COMBO', { options: ['RealESRGAN_x4plus.pth'] }]), ['RealESRGAN_x4plus.pth']);
    assert.deepEqual(comboOptions(undefined), []);
  });
});

describe('memory control (inspect / forget / export) on a temporary vault', () => {
  test('list → forget one → archived copy → forget all', async () => {
    const { setVaultRoot } = await import('../main/paths');
    const v = await import('../main/vault');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-vault-'));
    setVaultRoot(tmp);
    try {
      v.initVault();
      v.appendNote('preferences/coffee.md', 'Ahnaf likes black coffee, no sugar');
      v.appendNote('preferences/editor.md', 'Prefers VS Code with a dark theme');
      assert.equal(v.listMemories().length, 2);
      const r = v.forgetMemories('coffee');
      assert.equal(r.removed.length, 1);
      assert.ok(fs.readFileSync(path.join(tmp, r.archive!), 'utf8').includes('black coffee'), 'forgotten fact is archived, not destroyed');
      assert.deepEqual(v.listMemories().map((f) => f.text), ['Prefers VS Code with a dark theme']);
      assert.match(v.memoryDigest(), /VS Code/);
      assert.equal(v.forgetMemories('*').removed.length, 1);
      assert.equal(v.listMemories().length, 0);
    } finally { setVaultRoot(null); fs.rmSync(tmp, { recursive: true, force: true }); }
  });
  test('forget-everything goes through the approval gate; single facts do not', () => {
    const reg = createRegistry();
    assert.equal(reg.tierOf('forget_preference', { query: '*' }), 2);
    assert.equal(reg.tierOf('forget_preference', { query: 'coffee' }), 1);
    assert.ok(reg.get('list_memories'));
  });
});

describe('reply polish', () => {
  test('local file links are removed from spoken replies, web links stay', async () => {
    const { polish } = await import('../main/persona');
    assert.equal(polish("Here's your 4K wallpaper.\n\n[Neon Dhaka](H:\\S.A.M.M.I\\outputs\\media\\x.png)"), "Here's your 4K wallpaper.");
    assert.equal(polish('Done. ![img](C:/Users/a/b.png)'), 'Done.');
    assert.match(polish('Source: [BBC](https://bbc.com/news).'), /bbc\.com/);
  });
});

describe('character sheet', () => {
  test('sammi-character.json parses and carries an adult-only prompt core', () => {
    const file = path.join(__dirname, '..', '..', 'assets', 'character', 'sammi-character.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.match(j.promptCore, /adult/);
    assert.match(j.negative, /child/);
    assert.ok(fs.existsSync(path.join(__dirname, '..', '..', j.avatar)));
  });
});
