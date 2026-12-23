import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { nameBanter, isAcronymQuestion, mentionsName, PERSONA, wakeAck, VOICE_STYLE, polish, isCloser } from '../main/persona';
import { stripWakeWord, parseConfirmation } from '../main/lang';
import { prosodyPlan, engineOrder } from '../main/tts';
import { ToolRegistry } from '../main/tools/registry';
import { ApprovalGate } from '../main/approval';
import { Agent } from '../main/agent';
import { RemoteServer } from '../main/remote';
import { setLoggerQuiet } from '../main/logger';
import type { HudEvent } from '../shared/types';

setLoggerQuiet(true);

describe('nickname: Sammy / Sammi / Sami / S.A.M.M.I. / স্যামি', () => {
  test('the screenshot case gets an in-character reply that embraces the nickname', () => {
    for (const t of ["You're Sammy. You're Sammy.", 'you are sammi', 'Your name is Sami!', 'Can I call you Sammy?', "I'll call you Sammy", 'Are you Sammy?', 'tumi sammy', 'তুমি স্যামি']) {
      const r = nameBanter(t, /[ঀ-৿]|tumi/.test(t) ? 'bn' : 'en');
      assert.ok(r, `no banter for "${t}"`);
      assert.doesNotMatch(r!, /not sammy|my name is not|i am s\.a\.m\.m\.i\., not|how can i assist/i, `stiff reply for "${t}": ${r}`);
    }
  });
  test('greetings and identity questions answer instantly', () => {
    assert.ok(nameBanter('Hey Sammi!', 'en'));
    assert.ok(nameBanter('Sammy?', 'en'));
    assert.ok(nameBanter('S.A.M.M.I.', 'en'));
    assert.match(nameBanter('Who are you?', 'en')!, /sammy/i);
    for (let i = 0; i < 20; i++) assert.match(nameBanter('Who are you?', 'en')!, /Sophisticated Adaptive Multimodal Machine Intelligence/);
    assert.match(nameBanter('তোমার নাম কি?', 'bn')!, /[ঀ-৿]/);
  });
  test('"what does S.A.M.M.I. stand for" gets the full name instantly', () => {
    for (const t of ['Sammy, what does S.A.M.M.I. fully mean?', 'The full abbreviation for Sammy.', 'What does SAMMI stand for?', 'what is the full form of your name', 'S.A.M.M.I. meaning', 'Sammy full form', 'what is sammy short for', 'tomar naam er full form ki', 'S.A.M.M.I. এর পূর্ণরূপ কী?',
      // the real voice transcripts from the 23 Dec log
      'Sammy, what is the full meaning of S.A.M.M.I.?', 'I made the full abbreviation like what does the S.A.M.M.I.S stands for, what the A stands for, what the M.M.I.S stands for']) {
      const r = nameBanter(t, /[ঀ-৿]|tomar/.test(t) ? 'bn' : 'en');
      assert.ok(r && r.includes('Sophisticated Adaptive Multimodal Machine Intelligence'), `no full name for "${t}": ${r}`);
    }
    for (const t of ['Sammy, what does this error mean?', 'what does NASA stand for', 'Sammy what does nasa stand for', 'meaning of life', 'what is the full form of CPU', 'Call Sammy and tell him the full form of CPU', "what's your name", 'Sammy, meaning you will do it later?', 'open notepad']) {
      assert.equal(isAcronymQuestion(t), false, `not an acronym question: "${t}"`);
      if (!/your name/.test(t)) assert.doesNotMatch(nameBanter(t, 'en') ?? '', /Sophisticated/, `no acronym answer for "${t}"`);
    }
  });
  test('real requests that mention her name go to the agent, not banter', () => {
    for (const t of ['Sammy, open Chrome', 'Sammy what is the weather', 'You are Sammy, now clean my temp files', 'open notepad', 'call sammy at 5pm tomorrow please']) assert.equal(nameBanter(t, 'en'), null, t);
  });
  test('name detection anywhere, without false positives', () => {
    for (const t of ['thanks Sammy', "you're sammi", 'ok S.A.M.M.I.', 'sami?', 'ধন্যবাদ স্যামি']) assert.equal(mentionsName(t), true, t);
    for (const t of ['salami sandwich', 'sam is here', 'same thing', 'tsunami warning', 'samsung phone']) assert.equal(mentionsName(t), false, t);
  });
  test('wake word accepts every spelling', () => {
    assert.equal(stripWakeWord('Hey Sammy, open Chrome'), 'open Chrome');
    assert.equal(stripWakeWord('Sammi what time is it'), 'what time is it');
    assert.equal(stripWakeWord('Sami, mute'), 'mute');
    assert.equal(stripWakeWord('S.A.M.M.I. open notepad'), 'open notepad');
    assert.equal(stripWakeWord('হেই স্যামি ক্যালকুলেটর খোলো'), 'ক্যালকুলেটর খোলো');
    assert.equal(stripWakeWord('Hey Sammy'), '');
    assert.equal(stripWakeWord('open chrome'), null);
    assert.equal(parseConfirmation('Sammy, yes'), 'yes');
    assert.equal(parseConfirmation('sami no'), 'no');
    assert.ok(wakeAck('en') && !/^yes\?$/i.test(wakeAck('en')));
  });
});

