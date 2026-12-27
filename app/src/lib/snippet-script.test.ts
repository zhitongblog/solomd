import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  basenameOfPath,
  buildScriptEditorSnapshot,
  buildSnippetScriptContext,
  buildSnippetWindowSrcdoc,
  createSnippetRuntime,
  detectScriptPlatform,
  formatScriptLogArgs,
  formatScriptLogLine,
  lineInfoAtPos,
  lineInfoByNumber,
  paragraphRangeAtPos,
  snippetWindowResultFromMessage,
  type SnippetScriptContext,
  type SnippetScriptHost,
  type SnippetScriptRuntime,
} from './snippet-script.ts';
import {
  SNIPPET_SCRIPT_API_DOCS_EN,
  SNIPPET_SCRIPT_API_DOCS_ZH,
  SNIPPET_SCRIPT_EXAMPLE,
} from './snippet-script-docs.ts';
import {
  mergeImportedSnippets,
  parseImportedSnippetsJson,
  serializeSnippetsJson,
  snippetTypeOf,
  type SnippetItem,
} from './snippets.ts';

const CTX: SnippetScriptContext = buildSnippetScriptContext({
  version: '5.6.1',
  os: 'Windows 10',
  ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  fileName: 'note.md',
  path: 'C:\\vault\\sub\\note.md',
  title: 'My Note',
  prevFile: 'a.md',
  nextFile: 'b.md',
  deviceId: 'ABCD1234',
  selection: 'hello',
  language: 'markdown',
});

function makeFakeHost(initial = 'hello world') {
  let doc = initial;
  let anchor = 0;
  let head = 0;
  const calls: Array<{ method: string; args: any }> = [];
  const logs: Array<{ kind: string; [k: string]: unknown }> = [];
  const commands: string[] = [];
  const progressEvents: unknown[] = [];
  const windowPosts: unknown[] = [];
  let closeWindow: ((r: any) => void) | null = null;
  let windowOpts: any = null;

  const host: SnippetScriptHost = {
    async callEditor(method, rawArgs) {
      const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as any;
      calls.push({ method, args });
      if (method === 'getState') return buildScriptEditorSnapshot(doc, anchor, head);
      if (method === 'insertAtCursor') {
        const pos = head;
        doc = doc.slice(0, pos) + args.text + doc.slice(pos);
        anchor = head = pos + args.text.length;
        return true;
      }
      if (method === 'replaceSelection') {
        const from = Math.min(anchor, head);
        const to = Math.max(anchor, head);
        doc = doc.slice(0, from) + args.text + doc.slice(to);
        anchor = head = from + args.text.length;
        return true;
      }
      if (method === 'replaceRange') {
        doc = doc.slice(0, args.from) + args.text + doc.slice(args.to);
        anchor = head = args.from + args.text.length;
        return true;
      }
      if (method === 'replaceAll') {
        doc = args.text;
        anchor = head = args.text.length;
        return true;
      }
      if (method === 'selectRange') {
        anchor = args.from;
        head = args.to ?? args.from;
        return true;
      }
      if (method === 'setCursor') {
        anchor = head = args.pos;
        return true;
      }
      if (method === 'selectLine') {
        const line = args.line ?? buildScriptEditorSnapshot(doc, anchor, head).line.number;
        const info = lineInfoByNumber(doc, line);
        anchor = info.from;
        head = info.to;
        return true;
      }
      if (method === 'selectParagraph') {
        const p = paragraphRangeAtPos(doc, head);
        anchor = p.from;
        head = p.to;
        return true;
      }
      throw new Error(`unknown method ${method}`);
    },
    runCommand(id) {
      commands.push(id);
    },
    async msgBox(opts) {
      return { ok: true, buttonIndex: 0, button: opts.buttons?.[0] ?? 'OK', cancelled: false };
    },
    async confirm() {
      return true;
    },
    async prompt() {
      return 'typed';
    },
    notify(message, opts) {
      logs.push({ kind: 'notify', message, opts });
    },
    log(level, message, toFile) {
      logs.push({ kind: 'log', level, message, toFile });
    },
    progress(title, max) {
      progressEvents.push({ title, max });
      return {
        update(value, message) {
          progressEvents.push({ update: value, message });
        },
        done(message) {
          progressEvents.push({ done: message });
        },
      };
    },
    openWindow(opts) {
      windowOpts = opts;
      return {
        postMessage(data) {
          windowPosts.push(data);
        },
        closed: new Promise((resolve) => {
          closeWindow = resolve;
        }),
      };
    },
  };

  return {
    host,
    calls,
    logs,
    commands,
    progressEvents,
    windowPosts,
    getWindowOpts: () => windowOpts,
    closeWindow: (result: unknown) => closeWindow?.(result),
    getDoc: () => doc,
    getSel: () => ({ anchor, head }),
    setSel: (a: number, h: number) => {
      anchor = a;
      head = h;
    },
  };
}

