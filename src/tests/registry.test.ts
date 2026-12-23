import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry } from '../main/tools';
import { toGeminiSchema } from '../main/providers/gemini';

const reg = createRegistry();

describe('tool registry', () => {
  test('36+ tools registered', () => assert.ok(reg.list().length >= 36, `only ${reg.list().length}`));

  test('domain coverage matches spec', () => {
    const count = (d: string) => reg.list().filter((t) => t.domain === d).length;
    assert.equal(count('os'), 8, 'Window & OS');
    assert.equal(count('hardware'), 10, 'Hardware & optimization (incl. memory_report, optimize_memory)');
    assert.equal(count('memory'), 10, 'Memory vault (incl. list / forget) + sammi_help (self-documentation RAG)');
    assert.equal(count('developer'), 5, 'Developer');
    assert.equal(count('web'), 4, 'Web');
    assert.ok(count('productivity') >= 4, 'Productivity');
    assert.equal(count('media'), 5, 'Media Studio (image, upscale, restyle, video, gallery)');
  });

  test('every tool has description, schema, describe() and example prompts', () => {
    for (const t of reg.list()) {
      assert.ok(t.description.length > 15, t.name);
      assert.equal(t.parameters.type, 'object', t.name);
      assert.ok(t.examples.length >= 1, t.name);
      const sample: any = { name: 'x', action: 'list', setting: 'wifi', state: 'on', keys: 'ctrl+s', command: 'dir', path: 'a', text: 'b', source: 'c', symbols: ['btc'], query: 'q', title: 't', body: 'b', question: 'q', project: 'p', script: 'list', file: 'f', repo: 'r', topic: 't', fact: 'f', url: 'u' };
      assert.equal(typeof t.describe(sample), 'string', t.name);
    }
  });

  test('JSON-schema validation rejects bad args and applies defaults', () => {
    assert.throws(() => reg.validate('set_volume', { action: 'explode' }), /Invalid arguments/);
    assert.throws(() => reg.validate('open_app', {}), /name/);
    assert.throws(() => reg.validate('open_app', { name: 'x', evil: true }), /additional/);
    const a: any = { query: 'x' };
    reg.validate('web_search', a);
    assert.equal(a.count, 6);
    const b: any = { action: 'set', level: '55' };
    reg.validate('set_volume', b);
    assert.equal(b.level, 55, 'coerces numeric strings');
  });

  test('unknown tool is rejected', () => assert.throws(() => reg.validate('format_c_drive', {}), /Unknown tool/));

  test('function schemas export cleanly for OpenAI/Ollama and Gemini', () => {
    const fs = reg.toFunctionSchemas();
    assert.equal(fs.length, reg.list().length);
    for (const f of fs) {
      const g = toGeminiSchema(f.parameters);
      assert.ok(!JSON.stringify(g).includes('"default"'), 'gemini schema strips defaults');
      assert.ok(!JSON.stringify(g).includes('additionalProperties'));
    }
  });
});
