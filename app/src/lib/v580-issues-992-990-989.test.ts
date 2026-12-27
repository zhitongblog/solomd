import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EditorState } from '@codemirror/state';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import { cjkFriendlyEmphasis } from './cm-cjk-emphasis';
import { inlineMathSyntax, matchInlineMathInLine } from './cm-inline-math';
import { renderMarkdown } from './markdown';
import { loadKatex } from './render-deps';

const APP_ROOT = path.resolve(import.meta.dirname, '..', '..');
const readApp = (rel: string) => fs.readFileSync(path.join(APP_ROOT, rel), 'utf8');

function parseNodeNames(doc: string): Array<{ name: string; text: string }> {
  const state = EditorState.create({
    doc,
    extensions: [
      markdown({
        base: markdownLanguage,
        extensions: [cjkFriendlyEmphasis, inlineMathSyntax],
      }),
    ],
  });
  const out: Array<{ name: string; text: string }> = [];
  syntaxTree(state).iterate({
    enter: (n) => {
      out.push({ name: n.name, text: doc.slice(n.from, n.to) });
    },
  });
  return out;
}

describe('#992 — inline math protected in CodeMirror Lezer Markdown grammar', () => {
  it('keeps subscripts and brackets inside $...$ from leaking Link/Emphasis across adjacent lines', async () => {
    const sample = [
      '构成正交转换基 $\\mathbf{Q}_{\\mathrm{b}} = \\left[\\mathbf{e}_x,\\, \\mathbf{e}_y,\\, \\mathbf{e}_z\\right]$',
      '任一前向视线矢量在局部雷达系的投影为$[c_x, c_y, c_z]^{\\mathsf{T}} = \\mathbf{Q}_{\\mathrm{b}}^{\\mathsf{T}}\\mathbf{u}_{\\mathrm{LOS}}$',
    ].join('\n');

    const nodes = parseNodeNames(sample);
    const mathNodes = nodes.filter((n) => n.name === 'InlineMath');
    assert.equal(mathNodes.length, 2, 'both inline formulas should parse as atomic InlineMath');
    assert.equal(
      nodes.some((n) => n.name === 'Emphasis' || n.name === 'Link' || n.name === 'Escape'),
      false,
      `no Emphasis/Link/Escape should leak out of inline math; got: ${nodes.map((n) => n.name).join(', ')}`,
    );

    await loadKatex();
    const html = renderMarkdown(sample);
    assert.equal(html.includes('<em>'), false);
    assert.equal(html.includes('<a '), false);
    assert.equal(html.includes('katex-error'), false);
    assert.equal((html.match(/class="katex"/g) || []).length, 2);
  });

  it('supports \\(...\\), \\[...\\], single-line $$...$$, while preserving currency, env vars, inline code, bold, and real links', () => {
    const doc = [
      'Inline \\([a_1, b_2]\\) and display \\[c_1 + [d_2]\\] and $$[e_1, f_2]_0$$',
      'Costs $5 and $10 today; bash $HOME/bin and $PATH/lib stay plain.',
      'Escaped \\$x_1$ and code `$y_1$` stay non-math.',
      '**bold $x_1$ text** and [$z_1$](https://example.com)',
    ].join('\n');

    const nodes = parseNodeNames(doc);
    const mathTexts = nodes.filter((n) => n.name === 'InlineMath').map((n) => n.text);
    assert.deepEqual(mathTexts, [
      '\\([a_1, b_2]\\)',
      '\\[c_1 + [d_2]\\]',
      '$$[e_1, f_2]_0$$',
      '$x_1$',
      '$z_1$',
    ]);
    assert.ok(nodes.some((n) => n.name === 'InlineCode' && n.text === '`$y_1$`'));
    assert.ok(nodes.some((n) => n.name === 'StrongEmphasis' && n.text === '**bold $x_1$ text**'));
    assert.ok(nodes.some((n) => n.name === 'Link' && n.text === '[$z_1$](https://example.com)'));

    // Multi-line $$ block fence opening returns -1 so block math is untouched.
    assert.equal(matchInlineMathInLine('$$', 0), -1);
    assert.equal(matchInlineMathInLine('$$   ', 0), -1);

    // Adversarial regression: never match starting on the 2nd `$` of an unclosed `$$` or `$$$` run.
    assert.deepEqual(
      parseNodeNames('$$x_1$').filter((n) => n.name === 'InlineMath'),
      [],
    );
    assert.deepEqual(
      parseNodeNames('$$$a_1$$').filter((n) => n.name === 'InlineMath'),
      [],
    );
    assert.deepEqual(
      parseNodeNames('$$a_1 + $b_2$').filter((n) => n.name === 'InlineMath').map((n) => n.text),
      ['$b_2$'],
    );
  });

  it('wires inlineMathSyntax into Editor.vue markdown extensions', () => {
    const editor = readApp('src/components/Editor.vue');
    assert.match(editor, /import \{ inlineMathSyntax \} from '\.\.\/lib\/cm-inline-math';/);
    assert.match(editor, /extensions:\s*\[cjkFriendlyEmphasis,\s*inlineMathSyntax\]/);
  });
});