describe('persona prompt', () => {
  const agent = new Agent({ registry: new ToolRegistry(), gate: new ApprovalGate(5), emit: () => {} });
  test('loaded into the system prompt for every provider', () => {
    for (const lang of ['en', 'bn'] as const) {
      const p = agent.systemPrompt(lang);
      assert.ok(p.includes(PERSONA), 'persona block present');
      assert.match(p, /nickname Sammy/);
      assert.match(p, /Never correct/i);
      assert.match(p, /husky/i);
      assert.match(p, /Dangerous actions .* paused/i, 'safety rule still present');
    }
  });
  test('call-centre closers are stripped from replies (small local models add them)', () => {
    assert.equal(polish("Looks like everything's running smoothly. How's your day been? Need help with anything else?"), "Looks like everything's running smoothly. How's your day been?");
    assert.equal(polish('Done. Is there anything else I can help you with today?'), 'Done.');
    assert.equal(polish('Volume is at 30%. Let me know if you need anything else!'), 'Volume is at 30%.');
    assert.equal(polish('How can I assist you tonight in Dhaka?'), 'How can I assist you tonight in Dhaka?', 'never empties a reply');
    assert.equal(isCloser('Anything else?'), true);
    assert.equal(isCloser('Anything else on that drive is safe to delete.'), false);
    assert.equal(isCloser('Need a hand with the GPU drivers?'), false);
  });
  test('the Android app uses the exact same persona', () => {
    const app = require('fs').readFileSync(require('path').resolve(__dirname, '../../mobile/assets/www/app.js'), 'utf8');
    assert.ok(app.includes('const PERSONA = ' + JSON.stringify(PERSONA) + ';'), 'mobile PERSONA out of sync with src/main/persona.ts');
    assert.match(app, /PERSONA \+/);
  });
  test('stiff call-centre phrases are explicitly banned, capability comes first', () => {
    assert.match(PERSONA, /Banned: .*How can I assist you/);
    assert.match(PERSONA, /capable first/i);
    assert.match(PERSONA, /drop the teasing/i);
    assert.match(VOICE_STYLE, /husky/i);
  });
  test('"You\'re Sammy. You\'re Sammy." is answered in character without any model', async () => {
    const events: HudEvent[] = [];
    const a = new Agent({ registry: new ToolRegistry(), gate: new ApprovalGate(5), emit: (e) => events.push(e) });
    await a.handle("You're Sammy. You're Sammy.", 'voice');
    const reply = events.filter((e) => e.type === 'log' && (e.payload as any).kind === 'assistant').map((e) => (e.payload as any).text)[0];
    assert.ok(reply, 'assistant replied');
    assert.doesNotMatch(reply, /not Sammy|assist/i);
    assert.ok(events.some((e) => e.type === 'speak'), 'reply is spoken');
  });
  test('safety gate still pauses Tier-2 actions', async () => {
    const reg = new ToolRegistry();
    let ran = false;
    reg.register({ name: 'wipe', domain: 'hardware', description: 'destructive test tool', parameters: { type: 'object', properties: {} }, tier: 2, describe: () => 'WIPE', examples: ['x'], run: async () => { ran = true; return { ok: true, summary: 'done' }; } });
    const gate = new ApprovalGate(5);
    const a = new Agent({ registry: reg, gate, emit: () => {} });
    const p = a.executeTool('wipe', {});
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ran, false, 'not executed before approval');
    assert.equal(gate.list().length, 1);
    gate.resolve(gate.list()[0].id, false);
    const r = await p;
    assert.equal(ran, false); assert.equal(r.ok, false);
  });
});