async function runWith(
  source: string,
  initial = 'hello world',
  setup?: (f: ReturnType<typeof makeFakeHost>) => void,
): Promise<{ runtime: SnippetScriptRuntime; result: unknown; fake: ReturnType<typeof makeFakeHost> }> {
  const fake = makeFakeHost(initial);
  setup?.(fake);
  const runtime = createSnippetRuntime(fake.host, CTX);
  const result = await runtime.run(source);
  return { runtime, result, fake };
}

test('#888: script runs sync top-level statements and synchronous main', async () => {
  const { fake } = await runWith(`api.editor.insertText('A');`);
  assert.equal(fake.getDoc(), 'Ahello world');
  assert.equal(fake.getSel().anchor, 1);

  const syncMain = await runWith(`function main(api) { return 'SYNC'; }`, 'hello');
  assert.equal(syncMain.result, 'SYNC');
  assert.equal(syncMain.fake.getDoc(), 'SYNChello');
});

test('#888: async main and top-level await are both supported', async () => {
  const { fake, result } = await runWith(
    `async function main(api) { await Promise.resolve(); await api.editor.setCursor(3); return 'ok'; }`,
    'abcdef',
  );
  assert.equal(result, 'ok');
  // main returned 'ok' after a selection-only edit → auto-replaced at cursor
  assert.equal(fake.getDoc(), 'abcokdef');
  assert.deepEqual(fake.getSel(), { anchor: 5, head: 5 });

  const topLevel = await runWith(
    `await Promise.resolve(); await api.editor.replaceRange(0, 5, 'TOP');`,
    'hello world',
  );
  assert.equal(topLevel.fake.getDoc(), 'TOP world');
});

test('#888: string return replaces selection only when the script did not mutate the document', async () => {
  const auto = await runWith(`async function main() { return 'HI'; }`, 'hello world', (f) =>
    f.setSel(0, 5),
  );
  assert.equal(auto.fake.getDoc(), 'HI world');

  const manual = await runWith(
    `async function main(api) { await api.editor.replaceSelection('MUT'); return 'IGNORED'; }`,
    'hello world',
    (f) => f.setSel(0, 5),
  );
  assert.equal(manual.fake.getDoc(), 'MUT world');
  assert.equal(manual.runtime.mutated(), true);

  const nonString = await runWith(
    `async function main(api) { await api.editor.selectRange(0, 2); return { ok: true }; }`,
    'hello',
  );
  assert.deepEqual(nonString.result, { ok: true });
  assert.equal(nonString.fake.getDoc(), 'hello');
  assert.equal(nonString.runtime.mutated(), false);
});

test('#888: editor read helpers expose state, selection, line and paragraph text', async () => {
  const fake = makeFakeHost('one two\n\npara one\npara two\nlast');
  fake.setSel(9, 17);
  const runtime = createSnippetRuntime(fake.host, CTX);
  // Wrap reads in an object so returning a string does not trigger automatic
  // selection replacement.
  const read = async (expr: string) =>
    ((await runtime.run(`return { v: ${expr} };`)) as { v: unknown }).v;

  assert.equal(await read('await api.editor.getSelectedText()'), 'para one');
  assert.equal(await read('await api.editor.getDocument()'), 'one two\n\npara one\npara two\nlast');
  assert.equal(await read('await api.editor.getText({ from: 0, to: 7 })'), 'one two');
  assert.equal(await read('await api.editor.getLineCount()'), 5);
  assert.equal(await read('await api.editor.getLineText(4)'), 'para two');
  assert.equal(await read('(await api.editor.getCursor()).line'), 3);
  assert.equal(await read('await api.editor.getCurrentLine()'), 'para one');
  assert.equal(await read('await api.editor.getParagraph()'), 'para one\npara two\nlast');

  const state = (await runtime.run(`return { v: await api.editor.getState() };`)) as any;
  const snap = state.v;
  assert.equal(snap.selection.text, 'para one');
  assert.equal(snap.line.number, 3);
  assert.equal(snap.paragraph.text, 'para one\npara two\nlast');
  // Alias `solomd` is injected alongside `api`; cursor pos is the selection head.
  assert.equal(await read('(await solomd.editor.getCursor()).pos'), 17);
  assert.equal(fake.getDoc(), 'one two\n\npara one\npara two\nlast');
});

