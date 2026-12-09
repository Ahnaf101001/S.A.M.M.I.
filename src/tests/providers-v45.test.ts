// Anthropic (official SDK) and llama.cpp chat providers, tested against a mocked fetch, plus local/cloud routing.
// These check the requests the providers would send and how streamed replies and errors are handled.
// They are NOT live API calls: the key is a dummy, and nothing leaves the PC.
import './_env-v41';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropicProvider, toAnthropicMessages, supportsEffort, supportsFallbacks } from '../main/providers/anthropic';
import { createLlamaCppProvider, isLoopbackUrl } from '../main/providers/llamacpp';
import { ToolsUnsupportedError, ChatMessage } from '../main/providers/types';
import { resolveProvider } from '../main/modes';
import { setLoggerQuiet } from '../main/logger';

setLoggerQuiet(true);

const sse = (events: { event: string; data: any }[]) =>
  new Response(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });

function claudeStream(blocks: ({ type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: any })[], stop = 'end_turn') {
  const ev: { event: string; data: any }[] = [{ event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } } }];
  blocks.forEach((b, i) => {
    if (b.type === 'text') {
      ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } } });
      for (const part of b.text.match(/.{1,5}/g) ?? []) ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: part } } });
    } else {
      ev.push({ event: 'content_block_start', data: { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } } });
      ev.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } } });
    }
    ev.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: i } });
  });
  ev.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } } });
  ev.push({ event: 'message_stop', data: { type: 'message_stop' } });
  return sse(ev);
}

function recorder(reply: () => Response) {
  const calls: { url: string; init: any; body: any; headers: Headers }[] = [];
  const f = (async (url: any, init: any) => {
    calls.push({ url: String(url), init, body: init?.body ? JSON.parse(String(init.body)) : null, headers: new Headers(init?.headers) });
    return reply();
  }) as typeof fetch;
  return { f, calls };
}

