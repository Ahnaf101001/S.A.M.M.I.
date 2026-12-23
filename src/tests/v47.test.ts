// v4.7: service orchestration, llama.cpp management, thermal/RAM hold (no reload oscillation), provider errors,
// Gemini model registry, small-model detection and the outpaint seam pass. All pure logic: no servers are started.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { planServices, ServiceOrchestrator, backoffMs, RestartBudget, type ServiceAdapter, type PlanInput } from '../main/services';
import { NO_HOLD, holdPolicy, startHold, holdStep, canAutoWarm, cpuOnlyNow, preloadFits } from '../main/thermal';
import { buildLlamaArgs, nextGpuLayers, fitMargin, aliasFor, parseOffload, discoverLlama, resolveOllamaGguf, blobDigest } from '../main/llamaserver';
import { classifyProviderError, classifyThrown, pickGeminiModel, ProviderHealthBook } from '../main/providerHealth';
import { modelSizeB, isSmallModel } from '../main/agent';
import { comfyMaskedGraph } from '../main/media/local';

const base: PlanInput = { mode: 'hybrid', provider: 'ollama', sttProvider: 'local', hasCloudKey: true, llamaInstalled: true, llamaManage: true, remoteEnabled: false, imageAutoStart: true };

describe('v4.7 service plan per mode and provider', () => {
  test('Offline needs Ollama and local speech; llama.cpp only when chosen', () => {
    const p = planServices({ ...base, mode: 'offline' });
    assert.equal(p.ollama.required, true); assert.equal(p.stt.required, true); assert.equal(p.llamacpp.required, false);
  });
  test('choosing llama.cpp (installed, managed) does not also require Ollama — no duplicate model', () => {
    const p = planServices({ ...base, provider: 'llamacpp', mode: 'offline' });
    assert.equal(p.llamacpp.required, true); assert.equal(p.ollama.required, false);
  });
  test('llama.cpp chosen but not installed or not managed is not started', () => {
    assert.equal(planServices({ ...base, provider: 'llamacpp', llamaInstalled: false }).llamacpp.required, false);
    assert.equal(planServices({ ...base, provider: 'llamacpp', llamaManage: false }).llamacpp.required, false);
    assert.equal(planServices({ ...base, provider: 'llamacpp', llamaManage: false, mode: 'offline' }).ollama.required, true);
  });
  test('Online with a cloud provider and key needs no local model; without a key it falls back', () => {
    assert.equal(planServices({ ...base, mode: 'online', provider: 'gemini' }).ollama.required, false);
    assert.equal(planServices({ ...base, mode: 'online', provider: 'gemini', hasCloudKey: false }).ollama.required, true);
  });
  test('local STT is skipped only in Online mode with cloud speech recognition', () => {
    assert.equal(planServices({ ...base, mode: 'online', sttProvider: 'openai' }).stt.required, false);
    assert.equal(planServices({ ...base, mode: 'offline', sttProvider: 'openai' }).stt.required, true);
  });
  test('TTS and image engine are on demand; companion follows the setting', () => {
    const p = planServices(base);
    assert.equal(p.tts.onDemand, true); assert.equal(p.image.onDemand, true); assert.equal(p.companion.required, false);
    assert.equal(planServices({ ...base, remoteEnabled: true }).companion.required, true);
  });
});

function fake(id: any, o: Partial<{ installed: boolean; healthy: boolean; owned: boolean; startOk: boolean; restartOnCrash: boolean; release: boolean }> = {}) {
  const st = { healthy: o.healthy ?? false, owned: o.owned ?? false, starts: 0, stops: 0 };
  const a: ServiceAdapter = {
    id, name: id, installed: () => o.installed ?? true, health: async () => ({ ok: st.healthy }),
    start: async () => { st.starts++; if (o.startOk === false) return { ok: false, error: 'boom' }; st.healthy = true; st.owned = true; return { ok: true }; },
    stop: async () => { st.stops++; st.healthy = false; st.owned = false; },
    owned: () => st.owned, restartOnCrash: o.restartOnCrash ?? true, releaseWhenUnneeded: o.release ?? true,
  };
  return { a, st };
}
const planWith = (req: Record<string, boolean>) => () => {
  const p: any = planServices(base);
  for (const k of Object.keys(p)) p[k] = { ...p[k], required: !!req[k], onDemand: false };
  return p;
};