test('#888: editor mutators and selection helpers map to host calls', async () => {
  const { fake } = await runWith(
    `await api.editor.replaceAll('aaa\\n\\nbbb\\nccc');
     await api.editor.selectRange(5, 8);
     await api.editor.replaceSelection('B');
     await api.editor.setCursor(1);
     await api.editor.insertText('X');
     await api.editor.selectLine(4);
     await api.editor.setCursor(8);
     await api.editor.selectParagraph();`,
  );
  const methods = fake.calls.filter((c) => c.method !== 'getState').map((c) => c.method);
  assert.deepEqual(methods, [
    'replaceAll',
    'selectRange',
    'replaceSelection',
    'setCursor',
    'insertAtCursor',
    'selectLine',
    'setCursor',
    'selectParagraph',
  ]);
  assert.equal(fake.getDoc(), 'aXaa\n\nB\nccc');
  // Paragraph started at 'ccc' extends up to the non-blank line 'B'.
  assert.deepEqual(fake.getSel(), { anchor: 6, head: 11 });
});

test('#888: commands, dialogs, logs, progress and window APIs are wired through the host', async () => {
  const fake = makeFakeHost('doc');
  const runtime = createSnippetRuntime(fake.host, CTX);
  const result = await runtime.run(`
    await api.commands.run('file.save');
    await api.runCommand('edit.find');
    const box = await api.dialog.alert('hi', { title: 'T' });
    const ok = await api.dialog.confirm('sure?');
    const value = await api.dialog.prompt('name?', { defaultValue: 'x' });
    api.dialog.notify('toast', { type: 'success', duration: 1200 });
    api.log('a', { b: 1 });
    await api.log.warn('warned');
    await api.log.file('to disk');
    const bar = api.progress.start('Working', 10);
    bar.update(5, 'half');
    bar.done('finished');
    const win = api.window.open({ title: 'W', html: '<div>x</div>', data: { init: 1 } });
    win.postMessage({ ping: 1 });
    setTimeout(() => { win.postMessage({ ping: 2 }); }, 0);
    return {
      box,
      ok,
      value,
      ctx: { fileName: ctx.fileName, version: ctx.version, vault: ctx.vaultName },
    };
  `);
  assert.deepEqual(fake.commands, ['file.save', 'edit.find']);
  assert.deepEqual((result as any).box, { ok: true, buttonIndex: 0, button: 'OK', cancelled: false });
  assert.equal((result as any).ok, true);
  assert.equal((result as any).value, 'typed');
  assert.deepEqual((result as any).ctx, { fileName: 'note.md', version: '5.6.1', vault: 'sub' });

  const logEntries = fake.logs.filter((l) => l.kind === 'log');
  assert.deepEqual(logEntries[0], { kind: 'log', level: 'info', message: 'a {"b":1}', toFile: false });
  assert.deepEqual(logEntries[1], { kind: 'log', level: 'warn', message: 'warned', toFile: false });
  assert.deepEqual(logEntries[2], { kind: 'log', level: 'info', message: 'to disk', toFile: true });
  assert.deepEqual(fake.logs.find((l) => l.kind === 'notify'), {
    kind: 'notify',
    message: 'toast',
    opts: { type: 'success', duration: 1200 },
  });
  assert.deepEqual(fake.progressEvents, [
    { title: 'Working', max: 10 },
    { update: 5, message: 'half' },
    { done: 'finished' },
  ]);
  assert.deepEqual(fake.windowPosts[0], { ping: 1 });
  assert.equal(fake.getWindowOpts().title, 'W');
  assert.equal(fake.getWindowOpts().html, '<div>x</div>');
  assert.deepEqual(fake.getWindowOpts().data, { init: 1 });
});