describe('Anthropic provider (mocked fetch, official SDK)', () => {
  test('streams text, sends the Messages API shape with the key, system prompt and images', async () => {
    const { f, calls } = recorder(() => claudeStream([{ type: 'text', text: 'Hello from Claude.' }]));
    const p = createAnthropicProvider({ apiKey: () => 'sk-ant-test', fetch: f, maxRetries: 0 });
    const toks: string[] = [];
    const r = await p.chat({ model: 'claude-opus-5-5', messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi', images: ['data:image/png;base64,iVBORw0KGgo='] }], onToken: (t) => toks.push(t) });
    assert.equal(r.content, 'Hello from Claude.');
    assert.ok(toks.length > 1, 'tokens were streamed');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
    // SDK 1.18 (API version 2026-10-21) sends the key as a bearer token.
    assert.equal(calls[0].headers.get('authorization'), 'Bearer sk-ant-test');
    assert.ok(calls[0].headers.get('anthropic-version'));
    const b = calls[0].body;
    assert.equal(b.model, 'claude-opus-5-5');
    assert.equal(b.stream, true);
    assert.equal(b.system, 'Be brief.');
    assert.equal(b.temperature, undefined, 'no sampling params (rejected by current models)');
    assert.equal(b.thinking, undefined, 'adaptive thinking is the default on Opus 5.5');
    assert.deepEqual(b.output_config, { effort: 'medium' });
    assert.equal(b.fallbacks, 'default');
    assert.match(calls[0].headers.get('anthropic-beta') ?? '', /server-side-fallback-2026-07-01/);
    assert.deepEqual(b.messages[0].content[0], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } });
    assert.deepEqual(b.messages[0].content[1], { type: 'text', text: 'Hi' });
  });

  test('returns tool calls, keeps the native turn for replay, and batches tool results into one user message', async () => {
    const { f, calls } = recorder(() => claudeStream([{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: { zone: 'Asia/Dhaka' } }], 'tool_use'));
    const p = createAnthropicProvider({ apiKey: () => 'k', fetch: f, maxRetries: 0 });
    const r = await p.chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'time?' }], tools: [{ name: 'get_time', description: 'Current time', parameters: { type: 'object', properties: { zone: { type: 'string' } } } }] });
    assert.deepEqual(r.toolCalls, [{ id: 'toolu_1', name: 'get_time', args: { zone: 'Asia/Dhaka' } }]);
    assert.equal(calls[0].body.tools[0].input_schema.type, 'object');
    assert.equal(calls[0].body.tools[0].eager_input_streaming, true);
    const raw: any = r.raw;
    assert.ok(Array.isArray(raw.anthropic));
    const hist: ChatMessage[] = [
      { role: 'user', content: 'time?' },
      { role: 'assistant', content: r.content, toolCalls: r.toolCalls, raw: r.raw },
      { role: 'tool', content: '10:00', toolCallId: 'toolu_1', toolName: 'get_time' },
      { role: 'tool', content: 'ERROR: x', toolCallId: 'toolu_2', toolName: 'other' },
    ];
    const m = toAnthropicMessages(hist).messages;
    assert.equal(m.length, 3);
    assert.deepEqual(m[1].content, raw.anthropic, 'previous Claude turn replayed unchanged');
    assert.equal((m[2].content as any[]).length, 2, 'both tool results in one user message');
    assert.equal((m[2].content as any[])[1].is_error, true);
  });

  test('ignores another provider’s raw turn (e.g. Gemini parts)', () => {
    const m = toAnthropicMessages([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', raw: [{ text: 'b' }] }]).messages;
    assert.deepEqual(m[1].content, [{ type: 'text', text: 'b' }]);
  });

  test('refusal stop reason yields a plain message and no tool calls', async () => {
    const { f } = recorder(() => claudeStream([], 'refusal'));
    const r = await createAnthropicProvider({ apiKey: () => 'k', fetch: f, maxRetries: 0 }).chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] });
    assert.deepEqual(r.toolCalls, []);
    assert.match(r.content, /declined/);
  });

  test('a tool call truncated by max_tokens is never returned for execution', async () => {
    const { f } = recorder(() => claudeStream([{ type: 'tool_use', id: 't', name: 'run_shell', input: { command: 'dir' } }], 'max_tokens'));
    await assert.rejects(createAnthropicProvider({ apiKey: () => 'k', fetch: f, maxRetries: 0 }).chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'run_shell', description: 'd', parameters: { type: 'object' } }] }), /ran out of output/);
  });

  test('HTTP errors map to readable messages without the key', async () => {
    const err = (status: number, type: string) => () => new Response(JSON.stringify({ type: 'error', error: { type, message: 'nope' } }), { status, headers: { 'content-type': 'application/json' } });
    for (const [status, type, re] of [[401, 'authentication_error', /rejected the API key/], [429, 'rate_limit_error', /rate limit/], [404, 'not_found_error', /model not found/]] as const) {
      const { f } = recorder(err(status, type));
      await assert.rejects(createAnthropicProvider({ apiKey: () => 'sk-ant-secret', fetch: f, maxRetries: 0 }).chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] }), (e: Error) => re.test(e.message) && !e.message.includes('sk-ant-secret'));
    }
  });

  test('missing key fails before any request; model gating helpers', async () => {
    const { f, calls } = recorder(() => claudeStream([]));
    const p = createAnthropicProvider({ apiKey: () => '', fetch: f });
    assert.equal(await p.available(), false);
    await assert.rejects(p.chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] }), /key missing/);
    assert.equal(calls.length, 0);
    assert.equal(supportsEffort('claude-haiku-4-5'), false);
    assert.equal(supportsEffort('claude-sonnet-5-5'), true);
    assert.equal(supportsFallbacks('claude-haiku-5-5'), false);
    // v4.6: only the models Anthropic documents the "default" fallback form for
    for (const m of ['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-fable-5-2']) assert.equal(supportsFallbacks(m), true, m);
    for (const m of ['claude-mythos-5-2', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-opus-5-5-fast']) assert.equal(supportsFallbacks(m), false, m);
  });
  test('v4.6: a mid-stream refusal discards the partial text and its tool calls', async () => {
    const { f } = recorder(() => claudeStream([{ type: 'text', text: 'Sure, step one is' }, { type: 'tool_use', id: 't', name: 'run_shell', input: { command: 'dir' } }], 'refusal'));
    const r = await createAnthropicProvider({ apiKey: () => 'k', fetch: f, maxRetries: 0 }).chat({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'x' }] });
    assert.deepEqual(r.toolCalls, []);
    assert.doesNotMatch(r.content, /step one/);
    assert.match(r.content, /declined/);
  });
});

