// v4.6: face (IP-Adapter Plus Face) and pose (OpenPose ControlNet) paths, plus job cancellation on the local engines.
// The node specs below are copied from the real ComfyUI /object_info on this PC after the v4.6 install
// (ComfyUI_IPAdapter_plus a0f451a, comfyui_controlnet_aux c2655d2), trimmed to the nodes used.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConditioning, comfyReferenceGraph, roleWeight } from '../main/media/conditioning';
import { comfyStopJob, a1111InterruptOnAbort, comfyProgressSocket, a1111ProgressWhile } from '../main/media/local';
import { withProgress, reportProgress, hasProgressListener, JobProgress } from '../main/media/common';

const REAL: any = {"CheckpointLoaderSimple":{"input":{"required":{"ckpt_name":[["DreamShaper_8_pruned.safetensors"],{"tooltip":"The name of the checkpoint (model) to load."}]}},"output":["MODEL","CLIP","VAE"]},"CLIPVisionLoader":{"input":{"required":{"clip_name":[["CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors"]]}},"output":["CLIP_VISION"]},"ControlNetLoader":{"input":{"required":{"control_net_name":[["control_v11p_sd15_openpose.pth"]]}},"output":["CONTROL_NET"]},"IPAdapterModelLoader":{"input":{"required":{"ipadapter_file":[["ip-adapter-plus-face_sd15.safetensors","ip-adapter-plus_sd15.safetensors"]]}},"output":["IPADAPTER"]},"IPAdapterUnifiedLoader":{"input":{"required":{"model":["MODEL"],"preset":[["LIGHT - SD1.5 only (low strength)","STANDARD (medium strength)","VIT-G (medium strength)","PLUS (high strength)","PLUS FACE (portraits)","FULL FACE - SD1.5 only (portraits stronger)"]]},"optional":{"ipadapter":["IPADAPTER"]}},"output":["MODEL","IPADAPTER"]},"IPAdapterAdvanced":{"input":{"required":{"model":["MODEL"],"ipadapter":["IPADAPTER"],"image":["IMAGE"],"weight":["FLOAT",{"default":1.0,"min":-1,"max":5,"step":0.05}],"weight_type":[["linear","ease in","ease out","ease in-out","reverse in-out","weak input","weak output","weak middle","strong middle","style transfer","composition","strong style transfer","style and composition","style transfer precise","composition precise"]],"combine_embeds":[["concat","add","subtract","average","norm average"]],"start_at":["FLOAT",{"default":0.0,"min":0.0,"max":1.0,"step":0.001}],"end_at":["FLOAT",{"default":1.0,"min":0.0,"max":1.0,"step":0.001}],"embeds_scaling":[["V only","K+V","K+V w/ C penalty","K+mean(V) w/ C penalty"]]},"optional":{"image_negative":["IMAGE"],"attn_mask":["MASK"],"clip_vision":["CLIP_VISION"]}},"output":["MODEL"]},"OpenposePreprocessor":{"input":{"required":{"image":["IMAGE"]},"optional":{"detect_hand":[["enable","disable"],{"default":"enable"}],"detect_body":[["enable","disable"],{"default":"enable"}],"detect_face":[["enable","disable"],{"default":"enable"}],"resolution":["INT",{"default":512,"min":64,"max":16384,"step":64}],"scale_stick_for_xinsr_cn":[["disable","enable"],{"default":"disable"}]}},"output":["IMAGE","POSE_KEYPOINT"]},"ControlNetApplyAdvanced":{"input":{"required":{"positive":["CONDITIONING"],"negative":["CONDITIONING"],"control_net":["CONTROL_NET"],"image":["IMAGE"],"strength":["FLOAT",{"default":1.0,"min":0.0,"max":10.0,"step":0.01}],"start_percent":["FLOAT",{"default":0.0,"min":0.0,"max":1.0,"step":0.001}],"end_percent":["FLOAT",{"default":1.0,"min":0.0,"max":1.0,"step":0.001}]},"optional":{"vae":["VAE"]}},"output":["CONDITIONING","CONDITIONING"]}};
const R = { prompt: 'p', negative: 'n', aspect: '1:1' as const, width: 512, height: 768, steps: 20, seed: 1 };