test('#888: window handle is thenable and resolves with the close result', async () => {
  const fake = makeFakeHost();
  const runtime = createSnippetRuntime(fake.host, CTX);
  const pending = runtime.run(`
    globalThis.__snippetWin = api.window.open({ html: '<b>x</b>' });
    const res = await globalThis.__snippetWin;
    return res;
  `);
  // Give the script a tick to hit the await, then resolve the host's close promise.
  await new Promise((r) => setTimeout(r, 5));
  fake.closeWindow({ ok: true, data: { answer: 42 }, reason: 'submit' });
  const result = await pending;
  assert.deepEqual(result, { ok: true, data: { answer: 42 }, reason: 'submit' });
  delete (globalThis as any).__snippetWin;
});

test('#888: window message parsing distinguishes submit / cancel / close / escape / message', () => {
  assert.deepEqual(snippetWindowResultFromMessage({ __solomdWindow: true, type: 'submit', data: 1 }), {
    kind: 'result',
    result: { ok: true, data: 1, reason: 'submit' },
  });
  assert.deepEqual(snippetWindowResultFromMessage({ __solomdWindow: true, type: 'cancel', data: 2 }), {
    kind: 'result',
    result: { ok: false, data: 2, reason: 'cancel' },
  });
  assert.deepEqual(snippetWindowResultFromMessage({ __solomdWindow: true, type: 'close', data: 3 }), {
    kind: 'result',
    result: { ok: false, data: 3, reason: 'close' },
  });
  assert.deepEqual(snippetWindowResultFromMessage({ __solomdWindow: true, type: 'escape' }), {
    kind: 'result',
    result: { ok: false, data: undefined, reason: 'escape' },
  });
  assert.deepEqual(snippetWindowResultFromMessage({ __solomdWindow: true, type: 'message', data: 'hi' }), {
    kind: 'message',
    data: 'hi',
  });
  assert.equal(snippetWindowResultFromMessage({ type: 'submit' }), null);
  assert.equal(snippetWindowResultFromMessage({ __solomdWindow: true, type: 'unknown' }), null);
  assert.equal(snippetWindowResultFromMessage(null), null);
});

test('#888: custom window srcdoc injects the bridge before </body> and reports Esc', () => {
  const srcdoc = buildSnippetWindowSrcdoc('<!doctype html><html><body><button>Go</button></body></html>');
  assert.ok(srcdoc.includes('window.solomdWindow'));
  assert.ok(srcdoc.includes("send('submit'"));
  assert.ok(srcdoc.includes("send('cancel'"));
  assert.ok(srcdoc.includes("send('close'"));
  assert.ok(srcdoc.includes("ev.key === 'Escape'"));
  assert.ok(srcdoc.indexOf('window.solomdWindow') < srcdoc.indexOf('</body>'));
  // Non-body fragments are appended at the end.
  const fragment = buildSnippetWindowSrcdoc('<div>plain</div>');
  assert.ok(fragment.startsWith('<div>plain</div>'));
  assert.ok(fragment.includes('window.solomdWindow'));
  const withHtml = buildSnippetWindowSrcdoc('<html><head></head><body>x</body></html>');
  assert.equal((withHtml.match(/window\.solomdWindow =/g) || []).length, 1);
});

test('#888: script context resolves platform, basename, vault and title fields', () => {
  assert.equal(CTX.platform, 'Windows');
  assert.equal(CTX.fileNameBase, 'note');
  assert.equal(CTX.vaultName, 'sub');
  assert.equal(CTX.title, 'My Note');
  assert.equal(CTX.version, '5.6.1');
  assert.equal(CTX.deviceId, 'ABCD1234');
  assert.equal(detectScriptPlatform('Mozilla/5.0 (Linux; Android 14)'), 'Android');
  assert.equal(detectScriptPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), 'iOS');
  assert.equal(detectScriptPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'), 'macOS');
  assert.equal(detectScriptPlatform('Mozilla/5.0 (X11; Linux x86_64)'), 'Linux');
  assert.equal(detectScriptPlatform(''), '');
  assert.equal(basenameOfPath('C:\\Users\\me\\vault\\a.md'), 'a.md');
  assert.equal(basenameOfPath('/home/me/vault/'), 'vault');
  assert.equal(basenameOfPath(''), '');
  const explicitVault = buildSnippetScriptContext({ vaultName: 'MyVault', fileName: 'x' });
  assert.equal(explicitVault.vaultName, 'MyVault');
  assert.equal(explicitVault.fileNameBase, 'x');
});

