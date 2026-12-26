import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatTableCellWithMarkers } from './plain-markers.ts';
import { createPhaseTracker, makeSafeHttpPhaseLabel } from './plugin-v2.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMP = join(HERE, '..', 'components');

describe('v5.7.3 — #977 Secondary confirmation for Reset Defaults & Delete Category', () => {
  it('routes reset-defaults and delete-category through the shared Enter/Space alertdialog with storage & focus-return guards', () => {
    const panel = readFileSync(join(COMP, 'MindmapEmojiPanel.vue'), 'utf8');
    assert.match(panel, /data-emgr-action="reset-defaults"/);
    assert.match(panel, /data-emgr-action="delete-category"/);
    assert.match(panel, /requestResetDefaults/);
    assert.match(panel, /requestDeleteActiveCategory/);
    assert.match(panel, /kind:\s*'reset-defaults'/);
    assert.match(panel, /kind:\s*'delete-category'/);
    assert.match(panel, /kind:\s*'delete-icon'/);
    assert.match(panel, /focusReturnTargetForAction/);
    assert.match(panel, /e\.code === 'NumpadEnter'/);
    assert.match(panel, /target\.items\.length !== pending\.count/);
    assert.match(panel, /loaded\.length <= 1/);
    assert.match(panel, /v-if="confirmDeleteOpen && confirmAction"/);
    // Neither action executes immediately without opening confirmation
    const delFn = panel.slice(panel.indexOf('function handleDeleteActiveCategory()'), panel.indexOf('function handleResetDefaults()'));
    assert.match(delFn, /requestDeleteActiveCategory\(\)/);
    assert.doesNotMatch(delFn, /removeEmojiCategory\(/);
    const resetFn = panel.slice(panel.indexOf('function handleResetDefaults()'), panel.indexOf('function onCatNameEnter('));
    assert.match(resetFn, /requestResetDefaults\(\)/);
    assert.doesNotMatch(resetFn, /resetMindmapEmojiCategories\(/);
  });
});

describe('v5.7.3 — #941 Sticky embedded FileTree header toolbar', () => {
  it('pins the embedded Folders bar at top: 0 with an opaque sidebar background and cleans up scroll listener', () => {
    const ft = readFileSync(join(COMP, 'FileTree.vue'), 'utf8');
    assert.match(ft, /\.ftree--embedded \.ftree__section\s*\{[\s\S]*?position:\s*sticky;[\s\S]*?top:\s*0;[\s\S]*?left:\s*0;[\s\S]*?background:\s*var\(--bg-sidebar\);/);
    assert.match(ft, /ftree__section--stuck/);
    assert.match(ft, /linear-gradient\(var\(--accent-soft\), var\(--accent-soft\)\), var\(--bg-sidebar\)/);
    assert.match(ft, /scrollHostEl\.addEventListener\('scroll', updateSectionStuck, \{ passive: true \}\)/);
    assert.match(ft, /scrollHostEl\.removeEventListener\('scroll', updateSectionStuck\)/);
  });
});

describe('v5.7.3 — #976 Plugin timeout phase diagnostics & DNS deadline', () => {
  it('strips URL userinfo, path, and query tokens from timeout phase labels', () => {
    assert.equal(
      makeSafeHttpPhaseLabel('post', 'https://alice:secret@rpc.cnblogs.com/metaweblog/demo?token=xyz'),
      'rpc:http.request (POST rpc.cnblogs.com)',
    );
    assert.equal(makeSafeHttpPhaseLabel('get', 'not a url?secret=123'), 'rpc:http.request (GET)');
    assert.equal(makeSafeHttpPhaseLabel('POST<1>', 'https://example.com/a'), 'rpc:http.request (POST example.com)');
  });

  it('tracks concurrent in-flight RPC phases independently without clobbering slower calls', () => {
    const tracker = createPhaseTracker('waiting-iframe-ready');
    assert.equal(tracker.current(), 'waiting-iframe-ready');
    tracker.setBase('worker-running');
    assert.equal(tracker.current(), 'worker-running');
    tracker.startRpc(1, makeSafeHttpPhaseLabel('POST', 'https://rpc.cnblogs.com/metaweblog/demo'));
    tracker.startRpc(2, 'rpc:assets.readBase64');
    assert.equal(tracker.current(), 'rpc:http.request (POST rpc.cnblogs.com), rpc:assets.readBase64');
    tracker.endRpc(2);
    assert.equal(tracker.current(), 'rpc:http.request (POST rpc.cnblogs.com)');
    tracker.endRpc(1);
    assert.equal(tracker.current(), 'worker-running');
  });

  it('reports execution phase on timeout, bounds Rust DNS lookup, and gives connection tests headroom above HTTP timeout', () => {
    const lib = readFileSync(join(HERE, 'plugin-v2.ts'), 'utf8');
    assert.match(lib, /Plugin script timed out after \$\{Math\.round\(timeoutMs \/ 1000\)\}s \(phase: \$\{phaseTracker\.current\(\)\}\)/);
    assert.match(lib, /worker\.onmessageerror/);
    assert.match(lib, /iframe\.onerror/);
    assert.match(lib, /iframe\.setAttribute\('sandbox',\s*'allow-scripts'\);/);
    assert.doesNotMatch(lib, /setAttribute\('sandbox',[^)]*allow-same-origin/);

    const vue = readFileSync(join(COMP, 'PluginsV2Section.vue'), 'utf8');
    assert.match(vue, /timeoutMs:\s*20_000/);
    assert.match(vue, /Math\.min\(Math\.max\(Number\(req\.timeoutMs\) \|\| 15_000, 1_000\), 15_000\)/);

    const host = readFileSync(join(HERE, '../../src-tauri/src/plugin_host.rs'), 'utf8');
    assert.match(host, /tokio::time::timeout\(\s*dns_timeout,/);
    assert.match(host, /remaining_deadline_timeout/);
  });
});

describe('v5.7.3 — #978 Show inline Markdown markers inside table cells when alwaysShowMarkers is enabled', () => {
  it('renders muted markers for inline emphasis, code, strike, highlight, wikilinks, and safe links', () => {
    const bold = formatTableCellWithMarkers('**bold**');
    assert.equal(
      bold,
      '<span class="plain-md-marker">**</span><strong>bold</strong><span class="plain-md-marker">**</span>',
    );
    const italic = formatTableCellWithMarkers('*em*');
    assert.equal(
      italic,
      '<span class="plain-md-marker">*</span><em>em</em><span class="plain-md-marker">*</span>',
    );
    const strike = formatTableCellWithMarkers('~~old~~');
    assert.equal(
      strike,
      '<span class="plain-md-marker">~~</span><del>old</del><span class="plain-md-marker">~~</span>',
    );
    const mark = formatTableCellWithMarkers('==hi==');
    assert.equal(
      mark,
      '<span class="plain-md-marker">==</span><mark>hi</mark><span class="plain-md-marker">==</span>',
    );
    const code = formatTableCellWithMarkers('`<div>`');
    assert.equal(
      code,
      '<span class="plain-md-marker">`</span><code>&lt;div&gt;</code><span class="plain-md-marker">`</span>',
    );
    const link = formatTableCellWithMarkers('[Docs](https://solomd.app/?a=1&b=2)');
    assert.equal(
      link,
      '<span class="plain-md-marker">[</span><a href="https://solomd.app/?a=1&amp;b=2">Docs</a><span class="plain-md-marker">](</span><span class="plain-md-url">https://solomd.app/?a=1&amp;b=2</span><span class="plain-md-marker">)</span>',
    );
    const wiki = formatTableCellWithMarkers('[[Note A]]');
    assert.equal(
      wiki,
      '<span class="plain-md-marker">[[</span><a class="md-wikilink" data-wikilink="Note A">Note A</a><span class="plain-md-marker">]]</span>',
    );
  });

  it('skips plain text, math, images, raw HTML, ref-links, escapes, link titles, intraword __, overlapping/nested marks, and unsafe URLs', () => {
    assert.equal(formatTableCellWithMarkers('Plain text'), null);
    assert.equal(formatTableCellWithMarkers('$x^2$'), null);
    assert.equal(formatTableCellWithMarkers('![alt](img.png)'), null);
    assert.equal(formatTableCellWithMarkers('<span style="color:red">hi</span>'), null);
    assert.equal(formatTableCellWithMarkers('[ref][1]'), null);
    assert.equal(formatTableCellWithMarkers('[evil](javascript:alert(1))'), null);
    assert.equal(formatTableCellWithMarkers('[evil](//evil.example/x)'), null);
    // Optional link titles / spaces / nested parens / formatted labels keep renderMarkdown exact
    assert.equal(formatTableCellWithMarkers('[Docs](https://example.com "Title")'), null);
    assert.equal(formatTableCellWithMarkers('[ok](https://example.com/a(b))'), null);
    assert.equal(formatTableCellWithMarkers('[**bold**](https://example.com)'), null);
    // Intraword __, escaped punctuation, triple stars, and overlapping marks stay intact
    assert.equal(formatTableCellWithMarkers('foo__bar__baz'), null);
    assert.equal(formatTableCellWithMarkers('\\*not italic\\*'), null);
    assert.equal(formatTableCellWithMarkers('***bold italic***'), null);
    assert.equal(formatTableCellWithMarkers('~~a *b~~ c*'), null);
    // Valid sibling non-overlapping spans render cleanly
    assert.equal(
      formatTableCellWithMarkers('**a** and *b*'),
      '<span class="plain-md-marker">**</span><strong>a</strong><span class="plain-md-marker">**</span> and <span class="plain-md-marker">*</span><em>b</em><span class="plain-md-marker">*</span>',
    );
    const quoted = formatTableCellWithMarkers('[x](https://a.com/"onclick="1)');
    assert.ok(quoted);
    assert.match(quoted, /href="https:\/\/a\.com\/&quot;onclick=&quot;1"/);
    assert.doesNotMatch(quoted, /href="[^"]*"onclick="/);
  });

  it('wires showMarkers into TableWidget (handling list-prefixed tables & Pure WYSIWYG) and Windows plain live editor', () => {
    const blocks = readFileSync(join(HERE, 'cm-live-blocks.ts'), 'utf8');
    assert.match(blocks, /const showTableMarkers = !pureWysiwyg && opts\.showMarkers\?\.\(\) === true;/);
    assert.match(blocks, /other\.showMarkers === this\.showMarkers/);
    assert.match(blocks, /applyTableCellMarkers\(wrap, parseTable\(extractListTablePrefix\(this\.source\)\.cleanSource\)\)/);

    const editor = readFileSync(join(COMP, 'Editor.vue'), 'utf8');
    assert.match(editor, /showMarkers:\s*\(\) => settings\.alwaysShowMarkers/);
    assert.match(editor, /applyTableCellMarkers\(renderEl, parseTable\(block\.text\)\)/);
    assert.match(editor, /renderEl\.dataset\.tableMarkersApplied = '1'/);
    assert.match(editor, /renderEl\.innerHTML = block\.html;/);
    assert.match(editor, /renderEl\.querySelector\('\.cm-live-table__cell--editing'\)/);
  });
});