describe('v4.6 conditioning against the real installed node specs', () => {
  test('face and pose support are detected from the installed models', () => {
    const c = parseConditioning(REAL);
    assert.equal(c.refsSupported, true);
    assert.equal(c.faceSupported, true);
    assert.equal(c.poseSupported, true);
    assert.equal(c.poseControlnet, 'control_v11p_sd15_openpose.pth');
    assert.deepEqual(c.missingPose, []);
  });
  test('pose support is reported missing without the preprocessor or the ControlNet file', () => {
    const noAux = { ...REAL }; delete noAux.OpenposePreprocessor;
    const c1 = parseConditioning(noAux);
    assert.equal(c1.poseSupported, false); assert.equal(c1.refsSupported, true, 'references still work without pose');
    assert.match(c1.missingPose.join(), /OpenPose preprocessor/);
    const noCn = { ...REAL, ControlNetLoader: { input: { required: { control_net_name: [[]] } }, output: ['CONTROL_NET'] } };
    assert.match(parseConditioning(noCn).missingPose.join(), /OpenPose ControlNet/);
  });
  test('the face role uses the PLUS FACE loader, sharing the first loader\'s encoder', () => {
    const g = comfyReferenceGraph(REAL, 'DreamShaper_8_pruned.safetensors', R, [{ uploaded: 'a.png', roles: ['face'] }, { uploaded: 'b.png', roles: ['palette'] }]);
    assert.equal(g['20'].inputs.preset, 'PLUS (high strength)');
    assert.equal(g['21'].inputs.preset, 'PLUS FACE (portraits)');
    assert.deepEqual(g['21'].inputs.ipadapter, ['20', 1], 'CLIP-vision is loaded once');
    assert.deepEqual(g['31'].inputs.ipadapter, ['21', 1], 'face picture → Plus Face');
    assert.deepEqual(g['33'].inputs.ipadapter, ['20', 1], 'palette picture → Plus');
    assert.deepEqual(g['33'].inputs.model, ['31', 0]);
    assert.deepEqual(g['3'].inputs.model, ['33', 0]);
    assert.equal(g['31'].inputs.weight, roleWeight(['face']));
    assert.equal(g['60'], undefined, 'no ControlNet without a pose picture');
  });
  test('a pose-only picture goes through OpenPose + ControlNet and not through IP-Adapter', () => {
    const g = comfyReferenceGraph(REAL, 'DreamShaper_8_pruned.safetensors', R, [{ uploaded: 'pose.png', roles: ['pose'] }]);
    assert.equal(g['20'], undefined); assert.equal(g['31'], undefined);
    assert.deepEqual(g['3'].inputs.model, ['4', 0]);
    assert.equal(g['60'].inputs.control_net_name, 'control_v11p_sd15_openpose.pth');
    assert.equal(g['61'].class_type, 'OpenposePreprocessor');
    assert.deepEqual(g['61'].inputs.image, ['30', 0]);
    assert.equal(g['61'].inputs.detect_face, 'disable');
    assert.equal(g['61'].inputs.resolution, 768);
    assert.equal(g['62'].class_type, 'ControlNetApplyAdvanced');
    assert.deepEqual(g['62'].inputs.positive, ['6', 0]); assert.deepEqual(g['62'].inputs.negative, ['7', 0]);
    assert.deepEqual(g['62'].inputs.control_net, ['60', 0]); assert.deepEqual(g['62'].inputs.image, ['61', 0]);
    assert.deepEqual(g['62'].inputs.vae, ['4', 2]);
    assert.deepEqual(g['3'].inputs.positive, ['62', 0]); assert.deepEqual(g['3'].inputs.negative, ['62', 1]);
  });
  test('one picture with pose + outfit is used both ways, loaded once', () => {
    const g = comfyReferenceGraph(REAL, 'DreamShaper_8_pruned.safetensors', R, [{ uploaded: 'f.png', roles: ['face', 'hair'] }, { uploaded: 'p.png', roles: ['pose', 'outfit'] }]);
    assert.deepEqual(g['33'].inputs.image, ['32', 0]);
    assert.equal(g['33'].inputs.weight, roleWeight(['outfit']), 'pose does not change the IP-Adapter weight');
    assert.deepEqual(g['61'].inputs.image, ['32', 0], 'the same LoadImage feeds OpenPose');
    assert.equal(Object.values(g).filter((n: any) => n.class_type === 'LoadImage').length, 2);
  });
  test('two pose pictures chain their ControlNet passes', () => {
    const g = comfyReferenceGraph(REAL, 'DreamShaper_8_pruned.safetensors', R, [{ uploaded: 'a.png', roles: ['pose'] }, { uploaded: 'b.png', roles: ['pose'] }]);
    assert.deepEqual(g['64'].inputs.positive, ['62', 0]); assert.deepEqual(g['64'].inputs.negative, ['62', 1]);
    assert.deepEqual(g['3'].inputs.positive, ['64', 0]);
  });
  test('pose without its parts is refused with what is missing (never silently ignored)', () => {
    const noAux = { ...REAL }; delete noAux.OpenposePreprocessor;
    assert.throws(() => comfyReferenceGraph(noAux, 'x', R, [{ uploaded: 'p.png', roles: ['pose'] }]), /pose role needs: the OpenPose preprocessor/);
  });
});