test('#888: snapshot helpers compute lines, paragraphs and selections', () => {
  assert.deepEqual(lineInfoAtPos('ab\ncd', 4), { line: 2, from: 3, to: 5, text: 'cd' });
  assert.deepEqual(lineInfoAtPos('ab\ncd', 999), { line: 2, from: 3, to: 5, text: 'cd' });
  assert.deepEqual(lineInfoByNumber('a\nb\nc', 9), { line: 3, from: 4, to: 5, text: 'c' });
  assert.deepEqual(lineInfoByNumber('a\nb\nc', 0), { line: 1, from: 0, to: 1, text: 'a' });
  assert.deepEqual(paragraphRangeAtPos('p1\np2\n\np3', 1), { from: 0, to: 5, text: 'p1\np2' });
  assert.deepEqual(paragraphRangeAtPos('p1\n\np3', 3), { from: 3, to: 3, text: '' });
  const snap = buildScriptEditorSnapshot('one\ntwo', 3, 1);
  assert.equal(snap.selection.from, 1);
  assert.equal(snap.selection.to, 3);
  assert.equal(snap.selection.text, 'ne');
  assert.equal(snap.cursor.pos, 1);
  assert.equal(snap.cursor.line, 1);
  assert.equal(snap.cursor.column, 2);
  assert.equal(snap.line.number, 1);
  assert.equal(snap.lineCount, 2);
  assert.equal(snap.paragraph.text, 'one\ntwo');
});

test('#888: log formatting includes timestamps, levels and serialized args', () => {
  assert.equal(formatScriptLogArgs(['a', 1, { x: 2 }, undefined]), 'a 1 {"x":2} undefined');
  assert.equal(formatScriptLogArgs([new Error('boom')]).includes('boom'), true);
  const line = formatScriptLogLine('warn', 'message', new Date(2026, 0, 2, 3, 4, 5));
  assert.equal(line, '[2026-01-02 03:04:05] [WARN] message');
});

test('#888: script API docs cover editor, dialog, command, log, progress and window APIs', () => {
  for (const docs of [SNIPPET_SCRIPT_API_DOCS_ZH, SNIPPET_SCRIPT_API_DOCS_EN]) {
    for (const token of [
      'ctx.version',
      'ctx.platform',
      'ctx.fileName',
      'ctx.title',
      'ctx.prevFile',
      'ctx.nextFile',
      'ctx.deviceId',
      'ctx.path',
      'ctx.vaultName',
      'api.commands.run',
      'api.runCommand',
      'api.editor',
      'getState()',
      'getSelectedText()',
      'replaceSelection(text)',
      'selectParagraph()',
      'api.dialog',
      'msgBox(',
      'prompt(',
      'notify(',
      'api.log',
      'api.log.file',
      'api.progress.start',
      'api.window.open',
      'solomdWindow.postMessage',
      'solomdWindow.onMessage',
      'solomdWindow.submit',
      'solomdWindow.cancel',
      'async function main(api, ctx)',
    ]) {
      assert.ok(docs.includes(token), `docs missing ${token}`);
    }
  }
  assert.ok(SNIPPET_SCRIPT_EXAMPLE.includes('async function main(api, ctx)'));
  assert.ok(SNIPPET_SCRIPT_EXAMPLE.includes('getSelectedText'));
});

