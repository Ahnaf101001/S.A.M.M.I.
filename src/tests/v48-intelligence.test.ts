// v4.8 intelligence upgrade: canonical identity, self-documentation RAG (sammi_help), custom Ollama model with fallback,
// multilingual tool routing and the approval gate end to end.
import './_env-v41';
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { chunkMarkdown, searchKnowledge, knowledgeContext, isSelfHelpQuestion, loadKnowledge, knowledgeFiles } from '../main/knowledge';
import { routeIntent } from '../main/router';
import { createRegistry } from '../main/tools';
import { MULTILINGUAL_EXAMPLES } from '../main/tools/multilingual';
import { selectTools, Agent, IDENTITY } from '../main/agent';
import { ApprovalGate } from '../main/approval';
import { ollamaFallbackModel, SAMMI_LOCAL_MODEL, SAMMI_LOCAL_BASE, DEFAULT_SETTINGS } from '../main/config';
import { ollama, effectiveModel, resetModelFallback } from '../main/providers/ollama';
import { modelSizeB, isSmallModel } from '../main/agent';
import { setLoggerQuiet } from '../main/logger';
import { paths } from '../main/paths';
import type { HudEvent } from '../shared/types';

setLoggerQuiet(true);
const FULL = 'Sophisticated Adaptive Multimodal Machine Intelligence';

describe('v4.8 canonical identity', () => {
  test('every prompt carries the exact full name, the creator and the three modes', () => {
    const agent = new Agent({ registry: createRegistry(), gate: new ApprovalGate(5), emit: () => {} });
    for (const p of [IDENTITY, agent.smallPrompt('en'), agent.systemPrompt('en'), agent.smallPrompt('bn')]) {
      assert.ok(p.includes(`"${FULL}"`), 'full name');
      assert.match(p, /created by Ahnaf Khan Sadaf/);
      assert.match(p, /Offline[\s\S]*Hybrid[\s\S]*Online/);
      assert.match(p, /never invent another expansion/);
    }
    assert.match(agent.smallPrompt('en'), /sammi_help/);
    assert.match(agent.systemPrompt('en'), /sammi_help/);
  });
  test('Modelfile bakes the same identity, keeps the :3b tag rule and 4 GB parameters', () => {
    const mf = fs.readFileSync(path.join(paths.root, 'ollama', 'Modelfile'), 'utf8');
    assert.match(mf, /^FROM qwen2\.5:3b$/m);
    assert.ok(mf.includes(FULL));
    assert.match(mf, /^PARAMETER num_ctx 4096$/m);
    assert.match(mf, /^PARAMETER temperature 0\.4$/m);
    assert.match(mf, /sammi_help/);
  });
});