describe('v4.6 cancelling a local job stops the engine, not just the wait', () => {
  const fakeFetch = (queue: any, calls: string[]) => (async (u: any, init?: any) => {
    calls.push(String(init?.method ?? 'GET') + ' ' + String(u).replace(/^http:\/\/[^/]+/, '') + (init?.body ? ' ' + init.body : ''));
    return new Response(JSON.stringify(String(u).endsWith('/queue') && !init?.method ? queue : {}), { status: 200 });
  }) as typeof fetch;
  test('the running job is interrupted by its own id', async () => {
    const calls: string[] = [];
    assert.equal(await comfyStopJob('http://127.0.0.1:8188', 'p1', fakeFetch({ queue_running: [[1, 'p1']], queue_pending: [] }, calls)), 'interrupted');
    assert.equal(calls[1], 'POST /interrupt {"prompt_id":"p1"}');
  });
  test('a pending job is removed from the queue; another client\'s running job is left alone', async () => {
    const calls: string[] = [];
    assert.equal(await comfyStopJob('http://127.0.0.1:8188', 'p2', fakeFetch({ queue_running: [[1, 'other']], queue_pending: [[2, 'p2']] }, calls)), 'removed');
    assert.equal(calls[1], 'POST /queue {"delete":["p2"]}');
    assert.ok(!calls.some((c) => c.includes('/interrupt')));
  });
  test('a finished job is not-found and nothing is posted', async () => {
    const calls: string[] = [];
    assert.equal(await comfyStopJob('http://127.0.0.1:8188', 'p3', fakeFetch({ queue_running: [], queue_pending: [] }, calls)), 'not-found');
    assert.equal(calls.length, 1);
  });
  test('Forge/A1111: aborting posts /sdapi/v1/interrupt; finishing first posts nothing', async () => {
    const calls: string[] = [];
    const f = fakeFetch({}, calls);
    const ac = new AbortController();
    a1111InterruptOnAbort('http://127.0.0.1:7860', ac.signal, f);
    ac.abort();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls, ['POST /sdapi/v1/interrupt']);
    const calls2: string[] = []; const ac2 = new AbortController();
    const done = a1111InterruptOnAbort('http://127.0.0.1:7860', ac2.signal, fakeFetch({}, calls2));
    done(); ac2.abort();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(calls2, []);
  });
});

import { analyzeReferenceImage } from '../main/media/analyze';
describe('v4.6 Analyze (local vision) error paths — STUB Ollama (the live run is in Reports/evidence/v46/vision-analyze-results.json)', () => {
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const stub = (o: { up?: boolean; models?: string[]; fail?: boolean }, seen: any[] = []) => ({
    available: async () => o.up ?? true,
    listModels: async () => o.models ?? ['qwen2.5:3b', 'qwen2.5vl:3b'],
    chat: async (c: any) => { seen.push(c); if (o.fail) throw new Error('model crashed'); return { content: '- red hair', toolCalls: [] }; },
  });
  test('Ollama down → a plain message, nothing else is tried', async () => {
    const r = await analyzeReferenceImage(png, ['face'], { ollama: stub({ up: false }), visionModel: 'qwen2.5vl:3b' });
    assert.equal(r.ok, false); assert.match(r.text, /Ollama is not running/);
  });
  test('no vision model installed → says which to pull; a text-only model is never used', async () => {
    const seen: any[] = [];
    const r = await analyzeReferenceImage(png, ['face'], { ollama: stub({ models: ['qwen2.5:3b', 'nomic-embed-text'] }, seen), visionModel: 'qwen2.5vl:3b' });
    assert.equal(r.ok, false); assert.match(r.text, /ollama pull qwen2\.5vl:3b/); assert.equal(seen.length, 0);
  });
  test('the picture goes to the local model as a data URL with the roles in the prompt', async () => {
    const seen: any[] = [];
    const r = await analyzeReferenceImage(png, ['outfit', 'accessories'], { ollama: stub({}, seen), visionModel: 'qwen2.5vl:3b' });
    assert.equal(r.ok, true); assert.equal(r.model, 'qwen2.5vl:3b');
    assert.match(seen[0].messages[0].images[0], /^data:image\/png;base64,/);
    assert.match(seen[0].messages[0].content, /outfit, accessories/);
  });
  test('a model failure and an expired picture are reported, not thrown', async () => {
    assert.match((await analyzeReferenceImage(png, [], { ollama: stub({ fail: true }), visionModel: 'qwen2.5vl:3b' })).text, /local vision model failed/);
    assert.match((await analyzeReferenceImage(null, [], { ollama: stub({}), visionModel: 'qwen2.5vl:3b' })).text, /expired/);
  });
});

