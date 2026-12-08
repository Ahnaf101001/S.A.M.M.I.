import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { aspectOf, sizeFor, composePrompt, slug, resolveMediaFile } from '../main/media/common';
import { fillWorkflow, comfyTxt2ImgGraph, comfyFirstOutput, storyboardArgs, wrapText, videoDims, secondsPerShot, ffmpegPath, titleCardStills, storyboardVideo, comfyImage } from '../main/media/local';
import { routeIntent } from '../main/router';
import { createRegistry } from '../main/tools';
import { paths } from '../main/paths';
import { setLoggerQuiet } from '../main/logger';

setLoggerQuiet(true);

describe('media studio helpers', () => {
  test('aspect + size helpers', () => {
    assert.equal(aspectOf(1920, 1080), '16:9');
    assert.equal(aspectOf(1080, 1920), '9:16');
    assert.equal(aspectOf(1000, 1000), '1:1');
    assert.equal(aspectOf(1024, 768), '4:3');
    assert.deepEqual(sizeFor('1:1', 1024), { width: 1024, height: 1024 });
    const w = sizeFor('16:9', 1024);
    assert.ok(w.width % 64 === 0 && w.height % 64 === 0 && w.width > w.height);
    assert.deepEqual(videoDims('16:9', 1280), { W: 1280, H: 720 });
    assert.deepEqual(videoDims('9:16', 1280), { W: 720, H: 1280 });
  });

  test('prompts pass through unchanged (style appended, no filtering)', () => {
    assert.equal(composePrompt('  a  red   fox ', ''), 'a red fox');
    assert.equal(composePrompt('a red fox', 'watercolor'), 'a red fox, watercolor');
    assert.equal(composePrompt('a watercolor fox', 'watercolor'), 'a watercolor fox');
    assert.equal(slug('A Cyberpunk Dhaka street, at NIGHT!'), 'a-cyberpunk-dhaka-street-at-night');
  });

  test('ComfyUI workflow placeholders and default graph', () => {
    const wf = { '1': { inputs: { text: '{{prompt}}, best quality', seed: '{{seed}}', w: '{{width}}', keep: '{{unknown}}' } } };
    const out = fillWorkflow(wf, { prompt: 'a "quoted" fox', seed: 42, width: 768 });
    assert.equal(out['1'].inputs.text, 'a "quoted" fox, best quality');
    assert.equal(out['1'].inputs.seed, 42);
    assert.equal(out['1'].inputs.w, 768);
    assert.equal(out['1'].inputs.keep, '{{unknown}}');
    const g: any = comfyTxt2ImgGraph('sd_xl_base_1.0.safetensors', { prompt: 'p', negative: 'n', width: 1024, height: 1024, aspect: '1:1', steps: 20, seed: 7 });
    assert.equal(g['4'].inputs.ckpt_name, 'sd_xl_base_1.0.safetensors');
    assert.equal(g['6'].inputs.text, 'p'); assert.equal(g['7'].inputs.text, 'n'); assert.equal(g['3'].inputs.seed, 7);
    assert.equal(g['9'].class_type, 'SaveImage');
  });

  test('ComfyUI output picking (images vs gifs/videos)', () => {
    const hist = { outputs: { '9': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] }, '12': { gifs: [{ filename: 'clip.mp4', subfolder: 'vid', type: 'output' }] } } };
    assert.equal(comfyFirstOutput(hist, 'image')!.filename, 'a.png');
    assert.equal(comfyFirstOutput(hist, 'video')!.filename, 'clip.mp4');
    assert.equal(comfyFirstOutput({ outputs: {} }, 'image'), null);
  });

  test('FFmpeg storyboard command: zoompan per shot + xfade chain + H.264', () => {
    const args = storyboardArgs(['a.png', 'b.png', 'c.png'], 'out.mp4', { secondsPerShot: 2.4, width: 1280, height: 720, fade: 0.6 });
    const fc = args[args.indexOf('-filter_complex') + 1];
    assert.equal((fc.match(/zoompan/g) ?? []).length, 3);
    assert.equal((fc.match(/xfade/g) ?? []).length, 2);
    assert.match(fc, /offset=1\.80/);
    assert.match(fc, /\[vout\]$/);
    assert.ok(args.includes('libx264') && args.at(-1) === 'out.mp4');
    assert.ok(Math.abs(secondsPerShot(6, 3) * 3 - 0.6 * 2 - 6) < 1e-9, 'shots + fades add up to the requested length');
    assert.equal(wrapText('one two three four five six seven eight nine ten eleven twelve', 20).split('\n').length, 4);
  });

  test('gallery file resolution rejects traversal', () => {
    assert.equal(resolveMediaFile('..%5C..%5Cconfig%5Csettings.json'), null);
    assert.equal(resolveMediaFile('../package.json'), null);
    assert.equal(resolveMediaFile('C:%5CWindows%5Cwin.ini'), null);
  });

  test('router fast path for image/video requests', () => {
    assert.deepEqual(routeIntent('Create an image of a cyberpunk Dhaka street at night'), { tool: 'generate_image', args: { prompt: 'a cyberpunk Dhaka street at night' }, respond: 'direct' });
    const v = routeIntent('generate a 10 second vertical video of a rocket launch')!;
    assert.equal(v.tool, 'generate_video'); assert.equal(v.args.seconds, 10); assert.equal(v.args.aspect, '9:16'); assert.equal(v.args.prompt, 'a rocket launch');
    const w = routeIntent('make a photorealistic wallpaper of a misty lake')!;
    assert.equal(w.tool, 'generate_image'); assert.equal(w.args.aspect, '16:9'); assert.equal(w.args.style, 'photorealistic'); assert.match(String(w.args.prompt), /wallpaper of a misty lake/);
    assert.equal(routeIntent('hey sammi, draw me a dragon')!.tool, 'generate_image');
    assert.equal(routeIntent('Ekta biral er chobi banao'), null, 'Banglish → LLM writes an English prompt');
  });

  test('media tools registered with schemas', () => {
    const reg = createRegistry();
    for (const n of ['generate_image', 'generate_video', 'media_gallery']) assert.ok(reg.get(n), n);
    const a: any = { prompt: 'a fox' };
    reg.validate('generate_image', a);
    assert.throws(() => reg.validate('generate_image', { prompt: 'a fox', aspect: 'wide' }), /Invalid/);
    assert.throws(() => reg.validate('generate_video', { prompt: 'a fox', seconds: 99 }), /Invalid/);
  });
});