describe('v4.7 orchestrator', () => {
  test('starts what the plan needs, reuses a healthy external service, and marks ownership', async () => {
    const ol = fake('ollama', { healthy: true }); // already running, not ours
    const ll = fake('llamacpp');
    const o = new ServiceOrchestrator([ol.a, ll.a], planWith({ ollama: true, llamacpp: true }));
    const snap = await o.reconcile('test');
    assert.equal(ol.st.starts, 0, 'healthy external Ollama is reused, not started again');
    assert.equal(ll.st.starts, 1);
    assert.equal(snap.find((r) => r.id === 'ollama')!.owner, 'external');
    assert.equal(snap.find((r) => r.id === 'llamacpp')!.owner, 'sammi');
    assert.equal(snap.find((r) => r.id === 'llamacpp')!.state, 'healthy');
  });
  test('a failed start is reported once and not retried in a loop', async () => {
    const ll = fake('llamacpp', { startOk: false });
    const notes: string[] = [];
    const o = new ServiceOrchestrator([ll.a], planWith({ llamacpp: true }));
    o.note = (m) => notes.push(m);
    await o.reconcile(); await o.reconcile(); await o.check();
    assert.equal(ll.st.starts, 1);
    assert.equal(o.get('llamacpp')!.state, 'failed');
    assert.equal(notes.length, 1);
    await o.retry('llamacpp');
    assert.equal(ll.st.starts, 2, 'Retry clears the failed state and tries again');
  });
  test('releases an owned service the plan no longer needs (provider switch), never an external one', async () => {
    let need = true;
    const ll = fake('llamacpp');
    const ext = fake('stt', { healthy: true });
    const o = new ServiceOrchestrator([ll.a, ext.a], () => planWith({ llamacpp: need, stt: false })());
    await o.reconcile();
    need = false;
    await o.reconcile('provider changed');
    assert.equal(ll.st.stops, 1);
    assert.equal(ext.st.stops, 0, 'external service untouched');
  });
  test('crash of an owned service is restarted with back-off, within a budget', async () => {
    const ll = fake('llamacpp');
    const o = new ServiceOrchestrator([ll.a], planWith({ llamacpp: true }));
    o.note = () => {};
    await o.reconcile();
    ll.st.healthy = false; // crash
    await o.check(); // waits backoffMs(0) = 2 s, then restarts
    assert.equal(ll.st.starts, 2);
    assert.equal(o.get('llamacpp')!.restarts, 1);
    assert.equal(o.get('llamacpp')!.state, 'healthy');
  });
  test('back-off grows and is capped; the budget stops restarts after 3 in 10 minutes', () => {
    assert.deepEqual([0, 1, 2, 3, 10].map(backoffMs), [2000, 4000, 8000, 16000, 60000]);
    const b = new RestartBudget(3, 600_000);
    for (let i = 0; i < 3; i++) { assert.equal(b.allow(), true); b.record(); }
    assert.equal(b.allow(), false);
  });
  test('a released service ends as "disabled", not stuck in "stopping" (regression)', async () => {
    let need = true;
    const ll = fake('llamacpp');
    const o = new ServiceOrchestrator([ll.a], () => planWith({ llamacpp: need })());
    o.note = () => {};
    await o.reconcile(); need = false; await o.reconcile();
    assert.equal(o.get('llamacpp')!.state, 'disabled');
    need = true; await o.reconcile();
    assert.equal(o.get('llamacpp')!.state, 'healthy');
  });
  test('snapshots are copies: the Services panel cannot change orchestrator records (regression)', async () => {
    const ll = fake('llamacpp');
    const o = new ServiceOrchestrator([ll.a], planWith({ llamacpp: true }));
    await o.reconcile();
    const snap = o.snapshot(); snap[0].ramMB = 999; snap[0].state = 'failed';
    assert.equal(o.get('llamacpp')!.ramMB, undefined); assert.equal(o.get('llamacpp')!.state, 'healthy');
  });
  test('shutdown stops only owned services, in reverse order, and stops monitoring', async () => {
    const order: string[] = [];
    const mk = (id: any, owned: boolean): ServiceAdapter => ({ id, name: id, installed: () => true, health: async () => ({ ok: true }), owned: () => owned, stop: async () => { order.push(id); } });
    const o = new ServiceOrchestrator([mk('ollama', true), mk('llamacpp', false), mk('stt', true)], planWith({}));
    const done = await o.stopOwned();
    assert.deepEqual(order, ['stt', 'ollama']);
    assert.deepEqual(done, ['stt', 'ollama']);
    assert.equal(o.stopped, true);
  });
});