describe('v4.8 custom Ollama model with automatic fallback', () => {
  test('default model is the custom one and is still treated as a small (3 B) model', () => {
    assert.equal(DEFAULT_SETTINGS.models.ollama, SAMMI_LOCAL_MODEL);
    assert.equal(modelSizeB(SAMMI_LOCAL_MODEL), 3);
    assert.equal(isSmallModel(SAMMI_LOCAL_MODEL), true);
    assert.equal(ollamaFallbackModel(SAMMI_LOCAL_MODEL), SAMMI_LOCAL_BASE);
    assert.equal(ollamaFallbackModel('qwen2.5:3b'), null);
    assert.equal(ollamaFallbackModel('llama3.2:3b'), null);
  });

  const realFetch = globalThis.fetch;
  after(() => { globalThis.fetch = realFetch; resetModelFallback(); });
  test('a missing sammi-qwen2.5:3b falls back to qwen2.5:3b once, then goes straight to the base model', async () => {
    resetModelFallback();
    const asked: string[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      asked.push(body.model);
      if (body.model === SAMMI_LOCAL_MODEL) return new Response(`{"error":"model '${SAMMI_LOCAL_MODEL}' not found"}`, { status: 404 });
      return new Response(JSON.stringify({ message: { role: 'assistant', content: 'hi' }, done: true }) + '\n', { status: 200 });
    }) as typeof fetch;
    const warn = console.warn; console.warn = () => {};
    try {
      const r1 = await ollama.chat({ model: SAMMI_LOCAL_MODEL, messages: [{ role: 'user', content: 'hello' }] });
      assert.equal(r1.content, 'hi');
      assert.deepEqual(asked, [SAMMI_LOCAL_MODEL, SAMMI_LOCAL_BASE]);
      assert.equal(effectiveModel(SAMMI_LOCAL_MODEL), SAMMI_LOCAL_BASE);
      await ollama.chat({ model: SAMMI_LOCAL_MODEL, messages: [{ role: 'user', content: 'again' }] });
      assert.deepEqual(asked.slice(2), [SAMMI_LOCAL_BASE], 'no second 404');
    } finally { console.warn = warn; }
  });
  test('a missing stock model still reports the pull command (no silent substitution)', async () => {
    globalThis.fetch = (async () => new Response('{"error":"not found"}', { status: 404 })) as typeof fetch;
    await assert.rejects(ollama.chat({ model: 'llama3.2:3b', messages: [{ role: 'user', content: 'x' }] }), /ollama pull llama3\.2:3b/);
  });
});

