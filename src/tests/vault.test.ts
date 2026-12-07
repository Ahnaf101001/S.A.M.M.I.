import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setVaultRoot } from '../main/paths';
import { initVault, writeNote, readNote, appendNote, searchVault, resolveNote, listNotes, archiveNote, replaceInNote, VAULT_FOLDERS } from '../main/vault';
import { createRegistry } from '../main/tools';
import { ApprovalGate } from '../main/approval';
import { Agent } from '../main/agent';
import { setLoggerQuiet } from '../main/logger';

setLoggerQuiet(true);
let dir: string;

describe('Markdown memory vault', () => {
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-vault-')); setVaultRoot(dir); initVault(); });
  after(() => { setVaultRoot(null); fs.rmSync(dir, { recursive: true, force: true }); });

  test('creates Obsidian-compatible folder structure', () => {
    for (const f of ['projects', 'preferences', 'daily-notes', 'knowledge']) assert.ok(fs.existsSync(path.join(dir, f)), f);
    assert.ok(VAULT_FOLDERS.length >= 4);
    assert.ok(fs.existsSync(path.join(dir, 'README.md')));
  });

  test('write → read round-trip with YAML frontmatter', () => {
    const p = writeNote('projects/thesis.md', 'Chapter 2 is about transformer attention.', { title: 'Thesis', tags: ['ml'] });
    assert.equal(p, 'projects/thesis.md');
    const n = readNote('projects/thesis');
    assert.match(n.content, /^---\ncreated: /);
    assert.match(n.content, /tags: \[ml\]/);
    assert.match(n.content, /# Thesis/);
  });

  test('persists on disk across "sessions" (fresh read from filesystem)', () => {
    writeNote('knowledge/router.md', 'The home router admin password is on the sticker under the device.', { title: 'Router' });
    appendNote('knowledge/router.md', 'Wi-Fi channel changed to 36.');
    const raw = fs.readFileSync(path.join(dir, 'knowledge', 'router.md'), 'utf8');
    assert.match(raw, /sticker/);
    assert.match(raw, /channel changed to 36/);
    assert.ok(listNotes().includes('knowledge/router.md'));
  });

  test('refuses overwriting and path traversal outside the vault', () => {
    assert.throws(() => writeNote('projects/thesis.md', 'x'), /already exists/);
    assert.throws(() => resolveNote('../../Windows/system.ini'), /escapes the vault/);
    assert.throws(() => resolveNote('..\\..\\evil'), /escapes the vault/);
  });

  test('hybrid search finds by keyword and by fuzzy/semantic similarity', async () => {
    writeNote('preferences/coffee.md', 'User loves black coffee with no sugar in the morning.', { title: 'Coffee' });
    writeNote('knowledge/docker.md', 'Docker compose up -d starts containers in the background.', { title: 'Docker notes' });
    writeNote('knowledge/bangla.md', 'আমার প্রিয় খাবার বিরিয়ানি।', { title: 'খাবার' });
    const k = await searchVault('docker containers');
    assert.equal(k[0].path, 'knowledge/docker.md');
    const fuzzy = await searchVault('cofee preferences'); // misspelled → trigram semantic fallback
    assert.equal(fuzzy[0].path, 'preferences/coffee.md');
    const bn = await searchVault('বিরিয়ানি');
    assert.equal(bn[0].path, 'knowledge/bangla.md');
    assert.ok(k[0].snippet.length > 0);
  });

  test('hybrid search uses an embedder when available and caches vectors', async () => {
    let calls = 0;
    const embed = async (texts: string[]) => { calls++; return texts.map((t) => [t.includes('coffee') || t.includes('drink') ? 1 : 0, t.includes('docker') ? 1 : 0, 0.1]); };
    const r = await searchVault('what do I like to drink', 3, embed);
    assert.equal(r[0].path, 'preferences/coffee.md');
    assert.ok(fs.existsSync(path.join(dir, '.sammi', 'embeddings.json')));
    const before = calls;
    await searchVault('drink', 3, embed);
    assert.equal(calls - before, 1, 'only the query is embedded on the second search (docs cached)');
  });

  test('replace + archive never delete content', () => {
    replaceInNote('projects/thesis.md', 'transformer attention', 'state-space models');
    assert.match(readNote('projects/thesis.md').content, /state-space models/);
    const dest = archiveNote('projects/thesis.md');
    assert.equal(dest, 'archive/thesis.md');
    assert.ok(fs.existsSync(path.join(dir, 'archive', 'thesis.md')));
  });

  test('remember_preference tool writes to vault and is injected into the system prompt (cross-session memory)', async () => {
    const reg = createRegistry();
    const agent = new Agent({ registry: reg, gate: new ApprovalGate(5), emit: () => {} });
    const r = await agent.executeTool('remember_preference', { topic: 'editor', fact: 'User prefers VS Code with the One Dark theme' });
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(path.join(dir, 'preferences', 'editor.md')));
    const fresh = new Agent({ registry: reg, gate: new ApprovalGate(5), emit: () => {} });
    assert.match(fresh.systemPrompt('en'), /One Dark theme/);
    const s = await agent.executeTool('vault_search', { query: 'which editor theme' });
    assert.match(s.summary, /preferences\/editor\.md/);
  });
});
