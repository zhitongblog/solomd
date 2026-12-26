import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EditorSelection, EditorState, RangeSet } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';

import {
  isPointInCmSelection,
  isPointInRects,
  isPointInSelectionGlyphs,
  isTextareaMirrorRange,
  reliableTextDragExtension,
} from './cm-text-drag.ts';
import { stableClickSelection } from './cm-stable-click.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMP = join(HERE, '..', 'components');

interface ListenerRecord {
  type: string;
  fn: (ev: any) => void;
  capture: boolean;
}

function makeFakeTarget() {
  const listeners: ListenerRecord[] = [];
  return {
    listeners,
    addEventListener(type: string, fn: (ev: any) => void, capture = false) {
      listeners.push({ type, fn, capture: Boolean(capture) });
    },
    removeEventListener(type: string, fn: (ev: any) => void, capture = false) {
      const idx = listeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === Boolean(capture),
      );
      if (idx >= 0) listeners.splice(idx, 1);
    },
    emit(type: string, ev: any, capture = false) {
      for (const l of [...listeners]) {
        if (l.type === type && l.capture === capture) l.fn(ev);
      }
    },
  };
}

function withFakeWindowSelection(
  selection: any,
  fn: (fakeWindow: ReturnType<typeof makeFakeTarget>) => void,
) {
  const fakeWindow = makeFakeTarget();
  (fakeWindow as any).getSelection = () => selection;
  const prevWindow = (globalThis as any).window;
  (globalThis as any).window = fakeWindow;
  try {
    fn(fakeWindow);
  } finally {
    (globalThis as any).window = prevWindow;
  }
}

function mountReliableTextDragPlugin(view: EditorView) {
  const ext = reliableTextDragExtension();
  const plugin = ext[0] as unknown as { create: (v: EditorView) => { destroy: () => void } };
  return plugin.create(view);
}