describe('#990 — right-click Copy enabled and working inside ![[...]] embed cards', () => {
  it('exports embed DOM selection helpers and wires canCopy cleanly in EditorContextMenu + Editor.vue', () => {
    const blocks = readApp('src/lib/cm-live-blocks.ts');
    assert.match(blocks, /export function isDomSelectionInsideNoteEmbed\(\): boolean/);
    assert.match(blocks, /export function getNoteEmbedSelectedText\(\): string/);
    assert.match(blocks, /\.closest\('\.cm-live-block--note-embed, \.md-note-embed-card'\)/);

    const ctxMenu = readApp('src/components/EditorContextMenu.vue');
    assert.match(ctxMenu, /canCopy\?: boolean;/);
    assert.match(ctxMenu, /id:\s*'cut'[\s\S]*disabled:\s*!props\.hasSelection/);
    assert.match(ctxMenu, /id:\s*'copy'[\s\S]*disabled:\s*!\(props\.canCopy \?\? props\.hasSelection\)/);

    const editor = readApp('src/components/Editor.vue');
    assert.match(editor, /ctxSavedEmbedText = inEmbedCard \? getNoteEmbedSelectedText\(\) : '';/);
    assert.match(editor, /canCopy:\s*hasSelection \|\| embedSelectedText\.length > 0,/);
    assert.match(editor, /:can-copy="editorCtx\.canCopy"/);
    assert.match(editor, /if \(id === 'copy' && embedText\)/);
    // Both CodeMirror host and Windows plainHostEl capture right-mousedown before selection collapses.
    assert.equal((editor.match(/@mousedown\.capture="onEditorMouseDownCapture"/g) || []).length, 2);
  });
});

describe('#989 — Unzoo first-publish login wait, post-login re-navigation, and resilient polling', () => {
  it('disables stale keep-alive sockets, retries transient evaluate errors, handles OAuth & late redirects, and shows universal PublishModal login banner', () => {
    const rust = readApp('src-tauri/src/unzoo_bridge.rs');
    assert.match(rust, /\.pool_max_idle_per_host\(0\)/);
    assert.match(rust, /async fn unzoo_eval_resilient\(/);
    assert.match(rust, /fn should_renavigate_after_login\(/);
    assert.match(rust, /async fn ensure_logged_in_and_on_publish_page\(/);
    assert.match(rust, /solomd:\/\/publish-login-state/);
    assert.match(rust, /consecutive_errors >= 5/);
    assert.match(rust, /let step_deadline = \(Instant::now\(\) \+ Duration::from_millis\(timeout\)\)\.min\(deadline\);/);
    assert.match(rust, /!has_mutated_or_switched/);
    assert.match(rust, /step:\s*"login_check_retry"\.into\(\)/);

    const modal = readApp('src/components/PublishModal.vue');
    assert.match(modal, /listen<[^>]+>\(\s*'solomd:\/\/publish-login-state'/);
    assert.match(modal, /t\('publish\.loginWaitTitle'/);
    assert.match(modal, /t\('publish\.loginWaitDesc'/);
  });
});
