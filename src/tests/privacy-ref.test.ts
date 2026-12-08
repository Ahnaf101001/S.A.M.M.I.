// Privacy exclusion, temporary reference store, RAM counter and snooze. Isolated data folder (no user files touched).
import { TMP_DATA } from './_env-v41';
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeForCompare, isExcluded, isExcludedReal, containsExcluded, argsTouchExcluded, excludedPaths, setExcludedPaths, BUILTIN_EXCLUSIONS, EXCLUSION_REFUSAL } from '../main/exclusion';
import { addReference, storeBuffer, getReference, purgeReferences, referenceDir, ReferenceError } from '../main/references';
import { searchLocalFiles } from '../main/tools/memory';
import { ToolRegistry } from '../main/tools/registry';
import { ApprovalGate } from '../main/approval';
import { Agent } from '../main/agent';
import { Scheduler } from '../main/scheduler';
import { readRam, RAM_SOURCE } from '../main/memdiag';
import { loadSettings, DEFAULT_SETTINGS } from '../main/config';
import { setLoggerQuiet } from '../main/logger';
import type { Telemetry } from '../shared/types';

setLoggerQuiet(true);
after(() => { setExcludedPaths(loadSettings().privacy.excludedPaths); });

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

describe('privacy exclusion (string checks only, the excluded folder is never touched)', () => {
  test('H:\\IMG\\AI Made is built in and on by default', () => {
    assert.ok(BUILTIN_EXCLUSIONS.includes('H:\\IMG\\AI Made'));
    assert.deepEqual(DEFAULT_SETTINGS.privacy.excludedPaths, ['H:\\IMG\\AI Made']);
    assert.ok(excludedPaths().includes('h:\\img\\ai made'));
  });

  test('settings cannot remove the built-in entry', () => {
    setExcludedPaths([]);
    assert.ok(isExcluded('H:\\IMG\\AI Made\\x.png'));
    setExcludedPaths(loadSettings().privacy.excludedPaths);
  });

  test('matches the folder and everything inside it, in any spelling', () => {
    for (const p of ['H:\\IMG\\AI Made', 'h:/img/ai made/', 'H:\\IMG\\AI Made\\sub\\a.png', 'H:\\IMG\\AI Made.', 'H:\\IMG\\x\\..\\AI Made\\a.png', '\\\\?\\H:\\IMG\\AI Made\\a.png', '"H:\\IMG\\AI Made"'])
      assert.equal(isExcluded(p), true, p);
    for (const p of ['H:\\IMG', 'H:\\IMG\\AI Made 2', 'H:\\IMG\\AI Madeira\\a.png', 'C:\\IMG\\AI Made'])
      assert.equal(isExcluded(p), false, p);
    assert.equal(normalizeForCompare('H:/IMG//AI Made/'), 'h:\\img\\ai made');
  });

  test('parent folders know they contain an excluded folder', () => {
    assert.equal(containsExcluded('H:\\'), true);
    assert.equal(containsExcluded('H:\\IMG'), true);
    assert.equal(containsExcluded('H:\\Other'), false);
  });

  test('tool arguments naming the folder are refused, also inside a command line', () => {
    assert.ok(argsTouchExcluded({ path: 'H:\\IMG\\AI Made\\a.png' }));
    assert.ok(argsTouchExcluded({ command: 'Get-ChildItem "H:/IMG/AI Made" -Recurse' }));
    assert.ok(argsTouchExcluded({ folders: ['Desktop', 'h:\\\\img\\\\ai made'] }));
    assert.equal(argsTouchExcluded({ path: 'H:\\IMG', query: 'holiday' }), null);
    assert.equal(argsTouchExcluded({ prompt: 'a lighthouse at dusk' }), null);
  });

  test('the dispatcher refuses before approval and before the tool runs', async () => {
    let ran = 0;
    const reg = new ToolRegistry().register({
      name: 'probe_path', domain: 'memory', description: 'test', tier: 1, describe: () => 'probe', examples: [],
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: async () => { ran++; return { ok: true, summary: 'ran' }; },
    });
    const agent = new Agent({ registry: reg, gate: new ApprovalGate(5), emit: () => {} });
    const r = await agent.executeTool('probe_path', { path: 'H:/IMG/AI Made/photo.png' });
    assert.equal(r.ok, false);
    assert.equal(r.summary, EXCLUSION_REFUSAL);
    assert.equal(ran, 0);
    const ok = await agent.executeTool('probe_path', { path: 'H:/IMG/other.png' });
    assert.equal(ok.ok, true);
    assert.equal(ran, 1);
  });

  test('a file search prunes the excluded folder without listing it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-excl-'));
    const secret = path.join(root, 'secret');
    fs.mkdirSync(secret); fs.mkdirSync(path.join(root, 'open'));
    fs.writeFileSync(path.join(secret, 'beacon-note.txt'), 'x');
    fs.writeFileSync(path.join(root, 'open', 'beacon-note.txt'), 'x');
    setExcludedPaths([secret]);
    const listed: string[] = [];
    const nodeFs = require('fs'); // the real module object (the TS namespace import only has getters)
    const real = nodeFs.readdirSync;
    nodeFs.readdirSync = (p: any, o?: any) => { listed.push(path.resolve(String(p))); return (real as any)(p, o); };
    try {
      const hits = searchLocalFiles('beacon note', [root]);
      assert.deepEqual(hits.map((h) => path.relative(root, h.path)), [path.join('open', 'beacon-note.txt')]);
      assert.ok(listed.length >= 2, 'the readdir spy saw the walk');
      assert.ok(!listed.some((p) => isExcluded(p)), 'the excluded folder was never listed');
      assert.deepEqual(searchLocalFiles('beacon', [secret]), []);
    } finally {
      nodeFs.readdirSync = real;
      setExcludedPaths(loadSettings().privacy.excludedPaths);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a junction into an excluded folder is caught by its real path', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-junc-'));
    const secret = path.join(root, 'secret'); fs.mkdirSync(secret);
    fs.writeFileSync(path.join(secret, 'a.png'), PNG);
    const alias = path.join(root, 'alias');
    try { fs.symlinkSync(secret, alias, 'junction'); } catch { fs.rmSync(root, { recursive: true, force: true }); t.skip('junctions unavailable'); return; }
    setExcludedPaths([secret]);
    try {
      assert.equal(isExcluded(path.join(alias, 'a.png')), false, 'not excluded by name');
      assert.equal(isExcludedReal(path.join(alias, 'a.png')), true, 'excluded by real path');
      assert.throws(() => addReference(path.join(alias, 'a.png')), ReferenceError);
    } finally {
      setExcludedPaths(loadSettings().privacy.excludedPaths);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('temporary reference store', () => {
  test('stores an explicitly chosen picture inside the data folder and reads it back by id', () => {
    const f = path.join(TMP_DATA, 'pick.png'); fs.writeFileSync(f, PNG);
    const r = addReference(f);
    assert.match(r.id, /^[a-f0-9]{24}\.png$/);
    assert.equal(r.width, 1); assert.equal(r.height, 1);
    assert.ok(r.dataUrl.startsWith('data:image/png;base64,'));
    assert.ok(referenceDir().startsWith(TMP_DATA));
    assert.deepEqual(getReference(r.id), PNG);
  });

  test('refuses an excluded path before reading it', () => {
    assert.throws(() => addReference('H:\\IMG\\AI Made\\anything.png'), (e: any) => e instanceof ReferenceError && e.message === EXCLUSION_REFUSAL);
  });

  test('rejects non-pictures, oversize files and bad ids', () => {
    assert.throws(() => storeBuffer(Buffer.from('not an image')), ReferenceError);
    assert.throws(() => storeBuffer(Buffer.alloc(25 * 1024 * 1024 + 1)), ReferenceError);
    assert.equal(getReference('..\\..\\settings.json'), null);
    assert.equal(getReference('abc.png'), null);
  });

  test('expired references are deleted, fresh ones kept, other files untouched', () => {
    const old = storeBuffer(PNG), fresh = storeBuffer(PNG);
    const past = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(path.join(referenceDir(), old.id), past, past);
    const other = path.join(referenceDir(), 'keep-me.txt'); fs.writeFileSync(other, 'x'); fs.utimesSync(other, past, past);
    assert.ok(purgeReferences(24) >= 1);
    assert.equal(getReference(old.id), null);
    assert.deepEqual(getReference(fresh.id), PNG);
    assert.ok(fs.existsSync(other));
    assert.equal(loadSettings().privacy.referenceRetentionHours, 24);
  });
});

describe('RAM counter and snooze', () => {
  test('one counter: readRam matches the OS', () => {
    const r = readRam();
    assert.equal(r.totalBytes, os.totalmem());
    assert.ok(r.availBytes > 0 && r.availBytes <= r.totalBytes);
    assert.match(RAM_SOURCE, /GlobalMemoryStatusEx/);
  });

  test('snooze suppresses RAM alerts until it ends; stats keep recording', () => {
    const realNow = Date.now;
    let now = 1_800_000_000_000;
    Date.now = () => now;
    try {
      const tel = (percent: number): Telemetry => ({ ts: now, cpu: { load: 10, temp: null, cores: 8, model: 'x' }, ram: { usedGB: percent / 10, totalGB: 10, percent }, gpu: null, disks: [], net: { rxKBps: 0, txKBps: 0 } } as unknown as Telemetry);
      const feed = (s: Scheduler, secs: number, percent: number) => { const out: string[] = []; s.on('ram-alert', (a: any) => out.push(a.level)); for (let i = 0; i <= secs; i++) { s.onTelemetry(tel(percent)); now += 1000; } s.removeAllListeners('ram-alert'); return out; };

      const a = new Scheduler();
      assert.ok(feed(a, 15, 96).length >= 1, 'alerts without snooze');

      const b = new Scheduler();
      const until = b.snoozeRam(60);
      assert.equal(until, now + 60 * 60_000);
      assert.deepEqual(feed(b, 30, 96), [], 'no alert while snoozed');
      now = until + 1000;
      assert.ok(feed(b, 15, 96).length >= 1, 'alerts again once the snooze ends');
      b.snoozeRam(0);
      assert.equal(b.ramSnoozedUntil, 0);
    } finally { Date.now = realNow; }
  });
});