describe('cross-app text drag reliability (CodeMirror 6, Windows plain editor & SelectionBubble)', () => {
  it('isPointInRects hit-tests visual rectangles with tolerance and ignores empty rects', () => {
    const rects = [
      { left: 40, right: 240, top: 100, bottom: 128 },
      { left: 40, right: 160, top: 128, bottom: 156 },
    ];
    assert.equal(isPointInRects(rects, 120, 114), true);
    assert.equal(isPointInRects(rects, 120, 99), true);
    assert.equal(isPointInRects(rects, 120, 157), true);
    assert.equal(isPointInRects(rects, 280, 114), false);
    assert.equal(isPointInRects(rects, 120, 70), false);
    assert.equal(isPointInRects([{ left: 10, right: 10, top: 10, bottom: 30 }], 10, 20), false);
  });

  it('isPointInSelectionGlyphs covers line-height leading but rejects blank right margins, paragraph padding, and secondary multi-cursor highlights', () => {
    // Line 1 text: "Hello" (x: 40..90, y: 106..122, height 16px)
    // Line 1 .cm-selectionBackground spans the full width (x: 40..600, y: 100..130)
    // Secondary multi-cursor highlight sits on line 4 (x: 40..200, y: 200..228)
    const glyphRects = [{ left: 40, right: 90, top: 106, bottom: 122, width: 50, height: 16 }];
    const bgRects = [
      { left: 40, right: 600, top: 100, bottom: 138, width: 560, height: 38 },
      { left: 40, right: 200, top: 200, bottom: 228, width: 160, height: 28 },
    ];

    // Inside glyph text
    assert.equal(isPointInSelectionGlyphs(glyphRects, bgRects, 65, 114), true);
    // Inside upper line-height leading directly above the selected glyphs
    assert.equal(isPointInSelectionGlyphs(glyphRects, bgRects, 65, 101), true);
    // Inside lower line-height leading directly below glyphs (within 0.6*16 = 9.6px)
    assert.equal(isPointInSelectionGlyphs(glyphRects, bgRects, 65, 130), true);
    // Paragraph padding-bottom well below glyph box (> 0.6 * glyphHeight) must NOT match
    assert.equal(isPointInSelectionGlyphs(glyphRects, bgRects, 65, 136), false);
    // Blank right margin of multi-line .cm-selectionBackground must NOT match
    assert.equal(isPointInSelectionGlyphs(glyphRects, bgRects, 320, 114), false);
    // Secondary multi-cursor .cm-selectionBackground (not in native DOM selection) must NOT match
    assert.equal(isPointInSelectionGlyphs(glyphRects, bgRects, 100, 214), false);
  });

  it('isPointInCmSelection requires live native DOM selection inside contentDOM (never false-positives on unfocused panes)', () => {
    const textNode = {} as Node;
    const otherPaneNode = {} as Node;
    const contentDOM = { contains: (n: Node) => n === textNode } as unknown as HTMLElement;
    const fakeBgEl = {
      getBoundingClientRect: () => ({ left: 20, right: 240, top: 80, bottom: 112, width: 220, height: 32 }),
    };
    const state = EditorState.create({
      doc: 'Hello world from SoloMD',
      selection: EditorSelection.range(0, 11),
    });
    const fakeView = {
      state,
      dom: { querySelectorAll: () => [fakeBgEl] },
      contentDOM,
    } as unknown as EditorView;

    // 1. Live native selection anchored inside contentDOM -> matches line-height leading above glyphs
    withFakeWindowSelection(
      {
        rangeCount: 1,
        isCollapsed: false,
        anchorNode: textNode,
        focusNode: textNode,
        getRangeAt: () => ({
          getClientRects: () => [{ left: 20, right: 140, top: 88, bottom: 104, width: 120, height: 16 }],
        }),
      },
      () => {
        assert.equal(isPointInCmSelection(fakeView, 60, 82), true);
        assert.equal(isPointInCmSelection(fakeView, 200, 95), false); // blank right margin
      },
    );

    // 2. Unfocused pane: window.getSelection() is anchored in another pane -> MUST return false
    withFakeWindowSelection(
      {
        rangeCount: 1,
        isCollapsed: false,
        anchorNode: otherPaneNode,
        focusNode: otherPaneNode,
        getRangeAt: () => ({
          getClientRects: () => [{ left: 20, right: 140, top: 88, bottom: 104, width: 120, height: 16 }],
        }),
      },
      () => {
        assert.equal(isPointInCmSelection(fakeView, 60, 95), false);
      },
    );

    // 3. Collapsed native DOM selection -> MUST return false
    withFakeWindowSelection(
      {
        rangeCount: 1,
        isCollapsed: true,
        anchorNode: textNode,
        focusNode: textNode,
      },
      () => {
        assert.equal(isPointInCmSelection(fakeView, 60, 95), false);
      },
    );
  });

  it('isTextareaMirrorRange preserves textarea-owned & Chromium parent-anchored mirrors while rejecting stray page ranges (#189/#210)', () => {
    const siblingPreview = { contains: () => false } as unknown as Node;
    const textarea = {
      contains: (n: Node) => n === textarea,
      parentNode: null as Node | null,
    } as unknown as Node & { parentNode: Node | null };
    const parent = {
      childNodes: [siblingPreview, textarea],
      contains: (n: Node) => n === siblingPreview || n === textarea,
    } as unknown as Node;
    textarea.parentNode = parent;

    // Direct selection on textarea
    assert.equal(
      isTextareaMirrorRange(
        { startContainer: textarea, endContainer: textarea, startOffset: 0, endOffset: 1 },
        textarea,
      ),
      true,
    );
    // Chromium/WebView2 parent-anchored mirror spanning [textarea] (index 1..2)
    assert.equal(
      isTextareaMirrorRange(
        { startContainer: parent, endContainer: parent, startOffset: 1, endOffset: 2 },
        textarea,
      ),
      true,
    );
    // Stray selection inside sibling preview node MUST be rejected so #189/#210 still clears it
    assert.equal(
      isTextareaMirrorRange(
        { startContainer: siblingPreview, endContainer: siblingPreview, startOffset: 0, endOffset: 5 },
        textarea,
      ),
      false,
    );
    // Range on parent covering sibling (index 0..1) MUST be rejected
    assert.equal(
      isTextareaMirrorRange(
        { startContainer: parent, endContainer: parent, startOffset: 0, endOffset: 1 },
        textarea,
      ),
      false,
    );
  });

  it('stableClickSelection yields to native text drag when mousedown hits active native selection line-height leading', () => {
    const textNode = {} as Node;
    const contentDOM = { contains: (n: Node) => n === textNode } as unknown as HTMLElement;
    const state = EditorState.create({
      doc: 'First selected line\nSecond line',
      selection: EditorSelection.range(0, 19),
      extensions: [stableClickSelection()],
    });
    const makers = state.facet(EditorView.mouseSelectionStyle);
    assert.ok(makers.length >= 1);

    const fakeBgEl = {
      getBoundingClientRect: () => ({ left: 20, right: 200, top: 40, bottom: 72, width: 180, height: 32 }),
    };
    const fakeView = {
      state,
      dom: { querySelectorAll: () => [fakeBgEl] },
      contentDOM,
      posAtCoords: () => 25,
    } as unknown as EditorView;

    withFakeWindowSelection(
      {
        rangeCount: 1,
        isCollapsed: false,
        anchorNode: textNode,
        focusNode: textNode,
        getRangeAt: () => ({
          getClientRects: () => [{ left: 20, right: 170, top: 48, bottom: 64, width: 150, height: 16 }],
        }),
      },
      () => {
        const res = makers[0](fakeView, {
          button: 0,
          detail: 1,
          shiftKey: false,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          clientX: 90,
          clientY: 42,
        } as MouseEvent);
        assert.equal(res, null, 'must return null so native text drag can proceed');
      },
    );
  });

  it('reliableTextDragExtension preserves native drag without preventDefault, respects atomicRanges & scroll on deselect, cleans up on pointercancel, and populates filtered text/plain post-CM6', () => {
    const textNode = {} as Node;
    withFakeWindowSelection(
      {
        rangeCount: 1,
        isCollapsed: false,
        anchorNode: textNode,
        focusNode: textNode,
        getRangeAt: () => ({
          getClientRects: () => [{ left: 10, right: 180, top: 48, bottom: 64, width: 170, height: 16 }],
        }),
      },
      (fakeWindow) => {
        const contentDOM = Object.assign(makeFakeTarget(), {
          contains: (n: Node) => n === textNode,
        });
        const dom = Object.assign(makeFakeTarget(), {
          querySelectorAll: () => [
            { getBoundingClientRect: () => ({ left: 10, right: 200, top: 40, bottom: 72, width: 190, height: 32 }) },
          ],
        });
        const scrollDOM = { scrollTop: 420, scrollLeft: 0 };
        const dispatched: any[] = [];
        let focused = 0;

        // Atomic range covering offsets 5..10
        const atomicSet = RangeSet.of([Decoration.mark({ class: 'atom' }).range(5, 10)]);
        const state = EditorState.create({
          doc: '    hello world',
          selection: EditorSelection.range(0, 15),
          extensions: [
            EditorView.clipboardOutputFilter.of((text) => text.trimStart()),
            EditorView.atomicRanges.of(() => atomicSet),
          ],
        });
        const fakeView = {
          state,
          composing: false,
          dom,
          contentDOM,
          scrollDOM,
          // Click lands at offset 6 (inside atomic range 5..10 -> should snap to 5)
          posAtCoords: () => 6,
          dispatch: (spec: any) => dispatched.push(spec),
          focus: () => {
            focused += 1;
            // Simulate WKWebView scroll jump on focus (#586) — focusCodeMirrorWithoutScroll must restore 420
            scrollDOM.scrollTop = 0;
          },
        } as unknown as EditorView;

        const instance = mountReliableTextDragPlugin(fakeView);

        // 1. Primary unmodified mousedown inside active native selection: stops CM6 without preventDefault
        let stopped = false;
        let prevented = false;
        contentDOM.emit(
          'mousedown',
          {
            button: 0,
            detail: 1,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            clientX: 60,
            clientY: 44,
            target: null,
            stopImmediatePropagation: () => {
              stopped = true;
            },
            preventDefault: () => {
              prevented = true;
            },
          },
          true,
        );
        assert.equal(stopped, true, 'must stop CM6 MouseSelection from racing with native drag');
        assert.equal(prevented, false, 'must NOT call preventDefault so native OS drag starts');

        // 2. Native dragstart fires -> cancels pending click-deselect & sets filtered text/plain on view.dom bubble
        fakeWindow.emit('dragstart', {}, true);
        const dtStore = new Map<string, string>();
        dom.emit(
          'dragstart',
          {
            target: null,
            dataTransfer: {
              types: [],
              getData: (k: string) => dtStore.get(k) || '',
              setData: (k: string, v: string) => dtStore.set(k, v),
            },
          },
          false,
        );
        assert.equal(dtStore.get('text/plain'), 'hello world');
        assert.equal(dispatched.length, 0, 'dragstart must NOT collapse the selection');

        // 3. Stationary click inside selection -> snaps out of atomic range (6 -> 5) and preserves scrollTop (#586)
        contentDOM.emit(
          'mousedown',
          {
            button: 0,
            detail: 1,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            clientX: 60,
            clientY: 44,
            target: null,
            stopImmediatePropagation: () => {},
            preventDefault: () => {},
          },
          true,
        );
        fakeWindow.emit('mouseup', { button: 0, clientX: 62, clientY: 45 }, true);
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].selection.head, 5);
        assert.equal(focused, 1);
        assert.equal(scrollDOM.scrollTop, 420, 'must preserve scrollTop via focusCodeMirrorWithoutScroll');

        // 4. pointercancel clears pending listeners so a later mouseup does NOT collapse selection
        contentDOM.emit(
          'mousedown',
          {
            button: 0,
            detail: 1,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            clientX: 60,
            clientY: 44,
            target: null,
            stopImmediatePropagation: () => {},
            preventDefault: () => {},
          },
          true,
        );
        fakeWindow.emit('pointercancel', {}, true);
        fakeWindow.emit('mouseup', { button: 0, clientX: 60, clientY: 44 }, true);
        assert.equal(dispatched.length, 1, 'pointercancel must detach pending click-deselect');

        // 5. Double-click, Shift+click, or IME composing must NOT be intercepted
        let dblStopped = false;
        contentDOM.emit(
          'mousedown',
          {
            button: 0,
            detail: 2,
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            clientX: 60,
            clientY: 44,
            target: null,
            stopImmediatePropagation: () => {
              dblStopped = true;
            },
            preventDefault: () => {},
          },
          true,
        );
        assert.equal(dblStopped, false);

        let shiftStopped = false;
        contentDOM.emit(
          'mousedown',
          {
            button: 0,
            detail: 1,
            shiftKey: true,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            clientX: 60,
            clientY: 44,
            target: null,
            stopImmediatePropagation: () => {
              shiftStopped = true;
            },
            preventDefault: () => {},
          },
          true,
        );
        assert.equal(shiftStopped, false);

        instance.destroy();
        assert.equal(contentDOM.listeners.length, 0);
        assert.equal(dom.listeners.length, 0);
        assert.equal(fakeWindow.listeners.length, 0);
      },
    );
  });

  it('wires cm-text-drag, cm-drag-aware modifier/detail guard, Windows plain-editor rect hit-test, and SelectionBubble drag cleanup', () => {
    const dragAware = readFileSync(join(HERE, 'cm-drag-aware.ts'), 'utf8');
    assert.match(
      dragAware,
      /!e\.shiftKey &&[\s\S]*?!e\.ctrlKey &&[\s\S]*?!e\.metaKey &&[\s\S]*?!e\.altKey &&[\s\S]*?e\.detail <= 1 &&[\s\S]*?isPointInCmSelection\(view, e\.clientX, e\.clientY\)/,
    );
    assert.match(dragAware, /addEventListener\('dragstart', end, true\)/);
    assert.match(dragAware, /addEventListener\('dragend', end\)/);

    const editor = readFileSync(join(COMP, 'Editor.vue'), 'utf8');
    assert.match(editor, /reliableTextDragExtension\(\)/);
    assert.match(editor, /isTextareaMirrorRange\(sel\.getRangeAt\(0\), keep\)/);
    assert.match(editor, /selectionClientRects\(target, target\.value, selStart, selEnd\)/);
    assert.match(editor, /isPointInDomSelection\(event\.clientX, event\.clientY, host\)/);
    assert.match(editor, /window\.addEventListener\('dragstart', cancelPlainDrag, true\)/);
    assert.match(editor, /window\.addEventListener\('blur', cancelPlainDrag\)/);
    assert.match(editor, /window\.removeEventListener\('mousemove', onPlainDragMove\)/);

    const bubble = readFileSync(join(COMP, 'SelectionBubble.vue'), 'utf8');
    assert.match(bubble, /function onWindowBlur\(\)\s*\{\s*pointerDown = false;/);
    assert.match(bubble, /window\.addEventListener\('pointercancel', onWindowPointerCancelOrDragEnd, true\)/);
    assert.match(bubble, /window\.addEventListener\('dragend', onWindowPointerCancelOrDragEnd\)/);
  });
});
