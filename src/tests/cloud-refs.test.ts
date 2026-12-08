// Cloud reference-image adapters, tested against a mocked fetch. These check the request each adapter would send to the
// official endpoints and how replies and errors are handled. They are NOT live API calls: no key is used and nothing leaves the PC.
import './_env-v41';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as zlib from 'zlib';
import { cloudReferenceImage, referencePrompt, GEMINI_REFERENCE_MODEL } from '../main/media/cloud';
import { referenceImage, MediaEnv } from '../main/media';
import { imageDims } from '../main/media/quality';
import { setLoggerQuiet } from '../main/logger';

setLoggerQuiet(true);

/** A valid black PNG of the given size (so size checks and fitting behave as with a real reply). */
function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const t = Buffer.from(type); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const REF = png(8, 8);
type Call = { url: string; init: any };
function mockFetch(reply: (c: Call) => { status?: number; json: any }) {
  const calls: Call[] = [];
  const f = (async (url: any, init: any) => { const c = { url: String(url), init }; calls.push(c); const r = reply(c); return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } }); }) as unknown as typeof fetch;
  return { f, calls };
}
const env = (mode: 'online' | 'offline' = 'online'): MediaEnv => ({ mode, internet: mode !== 'offline', note: () => {}, lang: 'en' } as MediaEnv);

before(() => { process.env.OPENAI_API_KEY = 'sk-test-not-a-real-key'; process.env.GEMINI_API_KEY = 'test-not-a-real-key'; });
after(() => { delete process.env.OPENAI_API_KEY; delete process.env.GEMINI_API_KEY; });

describe('reference prompt', () => {
  test('names each picture by its role and states the limits', () => {
    const t = referencePrompt('full-body portrait in the rain', ['character', 'outfit'], '9:16', 'blurry');
    assert.match(t, /9:16/);
    assert.match(t, /Image 1 gives the primary character: keep the same overall identity/);
    assert.match(t, /Image 2 gives the outfit/);
    assert.match(t, /Request: full-body portrait in the rain/);
    assert.match(t, /Avoid: blurry/);
    assert.match(t, /exact likeness is not guaranteed/);
  });
});

describe('OpenAI adapter (mocked network)', () => {
  test('sends a multipart request with one image[] part per reference to /v1/images/edits', async () => {
    const { f, calls } = mockFetch(() => ({ json: { data: [{ b64_json: png(1024, 1024).toString('base64') }] } }));
    const r = await cloudReferenceImage('openai', 'a hero', [{ buf: REF, mime: 'image/png', role: 'character' }, { buf: REF, mime: 'image/png', role: 'outfit' }], '1:1', { model: 'dall-e-3' }, f);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.openai.com/v1/images/edits');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test-not-a-real-key');
    const form = calls[0].init.body as FormData;
    assert.equal(form.get('model'), 'gpt-image-1', 'a dall-e model is replaced: only gpt-image models take several pictures');
    assert.equal(form.getAll('image[]').length, 2);
    assert.equal(form.get('size'), '1024x1024');
    assert.match(String(form.get('prompt')), /Image 2 gives the outfit/);
    assert.deepEqual(imageDims(r.buf), { width: 1024, height: 1024 });
  });

  test('an API error is reported with the provider\'s message, not as success', async () => {
    const { f } = mockFetch(() => ({ status: 401, json: { error: { message: 'Incorrect API key provided' } } }));
    await assert.rejects(cloudReferenceImage('openai', 'x', [{ buf: REF, mime: 'image/png', role: 'general' }], '1:1', { model: 'gpt-image-1' }, f), /401|Incorrect API key/);
  });

  test('more than 4 references are refused before any request', async () => {
    const { f, calls } = mockFetch(() => ({ json: {} }));
    const five = Array.from({ length: 5 }, () => ({ buf: REF, mime: 'image/png', role: 'general' as const }));
    await assert.rejects(cloudReferenceImage('openai', 'x', five, '1:1', { model: 'gpt-image-1' }, f), /at most 4/);
    assert.equal(calls.length, 0);
  });
});

describe('Gemini adapter (mocked network)', () => {
  test('sends text plus one inline_data part per picture to generateContent; Imagen is swapped for a native image model', async () => {
    const { f, calls } = mockFetch(() => ({ json: { candidates: [{ content: { parts: [{ text: 'ok' }, { inlineData: { mimeType: 'image/png', data: png(64, 64).toString('base64') } }] } }] } }));
    const r = await cloudReferenceImage('gemini', 'a hero', [{ buf: REF, mime: 'image/png', role: 'character' }, { buf: REF, mime: 'image/jpeg', role: 'background' }], '16:9', { model: 'imagen-4.0-generate-001' }, f);
    assert.equal(calls[0].url, `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_REFERENCE_MODEL}:generateContent`);
    assert.equal(calls[0].init.headers['x-goog-api-key'], 'test-not-a-real-key');
    const body = JSON.parse(calls[0].init.body);
    const parts = body.contents[0].parts;
    assert.equal(parts.length, 3);
    assert.match(parts[0].text, /Image 2 gives the background/);
    assert.equal(parts[2].inline_data.mime_type, 'image/jpeg');
    assert.deepEqual(body.generationConfig.responseModalities, ['TEXT', 'IMAGE']);
    assert.deepEqual(imageDims(r.buf), { width: 64, height: 64 });
  });

  test('a reply without an image is an error', async () => {
    const { f } = mockFetch(() => ({ json: { candidates: [{ content: { parts: [{ text: 'I cannot help with that.' }] } }] } }));
    await assert.rejects(cloudReferenceImage('gemini', 'x', [{ buf: REF, mime: 'image/png', role: 'general' }], '1:1', { model: GEMINI_REFERENCE_MODEL }, f), /no image/);
  });
});

describe('reference generation gate', () => {
  const refs = [{ buf: REF, role: 'character' as const }];
  test('nothing is sent without consent for the request', async () => {
    const { f, calls } = mockFetch(() => ({ json: {} }));
    await assert.rejects(referenceImage({ prompt: 'a hero', provider: 'openai', refs, cloudConsent: false }, env(), f), /needs your OK/);
    assert.equal(calls.length, 0);
  });
  test('offline mode refuses and points to the local alternative', async () => {
    const { f, calls } = mockFetch(() => ({ json: {} }));
    await assert.rejects(referenceImage({ prompt: 'a hero', provider: 'openai', refs, cloudConsent: true }, env('offline'), f), /Image → Image on the local engine/);
    assert.equal(calls.length, 0);
  });
  test('the content gate runs first; Mature mode never applies to uploaded pictures', async () => {
    const { f, calls } = mockFetch(() => ({ json: {} }));
    await assert.rejects(referenceImage({ prompt: 'nude photo of her', provider: 'openai', refs, cloudConsent: true }, env(), f));
    assert.equal(calls.length, 0);
  });
  test('with consent: one request, the result is saved, and the report gives the size the provider painted', async () => {
    const { f, calls } = mockFetch(() => ({ json: { data: [{ b64_json: png(1024, 1024).toString('base64') }] } }));
    const out = await referenceImage({ prompt: 'a knight on a hill', provider: 'openai', refs, cloudConsent: true, aspect: '1:1', quality: 'standard' }, env(), f);
    assert.equal(calls.length, 1);
    assert.deepEqual(out.quality.native, { width: 1024, height: 1024 });
    assert.deepEqual(out.quality.actual, { width: 1024, height: 1024 });
    assert.equal(out.quality.method, 'native');
    assert.match(out.item.prompt, /from references/);
  });
});
