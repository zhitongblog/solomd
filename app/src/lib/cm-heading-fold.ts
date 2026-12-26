/**
 * Heading folding for the CodeMirror editor.
 *
 * `@codemirror/lang-markdown` already registers a fold service that knows a
 * heading owns everything down to the next heading of the same or a shallower
 * level — but nothing in the app ever turned folding on, so the service was
 * dead code and there was no way to collapse a section. This module supplies
 * the missing half: the fold state, the gutter arrows, the placeholder that
 * says how much is hidden, and the commands (fold to level N, fold/unfold all,
 * toggle the section at the cursor).
 *
 * Fold ranges come from CodeMirror's own `foldable()` wherever it can answer,
 * so a fold made by the gutter and a fold made by "Fold to Level 2" are the
 * same range. `heading-fold.ts` is the fallback and the source of heading
 * levels — it reads the text rather than the syntax tree, which is what the
 * Windows plain-textarea editor needs too.
 */

import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { RangeSetBuilder, type EditorState, type Extension } from '@codemirror/state';
import {
  codeFolding,
  foldGutter,
  foldEffect,
  unfoldEffect,
  foldedRanges,
  unfoldAll,
  foldable,
  forceParsing,
} from '@codemirror/language';
import { scanHeadings, foldRangeAtLine, type FoldRange } from './heading-fold';

export interface HeadingFoldOptions {
  /** Label for the placeholder that replaces a folded section, e.g.
   *  `(n) => \`⋯ ${n} lines\``. */
  placeholderLabel?: (lines: number) => string;
  /** Show the fold arrows in the gutter. Defaults to true. */
  gutter?: boolean;
}

/** Headings of the current document, cached per `Text` value so the scan runs
 *  once per document version rather than once per command. */
const headingCache = new WeakMap<object, ReturnType<typeof scanHeadings>>();
function headingsOf(state: EditorState) {
  const key = state.doc as unknown as object;
  let cached = headingCache.get(key);
  if (!cached) {
    cached = scanHeadings(state.doc.toString());
    headingCache.set(key, cached);
  }
  return cached;
}

/** The range CodeMirror would fold for the heading on `line0` (0-based), or
 *  null when that heading has nothing under it. */
function rangeForHeadingLine(state: EditorState, line0: number): FoldRange | null {
  if (line0 < 0 || line0 >= state.doc.lines) return null;
  const line = state.doc.line(line0 + 1);
  const canonical = foldable(state, line.from, line.to);
  if (canonical) return canonical;
  // Reuse the already-cached `headingsOf(state)` scan (`O(1)` lookup on cached array)
  // instead of re-calling `state.doc.toString()` + `scanHeadings` per heading (`O(H * N)`).
  const cached = headingsOf(state).find((h) => h.line === line0);
  if (cached) {
    return cached.foldable ? { from: cached.headingEnd, to: cached.end } : null;
  }
  return foldRangeAtLine(state.doc.toString(), line0);
}

/** Folded ranges that contain `line0`, innermost last. */
function foldsCovering(state: EditorState, line0: number): FoldRange[] {
  const hits: FoldRange[] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    const startLine = state.doc.lineAt(from).number - 1;
    const endLine = state.doc.lineAt(to).number - 1;
    if (line0 >= startLine && line0 <= endLine) hits.push({ from, to });
  });
  return hits.sort((a, b) => a.from - b.from);
}

function applyFolds(view: EditorView, ranges: FoldRange[]): boolean {
  const fresh = ranges.filter((r) => r.to > r.from);
  if (!fresh.length) return false;
  view.dispatch({ effects: fresh.map((r) => foldEffect.of(r)) });
  return true;
}

/** Is anything folded right now? */
export function hasFolds(state: EditorState): boolean {
  let any = false;
  foldedRanges(state).between(0, state.doc.length, () => {
    any = true;
    return false;
  });
  return any;
}

export interface FencedCodeSpan {
  /** 1-based line number of the opening fence. */
  startLine: number;
  /** 1-based line number of the closing fence. */
  endLine: number;
  /** Language tag after the opening fence (empty string if none). */
  lang: string;
  /** Fold range from end of opening fence line to end of closing fence line. */
  from: number;
  to: number;
}