describe('husky voice pipeline', () => {
  const v = { pitch: -10, rate: -8 };
  test('Edge gets native SSML prosody', () => {
    const p = prosodyPlan('edge', v);
    assert.equal(p.ssmlPitch, '-10%'); assert.equal(p.ssmlRate, '-8%'); assert.equal(p.playbackRate, 1);
  });
  test('Kokoro/OpenAI/ElevenLabs: lower pitch via playback, tempo compensated to the Rate setting', () => {
    for (const e of ['kokoro', 'openai', 'elevenlabs'] as const) {
      const p = prosodyPlan(e, v);
      assert.equal(p.playbackRate, 0.9, 'pitch -10%');
      assert.ok(Math.abs(p.playbackRate * p.synthSpeed - 0.92) < 0.01, 'effective tempo = -8%');
    }
  });
  test('Windows voices: lower utterance pitch, slower rate; values clamped', () => {
    const p = prosodyPlan('system', v);
    assert.ok(p.utterPitch! < 1 && p.utterRate! < 1);
    const x = prosodyPlan('kokoro', { pitch: -999, rate: 999 });
    assert.ok(x.playbackRate >= 0.75 && x.synthSpeed <= 2);
  });
  const keys = { openai: false, elevenlabs: false };
  test('auto: premium keys first, free neural online, Kokoro offline', () => {
    assert.deepEqual(engineOrder('auto', 'en', { online: true, keys: { openai: true, elevenlabs: true }, kokoro: true }), ['elevenlabs', 'openai', 'edge', 'kokoro']);
    assert.deepEqual(engineOrder('auto', 'en', { online: true, keys, kokoro: true }), ['edge', 'kokoro']);
  });
  test('offline mode never sends text to a cloud voice', () => {
    assert.deepEqual(engineOrder('auto', 'en', { online: false, keys: { openai: true, elevenlabs: true }, kokoro: true }), ['kokoro']);
    assert.deepEqual(engineOrder('edge', 'en', { online: false, keys, kokoro: false }), []);
  });
  test('Bangla skips English-only engines; explicit choice keeps fallbacks; system means Windows only', () => {
    assert.deepEqual(engineOrder('auto', 'bn', { online: true, keys: { openai: false, elevenlabs: true }, kokoro: true }), ['edge']);
    assert.deepEqual(engineOrder('kokoro', 'en', { online: true, keys, kokoro: true }), ['kokoro', 'edge']);
    assert.deepEqual(engineOrder('system', 'en', { online: true, keys, kokoro: true }), []);
  });
});

describe('phone gets Sammy\'s voice from the PC', () => {
  const KEY = 'voice-key-123';
  const srv = new RemoteServer({
    key: () => KEY, allowApprovals: () => true, status: () => ({}), ask: () => {}, approve: () => false, cancel: () => {},
    listMedia: () => [], resolveMedia: () => null,
    speak: async (text, lang) => ({ b64: Buffer.from(`${lang}:${text}`).toString('base64'), mime: 'audio/mpeg', engine: 'edge', playbackRate: 1 }),
  });
  let base = '';
  before(async () => { base = `http://127.0.0.1:${await srv.start(0, '127.0.0.1')}`; });
  after(() => srv.stop());
  test('/api/tts returns audio and needs the key', async () => {
    assert.equal((await fetch(base + '/api/tts', { method: 'POST', body: '{"text":"hi"}' })).status, 401);
    const r = await fetch(base + '/api/tts', { method: 'POST', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Sammy here', lang: 'en' }) });
    const j: any = await r.json();
    assert.equal(r.status, 200); assert.equal(j.engine, 'edge');
    assert.equal(Buffer.from(j.b64, 'base64').toString(), 'en:Sammy here');
  });
  test('speak-audio events reach the phone as plain sentences (no audio payload)', async () => {
    srv.push({ type: 'speak-audio', payload: { text: 'Done, handsome.', lang: 'en', b64: 'AAAA', mime: 'audio/mpeg' } });
    const r = await fetch(base + '/api/events?since=0&wait=0', { headers: { Authorization: 'Bearer ' + KEY } });
    const j: any = await r.json();
    const ev = j.events.find((e: any) => e.type === 'speak');
    assert.ok(ev); assert.equal(ev.payload.text, 'Done, handsome.'); assert.equal(ev.payload.b64, undefined);
  });
});
