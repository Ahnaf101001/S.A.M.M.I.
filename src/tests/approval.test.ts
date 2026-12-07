import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '../main/tools/registry';
import { createRegistry } from '../main/tools';
import { ApprovalGate } from '../main/approval';
import { Agent } from '../main/agent';
import { setLoggerQuiet } from '../main/logger';
import type { HudEvent } from '../shared/types';

setLoggerQuiet(true);

function harness(timeoutSec = 5) {
  const runs: string[] = [];
  const reg = new ToolRegistry();
  reg.register({ name: 'safe_read', domain: 'hardware', description: 'read only test tool', parameters: { type: 'object', properties: {} }, tier: 1, describe: () => 'read', examples: ['x'], run: async () => { runs.push('safe_read'); return { ok: true, summary: 'read ok' }; } });
  reg.register({ name: 'delete_stuff', domain: 'hardware', description: 'destructive test tool', parameters: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] }, tier: 2, describe: (a: any) => `DELETE ${a.target}`, examples: ['x'], run: async (a: any) => { runs.push('delete:' + a.target); return { ok: true, summary: 'deleted' }; } });
  reg.register({ name: 'maybe', domain: 'hardware', description: 'dynamic tier test tool', parameters: { type: 'object', properties: { mode: { type: 'string' } } }, tier: (a: any) => (a.mode === 'write' ? 2 : 1), describe: (a: any) => `maybe ${a.mode}`, examples: ['x'], run: async (a: any) => { runs.push('maybe:' + a.mode); return { ok: true, summary: 'ok' }; } });
  const gate = new ApprovalGate(timeoutSec);
  const events: HudEvent[] = [];
  const agent = new Agent({ registry: reg, gate, emit: (e) => events.push(e) });
  return { runs, gate, agent, events };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe('two-tier approval gate', () => {
  test('Tier 1 executes immediately without approval', async () => {
    const h = harness();
    const r = await h.agent.executeTool('safe_read', {});
    assert.equal(r.ok, true);
    assert.deepEqual(h.runs, ['safe_read']);
    assert.equal(h.events.filter((e) => e.type === 'approval').length, 0);
  });

  test('Tier 2 does NOT execute until approved, and reads back the exact action', async () => {
    const h = harness();
    const p = h.agent.executeTool('delete_stuff', { target: 'C:\\temp\\x.log' });
    await tick();
    assert.deepEqual(h.runs, [], 'must not run before approval');
    const ap = h.events.find((e) => e.type === 'approval');
    assert.ok(ap, 'approval request emitted to HUD');
    assert.match((ap!.payload as any).summary, /DELETE C:\\temp\\x\.log/);
    const spoke = h.events.find((e) => e.type === 'speak');
    assert.match((spoke!.payload as any).text, /Approval needed\. DELETE C:\\temp\\x\.log/, 'read-back is spoken');
    assert.equal(h.agent.state, 'approval');
    h.gate.resolve((ap!.payload as any).id, true);
    const r = await p;
    assert.equal(r.ok, true);
    assert.deepEqual(h.runs, ['delete:C:\\temp\\x.log']);
  });

  test('Tier 2 denied → never executes', async () => {
    const h = harness();
    const p = h.agent.executeTool('delete_stuff', { target: 'important.docx' });
    await tick();
    h.gate.resolveLatest(false);
    const r = await p;
    assert.equal(r.ok, false);
    assert.match(r.summary, /did NOT approve/);
    assert.deepEqual(h.runs, []);
  });

  test('Tier 2 times out → auto-denied, never executes', async () => {
    const h = harness(0.2);
    const r = await h.agent.executeTool('delete_stuff', { target: 'x' });
    assert.equal(r.ok, false);
    assert.deepEqual(h.runs, []);
  });

  test('voice "yes" / Bangla "হ্যাঁ" approves via agent.handle', async () => {
    for (const word of ['yes, approve', 'হ্যাঁ', 'haan']) {
      const h = harness();
      const p = h.agent.executeTool('delete_stuff', { target: 'a' });
      await tick();
      await h.agent.handle(word, 'voice');
      await p;
      assert.deepEqual(h.runs, ['delete:a'], word);
    }
  });

  test('voice "no" denies; cancel() denies everything pending', async () => {
    const h = harness();
    const p1 = h.agent.executeTool('delete_stuff', { target: 'a' });
    await tick();
    await h.agent.handle('no', 'voice');
    await p1;
    const p2 = h.agent.executeTool('delete_stuff', { target: 'b' });
    await tick();
    h.agent.cancel();
    await p2;
    assert.deepEqual(h.runs, []);
  });

  test('dynamic tier: same tool is Tier 1 for read, Tier 2 for write', async () => {
    const h = harness();
    await h.agent.executeTool('maybe', { mode: 'read' });
    assert.deepEqual(h.runs, ['maybe:read']);
    const p = h.agent.executeTool('maybe', { mode: 'write' });
    await tick();
    assert.deepEqual(h.runs, ['maybe:read']);
    h.gate.resolveLatest(true);
    await p;
    assert.deepEqual(h.runs, ['maybe:read', 'maybe:write']);
  });

  test('invalid arguments never reach the tool or the gate', async () => {
    const h = harness();
    const r = await h.agent.executeTool('delete_stuff', {});
    assert.equal(r.ok, false);
    assert.equal(h.events.filter((e) => e.type === 'approval').length, 0);
    assert.deepEqual(h.runs, []);
  });
});