describe('v4.7 thermal / RAM hold (fixes unload→reload oscillation)', () => {
  const p = holdPolicy(78, 90);
  test('no automatic warm-up during a hold', () => {
    assert.equal(canAutoWarm(NO_HOLD), true);
    assert.equal(canAutoWarm(startHold('thermal')), false);
    assert.equal(canAutoWarm(startHold('ram')), false);
  });
  test('a brief dip below the limit does not release (hysteresis + stable time + minimum hold)', () => {
    const t0 = 1_000_000;
    let h = startHold('thermal', t0);
    let r = holdStep(h, { gpuTemp: 76 }, p, t0 + 200_000); h = r.hold; // below limit but not below 70
    assert.equal(r.released, false); assert.equal(h.coolSince, 0);
    r = holdStep(h, { gpuTemp: 69 }, p, t0 + 210_000); h = r.hold; assert.equal(r.released, false);
    r = holdStep(h, { gpuTemp: 72 }, p, t0 + 240_000); h = r.hold; assert.equal(r.released, false); assert.equal(h.coolSince, 0, 'warming again resets the cool timer');
    r = holdStep(h, { gpuTemp: 68 }, p, t0 + 250_000); h = r.hold;
    r = holdStep(h, { gpuTemp: 67 }, p, t0 + 309_000); assert.equal(r.released, false);
    r = holdStep(r.hold, { gpuTemp: 67 }, p, t0 + 311_000); assert.equal(r.released, true);
  });
  test('minimum hold applies even if it cools at once', () => {
    const t0 = 0; let h = startHold('thermal', t0);
    for (let t = 1000; t < 180_000; t += 5000) { const r = holdStep(h, { gpuTemp: 50 }, p, t); assert.equal(r.released, false); h = r.hold; }
    assert.equal(holdStep(h, { gpuTemp: 50 }, p, 181_000).released, true);
  });
  test('RAM hold releases only below alert − 5 % and after 30 s', () => {
    const h = startHold('ram', 0);
    assert.equal(holdStep(h, { ramPct: 86 }, p, 60_000).released, false);
    assert.equal(holdStep(h, { ramPct: 80 }, p, 10_000).released, false);
    assert.equal(holdStep(h, { ramPct: 80 }, p, 31_000).released, true);
  });
  test('questions during a heat hold run on the CPU until the GPU is below the resume temperature', () => {
    const h = startHold('thermal');
    assert.equal(cpuOnlyNow(h, 75, p), true);
    assert.equal(cpuOnlyNow(h, 69, p), false);
    assert.equal(cpuOnlyNow(NO_HOLD, 90, p), false);
  });
});

