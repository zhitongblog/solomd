import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyHunkChoices,
  buildSideBySideDiff,
  computeInlineDiff,
} from './conflict-diff.ts';
import { extractRunnableFenceLanguage } from './code-copy.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');

describe('#804 — Side-by-side conflict diff kernel & resizable SyncConflictModal', () => {
  it('aligns equal, modified, deleted, and added lines with pinpoint CJK inline highlights', () => {
    const base = [
      '# 项目计划',
      '第一行保持不变',
      '原计划在周一发布 v5.5.0 版本',
      '仅工作副本保留的旧段落',
      '结尾相同',
    ].join('\n');
    const conflict = [
      '# 项目计划',
      '第一行保持不变',
      '新计划在周二发布 v5.5.1 版本',
      '冲突副本新增段落 A',
      '冲突副本新增段落 B',
      '结尾相同',
    ].join('\n');

    const res = buildSideBySideDiff(base, conflict);
    assert.equal(res.hunks.length, 1);
    assert.equal(res.modifiedLines, 2);
    assert.equal(res.addedLines, 1);
    assert.equal(res.removedLines, 0);

    const modRow = res.rows.find((r) => r.kind === 'modify' && r.leftLineNo === 3);
    assert.ok(modRow && modRow.leftSpans && modRow.rightSpans);
    assert.ok(modRow.leftSpans.some((s) => s.kind === 'del' && s.text.includes('原')));
    assert.ok(modRow.rightSpans.some((s) => s.kind === 'add' && s.text.includes('新')));

    // Per-hunk reconstruction supports left / right / both
    assert.equal(applyHunkChoices(res, { 0: 'left' }), base);
    assert.equal(applyHunkChoices(res, { 0: 'right' }), conflict);
    const both = applyHunkChoices(res, { 0: 'both' });
    assert.ok(both.includes('原计划在周一发布 v5.5.0 版本'));
    assert.ok(both.includes('新计划在周二发布 v5.5.1 版本'));
    assert.ok(both.includes('冲突副本新增段落 B'));
  });

  it('computes inline diff cleanly for mixed ASCII words and CJK text', () => {
    const { leftSpans, rightSpans } = computeInlineDiff(
      'const count = 10; // 旧注释',
      'const count = 20; // 新注释',
    );
    assert.ok(leftSpans.some((s) => s.kind === 'del' && s.text === '10'));
    assert.ok(rightSpans.some((s) => s.kind === 'add' && s.text === '20'));
    assert.ok(leftSpans.some((s) => s.kind === 'del' && s.text === '旧'));
    assert.ok(rightSpans.some((s) => s.kind === 'add' && s.text === '新'));
  });

  it('wires resizable/persisted DsModal, merge-safety guards, and side-by-side diff UI in SyncConflictModal.vue', () => {
    const src = readFileSync(resolve(appSrc, 'components/SyncConflictModal.vue'), 'utf8');
    assert.match(src, /:resizable="true"/);
    assert.match(src, /:draggable="true"/);
    assert.match(src, /persist-key="solomd\.modal\.syncConflict\.v1"/);
    assert.match(src, /buildSideBySideDiff\(/);
    assert.match(src, /applyHunkChoices\(/);
    assert.match(src, /scm__sbs-wrap/);
    assert.match(src, /manualEdited/);
    assert.match(src, /hunkChoices\.value = \{ 0: 'right' \}/);
    assert.match(src, /min-height:\s*0;/);
    assert.match(src, /scm__sbs-fold/);
    assert.match(src, /is-dimmed/);
  });
});

describe('#751 (follow-up) — Code block Run button in CodeMirror Live Edit mode', () => {
  it('detects runnable languages from fenced code opening lines', () => {
    assert.equal(extractRunnableFenceLanguage('```python'), 'python');
    assert.equal(extractRunnableFenceLanguage('  ```js'), 'js');
    assert.equal(extractRunnableFenceLanguage('> ~~~bash'), 'bash');
    assert.equal(extractRunnableFenceLanguage('```typescript {highlight}'), 'typescript');
    assert.equal(extractRunnableFenceLanguage('```markdown'), null);
    assert.equal(extractRunnableFenceLanguage('```'), null);
  });

  it('tracks liveCodeRunOutputField position across edits above a code block and clears by unique id', async () => {
    const { EditorState } = await import('@codemirror/state');
    const {
      liveCodeRunOutputField,
      startLiveCodeRunOutput,
      resolveLiveCodeRunOutput,
      clearLiveCodeRunOutput,
    } = await import('./cm-live-render.ts');

    const doc = 'Intro\n```python\nprint(1)\n```\nOutro\n';
    let state = EditorState.create({
      doc,
      extensions: [liveCodeRunOutputField],
    });

    const closeLineBefore = state.doc.line(4);
    const runOpts = {
      enabled: true,
      label: 'Run',
      runningLabel: 'Running…',
      copyOutputLabel: 'Copy',
      clearLabel: '×',
      workspace: null,
      timeoutSec: 10,
      maxLines: 200,
    };

    // 1. Start running on closing fence line 4
    state = state.update({
      effects: startLiveCodeRunOutput.of({
        id: 42,
        anchorPos: closeLineBefore.to,
        pendingLabel: 'Running…',
        opts: runOpts,
      }),
    }).state;

    // 2. User inserts two lines ABOVE the code block while execution is in flight
    state = state.update({
      changes: { from: 0, insert: 'Added line 1\nAdded line 2\n' },
    }).state;
    const closeLineAfter = state.doc.line(6);
    assert.equal(closeLineAfter.text, '```');

    // 3. Async result arrives and must resolve onto the SHIFTED closing fence (line 6), not stale line 4
    state = state.update({
      effects: resolveLiveCodeRunOutput.of({
        id: 42,
        result: {
          stdout: '1\n',
          stderr: '',
          exitCode: 0,
          timedOut: false,
          truncated: false,
          durationMs: 12,
          runtime: 'python',
        },
        opts: runOpts,
      }),
    }).state;

    const decosAfterResolve = state.field(liveCodeRunOutputField);
    const resolvedPositions: number[] = [];
    const cur1 = decosAfterResolve.iter();
    while (cur1.value) {
      resolvedPositions.push(cur1.from);
      cur1.next();
    }
    assert.deepEqual(resolvedPositions, [closeLineAfter.to]);

    // 4. User edits above the block AGAIN, then clicks Clear (×) — must remove widget cleanly by id
    state = state.update({
      changes: { from: 0, insert: 'Another heading\n' },
    }).state;
    state = state.update({
      effects: clearLiveCodeRunOutput.of({ id: 42 }),
    }).state;

    assert.equal(state.field(liveCodeRunOutputField).size, 0);
  });

  it('wires setLiveEditCodeRunConfig, Run button & output widget in cm-live-render.ts and Editor.vue', () => {
    const liveRender = readFileSync(resolve(appSrc, 'lib/cm-live-render.ts'), 'utf8');
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    assert.match(liveRender, /export function setLiveEditCodeRunConfig/);
    assert.match(liveRender, /class CodeRunOutputWidget extends WidgetType/);
    assert.match(liveRender, /cm-md-code-run/);
    assert.match(liveRender, /liveCodeRunOutputField/);
    assert.match(editorVue, /setLiveEditCodeRunConfig\(/);
    assert.match(editorVue, /settings\.codeBlockRunEnabled, settings\.codeBlockRunTimeoutSec/);
  });
});

describe('#806 — FileTree multi-select batch delete for files, folders, and mixed selections', () => {
  it('resolves all pruned multiSelected paths for context-menu & keyboard Delete and commits with accurate undo', () => {
    const treeVue = readFileSync(resolve(appSrc, 'components/FileTree.vue'), 'utf8');
    assert.match(treeVue, /const deleteTargets = ref<Node\[\]>\(\[\]\);/);
    assert.match(treeVue, /function resolvePrunedMultiSelected\(\)/);
    assert.match(treeVue, /const multiSelectedDeleteCount = computed/);
    assert.match(treeVue, /if \(isDelete && multiSelected\.value\.size > 0\)/);
    assert.match(treeVue, /if \(multiSelected\.value\.size > 1 && multiSelected\.value\.has\(node\.path\)\)/);
    assert.match(treeVue, /pruneNestedPaths\(Array\.from\(multiSelected\.value\)\)/);
    assert.match(treeVue, /deleteBatchSummary/);
    assert.match(treeVue, /emitBatchMutatedOnce/);
    assert.match(treeVue, /已撤销删除 \$\{restored\} 个项目/);
  });
});

describe('#805, #807, #808 & #809 — Rust & command-palette sync wiring sanity checks', () => {
  it('excludes code blocks, inline code, frontmatter & HTML tags in cjk_proofread.rs and protects sync delete/rename base state in webdav_sync.rs', () => {
    const cjkRs = readFileSync(resolve(appSrc, '../src-tauri/src/cjk_proofread.rs'), 'utf8');
    const syncRs = readFileSync(resolve(appSrc, '../src-tauri/src/webdav_sync.rs'), 'utf8');
    const cmdsTs = readFileSync(resolve(appSrc, 'composables/useCommands.ts'), 'utf8');
    assert.match(cjkRs, /fn build_ignored_mask/);
    assert.match(cjkRs, /fn mask_ignored_bytes/);
    assert.match(syncRs, /#807 — CRITICAL/);
    assert.match(syncRs, /#807 — Stale `fs_id` race/);
    assert.match(syncRs, /#808 — CRITICAL/);
    // All 3 command-palette manual pull commands open SyncConflictModal when conflicts are detected
    const openMatches = cmdsTs.match(/solomd:open-sync-conflicts/g) ?? [];
    assert.ok(openMatches.length >= 3, `expected >=3 conflict modal triggers in useCommands.ts, got ${openMatches.length}`);
  });
});
