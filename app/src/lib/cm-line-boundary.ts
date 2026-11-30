import { EditorSelection, type SelectionRange } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

export interface LineBoundaryLikeView {
  state: {
    doc: {
      lineAt(pos: number): { from: number; to: number; text: string };
      sliceString(from: number, to: number): string;
    };
    selection: {
      ranges: readonly SelectionRange[];
      mainIndex: number;
    };
  };
  moveToLineBoundary(
    start: SelectionRange,
    forward: boolean,
    includeWrap?: boolean,
  ): SelectionRange;
  dispatch(spec: {
    selection: EditorSelection;
    scrollIntoView?: boolean;
    userEvent?: string;
  }): void;
}

/**
 * #749 — Compute a line-boundary cursor/selection head that is strictly clamped
 * to the current logical line and moves in the requested direction.
 *
 * In CodeMirror 6 Live Edit mode, extra CSS bottom padding on paragraph lines
 * (`padding-bottom` for paragraph spacing) can cause `view.posAtCoords` inside
 * `view.moveToLineBoundary` to resolve the Y midpoint of the last visual line
 * of a paragraph to the start of the NEXT logical line (`docLine.to + 1`),
 * causing `Shift+Home` to select forward to the next line instead of backward
 * to the start of the current line.
 */
export function computeSafeLineBoundaryHead(
  view: LineBoundaryLikeView,
  range: SelectionRange,
  forward: boolean,
): SelectionRange {
  const docLine = view.state.doc.lineAt(range.head);
  let moved = view.moveToLineBoundary(range, forward, true);

  const escapedLine = moved.head < docLine.from || moved.head > docLine.to;
  const wrongDirection = forward ? moved.head < range.head : moved.head > range.head;

  if (escapedLine || wrongDirection) {
    // Fall back to non-wrapped logical line boundary first, then hard-clamp.
    const fallback = view.moveToLineBoundary(range, forward, false);
    const fbBad =
      fallback.head < docLine.from ||
      fallback.head > docLine.to ||
      (forward ? fallback.head < range.head : fallback.head > range.head);
    moved = fbBad
      ? EditorSelection.cursor(forward ? docLine.to : docLine.from, forward ? -1 : 1)
      : fallback;
  } else if (moved.head === range.head && moved.head !== (forward ? docLine.to : docLine.from)) {
    // Mirror CM6's `moveByLineBoundary`: pressing Home/End a second time at a
    // soft-wrap boundary moves to the logical line start/end.
    const logical = view.moveToLineBoundary(range, forward, false);
    if (
      logical.head >= docLine.from &&
      logical.head <= docLine.to &&
      (forward ? logical.head >= range.head : logical.head <= range.head)
    ) {
      moved = logical;
    } else {
      moved = EditorSelection.cursor(forward ? docLine.to : docLine.from, forward ? -1 : 1);
    }
  }

  // Smart Home: toggle between first non-whitespace character and column 0
  // (matching CodeMirror's `moveByLineBoundary` behavior).
  if (!forward && moved.head === docLine.from && docLine.to > docLine.from) {
    const lead = view.state.doc.sliceString(docLine.from, Math.min(docLine.from + 100, docLine.to));
    const space = /^\s*/.exec(lead)?.[0].length ?? 0;
    if (space > 0 && range.head !== docLine.from + space) {
      moved = EditorSelection.cursor(docLine.from + space, 1);
    }
  }

  return moved;
}

function runSafeLineBoundary(view: EditorView, forward: boolean, extend: boolean): boolean {
  const ranges = view.state.selection.ranges.map((range) => {
    if (!extend && !range.empty) {
      const target = computeSafeLineBoundaryHead(
        view as unknown as LineBoundaryLikeView,
        EditorSelection.cursor(range.head, range.assoc),
        forward,
      );
      return target;
    }
    const target = computeSafeLineBoundaryHead(
      view as unknown as LineBoundaryLikeView,
      range,
      forward,
    );
    return extend ? EditorSelection.range(range.anchor, target.head) : target;
  });
  const nextSel = EditorSelection.create(ranges, view.state.selection.mainIndex);
  view.dispatch({
    selection: nextSel,
    scrollIntoView: true,
    userEvent: extend ? 'select' : 'move',
  });
  return true;
}

export const safeCursorLineBoundaryBackward = (view: EditorView): boolean =>
  runSafeLineBoundary(view, false, false);

export const safeSelectLineBoundaryBackward = (view: EditorView): boolean =>
  runSafeLineBoundary(view, false, true);

export const safeCursorLineBoundaryForward = (view: EditorView): boolean =>
  runSafeLineBoundary(view, true, false);

export const safeSelectLineBoundaryForward = (view: EditorView): boolean =>
  runSafeLineBoundary(view, true, true);