describe('v4.8 self-documentation RAG (Guide + README → sammi_help)', () => {
  test('chunker splits on headings, ignores # lines inside code fences, strips images and links', () => {
    const md = '# Guide\n\nIntro text that is long enough to keep as a chunk here.\n\n## Install\n\n```powershell\n# not a heading\nnpm install\n```\n\nRun the [installer](x.exe) ![shot](a.png) and wait for it to finish.\n\n### Voice\n\nPress Alt+Space to talk to S.A.M.M.I. with push-to-talk.';
    const c = chunkMarkdown(md, 'g.md');
    assert.deepEqual(c.map((x) => x.heading), ['Guide', 'Guide › Install', 'Guide › Install › Voice']);
    assert.match(c[1].text, /# not a heading/);
    assert.doesNotMatch(c[1].text, /!\[|\]\(/);
  });
  test('the real Guide is indexed (installation, start/stop and user manual) and README is included', () => {
    const files = knowledgeFiles().map((f) => path.basename(f));
    for (const f of ['SAMMI_Installation_Guide.md', 'SAMMI_Start_and_Stop_System_Guide.md', 'SAMMI_User_Manual.md', 'README.md']) assert.ok(files.includes(f), f);
    assert.ok(loadKnowledge().length > 60, `only ${loadKnowledge().length} chunks`);
  });
  const cases: [string, RegExp][] = [
    ['How do I turn on the wake word?', /wake word/i],
    ['How do I stop S.A.M.M.I. completely?', /stop/i],
    ['How do I install the Android phone app?', /android|phone/i],
    ['What does Hybrid mode do?', /network modes|hybrid/i],
    ['sammi er wake word kivabe chalu korbo?', /wake word/i],
    ['How do I build the installer myself?', /installer/i],
  ];
  for (const [q, want] of cases) {
    test(`retrieves the right section: "${q}"`, () => {
      const hits = searchKnowledge(q, 3);
      assert.ok(hits.length, 'no hits');
      assert.ok(hits.some((h) => want.test(h.heading) || want.test(h.text.slice(0, 400))), `top: ${hits.map((h) => h.heading).join(' | ')}`);
    });
  }
  test('context block is numbered, labelled and bounded', () => {
    const ctx = knowledgeContext(searchKnowledge('wake word', 3), 1500);
    assert.match(ctx, /^\[1\] SAMMI /);
    assert.ok(ctx.length <= 1500);
  });
  test('sammi_help tool is Tier 1, works offline (memory domain) and answers from the manual', async () => {
    const reg = createRegistry();
    const t = reg.get('sammi_help')!;
    assert.equal(reg.tierOf('sammi_help', { question: 'x' }), 1);
    assert.equal(t.domain, 'memory');
    const r = await t.run({ question: 'How do I turn on the wake word?' }, { note: () => {}, cite: () => {} });
    assert.equal(r.ok, true);
    assert.match(r.summary, /answer from these only/);
    assert.match(r.summary, /wake word/i);
    assert.ok(r.say && r.say.length < 300);
  });
});

describe('v4.8 routing: self-help questions vs real commands', () => {
  const help = ['How do I turn on the wake word?', 'How can I change your voice?', 'Sammy, how do I install you on another PC?', 'Why is S.A.M.M.I. not working offline?',
    'sammi er wake word kivabe chalu korbo?', 'tomake kivabe offline e chalabo?', 'স্যামি কীভাবে বন্ধ করব?', 'Where are your logs?', 'How do I connect the phone app to Sammy?'];
  for (const q of help) test(`→ sammi_help: "${q}"`, () => { assert.equal(isSelfHelpQuestion(q), true); assert.equal(routeIntent(q)?.tool, 'sammi_help'); });
  const notHelp: [string, string | null][] = [
    ['open settings', 'open_app'], ['can you open settings?', 'open_app'], ['Sammy, turn on dark mode', 'toggle_system_setting'], ['why is my pc so slow', 'memory_report'],
    ['how do I install Python on Windows?', null], ['what is the capital of France?', null], ['set volume to 30', 'set_volume'], ['remind me to stop the oven in 5 minutes', 'create_reminder'],
  ];
  for (const [q, tool] of notHelp) test(`not a manual look-up: "${q}"`, () => { assert.equal(isSelfHelpQuestion(q) && routeIntent(q)?.tool === 'sammi_help', false); assert.equal(routeIntent(q)?.tool ?? null, tool); });
  test('Bangla "who is eating RAM" goes to the memory report, plain RAM status to telemetry', () => {
    assert.equal(routeIntent('র‍্যাম কে খাচ্ছে?')?.tool, 'memory_report');
    assert.equal(routeIntent('কোন অ্যাপ এত র‍্যাম নিচ্ছে?')?.tool, 'memory_report');
    assert.equal(routeIntent('র‍্যাম')?.tool, 'system_telemetry');
  });
});

describe('v4.8 multilingual tool selection', () => {
  const reg = createRegistry();
  test('every registered tool has at least one Bangla or Banglish example', () => {
    const banglish = /\b(koro|kholo|ki|koto|ache|amar|dao|bondho|chalu|mone|khujo|dekho|baje|kemon|niye|banao|poro|likho|chalao|bolo|jao|tomake|kivabe|e)\b/i;
    const missing = reg.list().filter((t) => !t.examples.some((e) => /[\u0980-\u09ff]/.test(e) || banglish.test(e))).map((t) => t.name);
    assert.deepEqual(missing, []);
  });
  test('the example table names only real tools', () => {
    const names = new Set(reg.names());
    assert.deepEqual(Object.keys(MULTILINGUAL_EXAMPLES).filter((n) => !names.has(n)), []);
  });
  test('Bangla words with vowel signs / র‍্য conjuncts are tokenised whole (memory_report offered for "র‍্যাম কে খাচ্ছে")', () => {
    assert.ok(selectTools('র‍্যাম কে খাচ্ছে?', reg.list(), 8).some((t) => t.name === 'memory_report'));
    assert.ok(selectTools('chobita 4K koro', reg.list(), 8).some((t) => t.name === 'upscale_image'));
  });
  test('sammi_help is always offered for self-help questions, even in the 8-tool small-model budget', () => {
    const offered = selectTools('How do I change your voice?', reg.list(), 8);
    assert.ok(offered.some((t) => t.name === 'sammi_help'));
    assert.ok(offered.length <= 8);
    assert.ok(!selectTools('what is the weather in Dhaka', reg.list(), 8).some((t) => t.name === 'sammi_help'));
  });
  test('volume/brightness "action" parameters explain set vs up/down (3 B models picked "down" for "volume to 30")', () => {
    for (const n of ['set_volume', 'set_brightness']) assert.match(reg.get(n)!.parameters.properties.action.description, /set = go to an exact level/);
  });
});

describe('v4.8 approval gate end to end on the real registry', () => {
  test('forget everything is Tier 2, forgetting one fact is Tier 1', () => {
    const reg = createRegistry();
    assert.equal(reg.tierOf('forget_preference', { query: '*' }), 2);
    assert.equal(reg.tierOf('forget_preference', { query: 'coffee' }), 1);
  });
  test('voice "delete my temp files" parks at the gate, is read back, and never runs when the user says no', async () => {
    const reg = createRegistry();
    let ran = false;
    const orig = reg.get('clean_temp_files')!;
    const run = orig.run;
    orig.run = async (a, c) => { if (a.action === 'clean') ran = true; return a.action === 'clean' ? { ok: true, summary: 'cleaned' } : run(a, c); };
    const gate = new ApprovalGate(5);
    const events: HudEvent[] = [];
    const agent = new Agent({ registry: reg, gate, emit: (e) => events.push(e), availability: () => ({ ollama: false, gemini: false, openai: false, anthropic: false, llamacpp: false, internet: false }) });
    try {
      const p = agent.handle('delete my temp files', 'voice');
      await new Promise((r) => setTimeout(r, 50));
      const req = events.find((e) => e.type === 'approval');
      assert.ok(req, 'approval requested');
      assert.match(JSON.stringify(req), /temp/i);
      assert.equal(ran, false, 'nothing ran before the answer');
      await agent.handle('no', 'voice');
      await p;
      assert.equal(ran, false, 'denied → never executed');
    } finally { orig.run = run; }
  });
  test('a read-only voice question runs straight away with no approval prompt', async () => {
    const reg = createRegistry();
    const gate = new ApprovalGate(5);
    const events: HudEvent[] = [];
    const agent = new Agent({ registry: reg, gate, emit: (e) => events.push(e), availability: () => ({ ollama: false, gemini: false, openai: false, anthropic: false, llamacpp: false, internet: false }) });
    await agent.handle('How do I turn on the wake word?', 'voice');
    assert.equal(events.filter((e) => e.type === 'approval').length, 0);
    const said = events.filter((e) => e.type === 'speak').map((e: any) => e.payload.text).join(' ');
    assert.match(said, /manual|wake/i);
  });
});

import { tempAlertDecision, type TempAlertState } from '../main/scheduler';
describe('v4.8 thermal watchdog hysteresis', () => {
  const m = 60_000;
  test('GPU hovering at its limit for an hour: one alert, then one 30-minute reminder', () => {
    const st: TempAlertState = { armed: true, lastAt: 0, coolSince: 0 }; const t = 10_000_000; let sent = 0;
    for (let k = 0; k <= 59; k += 0.5) if (tempAlertDecision(st, k % 1 ? 84 : 86, 85, t + k * m)) sent++; // flickers 84/86 °C
    assert.equal(sent, 2);
  });
  test('re-arms only after staying 5 °C below the limit for 2 minutes', () => {
    const st: TempAlertState = { armed: true, lastAt: 0, coolSince: 0 }; const t = 10_000_000;
    assert.equal(tempAlertDecision(st, 90, 85, t), true);
    tempAlertDecision(st, 79, 85, t + 1 * m);                  // brief dip …
    assert.equal(tempAlertDecision(st, 88, 85, t + 1.5 * m), false, 'a 30 s dip does not re-arm');
    tempAlertDecision(st, 78, 85, t + 2 * m); tempAlertDecision(st, 78, 85, t + 4.1 * m); // … sustained cool-down
    assert.equal(tempAlertDecision(st, 87, 85, t + 5 * m), true, 'new episode alerts again');
  });
});
