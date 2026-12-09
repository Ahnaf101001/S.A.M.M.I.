// v4.6 credential workflow. Every provider answer below is SIMULATED with a fake fetch: these tests check how S.A.M.M.I.
// reads the answers and that it never leaks the key. They are not live calls and prove nothing about a real key.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { checkKey, maskKey } from '../main/credentials';

const FAKE = 'sk-proj-TESTONLY-not-a-real-key-0000wxyz';
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_test' } });

describe('masking', () => {
  test('keeps a recognisable prefix and the last four characters only', () => {
    assert.equal(maskKey(FAKE), 'sk-proj-…wxyz');
    assert.equal(maskKey('sk-ant-api03-TESTONLYxxxxxxxxxxxxabcd'), 'sk-ant-…abcd');
    assert.equal(maskKey('AIzaTESTONLYxxxxxxxxxxxxxxxx1234'), 'AIza…1234');
    assert.equal(maskKey('short-key'), '••••••••', 'short keys show nothing');
    assert.equal(maskKey(''), '');
  });
});

describe('key check (SIMULATED provider answers)', () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fake = (status: number, body: unknown) => (async (u: any, init?: any) => {
    const h: Record<string, string> = {};
    new Headers(init?.headers ?? (u instanceof Request ? u.headers : undefined)).forEach((v, k) => { h[k] = v; });
    seen.push({ url: String(u instanceof Request ? u.url : u), headers: h });
    return json(status, body);
  }) as typeof fetch;

  test('OpenAI: 200 = valid, sent as a Bearer header to the model list (no generation)', async () => {
    const c = await checkKey('openai', FAKE, fake(200, { data: [] }));
    assert.equal(c.status, 'valid');
    const last = seen[seen.length - 1];
    assert.equal(last.url, 'https://api.openai.com/v1/models');
    assert.equal(last.headers.authorization, `Bearer ${FAKE}`);
  });
  test('OpenAI: 401 = invalid; 429 = limited', async () => {
    assert.equal((await checkKey('openai', FAKE, fake(401, { error: { message: `Incorrect API key provided: ${FAKE}` } }))).status, 'invalid');
    assert.equal((await checkKey('openai', FAKE, fake(429, {}))).status, 'limited');
  });
  test('Gemini: key in the x-goog-api-key header, never in the URL; 400 API_KEY_INVALID = invalid', async () => {
    const c = await checkKey('gemini', FAKE, fake(400, { error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }));
    assert.equal(c.status, 'invalid');
    const last = seen[seen.length - 1];
    assert.ok(!last.url.includes(FAKE));
    assert.equal(last.headers['x-goog-api-key'], FAKE);
  });
  test('Anthropic through the official SDK: 401 authentication_error = invalid, 200 = valid', async () => {
    const bad = await checkKey('anthropic', FAKE, fake(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }));
    assert.equal(bad.status, 'invalid');
    assert.equal(bad.httpStatus, 401);
    assert.ok(seen[seen.length - 1].url.startsWith('https://api.anthropic.com/v1/models'));
    const ok = await checkKey('anthropic', FAKE, fake(200, { data: [], has_more: false, first_id: null, last_id: null }));
    assert.equal(ok.status, 'valid');
  });
  test('no network = unreachable, not invalid', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    assert.equal((await checkKey('openai', FAKE, down)).status, 'unreachable');
    assert.equal((await checkKey('anthropic', FAKE, down)).status, 'unreachable');
  });
  test('no key = missing, and nothing is sent', async () => {
    const n = seen.length;
    assert.equal((await checkKey('gemini', '', fake(200, {}))).status, 'missing');
    assert.equal(seen.length, n);
  });
  test('the key never appears in a result, even when the provider echoes it', async () => {
    const echo = (async () => { throw new Error(`boom ${FAKE}`); }) as unknown as typeof fetch;
    for (const c of [await checkKey('openai', FAKE, echo), await checkKey('openai', FAKE, fake(500, { error: FAKE }))]) assert.ok(!JSON.stringify(c).includes(FAKE));
  });
});

// llama.cpp: no llama-server is installed on this PC, so the down → up → down path is exercised against a tiny
// OpenAI-compatible MOCK server on a real loopback socket (SIMULATED llama-server; not the real program).
import * as http from 'http';
import { createLlamaCppProvider } from '../main/providers/llamacpp';
describe('llama.cpp unavailable → reconnect → unavailable (SIMULATED llama-server on a real socket)', () => {
  test('the provider follows the server coming and going without a restart', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') { res.end(JSON.stringify({ status: 'ok' })); return; }
      if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'mock.gguf' }] })); return; }
      res.setHeader('content-type', 'text/event-stream');
      res.end('data: {"choices":[{"delta":{"content":"pong"}}]}\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    await new Promise<void>((r) => srv.close(() => r())); // free the port: the server is "not started yet"
    const p = createLlamaCppProvider({ url: () => `http://127.0.0.1:${port}` });
    assert.equal(await p.available(), false, 'nothing listening');
    assert.deepEqual(await p.listModels(), []);
    await assert.rejects(p.chat({ model: 'x', messages: [{ role: 'user', content: 'ping' }] }), /llama-server\) is not answering/);
    await new Promise<void>((r) => srv.listen(port, '127.0.0.1', () => r()));
    try {
      assert.equal(await p.available(), true, 'reconnects once llama-server is up');
      assert.deepEqual(await p.listModels(), ['mock.gguf']);
      assert.equal((await p.chat({ model: 'mock.gguf', messages: [{ role: 'user', content: 'ping' }] })).content, 'pong');
    } finally { srv.closeAllConnections?.(); await new Promise<void>((r) => srv.close(() => r())); }
    assert.equal(await p.available(), false, 'and notices when it stops');
  });
});
