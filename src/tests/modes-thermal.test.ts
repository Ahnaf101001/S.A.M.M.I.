import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolveProvider, classifyIntent, toolAllowed, resolveMediaEngine, Availability } from '../main/modes';
import { PERF, ollamaPolicy, contextTier, shouldUnload } from '../main/thermal';
import { selectTools } from '../main/agent';
import { createRegistry } from '../main/tools';

const all: Availability = { ollama: true, gemini: true, openai: true, internet: true };
const localOnly: Availability = { ollama: true, gemini: false, openai: false, internet: true };
const noNet: Availability = { ollama: true, gemini: true, openai: true, internet: false };
const cloudOnly: Availability = { ollama: false, gemini: true, openai: false, internet: true };

describe('hybrid offline/online routing', () => {
  test('intent classification', () => {
    assert.equal(classifyIntent('what is my CPU temperature'), 'system');
    assert.equal(classifyIntent('open notepad'), 'system');
    assert.equal(classifyIntent('latest news about SpaceX'), 'web');
    assert.equal(classifyIntent('bitcoin price right now'), 'web');
    assert.equal(classifyIntent('create an image of a red fox'), 'media');
    assert.equal(classifyIntent('Ekta biral er chobi banao'), 'media');
    assert.equal(classifyIntent('tell me a joke'), 'chat');
  });

  test('offline mode never uses the cloud', () => {
    for (const intent of ['system', 'web', 'chat', 'media'] as const) assert.equal(resolveProvider('offline', 'gemini', all, intent).provider, 'ollama');
    assert.equal(resolveProvider('offline', 'ollama', { ...all, ollama: false }).provider, null);
    assert.match(resolveProvider('offline', 'ollama', { ...all, ollama: false }).reason, /Ollama/);
  });

  test('online mode prefers cloud, falls back to local without key/internet', () => {
    assert.equal(resolveProvider('online', 'ollama', all).provider, 'gemini');
    assert.equal(resolveProvider('online', 'openai', all).provider, 'openai');
    assert.equal(resolveProvider('online', 'gemini', localOnly).provider, 'ollama');
    assert.equal(resolveProvider('online', 'gemini', noNet).provider, 'ollama');
    assert.equal(resolveProvider('online', 'gemini', { ollama: false, gemini: false, openai: false, internet: true }).provider, null);
  });

  test('hybrid: local for system tasks, cloud for live info, preference for chat', () => {
    assert.equal(resolveProvider('hybrid', 'gemini', all, 'system').provider, 'ollama');
    assert.equal(resolveProvider('hybrid', 'ollama', all, 'web').provider, 'gemini');
    assert.equal(resolveProvider('hybrid', 'openai', all, 'web').provider, 'openai');
    assert.equal(resolveProvider('hybrid', 'ollama', localOnly, 'web').provider, 'ollama', 'no key → local + web tools');
    assert.equal(resolveProvider('hybrid', 'ollama', all, 'chat').provider, 'ollama');
    assert.equal(resolveProvider('hybrid', 'gemini', all, 'chat').provider, 'gemini');
    assert.equal(resolveProvider('hybrid', 'gemini', noNet, 'chat').provider, 'ollama', 'internet down → local');
    assert.equal(resolveProvider('hybrid', 'ollama', cloudOnly, 'system').provider, 'gemini', 'Ollama down → cloud');
  });

  test('web tools are disabled offline or without internet', () => {
    assert.equal(toolAllowed('web', 'offline', true).ok, false);
    assert.equal(toolAllowed('web', 'hybrid', false).ok, false);
    assert.equal(toolAllowed('web', 'hybrid', true).ok, true);
    assert.equal(toolAllowed('os', 'offline', false).ok, true);
    assert.equal(toolAllowed('media', 'offline', false).ok, true);
  });

  test('media engine selection', () => {
    assert.equal(resolveMediaEngine('offline', 'cloud', false, true).engine, 'local');
    assert.equal(resolveMediaEngine('hybrid', 'auto', true, true).engine, 'local');
    assert.equal(resolveMediaEngine('hybrid', 'auto', false, true).engine, 'cloud');
    assert.equal(resolveMediaEngine('online', 'auto', true, true).engine, 'cloud');
    assert.equal(resolveMediaEngine('online', 'auto', false, false).engine, null);
    assert.equal(resolveMediaEngine('hybrid', 'auto', false, false).engine, 'local', 'falls back to FFmpeg storyboard / helpful error');
  });
});

describe('thermal modes', () => {
  const base = { ollamaKeepAlive: '5m', ollamaNumCtx: 2048, gpuUnloadTempC: 80 };

  test('frame budgets: 45–60 fps active, ≤15 fps idle', () => {
    assert.equal(PERF.balanced.fps, 45);
    assert.equal(PERF.performance.fps, 60);
    assert.ok(PERF.cool.fps <= 30);
    for (const p of Object.values(PERF)) assert.ok(p.idleFps <= 15 && p.idleFps < p.fps);
    assert.ok(PERF.cool.particles < PERF.balanced.particles && PERF.balanced.particles < PERF.performance.particles);
  });

  test('ollama policy per mode', () => {
    assert.deepEqual(ollamaPolicy('balanced', base), { keepAlive: '5m', numCtx: 2048, warmOnStart: true, unloadAtC: 80 });
    const cool = ollamaPolicy('cool', base);
    assert.equal(cool.keepAlive, '1m'); assert.equal(cool.warmOnStart, false); assert.equal(cool.unloadAtC, 75);
    const perf = ollamaPolicy('performance', base);
    assert.equal(perf.keepAlive, '30m'); assert.ok(perf.numCtx >= 4096); assert.ok(perf.unloadAtC >= 85);
  });

  test('context tiers stay at 2048 for short prompts and step up in fixed tiers', () => {
    assert.equal(contextTier(2048, 2000), 2048);
    assert.equal(contextTier(2048, 6000), 4096);
    assert.equal(contextTier(2048, 20000), 8192);
    assert.equal(contextTier(2048, 1000, 4096), 4096, 'sticky: never shrinks while loaded (no reload thrash)');
    assert.equal(contextTier(2048, 999999), 16384, 'capped');
  });

  test('GPU guard unloads above the limit with a cool-down', () => {
    const pol = ollamaPolicy('balanced', base);
    const now = 1_000_000;
    assert.equal(shouldUnload(79, pol, true, 0, now), false);
    assert.equal(shouldUnload(80, pol, true, 0, now), true);
    assert.equal(shouldUnload(86, pol, false, 0, now), false, 'nothing loaded');
    assert.equal(shouldUnload(86, pol, true, now - 60_000, now), false, 'cool-down');
    assert.equal(shouldUnload(null, pol, true, 0, now), false);
  });

  test('local model gets a focused tool subset that always includes core tools', () => {
    const reg = createRegistry();
    const sub = selectTools('how much free space is on my H drive', reg.list());
    const names = sub.map((t) => t.name);
    assert.ok(sub.length <= 14);
    assert.ok(names.includes('disk_analyzer'));
    for (const core of ['web_search', 'system_telemetry', 'open_app']) assert.ok(names.includes(core), core);
    assert.ok(selectTools('make a short video of the ocean', reg.list()).some((t) => t.name === 'generate_video'));
  });
});
