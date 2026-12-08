// Image engine router, cloud editing / variations, multi-role references and local IP-Adapter detection.
// Everything runs against mocked fetch and mocked ComfyUI /object_info: no key is real, nothing leaves the PC,
// and none of this is evidence that a live provider or an installed IP-Adapter works.
import './_env-v41';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { routeImage, autoOrder, ENGINE_CAPS, nativeLongSide, EngineStates } from '../main/media/engines';
import { cloudEditImage, cloudVariation, referencePrompt, geminiImageConfig, openaiQuality, rolesOf, REF_ROLES } from '../main/media/cloud';
import { parseConditioning, comfyReferenceGraph, roleWeight, CONDITIONING_MANIFEST } from '../main/media/conditioning';
import { variationImage, editImage, MediaEnv } from '../main/media';
import { setLoggerQuiet } from '../main/logger';

setLoggerQuiet(true);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const env = (mode: 'online' | 'offline' = 'online'): MediaEnv => ({ mode, internet: mode !== 'offline', note: () => {}, lang: 'en' } as MediaEnv);
before(() => { process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key'; process.env.GEMINI_API_KEY = 'test-not-a-real-key'; });
after(() => { delete process.env.OPENAI_API_KEY; delete process.env.GEMINI_API_KEY; });

function rec(reply: any) {
  const calls: { url: string; init: any }[] = [];
  const f = (async (url: any, init: any) => { calls.push({ url: String(url), init }); return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } }); }) as typeof fetch;
  return { f, calls };
}

describe('image engine router', () => {
  const all: EngineStates = { comfyui: { available: true, running: true, refsSupported: false }, forge: { available: false }, openai: { available: true }, gemini: { available: true }, stability: { available: false }, fal: { available: false }, replicate: { available: false }, luma: { available: false }, pollinations: { available: true }, sketch: { available: true } };
  const base = { mode: 'hybrid' as const, internet: true };

  test('hybrid text-to-image prefers the running local engine and flags upscaling past its native size', () => {
    const d = routeImage({ ...base, op: 'txt2img', width: 2048, height: 2048, vramMB: 4096 }, all);
    assert.equal(d.engine, 'comfyui');
    assert.equal(d.native, 768);
    assert.equal(d.upscale, true);
  });
  test('offline never picks a cloud engine, even with keys and consent', () => {
    const d = routeImage({ mode: 'offline', internet: true, op: 'edit', cloudConsent: true }, all);
    assert.equal(d.engine, null);
    assert.ok(d.considered.every((c) => ENGINE_CAPS[c.id].location === 'local'));
    assert.match(d.reason, /Offline mode never uses the cloud/);
  });
  test('uploads need per-request consent; without it the reason says so', () => {
    const no = routeImage({ ...base, op: 'references', refs: 2 }, all);
    assert.equal(no.engine, null, 'local IP-Adapter missing and no consent → nothing');
    assert.match(no.reason, /approve sending/);
    const yes = routeImage({ ...base, op: 'references', refs: 2, cloudConsent: true }, all);
    assert.equal(yes.engine, 'openai');
  });
  test('a chosen engine is honoured or refused, never swapped', () => {
    const d = routeImage({ ...base, op: 'inpaint', mask: true, preferred: 'gemini', cloudConsent: true }, all);
    assert.equal(d.engine, null);
    assert.match(d.reason, /does not switch/);
    assert.equal(routeImage({ ...base, op: 'inpaint', mask: true, preferred: 'openai', cloudConsent: true }, all).engine, 'openai');
  });
  test('local references only when IP-Adapter is detected; variations only on OpenAI', () => {
    assert.equal(routeImage({ ...base, op: 'references', refs: 1, preferred: 'comfyui' }, { ...all, comfyui: { available: true, refsSupported: true } }).engine, 'comfyui');
    assert.equal(routeImage({ ...base, op: 'variation', preferred: 'gemini', cloudConsent: true }, all).engine, null);
    assert.equal(routeImage({ ...base, op: 'variation', cloudConsent: true }, all).engine, 'openai');
  });
  test('auto order follows the generation pipeline', () => {
    assert.deepEqual(autoOrder('offline', all), ['comfyui', 'forge', 'sketch']);
    assert.equal(autoOrder('online', all)[0], 'openai');
    assert.equal(autoOrder('hybrid', { ...all, comfyui: { available: true, running: false } })[0], 'openai');
    assert.equal(nativeLongSide('comfyui', 12000), 1024);
    assert.equal(nativeLongSide('openai', 0), 1536);
  });
});