describe('v4.7 llama.cpp management', () => {
  const cfg = { exe: 'x', model: 'm.gguf', port: 8090, ctx: 8192, alias: 'qwen2.5-3b', gpuLayers: 'auto', fitMarginMiB: 1024 };
  test('arguments: localhost only, restricted CORS, no web UI, no API key on the command line', () => {
    const a = buildLlamaArgs(cfg);
    assert.equal(a[a.indexOf('--host') + 1], '127.0.0.1');
    assert.equal(a[a.indexOf('--cors-origins') + 1], 'localhost');
    assert.ok(a.includes('--no-webui') && a.includes('--jinja'));
    assert.ok(!a.includes('--api-key'), 'the key travels in LLAMA_API_KEY, never in argv (visible to other processes)');
    assert.deepEqual(a.slice(a.indexOf('-ngl'), a.indexOf('-ngl') + 6), ['-ngl', 'auto', '--fit', 'on', '--fit-target', '1024']);
  });
  test('fixed layer counts turn automatic fitting off', () => {
    const a = buildLlamaArgs({ ...cfg, gpuLayers: '0' });
    assert.deepEqual(a.slice(a.indexOf('-ngl')), ['-ngl', '0', '--fit', 'off']);
  });
  test('out-of-memory ladder: auto → auto with more headroom → 16 → CPU', () => {
    assert.deepEqual([0, 1, 2, 3].map((i) => nextGpuLayers('auto', i).gpuLayers), ['auto', 'auto', '16', '0']);
    assert.ok(nextGpuLayers('auto', 1).marginBoost > 0);
  });
  test('VRAM headroom follows the thermal mode; a configured margin wins', () => {
    assert.equal(fitMargin('performance'), 640); assert.equal(fitMargin('balanced'), 1024); assert.equal(fitMargin('cool'), 1536);
    assert.equal(fitMargin('cool', 800), 800);
  });
  test('alias, offload parsing and digests', () => {
    assert.equal(aliasFor('qwen2.5:3b', ''), 'qwen2.5-3b');
    assert.equal(aliasFor('', 'C:/m/sha256-5ee4f07cdb9beadbbb293e85803c569b'), 'local-gguf');
    assert.deepEqual(parseOffload('load_tensors: offloaded 20/37 layers to GPU\nload_tensors: offloaded 37/37 layers to GPU'), { gpu: 37, total: 37 });
    assert.equal(blobDigest('C:/x/blobs/sha256-' + 'a'.repeat(64)), 'sha256:' + 'a'.repeat(64));
  });
  test('discovery requires the CUDA DLL set before reporting a GPU build', () => {
    const dir = 'D:/llama';
    const files = ['llama-server.exe', 'ggml-cuda.dll', 'cudart64_13.dll'];
    const ex = (p: string) => p.replace(/\\/g, '/') === dir + '/llama-server.exe' || p.replace(/\\/g, '/') === dir;
    const r1 = discoverLlama([dir], ex as any, (() => files) as any);
    assert.ok(r1); assert.equal(r1!.cuda, false, 'cublas missing → CPU');
    const r2 = discoverLlama([dir], ex as any, (() => [...files, 'cublas64_13.dll']) as any);
    assert.equal(r2!.cuda, true);
    assert.equal(discoverLlama([dir], () => false, () => []), null);
  });
  test('maps an Ollama model name to its GGUF blob through the manifest', () => {
    const md = 'M';
    const digest = 'sha256:' + 'b'.repeat(64);
    const manifest = JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.license', digest: 'sha256:' + 'c'.repeat(64) }, { mediaType: 'application/vnd.ollama.image.model', digest, size: 1234 }] });
    const want = path.join(md, 'manifests', 'registry.ollama.ai', 'library', 'qwen2.5', '3b');
    const r = resolveOllamaGguf('qwen2.5:3b', md, (p) => { if (p !== want) throw new Error('nope ' + p); return manifest; }, () => ({ size: 1234 }) as any);
    assert.ok(r); assert.equal(r!.digest, digest); assert.ok(r!.path.endsWith('sha256-' + 'b'.repeat(64)));
    assert.equal(resolveOllamaGguf('missing:1b', md, () => { throw new Error('ENOENT'); }), null);
  });
});