describe('local engines (mock ComfyUI) + real FFmpeg', () => {
  let srv: http.Server; let url = '';
  const tiny = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000' + '1f15c4890000000d49444154789c6360f8cfc0000003010100c9fe92ef0000000049454e44ae426082', 'hex');
  let posted: any = null;
  before(async () => {
    srv = http.createServer((req, res) => {
      if (req.url === '/system_stats') return res.end('{}');
      if (req.url?.startsWith('/object_info/CheckpointLoaderSimple')) return res.end(JSON.stringify({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['v1-5-pruned-emaonly.safetensors']] } } } }));
      if (req.url === '/prompt') { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { posted = JSON.parse(b); res.end(JSON.stringify({ prompt_id: 'p1' })); }); return; }
      if (req.url === '/history/p1') return res.end(JSON.stringify({ p1: { status: { completed: true, status_str: 'success' }, outputs: { '9': { images: [{ filename: 'SAMMI_0001.png', subfolder: '', type: 'output' }] } } } }));
      if (req.url?.startsWith('/view')) { res.setHeader('Content-Type', 'image/png'); return res.end(tiny); }
      res.statusCode = 404; res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(srv.address() as any).port}`;
  });
  after(() => srv.close());

  test('ComfyUI txt2img round-trip (SD1.5 checkpoint scaled to 512px)', async () => {
    const r = await comfyImage(url, { prompt: 'a fox', negative: 'blurry', width: 1024, height: 1024, aspect: '1:1', steps: 20, seed: 1 }, {});
    assert.equal(r.ext, 'png');
    assert.ok(r.buf.equals(tiny));
    assert.match(r.engine, /ComfyUI · v1-5-pruned-emaonly/);
    assert.equal(posted.prompt['5'].inputs.width, 512, 'SD1.5 sized to 512');
    assert.equal(posted.prompt['6'].inputs.text, 'a fox');
  });

  test('FFmpeg storyboard renders a real MP4 from title cards', { skip: !ffmpegPath() }, async () => {
    const cards = await titleCardStills('A quiet rainy street in Old Dhaka at dusk', 2, '16:9');
    try {
      const r = await storyboardVideo(cards.files, { prompt: 'x', negative: '', aspect: '16:9', seconds: 3, seed: 1 });
      assert.equal(r.ext, 'mp4');
      assert.ok(r.buf.length > 5000, `mp4 size ${r.buf.length}`);
      assert.equal(r.buf.subarray(4, 8).toString('ascii'), 'ftyp', 'valid MP4 container');
    } finally { fs.rmSync(cards.dir, { recursive: true, force: true }); }
  });

  test('media output folder is under the data root', () => {
    assert.ok(paths.media.endsWith(path.join('outputs', 'media')));
    assert.ok(!paths.media.includes(os.tmpdir()));
  });
});
