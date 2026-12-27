import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSnippetScriptContext,
  createSnippetRuntime,
  type SnippetScriptHost,
} from './snippet-script.ts';
import {
  SNIPPET_SCRIPT_API_DOCS_EN,
  SNIPPET_SCRIPT_API_DOCS_ZH,
  buildSnippetScriptApiMarkdown,
} from './snippet-script-docs.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, '..', '..');

function makeMockHost(calls: Array<{ method: string; args: unknown }>): SnippetScriptHost {
  return {
    async callEditor(method, args) {
      calls.push({ method, args });
      if (method === 'focus') return true;
      if (method === 'getState') {
        return {
          text: 'hello',
          cursor: { pos: 5, line: 1, column: 6 },
          selection: { anchor: 5, head: 5, from: 5, to: 5, text: '' },
          lineCount: 1,
          line: { number: 1, from: 0, to: 5, text: 'hello' },
          paragraph: { from: 0, to: 5, text: 'hello' },
        };
      }
      return true;
    },
    runCommand() {},
    async msgBox() {
      return { ok: true, buttonIndex: 0, button: 'OK', cancelled: false };
    },
    async confirm() {
      return true;
    },
    async prompt() {
      return null;
    },
    notify() {},
    log() {},
    openWindow() {
      return {
        postMessage() {},
        closed: Promise.resolve({ ok: false, data: undefined, reason: 'close' }),
      };
    },
    progress() {
      return { update() {}, done() {} };
    },
  };
}