test('#888: snippets persist, import and merge the script type', () => {
  const items: SnippetItem[] = [
    { id: 't1', name: 'Text', content: '## hi', updatedAt: 1 },
    { id: 's1', name: 'Script', content: 'return 1;', type: 'script', updatedAt: 2 },
  ];
  assert.equal(snippetTypeOf(items[0]), 'text');
  assert.equal(snippetTypeOf(items[1]), 'script');
  assert.equal(snippetTypeOf(null), 'text');

  const json = serializeSnippetsJson(items);
  assert.ok(json.includes('"type": "script"'));
  assert.equal((json.match(/"type": "text"/g) || []).length, 0);
  const parsed = parseImportedSnippetsJson(json);
  assert.ok(parsed);
  assert.equal(parsed!.length, 2);
  assert.equal(parsed![0].type, undefined);
  assert.equal(parsed![1].type, 'script');

  const bare = parseImportedSnippetsJson('[{"name":"A","content":"x"}]');
  assert.equal(bare?.[0].type, undefined);

  // Same id/content but switched from text to script is an update, not a skip.
  const merged = mergeImportedSnippets(
    [{ id: 'x', name: 'N', content: 'body', updatedAt: 1 }],
    [{ id: 'x', name: 'N', content: 'body', type: 'script', updatedAt: 2 }],
    'merge',
  );
  assert.equal(merged.updated, 1);
  assert.equal(merged.skipped, 0);
  assert.equal(merged.items[0].type, 'script');
});

test('#888: UI and backend wiring exists for script snippets', async () => {
  const fs = await import('node:fs');
  const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
  const panel = read('../components/SnippetsPanel.vue');
  const runner = read('../composables/useSnippetRunner.ts');
  assert.ok(panel.includes('draftType'));
  assert.ok(panel.includes("snippetTypeOf(item) === 'script'"));
  assert.ok(panel.includes('is-script'));
  assert.ok(panel.includes('runScriptSnippet'));
  assert.ok(panel.includes('useSnippetRunner'));
  assert.ok(runner.includes('createDomSnippetHost'));
  assert.ok(runner.includes('createSnippetRuntime'));
  assert.ok(runner.includes('solomd:script-editor-call'));
  assert.ok(runner.includes('solomd:menu-action'));
  assert.ok(panel.includes('SNIPPET_SCRIPT_API_DOCS_ZH'));
  assert.ok(panel.includes('typeLabel'));
  assert.ok(panel.includes('scriptBadge'));

  const pane = read('../components/PaneContent.vue');
  assert.ok(pane.includes('onScriptEditorCallEvent'));
  assert.ok(pane.includes("'solomd:script-editor-call'"));
  assert.ok(pane.includes("'solomd:script-editor-response'"));
  assert.ok(pane.includes('scriptApi'));

  const editor = read('../components/Editor.vue');
  assert.ok(editor.includes('function scriptApi('));
  assert.ok(editor.includes('scriptApi,'));
  assert.ok(editor.includes('buildScriptEditorSnapshot'));
  for (const method of [
    "'getState'",
    "'insertAtCursor'",
    "'replaceSelection'",
    "'replaceRange'",
    "'replaceAll'",
    "'selectRange'",
    "'selectLine'",
    "'selectParagraph'",
    "'setCursor'",
  ]) {
    assert.ok(editor.includes(method), `Editor scriptApi missing ${method}`);
  }

  const host = read('./snippet-host.ts');
  assert.ok(host.includes('append_script_log'));
  assert.ok(host.includes("sandbox', 'allow-scripts'"));
  assert.ok(host.includes('buildSnippetWindowSrcdoc'));

  const commandsRs = read('../../src-tauri/src/commands.rs');
  assert.ok(commandsRs.includes('pub fn append_script_log'));
  assert.ok(commandsRs.includes('snippet-scripts.log'));
  const libRs = read('../../src-tauri/src/lib.rs');
  assert.ok(libRs.includes('commands::append_script_log'));
  const runnerRs = read('../../src-tauri/src/runner.rs');
  assert.ok(runnerRs.includes('commands::append_script_log'));

  const zh = read('../i18n/zh.ts');
  const en = read('../i18n/en.ts');
  for (const key of ['dblClickRunHint', 'runScript', 'scriptBadge', 'typeLabel', 'typeText', 'typeScript', 'scriptError']) {
    assert.ok(zh.includes(`${key}:`), `zh missing ${key}`);
    assert.ok(en.includes(`${key}:`), `en missing ${key}`);
  }
});
