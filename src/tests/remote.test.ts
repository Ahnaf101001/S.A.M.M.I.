import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteServer, keyMatches } from '../main/remote';

const KEY = 'test-key-123456';

describe('companion phone API', () => {
  const asked: string[] = [];
  const approvals: [string, boolean][] = [];
  let allow = true;
  const srv = new RemoteServer({
    key: () => KEY,
    allowApprovals: () => allow,
    status: () => ({ name: 'S.A.M.M.I.', state: 'idle' }),
    ask: (t) => asked.push(t),
    approve: (id, ok) => { approvals.push([id, ok]); return id === 'a1'; },
    cancel: () => {},
    listMedia: () => [{ kind: 'image', file: 'x.png', path: 'C:/nope/x.png', url: 'sammi-media://media/x.png', prompt: 'fox', engine: 'test' }],
    resolveMedia: () => null,
  });
  let base = '';
  const auth = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
  before(async () => { const port = await srv.start(0, '127.0.0.1'); base = `http://127.0.0.1:${port}`; });
  after(() => srv.stop());

  test('key comparison is exact', () => {
    assert.equal(keyMatches(KEY, KEY), true);
    assert.equal(keyMatches(KEY + 'x', KEY), false);
    assert.equal(keyMatches('', KEY), false);
    assert.equal(keyMatches(null, KEY), false);
  });

  test('ping is open, everything else needs the key', async () => {
    assert.equal((await fetch(base + '/api/ping')).status, 200);
    assert.equal((await fetch(base + '/api/status')).status, 401);
    assert.equal((await fetch(base + '/api/status', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    const ok = await fetch(base + '/api/status', { headers: auth });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).name, 'S.A.M.M.I.');
    assert.equal((await fetch(base + '/api/status?key=' + KEY)).status, 200, 'query key for <img> URLs');
  });

  test('ask → agent, events stream back via long-poll', async () => {
    const r = await fetch(base + '/api/ask', { method: 'POST', headers: auth, body: JSON.stringify({ text: 'what is my CPU temperature' }) });
    assert.equal(r.status, 200);
    assert.deepEqual(asked, ['what is my CPU temperature']);
    const since = srv.lastSeq;
    const pending = fetch(`${base}/api/events?since=${since}&wait=3000`, { headers: auth }).then((x) => x.json());
    setTimeout(() => { srv.push({ type: 'log', payload: { id: '1', kind: 'assistant', text: 'CPU is 54°C' } }); srv.push({ type: 'telemetry', payload: {} }); }, 100);
    const j: any = await pending;
    assert.equal(j.events.length, 1, 'telemetry is not buffered (phone polls /status)');
    assert.equal(j.events[0].payload.text, 'CPU is 54°C');
  });

  test('remote approvals honour the setting', async () => {
    const r = await fetch(base + '/api/approval', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'a1', approved: false }) });
    assert.equal(r.status, 200);
    assert.deepEqual(approvals.at(-1), ['a1', false]);
    assert.equal((await fetch(base + '/api/approval', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'zz', approved: true }) })).status, 404);
    allow = false;
    assert.equal((await fetch(base + '/api/approval', { method: 'POST', headers: auth, body: JSON.stringify({ id: 'a1', approved: true }) })).status, 403);
    allow = true;
  });

  test('media list and safe file serving', async () => {
    const j: any = await (await fetch(base + '/api/media', { headers: auth })).json();
    assert.equal(j.items[0].file, 'x.png');
    assert.equal((await fetch(base + '/api/media/file/..%2F..%2Fsecret', { headers: auth })).status, 404);
  });

  test('brute force lock-out after repeated bad keys', async () => {
    for (let i = 0; i < 8; i++) await fetch(base + '/api/status', { headers: { Authorization: 'Bearer bad' + i } });
    assert.equal((await fetch(base + '/api/status', { headers: auth })).status, 429);
  });
});
