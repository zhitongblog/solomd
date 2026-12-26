/**
 * Reliable native cross-app text drag-and-drop for CodeMirror 6 & DOM selections.
 *
 * Root causes of intermittent "dragging selected text out to another app
 * sometimes works and sometimes collapses the selection":
 *
 * 1. `drawSelection()` paints `.cm-selectionBackground` rectangles spanning the
 *    full `line-height`, whereas CodeMirror's built-in `isInPrimarySelection`
 *    only hit-tests the thinner text-glyph `Range.getClientRects()` with zero
 *    vertical tolerance. Pressing in the upper/lower line-height leading right
 *    above/below the selected text causes CM6 to treat the press as *outside*
 *    the selection, call `event.preventDefault()`, and immediately collapse the
 *    selection instead of starting a native drag.
 * 2. Even when `isInPrimarySelection` returns `true` (`MouseSelection.dragging === null`),
 *    CM6's `MouseSelection.move` collapses the selection once the pointer moves
 *    `>= 10px` if the OS/WebView has not fired `dragstart` yet — racing with
 *    WKWebView / WebView2's drag gesture recognizer whenever the user drags
 *    briskly.
 * 3. `cm-drag-aware.ts` previously dispatched `dragStartEffect` on the very
 *    first `pointermove` pixel even when starting inside a selection, flushing
 *    CM6's DOM observer right inside the browser's drag-start window.
 *
 * Fix:
 * - Hit-test strictly against the native non-collapsed `window.getSelection()`
 *   anchored inside `view.contentDOM` (so unfocused panes, secondary
 *   multi-cursor ranges, blank trailing line margins, and `.cm-line` paragraph
 *   padding are NEVER falsely matched), while expanding each selected glyph
 *   run vertically to cover its overlapping `.cm-selectionBackground` line-box
 *   leading (clamped to `0.6 * glyphHeight`).
 * - On an unmodified primary single-press inside that native selection (outside
 *   interactive widgets and outside IME composition), intercept `mousedown` in
 *   capture phase WITHOUT calling `preventDefault()` so the WebView initiates
 *   native OS drag-and-drop freely, while stopping CM6's `MouseSelection` from
 *   collapsing the selection mid-drag.
 * - If the user releases stationary (`<= 6px` travel) without `dragstart`,
 *   collapse to a normal caret at the click point (respecting `atomicRanges`
 *   and focusing without scroll via `focusCodeMirrorWithoutScroll`).
 * - On `dragstart` (bubble phase on `view.dom`, strictly after CM6's own
 *   `handlers.dragstart` on `view.contentDOM`), verify `text/plain` is present
 *   (applying `clipboardOutputFilter` as a safety net).
 */

import { EditorSelection } from '@codemirror/state';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { focusCodeMirrorWithoutScroll } from './cm-preserve-focus.ts';

export interface SimpleRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width?: number;
  height?: number;
}

const CLICK_DESELECT_MAX_PX = 6;
const INTERACTIVE_WIDGET_SELECTOR =
  '.cm-live-block--note-embed, .cm-live-block--table, .cm-live-table__cell--editing, input, textarea, select, button, a, [contenteditable="false"]';

/**
 * Pure hit-test: returns true when `(x, y)` lies inside any non-empty rect
 * within the optional horizontal/vertical tolerance.
 */
export function isPointInRects(
  rects: Iterable<SimpleRect>,
  x: number,
  y: number,
  padX = 1,
  padY = 2,
): boolean {
  for (const r of rects) {
    const w = r.width ?? r.right - r.left;
    const h = r.height ?? r.bottom - r.top;
    if (w <= 0 || h <= 0) continue;
    if (x >= r.left - padX && x <= r.right + padX && y >= r.top - padY && y <= r.bottom + padY) {
      return true;
    }
  }
  return false;
}

/**
 * Hit-test `(x, y)` against native selection glyph rects, allowing vertical
 * expansion into overlapping `.cm-selectionBackground` line-height leading
 * (clamped to `0.6 * glyphHeight` so `.cm-line` paragraph `padding-bottom` is
 * excluded), while keeping horizontal bounds strictly tied to the text glyphs
 * (so blank right margins of multi-line selections and secondary multi-cursor
 * highlights never match).
 */