describe('cloud editing and variations (mocked fetch)', () => {
  test('OpenAI edit sends image, mask, quality, output_format and size to /v1/images/edits', async () => {
    const { f, calls } = rec({ data: [{ b64_json: PNG.toString('base64') }] });
    const r = await cloudEditImage('openai', { buf: PNG, mime: 'image/png' }, 'make the sky orange', { model: 'gpt-image-1', mask: PNG, quality: 'high', format: 'webp', aspect: '16:9' }, f);
    assert.equal(calls[0].url, 'https://api.openai.com/v1/images/edits');
    const form = calls[0].init.body as FormData;
    assert.equal(form.get('model'), 'gpt-image-1');
    assert.equal(form.get('quality'), 'high');
    assert.equal(form.get('output_format'), 'webp');
    assert.equal(form.get('size'), '1536x1024');
    assert.ok(form.get('image') instanceof Blob);
    assert.ok(form.get('mask') instanceof Blob);
    assert.equal(r.ext, 'webp');
    assert.match(r.engine, /masked/);
  });
  test('Gemini edit sends picture + instruction with imageConfig aspect, and refuses a mask', async () => {
    const { f, calls } = rec({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] } }] });
    await cloudEditImage('gemini', { buf: PNG, mime: 'image/png' }, 'remove the lamp', { model: 'imagen-4.0-generate-001', aspect: '4:3' }, f);
    assert.match(calls[0].url, /gemini-2\.5-flash-image:generateContent$/, 'Imagen cannot edit → native image model');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.contents[0].parts[0].text, 'remove the lamp');
    assert.equal(body.contents[0].parts[1].inline_data.mime_type, 'image/png');
    assert.deepEqual(body.generationConfig.imageConfig, { aspectRatio: '4:3' });
    await assert.rejects(cloudEditImage('gemini', { buf: PNG, mime: 'image/png' }, 'x', { model: 'gemini-2.5-flash-image', mask: PNG }, f), /cannot use a painted mask/);
  });
  test('variations use dall-e-2 on /v1/images/variations and accept only PNG', async () => {
    const { f, calls } = rec({ data: [{ b64_json: PNG.toString('base64') }] });
    await cloudVariation(PNG, {}, f);
    assert.equal(calls[0].url, 'https://api.openai.com/v1/images/variations');
    const form = calls[0].init.body as FormData;
    assert.equal(form.get('model'), 'dall-e-2');
    assert.equal(form.get('response_format'), 'b64_json');
    await assert.rejects(cloudVariation(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]), {}, f), /need a PNG/);
  });
  test('consent and Offline mode are enforced before any upload', async () => {
    const { f, calls } = rec({});
    await assert.rejects(variationImage({ data: PNG, cloudConsent: false }, env(), f), /tick "Send this picture"/);
    await assert.rejects(variationImage({ data: PNG, cloudConsent: true }, env('offline'), f), /Offline mode never uses OpenAI/);
    await assert.rejects(editImage({ mode: 'img2img', prompt: 'make it autumn', data: PNG, engine: 'openai', cloudConsent: false }, env()), /tick "Send this picture"/);
    await assert.rejects(editImage({ mode: 'img2img', prompt: 'make it autumn', data: PNG, engine: 'gemini', cloudConsent: true }, env('offline')), /Offline mode never uses Gemini/);
    await assert.rejects(editImage({ mode: 'outpaint', prompt: 'wider', data: PNG, engine: 'openai', cloudConsent: true, pad: { right: 64 } }, env()), /cannot extend the canvas/);
    assert.equal(calls.length, 0);
  });
  test('quality and aspect mapping helpers', () => {
    assert.equal(openaiQuality('draft'), 'low');
    assert.equal(openaiQuality('ultra'), 'high');
    assert.equal(openaiQuality(undefined), 'medium');
    assert.equal(geminiImageConfig('7:5').imageConfig, undefined, 'unsupported ratios are not sent');
  });
});

