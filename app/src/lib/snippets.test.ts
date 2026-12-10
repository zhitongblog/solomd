import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mergeImportedSnippets,
  parseImportedSnippetsJson,
  serializeSnippetsJson,
  type SnippetItem,
} from './snippets.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../..');

describe('Snippets JSON export, import, merge, and snippets.json disk mirror', () => {
  it('round-trips versioned envelope and also accepts bare SnippetItem[] arrays', () => {
    const items: SnippetItem[] = [
      { id: 's1', name: 'Callout', category: 'Alert', content: '> [!TIP]\n> %%@@', updatedAt: 1000 },
      { id: 's2', name: 'Date Header', content: '## ${date}\n@@', updatedAt: 2000 },
    ];

    const json = serializeSnippetsJson(items);
    const parsed = parseImportedSnippetsJson(json);
    assert.ok(parsed);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], items[0]);
    assert.deepEqual(parsed[1], items[1]);

    // Bare array format (e.g. copied directly from localStorage)
    const bare = parseImportedSnippetsJson(JSON.stringify([{ name: 'Quick', content: 'hello @@' }]));
    assert.ok(bare);
    assert.equal(bare.length, 1);
    assert.equal(bare[0].name, 'Quick');
    assert.equal(bare[0].content, 'hello @@');
    assert.ok(bare[0].id.length > 0);

    // Invalid payloads return null
    assert.equal(parseImportedSnippetsJson('not json'), null);
    assert.equal(parseImportedSnippetsJson('{"foo": 1}'), null);
  });

  it('merges imported snippets by id update, skips exact duplicates, and appends new entries', () => {
    const existing: SnippetItem[] = [
      { id: 'a', name: 'Alpha', category: 'Cat', content: 'old', updatedAt: 100 },
      { id: 'b', name: 'Beta', content: 'same-body', updatedAt: 100 },
    ];
    const incoming: SnippetItem[] = [
      { id: 'a', name: 'Alpha', category: 'Cat', content: 'new-body', updatedAt: 200 },
      { id: 'b-other', name: 'Beta', content: 'same-body', updatedAt: 200 },
      { id: 'c', name: 'Gamma', content: 'brand-new', updatedAt: 300 },
    ];

    const res = mergeImportedSnippets(existing, incoming, 'merge');
    assert.equal(res.added, 1);
    assert.equal(res.updated, 1);
    assert.equal(res.skipped, 1);
    assert.equal(res.items.length, 3);
    assert.equal(res.items.find((x) => x.id === 'a')?.content, 'new-body');
    assert.equal(res.items.find((x) => x.id === 'c')?.content, 'brand-new');
  });

  it('wires Rust read_snippets_file/write_snippets_file and SnippetsPanel import/export/reveal UI', () => {
    const commandsRs = fs.readFileSync(path.join(APP_ROOT, 'src-tauri/src/commands.rs'), 'utf8');
    assert.match(commandsRs, /pub fn read_snippets_file/);
    assert.match(commandsRs, /pub fn write_snippets_file/);
    assert.match(commandsRs, /snippets\.json/);

    const libRs = fs.readFileSync(path.join(APP_ROOT, 'src-tauri/src/lib.rs'), 'utf8');
    assert.match(libRs, /commands::read_snippets_file/);
    assert.match(libRs, /commands::write_snippets_file/);

    const panelVue = fs.readFileSync(path.join(APP_ROOT, 'src/components/SnippetsPanel.vue'), 'utf8');
    assert.match(panelVue, /exportSnippetsJson/);
    assert.match(panelVue, /importSnippetsJson/);
    assert.match(panelVue, /revealSnippetsConfig/);
    assert.match(panelVue, /syncSnippetsWithDisk/);
  });
});