describe('llama.cpp provider (mocked llama-server)', () => {
  test('health, model list and streamed chat over the OpenAI-compatible API', async () => {
    const seen: string[] = [];
    const f = (async (url: any, init: any) => {
      const u = String(url); seen.push(u);
      if (u.endsWith('/health')) return new Response(JSON.stringify({ status: 'ok' }));
      if (u.endsWith('/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-3b-instruct-q4_k_m.gguf' }] }));
      assert.equal(JSON.parse(init.body).stream, true);
      return new Response('data: {"choices":[{"delta":{"content":"Hi "}}]}\n\ndata: {"choices":[{"delta":{"content":"there"}}]}\n\ndata: [DONE]\n\n');
    }) as typeof fetch;
    const p = createLlamaCppProvider({ url: () => 'http://127.0.0.1:8080', fetch: f });
    assert.equal(await p.available(), true);
    assert.deepEqual(await p.listModels(), ['qwen2.5-3b-instruct-q4_k_m.gguf']);
    const r = await p.chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.content, 'Hi there');
    assert.ok(seen.every((u) => u.startsWith('http://127.0.0.1:8080/')));
  });

  test('a loading model (503) is not available; tool errors switch to prompt mode', async () => {
    const f = (async (url: any) => String(url).endsWith('/health') ? new Response(JSON.stringify({ status: 'loading model' }), { status: 503 }) : new Response('tools param requires --jinja flag', { status: 500 })) as typeof fetch;
    const p = createLlamaCppProvider({ url: () => 'http://localhost:8080', fetch: f });
    assert.equal(await p.available(), false);
    await assert.rejects(p.chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }] }), ToolsUnsupportedError);
  });

  test('non-loopback addresses are refused without any request', async () => {
    let n = 0;
    const f = (async () => { n++; return new Response('{}'); }) as typeof fetch;
    const p = createLlamaCppProvider({ url: () => 'http://192.168.1.20:8080', fetch: f });
    assert.equal(await p.available(), false);
    await assert.rejects(p.chat({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }), /not on this computer/);
    assert.equal(n, 0);
    assert.equal(isLoopbackUrl('http://[::1]:8080'), true);
    assert.equal(isLoopbackUrl('http://localhost.evil.com'), false);
  });
});

describe('routing with Anthropic and llama.cpp', () => {
  const base = { ollama: false, gemini: false, openai: false, anthropic: false, llamacpp: false, internet: true };
  test('offline mode uses llama.cpp when it is the only local engine, never a cloud key', () => {
    assert.equal(resolveProvider('offline', 'anthropic', { ...base, anthropic: true, llamacpp: true }).provider, 'llamacpp');
    assert.equal(resolveProvider('offline', 'anthropic', { ...base, anthropic: true }).provider, null);
  });
  test('online mode picks Anthropic when preferred and keyed', () => {
    assert.equal(resolveProvider('online', 'anthropic', { ...base, anthropic: true, gemini: true }).provider, 'anthropic');
    assert.equal(resolveProvider('online', 'ollama', { ...base, anthropic: true }).provider, 'anthropic');
  });
  test('hybrid keeps a preferred local llama.cpp for chat and system tasks', () => {
    assert.equal(resolveProvider('hybrid', 'llamacpp', { ...base, llamacpp: true, gemini: true }, 'chat').provider, 'llamacpp');
    assert.equal(resolveProvider('hybrid', 'gemini', { ...base, llamacpp: true, gemini: true }, 'system').provider, 'llamacpp');
  });
});
