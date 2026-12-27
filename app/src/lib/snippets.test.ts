import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mergeImportedSnippets,
  parseImportedSnippetsJson,
  pinSnippet,
  promoteSnippetOnUse,
  serializeSnippetsJson,
  sortSnippets,
  unpinSnippet,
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

describe('#857 — pin snippets to top', () => {
  const base = (): SnippetItem[] => [
    { id: 'a', name: 'A', content: 'a', updatedAt: 1 },
    { id: 'b', name: 'B', content: 'b', updatedAt: 2 },
    { id: 'c', name: 'C', content: 'c', updatedAt: 3 },
    { id: 'd', name: 'D', content: 'd', updatedAt: 4 },
  ];
  const ids = (items: SnippetItem[]) => items.map((s) => s.id);

  it('a new pin sits above earlier pins and the rest keep their order', () => {
    let items = pinSnippet(base(), 'b');
    assert.deepEqual(ids(items), ['b', 'a', 'c', 'd']);
    items = pinSnippet(items, 'd');
    assert.deepEqual(ids(items), ['d', 'b', 'a', 'c']);
    items = pinSnippet(items, 'b');
    assert.deepEqual(ids(items), ['b', 'd', 'a', 'c']);
    assert.ok(items[0].pinned && items[1].pinned && !items[2].pinned);

    // sortSnippets is stable for the unpinned tail.
    assert.deepEqual(ids(sortSnippets(items)), ['b', 'd', 'a', 'c']);
  });

  it('using a pinned snippet never reorders it', () => {
    const items = sortSnippets(
      base().map((s) => (s.id === 'b' || s.id === 'd' ? { ...s, pinned: true } : s)),
    );
    assert.deepEqual(ids(items), ['b', 'd', 'a', 'c']);
    assert.deepEqual(ids(promoteSnippetOnUse(items, 'b')), ['b', 'd', 'a', 'c']);
  });

  it('unpinning drops the snippet to the top of the unpinned block', () => {
    let items = sortSnippets(
      base().map((s) => (s.id === 'b' || s.id === 'd' ? { ...s, pinned: true } : s)),
    );
    assert.deepEqual(ids(items), ['b', 'd', 'a', 'c']);
    items = unpinSnippet(items, 'b');
    assert.deepEqual(ids(items), ['d', 'b', 'a', 'c']);
    assert.ok(!items[1].pinned && items[1].pinnedAt === undefined);
  });

  it('unpinned snippets still move to the top of their own list on use', () => {
    const items = sortSnippets(
      base().map((s) => (s.id === 'b' ? { ...s, pinned: true, pinnedAt: 10 } : s)),
    );
    assert.deepEqual(ids(items), ['b', 'a', 'c', 'd']);
    assert.deepEqual(ids(promoteSnippetOnUse(items, 'd')), ['b', 'd', 'a', 'c']);
    assert.deepEqual(ids(promoteSnippetOnUse(items, 'a')), ['b', 'a', 'c', 'd']);
  });

  it('export strips pins while the disk mirror keeps them', () => {
    const items = pinSnippet(base(), 'c');
    const exported = parseImportedSnippetsJson(serializeSnippetsJson(items));
    assert.ok(exported);
    assert.ok(exported.every((s) => !s.pinned && s.pinnedAt === undefined));

    const mirrored = parseImportedSnippetsJson(
      serializeSnippetsJson(items, { includePins: true }),
      { keepPins: true },
    );
    assert.ok(mirrored);
    const c = mirrored.find((s) => s.id === 'c');
    assert.ok(c?.pinned);
    assert.equal(c?.pinnedAt, items.find((s) => s.id === 'c')?.pinnedAt);
  });

  it('merging an import updates contents but keeps this device\'s pins', () => {
    const existing = pinSnippet(base(), 'a');
    const incoming: SnippetItem[] = [
      { id: 'a', name: 'A', content: 'a-new', updatedAt: 99 },
      { id: 'e', name: 'E', content: 'e', updatedAt: 100 },
    ];
    const res = mergeImportedSnippets(existing, incoming, 'merge');
    const a = res.items.find((s) => s.id === 'a');
    assert.equal(a?.content, 'a-new');
    assert.ok(a?.pinned);
    const e = res.items.find((s) => s.id === 'e');
    assert.ok(e && !e.pinned);
  });

  it('SnippetsPanel offers Pin / Unpin and a pinned row style', () => {
    const panelVue = fs.readFileSync(path.join(APP_ROOT, 'src/components/SnippetsPanel.vue'), 'utf8');
    const runnerTs = fs.readFileSync(path.join(APP_ROOT, 'src/composables/useSnippetRunner.ts'), 'utf8');
    assert.match(panelVue, /togglePin/);
    assert.match(panelVue, /snippets\.pin/);
    assert.match(panelVue, /snippets\.unpin/);
    assert.match(panelVue, /is-pinned/);
    assert.match(panelVue, /useSnippetRunner/);
    assert.match(runnerTs, /promoteSnippetOnUse/);
    assert.doesNotMatch(panelVue, /pinSnippetToTop/);
  });
});