describe('v5.7.5 — #966 macOS slideshow exit, #968 plugins sub-tabs, #983 fixed icon dialogs, #984 api.editor.focus, #985 compact mindmap toolbar', () => {
  it('#984: api.editor.focus() calls host focus without marking the document mutated', async () => {
    const calls: Array<{ method: string; args: unknown }> = [];
    const runtime = createSnippetRuntime(makeMockHost(calls), buildSnippetScriptContext({ fileName: 'note.md' }));
    const res = await runtime.run('return await api.editor.focus();');
    assert.equal(res, true);
    assert.deepEqual(calls, [{ method: 'focus', args: {} }]);
    assert.equal(runtime.mutated(), false);

    // Returning a string after focus() still treats the document as unmutated.
    const calls2: Array<{ method: string; args: unknown }> = [];
    const runtime2 = createSnippetRuntime(makeMockHost(calls2), buildSnippetScriptContext({ fileName: 'note.md' }));
    await runtime2.run('await api.editor.focus(); return "inserted";');
    assert.deepEqual(
      calls2.map((c) => c.method),
      ['focus', 'replaceSelection'],
    );
    assert.equal(runtime2.mutated(), true);
  });

  it('#984: Editor.vue implements focus for both plain Windows and CodeMirror engines and docs list it', () => {
    const editor = readFileSync(join(APP, 'src', 'components', 'Editor.vue'), 'utf8');
    const matches = editor.match(/if \(method === 'focus'\)/g) ?? [];
    assert.equal(matches.length, 2, 'focus must be handled in both plain Windows and CodeMirror scriptApi branches');
    assert.match(editor, /focusCodeMirrorWithoutScroll\(v\)/);

    assert.match(SNIPPET_SCRIPT_API_DOCS_ZH, /focus\(\)/);
    assert.match(SNIPPET_SCRIPT_API_DOCS_EN, /focus\(\)/);
    assert.match(buildSnippetScriptApiMarkdown('zh'), /focus\(\)/);
    assert.match(buildSnippetScriptApiMarkdown('en'), /focus\(\)/);
  });

  it('#983: MindmapEmojiPanel locks fixed height for both Icon Panel and Icon Manager modal', () => {
    const panel = readFileSync(join(APP, 'src', 'components', 'MindmapEmojiPanel.vue'), 'utf8');
    const emojiBlock = panel.match(/\.mm-emoji\s*\{[\s\S]*?\}/)?.[0] ?? '';
    assert.match(emojiBlock, /height:\s*min\(360px,\s*calc\(100%\s*-\s*20px\)\)/);
    assert.match(emojiBlock, /width:\s*300px/);

    const emgrBlock = panel.match(/\.mm-emgr\s*\{[\s\S]*?\}/)?.[0] ?? '';
    assert.match(emgrBlock, /width:\s*min\(560px,\s*94vw\)/);
    assert.match(emgrBlock, /height:\s*min\(620px,\s*88vh\)/);

    const iconsBlock = panel.match(/\.mm-emgr__icons\s*\{[\s\S]*?\}/)?.[0] ?? '';
    assert.match(iconsBlock, /flex:\s*1\s+1\s+auto/);
    assert.match(iconsBlock, /overflow-y:\s*auto/);
    assert.doesNotMatch(iconsBlock, /max-height:/);
  });

  it('#985: MindmapToolbar collapses exports into monochrome share/export dropdown, drops remove-icon button, and uses 😄 icon toggle', () => {
    const tb = readFileSync(join(APP, 'src', 'components', 'MindmapToolbar.vue'), 'utf8');
    assert.match(tb, /data-mm-action="export-menu"/);
    assert.match(tb, /<Icon name="share"/);
    assert.doesNotMatch(tb, /💾/);
    assert.match(tb, /data-mm-action="copy-image"/);
    assert.match(tb, /data-mm-action="export-svg"/);
    assert.match(tb, /data-mm-action="export-png"/);
    assert.match(tb, /data-mm-action="emoji-panel"/);
    assert.match(tb, /😄/);
    assert.match(tb, /显示\/隐藏图标面板/);
    assert.match(tb, /exportAlignLeft/);
    assert.doesNotMatch(tb, /emit\('remove-icon'\)/);
    assert.doesNotMatch(tb, /canRemoveIcon/);
    // IME safety on Escape handler
    assert.match(tb, /ev\.isComposing \|\| ev\.keyCode === 229/);
  });

  it('#968: SettingsPanel splits plugins into 3 sub-tabs matching Basics sub-tab bar', () => {
    const settings = readFileSync(join(APP, 'src', 'components', 'SettingsPanel.vue'), 'utf8');
    assert.match(settings, /type PluginsSubTab = 'installed' \| 'marketplace' \| 'lightweight'/);
    assert.match(settings, /data-active-plugins/);
    assert.match(settings, /data-plugins="lightweight"/);
    assert.match(settings, /插件配置/);
    assert.match(settings, /插件市场/);
    assert.match(settings, /轻量级插件/);
    assert.match(settings, /@open-marketplace="pickPluginsBranch\('marketplace'\)"/);

    const pv2 = readFileSync(join(APP, 'src', 'components', 'PluginsV2Section.vue'), 'utf8');
    assert.match(pv2, /data-plugins="v2"/);
    assert.match(pv2, /activeTab\?:\s*'all'\s*\|\s*'installed'\s*\|\s*'marketplace'/);
    assert.match(pv2, /open-marketplace/);
  });

  it('#966: macOS slideshow exit probes live NSWindowStyleMaskFullScreen via mac_chrome and uses SlideshowExitTracker', () => {
    const macChrome = readFileSync(join(APP, 'src-tauri', 'src', 'mac_chrome.rs'), 'utf8');
    assert.match(macChrome, /pub enum NativeFullscreenProbe/);
    assert.match(macChrome, /pub async fn is_native_fullscreen_async/);
    assert.match(macChrome, /pub fn exit_native_fullscreen_if_set/);
    assert.match(macChrome, /FULL_SCREEN_STYLE/);

    const runner = readFileSync(join(APP, 'src-tauri', 'src', 'runner.rs'), 'utf8');
    assert.match(runner, /struct SlideshowExitGuard/);
    assert.match(runner, /struct SlideshowExitTracker/);
    assert.match(runner, /NativeFullscreenProbe::Timeout => None/);
    assert.match(runner, /mac_chrome::is_native_fullscreen_async/);
    assert.match(runner, /mac_chrome::exit_native_fullscreen_if_set/);
    assert.match(runner, /issue_966_slideshow_exit_waits_for_native_fullscreen_even_when_tao_clears_early/);
  });
});