describe('real registry: every dangerous action is Tier 2', () => {
  const reg = createRegistry();
  const tier2: [string, Record<string, unknown>][] = [
    ['close_app', { name: 'chrome' }],
    ['toggle_system_setting', { setting: 'wifi', state: 'off' }],
    ['toggle_system_setting', { setting: 'dark_mode', state: 'on' }],
    ['send_hotkey', { keys: 'alt+f4' }],
    ['startup_programs', { action: 'disable', name: 'Discord' }],
    ['clean_temp_files', { action: 'clean' }],
    ['windows_service', { action: 'restart', name: 'Spooler' }],
    ['file_organize', { action: 'move', source: 'C:\\x', destination: 'D:\\y' }],
    ['vault_update_note', { path: 'a.md', mode: 'replace', text: 'x', find: 'y' }],
    ['run_shell', { command: 'Remove-Item C:\\temp -Recurse' }],
    ['run_shell', { command: 'del /q *.log', shell: 'cmd' }],
    ['run_shell', { command: 'Get-Process | Stop-Process' }],
    ['run_shell', { command: 'git push --force' }],
    ['run_shell', { command: 'echo hi > out.txt' }],
    ['run_project_script', { project: 'H:\\x', script: 'build' }],
    ['draft_message', { body: 'hi', to: 'a@b.c', send: true }],
  ];
  for (const [name, args] of tier2) test(`${name} ${JSON.stringify(args)} → Tier 2`, () => assert.equal(reg.tierOf(name, args), 2));

  const tier1: [string, Record<string, unknown>][] = [
    ['system_telemetry', {}], ['top_processes', {}], ['web_search', { query: 'x' }], ['vault_search', { query: 'x' }], ['open_app', { name: 'chrome' }],
    ['screen_vision', { question: 'x' }], ['run_shell', { command: 'ipconfig /all' }], ['run_shell', { command: 'git status' }], ['run_shell', { command: 'Get-Process | Sort-Object CPU | Select-Object -First 5' }],
    ['startup_programs', { action: 'list' }], ['clean_temp_files', { action: 'scan' }], ['draft_message', { body: 'hi' }], ['send_hotkey', { keys: 'ctrl+s' }],
  ];
  for (const [name, args] of tier1) test(`${name} ${JSON.stringify(args)} → Tier 1`, () => assert.equal(reg.tierOf(name, args), 1));
});