const FENCE_OPEN_RE = /^\s*(?:>\s*)*(`{3,}|~{3,})\s*([^\s{]*)/;

/** Scan fenced code blocks in a CodeMirror Text document. */
export function scanFencedCodeBlocks(doc: EditorState['doc']): FencedCodeSpan[] {
  const spans: FencedCodeSpan[] = [];
  let i = 1;
  while (i <= doc.lines) {
    const line = doc.line(i);
    const m = FENCE_OPEN_RE.exec(line.text);
    if (!m) {
      i += 1;
      continue;
    }
    const ticks = m[1];
    const lang = (m[2] || '').trim();
    const closeRe = new RegExp(`^\\s*(?:>\\s*)*\\${ticks[0]}{${ticks.length},}\\s*$`);
    let endI = i + 1;
    while (endI <= doc.lines) {
      if (closeRe.test(doc.line(endI).text)) break;
      endI += 1;
    }
    if (endI <= doc.lines && endI > i) {
      const endLineObj = doc.line(endI);
      spans.push({
        startLine: i,
        endLine: endI,
        lang,
        from: line.to,
        to: endLineObj.to,
      });
      i = endI + 1;
      continue;
    }
    i += 1;
  }
  return spans;
}

/** Toggle folding of the fenced code block starting on 1-based `startLine`. */
export function toggleCodeBlockFoldAtLine(view: EditorView, startLine: number): boolean {
  const state = view.state;
  if (startLine < 1 || startLine > state.doc.lines) return false;
  const line = state.doc.line(startLine);
  let existing: FoldRange | null = null;
  foldedRanges(state).between(line.from, line.to, (from, to) => {
    if (from === line.to || (from >= line.from && from <= line.to)) {
      existing = { from, to };
      return false;
    }
  });
  if (existing) {
    view.dispatch({ effects: unfoldEffect.of(existing) });
    return true;
  }
  const canonical = foldable(state, line.from, line.to);
  if (canonical && canonical.to > canonical.from) {
    return applyFolds(view, [canonical]);
  }
  const found = scanFencedCodeBlocks(state.doc).find((b) => b.startLine === startLine);
  if (!found || found.to <= found.from) return false;
  return applyFolds(view, [{ from: found.from, to: found.to }]);
}

/** Fold every fenced code block in the document. */
export function foldAllCodeBlocks(view: EditorView): boolean {
  forceParsing(view, view.state.doc.length, 300);
  const ranges = scanFencedCodeBlocks(view.state.doc).map((b) => {
    const line = view.state.doc.line(b.startLine);
    return foldable(view.state, line.from, line.to) ?? { from: b.from, to: b.to };
  });
  return applyFolds(view, ranges);
}

/** Unfold all folded fenced code blocks while keeping heading folds intact. */
export function unfoldAllCodeBlocks(view: EditorView): boolean {
  const state = view.state;
  const codeStarts = new Set(scanFencedCodeBlocks(state.doc).map((b) => b.startLine));
  const toUnfold: FoldRange[] = [];
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    const lineNo = state.doc.lineAt(from).number;
    if (codeStarts.has(lineNo)) {
      toUnfold.push({ from, to });
    }
  });
  if (!toUnfold.length) return false;
  view.dispatch({ effects: toUnfold.map((r) => unfoldEffect.of(r)) });
  return true;
}

/**
 * Fold or unfold the code block or heading section the cursor is in.
 *
 * The cursor is usually inside a section rather than on its heading, so this
 * walks up to the nearest enclosing code block first, then enclosing heading.
 */
export function toggleHeadingFoldAtCursor(view: EditorView): boolean {
  const state = view.state;
  const cursorLine = state.doc.lineAt(state.selection.main.head).number - 1;

  // An existing fold wins: toggling should undo what the user last did. The
  // innermost one goes first so nested sections peel open one at a time.
  const covering = foldsCovering(state, cursorLine);
  const innermost = covering[covering.length - 1];
  if (innermost) {
    view.dispatch({ effects: unfoldEffect.of(innermost) });
    return true;
  }

  // If the cursor sits inside a fenced code block, fold that code block first.
  const cursorLine1 = cursorLine + 1;
  const enclosingCode = scanFencedCodeBlocks(state.doc).find(
    (b) => cursorLine1 >= b.startLine && cursorLine1 <= b.endLine,
  );
  if (enclosingCode) {
    return toggleCodeBlockFoldAtLine(view, enclosingCode.startLine);
  }

  const enclosing = headingsOf(state)
    .filter((h) => h.foldable && h.line <= cursorLine && cursorLine <= h.endLine)
    .pop();
  if (!enclosing) return false;
  const range = rangeForHeadingLine(state, enclosing.line);
  return range ? applyFolds(view, [range]) : false;
}

/** Fold every section in the document. */
export function foldAllHeadings(view: EditorView): boolean {
  forceParsing(view, view.state.doc.length, 300);
  const ranges = headingsOf(view.state)
    .filter((h) => h.foldable)
    .map((h) => rangeForHeadingLine(view.state, h.line))
    .filter((r): r is FoldRange => !!r);
  return applyFolds(view, ranges);
}

/** Unfold everything, including non-heading folds (code blocks, tables). */
export function unfoldAllFolds(view: EditorView): boolean {
  return unfoldAll(view);
}

/**
 * Show the document down to `level`: every heading at that level or deeper is
 * folded, shallower ones stay open. Level 1 collapses the whole outline.
 */
export function foldHeadingsToLevel(view: EditorView, level: number): boolean {
  unfoldAll(view);
  forceParsing(view, view.state.doc.length, 300);
  const ranges = headingsOf(view.state)
    .filter((h) => h.foldable && h.level >= level)
    .map((h) => rangeForHeadingLine(view.state, h.line))
    .filter((r): r is FoldRange => !!r);
  return applyFolds(view, ranges);
}

class InlineHeadingFoldWidget extends WidgetType {
  readonly line0: number;
  readonly folded: boolean;

  constructor(line0: number, folded: boolean) {
    super();
    this.line0 = line0;
    this.folded = folded;
  }

  eq(other: InlineHeadingFoldWidget): boolean {
    return this.line0 === other.line0 && this.folded === other.folded;
  }

  toDOM(view: EditorView): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = this.folded
      ? 'cm-heading-inline-fold cm-heading-inline-fold--folded'
      : 'cm-heading-inline-fold';
    btn.textContent = this.folded ? '›' : '⌄';
    btn.setAttribute('aria-expanded', String(!this.folded));
    btn.setAttribute('aria-label', this.folded ? 'Expand section' : 'Collapse section');
    btn.tabIndex = -1;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const range = rangeForHeadingLine(view.state, this.line0);
      if (!range) return;
      const line = view.state.doc.line(this.line0 + 1);
      let existing: FoldRange | null = null;
      foldedRanges(view.state).between(line.from, line.to, (from, to) => {
        if (!existing && view.state.doc.lineAt(from).number === this.line0 + 1) {
          existing = { from, to };
        }
      });
      if (existing) {
        view.dispatch({ effects: unfoldEffect.of(existing) });
      } else {
        view.dispatch({ effects: foldEffect.of(range) });
      }
    });
    return btn;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildInlineHeadingFoldDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const headings = headingsOf(view.state);
  if (headings.length === 0) return builder.finish();
  const foldableLines = new Set<number>();
  for (const h of headings) {
    if (h.foldable) foldableLines.add(h.line);
  }
  if (foldableLines.size === 0) return builder.finish();

  const foldedStartLines = new Set<number>();
  foldedRanges(view.state).between(0, view.state.doc.length, (from) => {
    foldedStartLines.add(view.state.doc.lineAt(from).number - 1);
  });

  const seenLines = new Set<number>();
  for (const { from, to } of view.visibleRanges) {
    let pos = from;
    while (pos <= to) {
      const line = view.state.doc.lineAt(pos);
      const line0 = line.number - 1;
      if (!seenLines.has(line0) && foldableLines.has(line0)) {
        seenLines.add(line0);
        builder.add(
          line.from,
          line.from,
          Decoration.widget({
            widget: new InlineHeadingFoldWidget(line0, foldedStartLines.has(line0)),
            side: -1,
          }),
        );
      }
      if (line.to >= to) break;
      pos = line.to + 1;
    }
  }
  return builder.finish();
}

const inlineHeadingFoldPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildInlineHeadingFoldDecorations(view);
    }
    update(update: ViewUpdate) {
      const foldToggled = update.transactions.some((tr) =>
        tr.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect)),
      );
      if (update.docChanged || update.viewportChanged || foldToggled) {
        this.decorations = buildInlineHeadingFoldDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

/** The fold state, gutter, inline heading fold chevron and default fold keymap. */
export function headingFoldExtension(opts: HeadingFoldOptions = {}): Extension {
  const label = opts.placeholderLabel ?? ((n: number) => `⋯ ${n} lines`);
  return [
    codeFolding({
      preparePlaceholder: (state, range) => {
        const startLineObj = state.doc.lineAt(range.from);
        const endLineNo = state.doc.lineAt(range.to).number;
        const lines = endLineNo - startLineObj.number;
        const fm = FENCE_OPEN_RE.exec(startLineObj.text);
        return {
          lines,
          isCodeBlock: !!fm,
          lang: fm ? (fm[2] || '').trim() : '',
        };
      },
      placeholderDOM: (_view, onclick, prepared) => {
        const el = document.createElement('span');
        const lines = prepared?.lines ?? 0;
        const isCode = !!prepared?.isCodeBlock;
        const lang = prepared?.lang || '';
        const text = isCode
          ? `▸ ${lang || 'code'} · ${label(Math.max(0, lines - 1))}`
          : label(lines);
        el.className = isCode
          ? 'cm-foldPlaceholder cm-heading-fold-placeholder cm-code-fold-placeholder'
          : 'cm-foldPlaceholder cm-heading-fold-placeholder';
        el.textContent = text;
        el.title = text;
        el.setAttribute('role', 'button');
        el.onclick = onclick;
        return el;
      },
    }),
    inlineHeadingFoldPlugin,
    ...(opts.gutter === false
      ? []
      : [
          foldGutter({
            // A state class per marker, so the open ones can stay out of the
            // way (see the theme below) while a folded section always shows.
            markerDOM: (open) => {
              const el = document.createElement('span');
              el.className = open ? 'cm-fold-marker cm-fold-marker--open' : 'cm-fold-marker cm-fold-marker--closed';
              el.textContent = open ? '⌄' : '›';
              return el;
            },
          }),
        ]),
    EditorView.baseTheme({
      '.cm-heading-fold-placeholder': {
        padding: '0 6px',
        margin: '0 4px',
        borderRadius: '4px',
        fontSize: '0.85em',
        cursor: 'pointer',
        background: 'rgba(127,127,127,0.18)',
      },
      '.cm-heading-inline-fold': {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '18px',
        height: '18px',
        marginLeft: '-22px',
        marginRight: '4px',
        padding: '0',
        border: 'none',
        borderRadius: '4px',
        background: 'transparent',
        color: 'var(--text-muted, #888)',
        fontSize: '0.72em',
        lineHeight: '1',
        verticalAlign: 'middle',
        cursor: 'pointer',
        userSelect: 'none',
        opacity: '0.35',
        transition: 'opacity 120ms ease, color 120ms ease, background 120ms ease',
      },
      '.cm-heading-inline-fold:hover, .cm-heading-inline-fold--folded': {
        opacity: '0.95',
        color: 'var(--accent, #2563eb)',
      },
      '.cm-heading-inline-fold:hover': {
        background: 'var(--bg-hover, rgba(127,127,127,0.14))',
      },
      '.cm-foldGutter .cm-gutterElement': { padding: '0 2px', cursor: 'pointer' },
      '.cm-fold-marker': { transition: 'opacity 120ms ease, color 120ms ease' },
      '.cm-fold-marker--open': { opacity: '0' },
      '.cm-gutters:hover .cm-fold-marker--open': { opacity: '0.55' },
      '.cm-gutters .cm-gutterElement:hover .cm-fold-marker--open': { opacity: '1' },
      '.cm-fold-marker--closed': { opacity: '0.75' },
    }),
  ];
}