describe('v4.6 progress reporting (SIMULATED engine messages; the live run is in logs/acceptance-v46.json)', () => {
  test('withProgress scopes the listener to one job; reports outside it go nowhere', async () => {
    const got: JobProgress[] = [];
    assert.equal(hasProgressListener(), false);
    reportProgress({ engine: 'x', elapsedS: 0 }); // no listener: ignored
    await withProgress((p) => got.push(p), async () => {
      assert.equal(hasProgressListener(), true);
      await new Promise((r) => setTimeout(r, 5));
      reportProgress({ engine: 'ComfyUI', elapsedS: 1, step: 3, steps: 20, percent: 15 });
    });
    assert.deepEqual(got, [{ engine: 'ComfyUI', elapsedS: 1, step: 3, steps: 20, percent: 15 }]);
    assert.equal(hasProgressListener(), false);
  });
  test('a throwing listener never breaks the job', async () => {
    await withProgress(() => { throw new Error('ui gone'); }, async () => { reportProgress({ engine: 'x', elapsedS: 1 }); });
  });
  test('ComfyUI socket keeps the latest step per prompt and ignores binary and foreign frames', async () => {
    let inst: any;
    class FakeWs {
      url: string; handlers: Record<string, ((e: any) => void)[]> = {}; closed = false;
      constructor(u: string) { this.url = u; inst = this; setTimeout(() => this.emit('open', {}), 1); }
      addEventListener(t: string, f: (e: any) => void) { (this.handlers[t] ??= []).push(f); }
      emit(t: string, e: any) { for (const f of this.handlers[t] ?? []) f(e); }
      close() { this.closed = true; }
    }
    const s = await comfyProgressSocket('http://127.0.0.1:8188', 'sammi-abc', FakeWs);
    assert.equal(inst.url, 'ws://127.0.0.1:8188/ws?clientId=sammi-abc');
    inst.emit('message', { data: JSON.stringify({ type: 'progress', data: { value: 4, max: 20, prompt_id: 'P1' } }) });
    inst.emit('message', { data: JSON.stringify({ type: 'progress', data: { value: 9, max: 20, prompt_id: 'P1' } }) });
    inst.emit('message', { data: JSON.stringify({ type: 'progress', data: { value: 1, max: 5, prompt_id: 'OTHER' } }) });
    inst.emit('message', { data: new Uint8Array([1, 2, 3]) });
    inst.emit('message', { data: 'not json' });
    assert.deepEqual(s.latest('P1'), { value: 9, max: 20 });
    s.close(); assert.equal(inst.closed, true);
  });
  test('ComfyUI socket that cannot open falls back to no step data', async () => {
    class DeadWs { constructor() { setTimeout(() => this.h.error?.({}), 1); } h: any = {}; addEventListener(t: string, f: any) { this.h[t] = f; } close() {} }
    const s = await comfyProgressSocket('http://127.0.0.1:8188', 'x', DeadWs);
    assert.equal(s.latest('P1'), undefined);
    const none = await comfyProgressSocket('http://127.0.0.1:8188', 'x', undefined as any);
    assert.equal(none.latest('P1'), undefined);
  });
  test('Forge/A1111 progress comes from /sdapi/v1/progress and stops with the request', async () => {
    const got: JobProgress[] = [];
    const urls: string[] = [];
    const fake: any = async (u: string) => { urls.push(u); return { json: async () => ({ progress: 0.45, eta_relative: 7.6, state: { sampling_step: 9, sampling_steps: 20 } }) }; };
    await withProgress((p) => got.push(p), async () => {
      const stop = a1111ProgressWhile('http://127.0.0.1:7860', 'Forge', fake, 20);
      await new Promise((r) => setTimeout(r, 75));
      stop();
    });
    const n = got.length;
    assert.ok(n >= 2, 'several readings');
    assert.deepEqual({ ...got[0], elapsedS: 0 }, { engine: 'Forge', elapsedS: 0, step: 9, steps: 20, percent: 45, etaS: 8 });
    assert.match(urls[0], /\/sdapi\/v1\/progress\?skip_current_image=true$/);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(got.length, n, 'no readings after stop');
  });
  test('without a listener the WebUI is not polled at all', async () => {
    let calls = 0;
    const stop = a1111ProgressWhile('http://x', 'Forge', (async () => { calls++; return { json: async () => ({}) }; }) as any, 5);
    await new Promise((r) => setTimeout(r, 30)); stop();
    assert.equal(calls, 0);
  });
});