export function isPointInSelectionGlyphs(
  glyphRects: Iterable<SimpleRect>,
  bgRects: readonly SimpleRect[],
  x: number,
  y: number,
): boolean {
  for (const g of glyphRects) {
    const gw = g.width ?? g.right - g.left;
    const gh = g.height ?? g.bottom - g.top;
    if (gw <= 0 || gh <= 0) continue;
    if (x < g.left - 1 || x > g.right + 1) continue;
    let top = g.top - 3;
    let bottom = g.bottom + 3;
    const maxPad = Math.max(4, gh * 0.6);
    for (const bg of bgRects) {
      const bw = bg.width ?? bg.right - bg.left;
      const bh = bg.height ?? bg.bottom - bg.top;
      if (bw <= 0 || bh <= 0) continue;
      const overlapsX = bg.left <= g.right + 1 && bg.right >= g.left - 1;
      const overlapsY = bg.top <= g.bottom + 2 && bg.bottom >= g.top - 2;
      if (overlapsX && overlapsY) {
        top = Math.min(top, Math.max(bg.top, g.top - maxPad));
        bottom = Math.max(bottom, Math.min(bg.bottom, g.bottom + maxPad));
      }
    }
    if (y >= top && y <= bottom) return true;
  }
  return false;
}

function isNodeInRoot(node: Node | null, root: Node): boolean {
  if (!node) return false;
  return node === root || (typeof root.contains === 'function' && root.contains(node));
}

function getDomSelectionRangeInRoot(rootNode?: Node | null): Range | null {
  try {
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    if (rootNode) {
      if (!isNodeInRoot(sel.anchorNode, rootNode) || !isNodeInRoot(sel.focusNode, rootNode)) {
        return null;
      }
    }
    return sel.getRangeAt(0);
  } catch {
    return null;
  }
}

/**
 * True when `(x, y)` falls inside the active non-collapsed DOM `Selection`.
 * Useful for rendered Preview / Windows plain-live blocks.
 */
export function isPointInDomSelection(
  x: number,
  y: number,
  rootNode?: Node | null,
  padY = 3,
): boolean {
  try {
    const range = getDomSelectionRangeInRoot(rootNode);
    if (!range) return false;
    return isPointInRects(range.getClientRects(), x, y, 2, padY);
  } catch {
    return false;
  }
}

/**
 * True when `(x, y)` falls inside CodeMirror's active primary selection AND
 * the browser's own native DOM selection is live inside `view.contentDOM`
 * (the prerequisite for WKWebView / WebView2 to initiate a native text drag).
 */
export function isPointInCmSelection(view: EditorView, x: number, y: number): boolean {
  const sel = view.state.selection.main;
  if (sel.empty) return false;

  const range = getDomSelectionRangeInRoot(view.contentDOM);
  if (!range) return false;

  const bgRects: SimpleRect[] = [];
  const bgNodes = view.dom.querySelectorAll?.('.cm-selectionLayer .cm-selectionBackground');
  if (bgNodes && bgNodes.length > 0) {
    for (let i = 0; i < bgNodes.length; i += 1) {
      bgRects.push(bgNodes[i].getBoundingClientRect());
    }
  }

  return isPointInSelectionGlyphs(range.getClientRects(), bgRects, x, y);
}

/**
 * True when `range` is either inside `keep` or is Chromium/WebView2's
 * parent-anchored mirror of a `<textarea>` selection (spanning `[keep]` inside
 * `keep.parentNode`). Stray page selections elsewhere return `false`.
 */
export function isTextareaMirrorRange(
  range: Pick<Range, 'startContainer' | 'endContainer' | 'startOffset' | 'endOffset'>,
  keep: Node,
): boolean {
  if (isNodeInRoot(range.startContainer, keep) && isNodeInRoot(range.endContainer, keep)) {
    return true;
  }
  const parent = keep.parentNode;
  if (
    parent &&
    range.startContainer === parent &&
    range.endContainer === parent &&
    range.endOffset - range.startOffset <= 1
  ) {
    const atStart = parent.childNodes?.[range.startOffset];
    const beforeStart = range.startOffset > 0 ? parent.childNodes?.[range.startOffset - 1] : null;
    if (atStart === keep || beforeStart === keep) return true;
  }
  return false;
}

function eventTargetElement(target: EventTarget | null): Element | null {
  if (typeof Element !== 'undefined' && target instanceof Element) return target;
  if (typeof Node !== 'undefined' && target instanceof Node) return target.parentElement;
  return null;
}

function isInteractiveDragExcludedTarget(target: EventTarget | null): boolean {
  const el = eventTargetElement(target);
  return el ? el.closest(INTERACTIVE_WIDGET_SELECTOR) !== null : false;
}

