// Privacy exclusion, temporary reference store, RAM counter and snooze. Isolated data folder (no user files touched).
import { TMP_DATA } from './_env-v41';
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeForCompare, isExcluded, isExcludedReal, containsExcluded, argsTouchExcluded, excludedPaths, setExcludedPaths, BUILTIN_EXCLUSIONS, EXCLUSION_REFUSAL, canonicalize, shellPolicy, expandShellVars } from '../main/exclusion';
import { createRegistry } from '../main/tools';
import { addReference, storeBuffer, getReference, purgeReferences, referenceDir, ReferenceError, browseFolder, browseRoots } from '../main/references';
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

describe('canonical paths: short names, links, never touching the excluded folder', () => {
  const nodeFs = require('fs');
  /** Run fn while recording every path given to lstat, stat, realpath, readlink, readdir, open and read. */
  function spyFs<T>(fn: () => T): { result: T; touched: string[] } {
    const names = ['lstatSync', 'statSync', 'readlinkSync', 'readdirSync', 'openSync', 'readFileSync', 'existsSync'];
    const saved: Record<string, any> = {};
    const touched: string[] = [];
    for (const n of names) { saved[n] = nodeFs[n]; nodeFs[n] = (p: any, ...r: any[]) => { touched.push(String(p)); return saved[n](p, ...r); }; }
    const rp = nodeFs.realpathSync.native;
    nodeFs.realpathSync.native = (p: any, ...r: any[]) => { touched.push(String(p)); return rp(p, ...r); };
    try { return { result: fn(), touched }; } finally { for (const n of names) nodeFs[n] = saved[n]; nodeFs.realpathSync.native = rp; }
  }
  const shortOf = (p: string): string | null => {
    try {
      const out = require('child_process').execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${p}") do @echo %~sI`], { encoding: 'utf8' }).trim();
      return out && out.toLowerCase() !== p.toLowerCase() ? out : null;
    } catch { return null; }
  };

  test('a short-name component under an excluded folder\'s parent is refused without any filesystem call on it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-sn-'));
    const secret = path.join(root, 'Long Excluded Folder');
    setExcludedPaths([secret]);
    try {
      const { result, touched } = spyFs(() => canonicalize(path.join(root, 'LONGEX~1', 'a.png')));
      assert.equal(result.excluded, true);
      assert.equal(result.reason, 'short-name');
      assert.ok(!touched.some((p) => /longex~1|long excluded folder/i.test(p)), 'neither the short nor the long name was touched: ' + touched.join(' | '));
      assert.equal(isExcludedReal(path.join(root, 'LONGEX~2')), true, 'any ~N variant fails closed');
    } finally { setExcludedPaths(loadSettings().privacy.excludedPaths); fs.rmSync(root, { recursive: true, force: true }); }
  });

  // v4.6: this test used to skip on volumes without 8.3 names (H: and the temp drive here). It now always runs: with a real
  // short name when the volume makes one, otherwise on a simulated short-name volume — the two filesystem calls canonicalize
  // makes for a short component (lstatSync, realpathSync.native) answer for the short alias exactly as Windows would.
  // 8.3 generation on the drives is never changed.
  test('an 8.3 short name elsewhere is expanded to its long name (real volume or simulated short-name volume)', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-sn2-'));
    const long = path.join(root, 'Another Long Folder Name');
    fs.mkdirSync(long); fs.writeFileSync(path.join(long, 'f.txt'), 'x');
    const realShort = shortOf(path.join(long, 'f.txt'));
    const simulated = !realShort || !/~\d/.test(realShort);
    const shortDir = path.join(root, 'ANOTHE~1');
    const short = simulated ? path.join(shortDir, 'f.txt') : realShort!;
    t.diagnostic(simulated ? '8.3 names are not generated on this volume: simulated short-name volume' : 'real 8.3 short name: ' + short);
    const saved = { lstat: nodeFs.lstatSync, real: nodeFs.realpathSync.native };
    const isAlias = (p: any) => normalizeForCompare(String(p)) === normalizeForCompare(shortDir);
    if (simulated) {
      nodeFs.lstatSync = (p: any, ...r: any[]) => saved.lstat(isAlias(p) ? long : p, ...r);
      nodeFs.realpathSync.native = (p: any, ...r: any[]) => (isAlias(p) ? long : saved.real(p, ...r));
    }
    try {
      const c = canonicalize(short);
      assert.equal(c.excluded, false);
      assert.equal(c.path, normalizeForCompare(path.join(long, 'f.txt')));
      setExcludedPaths([long]);
      assert.equal(isExcludedReal(short), true, 'the short name of an excluded folder\'s file is caught when its parent is not an ancestor');
      // refused as a short name in an excluded folder's parent, before the alias is looked up at all
      assert.equal(canonicalize(short).reason, 'short-name');
    } finally {
      nodeFs.lstatSync = saved.lstat; nodeFs.realpathSync.native = saved.real;
      setExcludedPaths(loadSettings().privacy.excludedPaths); fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a junction into an excluded folder is followed by reading the link, never by opening the target', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-jn-'));
    const secret = path.join(root, 'secret'); fs.mkdirSync(secret);
    const elsewhere = path.join(root, 'elsewhere'); fs.mkdirSync(elsewhere);
    const alias = path.join(elsewhere, 'alias');
    try { fs.symlinkSync(secret, alias, 'junction'); } catch { fs.rmSync(root, { recursive: true, force: true }); t.skip('junctions unavailable'); return; }
    setExcludedPaths([secret]);
    try {
      const { result, touched } = spyFs(() => canonicalize(path.join(alias, 'deep', 'x.png')));
      assert.equal(result.excluded, true);
      assert.equal(result.reason, 'link');
      assert.ok(!touched.some((p) => isExcluded(p)), 'nothing inside or at the excluded folder was touched: ' + touched.join(' | '));
    } finally { setExcludedPaths(loadSettings().privacy.excludedPaths); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('a link loop fails closed', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-loop-'));
    const a = path.join(root, 'a'), b = path.join(root, 'b');
    try { fs.symlinkSync(b, a, 'junction'); fs.symlinkSync(a, b, 'junction'); } catch { fs.rmSync(root, { recursive: true, force: true }); t.skip('junctions unavailable'); return; }
    try { assert.equal(isExcludedReal(path.join(a, 'x')), true); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('the built-in folder is decided by its name alone: no filesystem call at all', () => {
    for (const p of ['H:\\IMG\\AI Made\\x.png', 'h:/img/ai made', 'H:\\IMG\\AIMADE~1\\x.png', 'H:\\IMG\\AI Made\\..\\AI Made\\y']) {
      const { result, touched } = spyFs(() => isExcludedReal(p));
      assert.equal(result, true, p);
      assert.ok(!touched.some((x) => /ai made|aimade/i.test(x)), `${p} touched ${touched.join(' | ')}`);
    }
  });
});

describe('shell command policy', () => {
  const cwd = 'C:\\Work';
  const deny = String.raw`Get-ChildItem H:\IMG -Recurse
dir H:\ /s
ls H: -Recurse
dir H:\IMG\A*
Copy-Item H:\IMG\* D:\out
Get-ChildItem H:\*\AI*
Get-ChildItem H:/IMG/AI*/
type H:\IMG\AIMADE~1\x.txt
type "H:\IMG\AI Made\x.txt"
gci $p -Recurse
powershell -enc AAAA
iex (gc x.ps1)
[System.Text.Encoding]::UTF8.GetString([convert]::FromBase64String('SA=='))
$d = [char]72 + ':\IMG'
mklink /J C:\t H:\IMG
New-Item -ItemType Junction -Path C:\t -Target C:\x
subst X: H:\IMG
New-PSDrive -Name X -PSProvider FileSystem -Root H:\
cmd /c dir
Start-Job { gci }
dir /x H:\IMG`.split('\n');
  const allow = String.raw`ipconfig
git status
npm test
Get-ChildItem C:\Users -Recurse
Get-ChildItem H:\*
dir H:\IMG\*.png
Get-Content .\package.json
Select-String -Path C:\logs\*.log -Pattern error
Get-ChildItem -Recurse
Get-Process | Sort-Object WS -Descending | Select-Object -First 5`.split('\n');
  test('refuses commands that reach or could reach the excluded folder', () => {
    for (const c of deny) assert.equal(shellPolicy(c, cwd).ok, false, c);
  });
  test('allows ordinary commands', () => {
    for (const c of allow) assert.equal(shellPolicy(c, cwd).ok, true, c + ' → ' + shellPolicy(c, cwd).reason);
  });
  test('environment variables are expanded before checking', () => {
    const env = { ...process.env, PICS: 'H:\\IMG\\AI Made', ROOT: 'H:\\IMG' };
    assert.equal(expandShellVars('dir %PICS%', env), 'dir H:\\IMG\\AI Made');
    assert.equal(expandShellVars('gci $env:ROOT -Recurse', env), 'gci H:\\IMG -Recurse');
    const saved = { ...process.env };
    process.env.SAMMI_TEST_PICS = 'H:\\IMG\\AI Made'; process.env.SAMMI_TEST_ROOT = 'H:\\IMG';
    try {
      assert.equal(shellPolicy('dir %SAMMI_TEST_PICS%', cwd).ok, false);
      assert.equal(shellPolicy('Get-ChildItem $env:SAMMI_TEST_ROOT -Recurse', cwd).ok, false);
    } finally { delete process.env.SAMMI_TEST_PICS; delete process.env.SAMMI_TEST_ROOT; Object.assign(process.env, saved); }
  });
  test('working folder rules', () => {
    assert.equal(shellPolicy('Get-ChildItem -Recurse', 'H:\\IMG').ok, false, 'recursion from an ancestor');
    assert.equal(shellPolicy('dir', 'H:\\IMG').ok, true, 'a plain listing of the parent does not enter the folder');
    assert.equal(shellPolicy('dir', 'H:\\IMG\\AI Made').ok, false, 'excluded working folder');
  });
  test('run_shell refuses through the real tool before starting a process', async () => {
    const reg = createRegistry();
    const r = await reg.get('run_shell')!.run({ command: 'Get-ChildItem H:\\IMG -Recurse', shell: 'powershell', timeoutSec: 5 } as any, { note() {}, cite() {} });
    assert.equal(r.ok, false);
    assert.match(r.summary, /privacy policy/);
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

describe('in-app reference picker', () => {
  test('lists sub-folders and pictures, never shows or enters an excluded folder or a link into it', (t) => {
    const nodeFs = require('fs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-pk-'));
    const blocked = path.join(root, 'Blocked Folder'); fs.mkdirSync(blocked);
    fs.writeFileSync(path.join(blocked, 'inside.png'), PNG);
    fs.mkdirSync(path.join(root, 'Albums'));
    fs.writeFileSync(path.join(root, 'a.png'), PNG); fs.writeFileSync(path.join(root, 'notes.txt'), 'x'); fs.writeFileSync(path.join(root, '.hidden.png'), PNG);
    let linked = true;
    try { fs.symlinkSync(blocked, path.join(root, 'shortcut'), 'junction'); } catch { linked = false; }
    setExcludedPaths([blocked]);
    const touched: string[] = [];
    const names = ['statSync', 'lstatSync', 'readdirSync', 'readFileSync', 'openSync'];
    const saved: Record<string, any> = {};
    for (const n of names) { saved[n] = nodeFs[n]; nodeFs[n] = (p: any, ...r: any[]) => { touched.push(path.resolve(String(p))); return saved[n](p, ...r); }; }
    try {
      const r = browseFolder(root);
      assert.equal(r.ok, true);
      assert.deepEqual(r.entries.map((e) => `${e.kind}:${e.name}`), ['dir:Albums', 'image:a.png']);
      assert.ok(!touched.some((p) => p.toLowerCase().startsWith(blocked.toLowerCase())), 'the excluded folder was never touched');
      const into = browseFolder(blocked);
      assert.equal(into.ok, false); assert.equal(into.entries.length, 0); assert.equal(into.message, EXCLUSION_REFUSAL);
      if (linked) { const via = browseFolder(path.join(root, 'shortcut')); assert.equal(via.ok, false, 'browsing through the junction is refused'); }
      else t.diagnostic('junction part skipped: junctions unavailable');
      assert.ok(!touched.some((p) => p.toLowerCase().startsWith(blocked.toLowerCase())), 'still never touched after refusals');
    } finally {
      for (const n of names) nodeFs[n] = saved[n];
      setExcludedPaths(loadSettings().privacy.excludedPaths);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('the parent of a folder is offered unless it is excluded; start points skip excluded folders', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-pk2-'));
    const sub = path.join(root, 'sub'); fs.mkdirSync(sub);
    try {
      assert.equal(browseFolder(sub).parent, root);
      setExcludedPaths([path.join(root, 'Pictures')]);
      fs.mkdirSync(path.join(root, 'Pictures')); fs.mkdirSync(path.join(root, 'Desktop'));
      const roots = browseRoots(root, []);
      assert.deepEqual(roots.map((r) => r.label), ['Desktop']);
      assert.ok(!browseRoots(root, ['H:\\']).some((r) => isExcluded(r.path)));
    } finally { setExcludedPaths(loadSettings().privacy.excludedPaths); fs.rmSync(root, { recursive: true, force: true }); }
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