describe('v4.7 provider errors and health', () => {
  test('OpenAI insufficient_quota → friendly message with the billing link, not retryable', () => {
    const c = classifyProviderError('openai', 429, '{"error":{"message":"You exceeded your current quota","type":"insufficient_quota","code":"insufficient_quota"}}');
    assert.equal(c.kind, 'quota'); assert.equal(c.retryable, false);
    assert.ok(c.message.includes('https://platform.openai.com/settings/organization/billing'));
  });
  test("OpenAI's 'no credits remaining' wording (TTS endpoint) is a quota problem", () => {
    const c = classifyProviderError('openai', 429, '{"error":{"message":"You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/b');
    assert.equal(c.kind, 'quota');
  });
  test('Gemini 503 high demand is reported as overload, naming the model', () => {
    const c = classifyProviderError('gemini', 503, '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}', 'gemini-3.8-flash');
    assert.equal(c.kind, 'server'); assert.ok(/overloaded/.test(c.message) && c.message.includes('gemini-3.8-flash'));
  });
  test('a plain 429 rate limit is not reported as a billing problem', () => {
    const c = classifyProviderError('openai', 429, '{"error":{"message":"Rate limit reached for requests","type":"requests","code":"rate_limit_exceeded"}}');
    assert.equal(c.kind, 'rate-limit');
  });
  test('Gemini 404 for a retired model → model-unavailable with the suggested replacement', () => {
    const c = classifyProviderError('gemini', 404, '{"error":{"code":404,"message":"models/gemini-2.5-flash is not found for API version v1beta. Please use models/gemini-3.5-flash-lite instead.","status":"NOT_FOUND"}}', 'gemini-2.5-flash');
    assert.equal(c.kind, 'model-unavailable'); assert.equal(c.suggestedModel, 'gemini-3.5-flash-lite');
  });
  test('Anthropic credit balance → quota; 401 → auth; network failures classified', () => {
    assert.equal(classifyProviderError('anthropic', 400, '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}').kind, 'quota');
    assert.equal(classifyProviderError('anthropic', 401, '{"error":{"type":"authentication_error"}}').kind, 'auth');
    assert.equal(classifyThrown('gemini', Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } })).kind, 'network');
  });
  test('a quota failure pauses background TTS/STT use of that provider for 15 minutes', () => {
    const b = new ProviderHealthBook();
    b.fail('openai', { kind: 'quota', message: 'x', retryable: false });
    assert.equal(b.pausedForBackground('openai'), true);
    assert.equal(b.pausedForBackground('openai', Date.now() + 16 * 60_000), false);
    assert.equal(b.pausedForBackground('gemini'), false);
  });
});

describe('v4.7 Gemini model registry', () => {
  const live = [
    { name: 'gemini-3.5-flash', methods: ['generateContent'] }, { name: 'gemini-3.5-flash-lite', methods: ['generateContent'] },
    { name: 'gemini-3.5-pro', methods: ['generateContent'] }, { name: 'gemini-3.0-flash', methods: ['generateContent'] },
    { name: 'gemini-3.6-flash-preview', methods: ['generateContent'] }, { name: 'gemini-3.5-flash-image', methods: ['generateContent'] },
    { name: 'text-embedding-005', methods: ['embedContent'] },
  ];
  test('keeps a configured model that is still listed', () => {
    assert.deepEqual(pickGeminiModel('gemini-3.0-flash', live).changed, false);
  });
  test('a retired model is replaced by the newest stable one of the same family (never preview/image)', () => {
    const r = pickGeminiModel('gemini-2.5-flash', live);
    assert.equal(r.changed, true); assert.equal(r.model, 'gemini-3.5-flash');
    assert.equal(pickGeminiModel('gemini-2.5-flash-lite', live).model, 'gemini-3.5-flash-lite');
    assert.equal(pickGeminiModel('gemini-2.5-pro', live).model, 'gemini-3.5-pro');
  });
  test("Google's suggested replacement wins over the newest of the family", () => {
    assert.equal(pickGeminiModel('gemini-2.5-flash', live, new Set(['gemini-2.5-flash']), 'gemini-3.5-flash-lite').model, 'gemini-3.5-flash-lite');
    assert.equal(pickGeminiModel('gemini-2.5-flash', live, new Set(), 'gemini-9-not-listed').model, 'gemini-3.5-flash', 'an unlisted suggestion is ignored');
  });
  test('a listed model that answered 404 is skipped', () => {
    assert.equal(pickGeminiModel('gemini-3.5-flash', live, new Set(['gemini-3.5-flash'])).model, 'gemini-3.0-flash');
  });
});