function snapOutOfAtomicRanges(view: EditorView, pos: number): number {
  let result = pos;
  for (const provider of view.state.facet(EditorView.atomicRanges)) {
    const set = provider(view);
    set.between(result, result, (from, to) => {
      if (result > from && result < to) {
        result = result - from <= to - result ? from : to;
        return false;
      }
    });
  }
  return result;
}

const reliableTextDragPlugin = ViewPlugin.fromClass(
  class {
    cleanup: (() => void) | null = null;
    clearPending: (() => void) | null = null;

    constructor(view: EditorView) {
      const clearPending = () => {
        this.clearPending?.();
        this.clearPending = null;
      };

      const onMouseDownCapture = (event: MouseEvent) => {
        clearPending();
        if (view.composing) return;
        if (event.button !== 0 || event.detail > 1) return;
        if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
        if (isInteractiveDragExcludedTarget(event.target)) return;
        if (!isPointInCmSelection(view, event.clientX, event.clientY)) return;

        // Keep native browser drag-and-drop 100% intact (DO NOT preventDefault),
        // while stopping CodeMirror's `handlers.mousedown` from either collapsing
        // the selection on line-height padding or racing past its 10px threshold
        // before WKWebView / WebView2 fires `dragstart`.
        event.stopImmediatePropagation();

        const startX = event.clientX;
        const startY = event.clientY;
        let dragStarted = false;

        const detach = () => {
          window.removeEventListener('dragstart', onDragStart, true);
          window.removeEventListener('mouseup', onMouseUp, true);
          window.removeEventListener('pointercancel', detach, true);
          window.removeEventListener('contextmenu', detach, true);
          window.removeEventListener('keydown', detach, true);
          window.removeEventListener('blur', detach);
          if (this.clearPending === detach) this.clearPending = null;
        };

        const onDragStart = () => {
          dragStarted = true;
          detach();
        };

        const onMouseUp = (up: MouseEvent) => {
          if (up.button !== 0) return;
          detach();
          if (dragStarted) return;
          const dist = Math.hypot(up.clientX - startX, up.clientY - startY);
          if (dist <= CLICK_DESELECT_MAX_PX) {
            const rawPos = view.posAtCoords({ x: up.clientX, y: up.clientY }, false);
            if (rawPos != null) {
              const pos = snapOutOfAtomicRanges(view, rawPos);
              view.dispatch({
                selection: EditorSelection.cursor(pos),
                userEvent: 'select.pointer',
              });
              focusCodeMirrorWithoutScroll(view);
            }
          }
        };

        this.clearPending = detach;
        window.addEventListener('dragstart', onDragStart, true);
        window.addEventListener('mouseup', onMouseUp, true);
        window.addEventListener('pointercancel', detach, true);
        window.addEventListener('contextmenu', detach, true);
        window.addEventListener('keydown', detach, true);
        window.addEventListener('blur', detach);
      };

      // Attached to `view.dom` (bubble phase) so it runs strictly AFTER CM6's
      // own `handlers.dragstart` on `view.contentDOM`. Acts as a safety net if
      // `text/plain` was not populated for any reason.
      const onDragStartBubble = (event: DragEvent) => {
        const dt = event.dataTransfer;
        if (!dt) return;
        const targetEl = eventTargetElement(event.target);
        if (targetEl?.closest('[draggable="true"]')) return;
        const range = view.state.selection.main;
        if (range.empty) return;
        const hasPlain =
          (typeof dt.types?.includes === 'function' && dt.types.includes('text/plain')) ||
          Boolean(dt.getData('text/plain'));
        if (!hasPlain) {
          let text = view.state.sliceDoc(range.from, range.to);
          for (const filter of view.state.facet(EditorView.clipboardOutputFilter)) {
            text = filter(text, view.state);
          }
          if (text) {
            try {
              dt.setData('text/plain', text);
            } catch {
              /* some WebViews lock dataTransfer after setData */
            }
          }
        }
      };

      view.contentDOM.addEventListener('mousedown', onMouseDownCapture, true);
      view.dom.addEventListener('dragstart', onDragStartBubble);

      this.cleanup = () => {
        clearPending();
        view.contentDOM.removeEventListener('mousedown', onMouseDownCapture, true);
        view.dom.removeEventListener('dragstart', onDragStartBubble);
      };
    }

    destroy() {
      this.cleanup?.();
      this.cleanup = null;
    }
  },
);

export function reliableTextDragExtension() {
  return [reliableTextDragPlugin];
}