describe('multi-role references', () => {
  test('twelve named roles plus general; one picture may hold several', () => {
    assert.equal(REF_ROLES.length, 13);
    const t = referencePrompt('a knight in a library', [['outfit', 'accessories'], 'lighting'], '3:4');
    assert.match(t, /Image 1 gives the outfit.*; and the accessories/);
    assert.match(t, /Image 2 gives the lighting/);
    assert.deepEqual(rolesOf(['bogus' as any]), ['general']);
    assert.deepEqual(rolesOf(['face', 'face', 'hair']), ['face', 'hair']);
  });
});

describe('local IP-Adapter / ControlNet detection (mocked /object_info)', () => {
  const combo = (xs: string[]) => [xs, {}];
  const withIP = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: combo(['DreamShaper_8_pruned.safetensors']) } }, output: ['MODEL', 'CLIP', 'VAE'] },
    CLIPVisionLoader: { input: { required: { clip_name: combo(['CLIP-ViT-H-14.safetensors']) } } },
    ControlNetLoader: { input: { required: { control_net_name: combo([]) } } },
    IPAdapterModelLoader: { input: { required: { ipadapter_file: combo(['ip-adapter-plus_sd15.safetensors']) } } },
    IPAdapterUnifiedLoader: { input: { required: { model: ['MODEL'], preset: combo(['LIGHT - SD1.5 only (low strength)', 'STANDARD (medium strength)', 'PLUS (high strength)']) } }, output: ['MODEL', 'IPADAPTER'] },
    IPAdapterAdvanced: { input: { required: { model: ['MODEL'], ipadapter: ['IPADAPTER'], image: ['IMAGE'], weight: ['FLOAT', { default: 1.0 }], weight_type: combo(['linear', 'ease in']), start_at: ['FLOAT', { default: 0 }], end_at: ['FLOAT', { default: 1 }] } }, output: ['MODEL'] },
  };
  test('this PC’s real state (no IP-Adapter nodes, no CLIP-vision) is reported as missing', () => {
    const c = parseConditioning({ CheckpointLoaderSimple: {}, ControlNetLoader: { input: { required: { control_net_name: combo([]) } } }, CLIPVisionLoader: { input: { required: { clip_name: combo([]) } } } });
    assert.equal(c.refsSupported, false);
    assert.equal(c.missing.length, 3);
  });
  test('a server with IP-Adapter is recognised and the graph chains one pass per picture', () => {
    const c = parseConditioning(withIP);
    assert.equal(c.refsSupported, true);
    const g = comfyReferenceGraph(withIP, 'DreamShaper_8_pruned.safetensors', { prompt: 'p', negative: 'n', aspect: '1:1', width: 768, height: 768, steps: 20, seed: 1 }, [{ uploaded: 'a.png', roles: ['face'] }, { uploaded: 'b.png', roles: ['palette'] }]);
    assert.equal(g['20'].inputs.preset, 'PLUS (high strength)');
    assert.deepEqual(g['31'].inputs.model, ['20', 0]);
    assert.deepEqual(g['31'].inputs.ipadapter, ['20', 1]);
    assert.deepEqual(g['33'].inputs.model, ['31', 0], 'second pass chains on the first');
    assert.deepEqual(g['3'].inputs.model, ['33', 0], 'sampler uses the conditioned model');
    assert.equal(g['31'].inputs.weight, roleWeight(['face']));
    assert.equal(g['33'].inputs.weight, 0.55);
    assert.equal(g['31'].inputs.weight_type, 'linear', 'widget defaults come from the server spec');
    assert.throws(() => comfyReferenceGraph({}, 'x', { prompt: 'p', negative: '', aspect: '1:1', width: 512, height: 512, steps: 1, seed: 1 }, []), /not installed/);
  });
  test('manifest lists sources and licences and is never auto-downloaded', () => {
    assert.ok(CONDITIONING_MANIFEST.length >= 4);
    for (const m of CONDITIONING_MANIFEST) { assert.match(m.source, /^https:\/\//); assert.ok(m.licence && m.approxSize && m.folder); }
  });
});