describe('v4.7 small local models get a focused prompt', () => {
  test('parameter size from model names', () => {
    assert.equal(modelSizeB('qwen2.5:3b'), 3); assert.equal(modelSizeB('llama3.2:1b'), 1); assert.equal(modelSizeB('qwen2.5-3b'), 3);
    assert.equal(modelSizeB('mistral-nemo:12b'), 12); assert.equal(modelSizeB('gemma3:4b-it-qat'), 4); assert.equal(modelSizeB('gpt-4o'), null);
    assert.equal(isSmallModel('qwen2.5:3b'), true); assert.equal(isSmallModel('qwen2.5:7b'), false); assert.equal(isSmallModel('claude-sonnet-5-5'), false);
  });
});

describe('v4.7 outpaint seam pass', () => {
  const R = { prompt: 'p', negative: 'n', aspect: '1:1' as const, width: 768, height: 512, steps: 20, seed: 5 };
  const pad = { left: 128, top: 0, right: 128, bottom: 0 };
  test('re-samples a feathered band around the boundary at low denoise and composites it back', () => {
    const g = comfyMaskedGraph('DreamShaper_8_pruned.safetensors', 'outpaint', { src: 's.png' }, R as any, 1, { width: 768, height: 512 }, { pad });
    assert.equal(g['40'].class_type, 'GrowMask'); assert.ok(g['40'].inputs.expand > 0);
    assert.equal(g['41'].inputs.expand, -g['40'].inputs.expand);
    assert.equal(g['42'].inputs.operation, 'subtract');
    assert.equal(g['48'].inputs.denoise, 0.4);
    assert.deepEqual(g['48'].inputs.latent_image, ['47', 0]);
    assert.deepEqual(g['50'].inputs.destination, ['24', 0]);
    assert.deepEqual(g['9'].inputs.images, ['50', 0]);
  });
  test('can be switched off; inpaint is unchanged', () => {
    const off = comfyMaskedGraph('m.safetensors', 'outpaint', { src: 's.png' }, R as any, 1, { width: 768, height: 512 }, { pad, seamFix: false });
    assert.equal(off['48'], undefined); assert.deepEqual(off['9'].inputs.images, ['24', 0]);
    const inp = comfyMaskedGraph('m.safetensors', 'inpaint', { src: 's.png', mask: 'k.png' }, R as any, 0.7, { width: 768, height: 512 }, {});
    assert.equal(inp['48'], undefined);
  });
});

describe('v4.7.1: pre-load only when the model fits under the RAM alert level', () => {
  const GB = 1073741824;
  test('23 Dec case: 86.9 % + 1.9 GB on 15.7 GB would cross 90 % → no pre-load', () => {
    assert.equal(preloadFits(86.9, 1.9 * GB, 15.7 * GB, 90), false);
  });
  test('plenty of room → pre-load; unknown size or reading → allowed', () => {
    assert.equal(preloadFits(60, 1.9 * GB, 15.7 * GB, 90), true);
    assert.equal(preloadFits(null, 1.9 * GB, 15.7 * GB, 90), true);
    assert.equal(preloadFits(80, 0, 15.7 * GB, 90), true);
  });
});
