/**
 * CodeMirror 6 block-level live-preview decorations for Markdown.
 *
 * Two block widgets, both gated on the cursor NOT being in the matched
 * block (move cursor in → source comes back):
 *
 *   1. **Image lines.** A line whose content is only `![alt](url)` (whitespace
 *      around it is fine, no other text) renders as an `<img>` element.
 *      Falls back to the source line if the image can't load.
 *
 *   2. **Tables.** A contiguous block of pipe-delimited lines with a
 *      separator row (the standard GFM table shape) renders as a real
 *      `<table>`. Tables don't need `extractImageRoot`, just markdown-it
 *      run on the source slice.
 *
 * This is the v3.6 implementation of issue #44 — "live edit should support
 * image / table live render". Companion to `cm-live-preview.ts` which
 * handles inline marker hiding.
 */

import { Annotation, RangeSetBuilder, StateField, StateEffect, Prec, EditorSelection, Transaction, EditorState } from '@codemirror/state';
import yaml from 'js-yaml';
import { keymap } from '@codemirror/view';
import type { DecorationSet, ViewUpdate } from '@codemirror/view';
import { SearchQuery, getSearchQuery, searchPanelOpen, setSearchQuery } from '@codemirror/search';
import { isDragging, isDragEndTransaction } from './cm-drag-aware';
import { copyPlainText } from './code-copy';
import { openImageOverlay } from './image-overlay';
import {
  copyDiagramSvgToClipboard,
  findDiagramFenceRange,
  openChartContextMenu,
  openDiagramSourceDialog,
} from './diagram-actions';
import { applyTableCellMarkers, formatTableCellWithMarkers } from './plain-markers';
import { frozenFieldDuringComposition, isImeSafeFlushTransaction } from './cm-ime-guard';
import { applySearchMarksIn, clearSearchMarksIn, findPreviewHitsInText } from './preview-search-hits';
import {
  classifyDisplayMathLine,
  endsWithUnescapedCloseBracket,
  endsWithUnescapedDoubleDollars,
  isEscapedLinkContinuation,
} from './math-delimiters';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
} from '@codemirror/view';

export const setExternalSearchQueryEffect = StateEffect.define<string>();
/** #879 — regex / case flags for the external search highlight. */
export const setExternalSearchOptionsEffect = StateEffect.define<{
  regex: boolean;
  caseSensitive: boolean;
}>();
export const externalSearchOptionsField = StateField.define<{
  regex: boolean;
  caseSensitive: boolean;
}>({
  create: () => ({ regex: false, caseSensitive: false }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setExternalSearchOptionsEffect)) return e.value;
    }
    if (tr.docChanged || searchPanelOpen(tr.state)) return { regex: false, caseSensitive: false };
    return value;
  },
});

// ---------------------------------------------------------------------------
// #626 — Collapsible YAML Frontmatter Properties Widget for Live Edit.
// ---------------------------------------------------------------------------
let frontmatterCollapsedSession = false;

function formatFmDate(d: Date): string {
  if (Number.isNaN(d.getTime())) return String(d);
  const iso = d.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.replace('T', ' ').slice(0, 19);
}

function renderFmValueDom(val: unknown): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'cm-frontmatter-card__val';
  if (val === null || val === undefined) {
    wrap.classList.add('md-frontmatter-empty');
    wrap.textContent = '—';
    return wrap;
  }
  if (val instanceof Date) {
    wrap.classList.add('md-frontmatter-date');
    wrap.textContent = formatFmDate(val);
    return wrap;
  }
  if (typeof val === 'boolean') {
    const badge = document.createElement('span');
    badge.className = `md-frontmatter-bool md-frontmatter-bool--${val ? 'true' : 'false'}`;
    badge.textContent = val ? '✓ true' : '✕ false';
    wrap.appendChild(badge);
    return wrap;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) {
      wrap.classList.add('md-frontmatter-empty');
      wrap.textContent = '[]';
      return wrap;
    }
    const chips = document.createElement('span');
    chips.className = 'md-frontmatter-chips';
    for (const item of val) {
      const chip = document.createElement('span');
      chip.className = 'md-frontmatter-chip';
      chip.textContent =
        item instanceof Date
          ? formatFmDate(item)
          : typeof item === 'object' && item !== null
            ? JSON.stringify(item)
            : String(item ?? '');
      chips.appendChild(chip);
    }
    wrap.appendChild(chips);
    return wrap;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^https?:\/\/\S+$/i.test(trimmed)) {
      const a = document.createElement('a');
      a.className = 'md-frontmatter-link';
      a.href = trimmed;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = trimmed;
      a.addEventListener('mousedown', (e) => e.stopPropagation());
      wrap.appendChild(a);
      return wrap;
    }
    wrap.textContent = val;
    return wrap;
  }
  if (typeof val === 'object') {
    const code = document.createElement('code');
    code.textContent = JSON.stringify(val);
    wrap.appendChild(code);
    return wrap;
  }
  wrap.textContent = String(val);
  return wrap;
}

class FrontmatterWidget extends WidgetType {
  readonly yamlBody: string;
  readonly editPos: number;

  constructor(yamlBody: string, editPos: number) {
    super();
    this.yamlBody = yamlBody;
    this.editPos = editPos;
  }

  private get heightKey(): string {
    return `fm:${frontmatterCollapsedSession ? '1' : '0'}:${fastWidgetHash(this.yamlBody)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    if (remembered > 0) return remembered;
    if (frontmatterCollapsedSession) return 40;
    const lines = Math.max(1, this.yamlBody.split('\n').length);
    return Math.min(400, Math.max(56, lines * 24 + 44));
  }

  eq(other: FrontmatterWidget): boolean {
    return this.yamlBody === other.yamlBody && this.editPos === other.editPos;
  }

  toDOM(view: EditorView): HTMLElement {
    const card = document.createElement('div');
    card.className = 'cm-frontmatter-card';

    let entries: [string, unknown][] | null = null;
    let parseErr: string | null = null;
    try {
      const parsed = yaml.load(this.yamlBody);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries = Object.entries(parsed as Record<string, unknown>);
      } else if (this.yamlBody.trim() === '') {
        entries = [];
      } else {
        parseErr = 'Frontmatter must be a YAML mapping (key: value).';
      }
    } catch (e) {
      parseErr = e instanceof Error ? e.message : String(e);
    }

    const head = document.createElement('div');
    head.className = 'cm-frontmatter-card__head';

    const titleWrap = document.createElement('span');
    titleWrap.className = 'cm-frontmatter-card__title';
    const chevron = document.createElement('span');
    chevron.textContent = frontmatterCollapsedSession ? '▸' : '▾';
    const label = document.createElement('span');
    label.textContent = 'YAML Frontmatter';
    titleWrap.appendChild(chevron);
    titleWrap.appendChild(label);
    if (entries) {
      const badge = document.createElement('span');
      badge.className = 'cm-frontmatter-card__badge';
      badge.textContent = String(entries.length);
      titleWrap.appendChild(badge);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-frontmatter-card__edit';
    editBtn.textContent = 'YAML';
    editBtn.title = 'Edit YAML frontmatter';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const targetPos = Math.min(this.editPos, view.state.doc.length);
      view.dispatch({
        selection: { anchor: targetPos },
        scrollIntoView: true,
      });
      view.focus();
    });

    head.appendChild(titleWrap);
    head.appendChild(editBtn);
    card.appendChild(head);

    const body = document.createElement('div');
    body.className = 'cm-frontmatter-card__body';
    if (frontmatterCollapsedSession && !parseErr) {
      body.style.display = 'none';
    }

    if (parseErr) {
      const errEl = document.createElement('div');
      errEl.className = 'cm-frontmatter-card__err';
      errEl.textContent = parseErr;
      body.appendChild(errEl);
    } else if (entries && entries.length > 0) {
      const grid = document.createElement('div');
      grid.className = 'cm-frontmatter-card__grid';
      for (const [k, v] of entries) {
        const keyEl = document.createElement('span');
        keyEl.className = 'cm-frontmatter-card__key';
        keyEl.textContent = k;
        grid.appendChild(keyEl);
        grid.appendChild(renderFmValueDom(v));
      }
      body.appendChild(grid);
    } else {
      const emptyEl = document.createElement('span');
      emptyEl.className = 'md-frontmatter-empty';
      emptyEl.textContent = 'Empty frontmatter';
      body.appendChild(emptyEl);
    }

    head.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      frontmatterCollapsedSession = !frontmatterCollapsedSession;
      chevron.textContent = frontmatterCollapsedSession ? '▸' : '▾';
      body.style.display = frontmatterCollapsedSession ? 'none' : '';
      scheduleMeasure();
    });

    card.appendChild(body);
    observeWidgetHeight(this.heightKey, card);
    return card;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export const externalSearchQueryField = StateField.define<string>({
  create: () => '',
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setExternalSearchQueryEffect)) return e.value.trim();
    }
    if (tr.docChanged || searchPanelOpen(tr.state)) return '';
    return value;
  },
});

const externalMatchMark = Decoration.mark({ class: 'cm-searchMatch' });
const externalSelectedMatchMark = Decoration.mark({ class: 'cm-searchMatch cm-searchMatch-selected' });

export function externalSearchHighlightExtension() {
  const highlighter = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }
      update(update: ViewUpdate) {
        const prev = update.startState.field(externalSearchQueryField, false) ?? '';
        const next = update.state.field(externalSearchQueryField, false) ?? '';
        const prevOpts = update.startState.field(externalSearchOptionsField, false);
        const nextOpts = update.state.field(externalSearchOptionsField, false);
        const optsChanged =
          prevOpts?.regex !== nextOpts?.regex ||
          prevOpts?.caseSensitive !== nextOpts?.caseSensitive;
        const prevPanel = searchPanelOpen(update.startState);
        const nextPanel = searchPanelOpen(update.state);
        if (
          prev !== next ||
          optsChanged ||
          prevPanel !== nextPanel ||
          (next && (update.docChanged || update.selectionSet || update.viewportChanged))
        ) {
          this.decorations = this.build(update.view);
        }
      }
      build(view: EditorView): DecorationSet {
        if (searchPanelOpen(view.state)) return Decoration.none;
        const ext = view.state.field(externalSearchQueryField, false) ?? '';
        if (!ext) return Decoration.none;
        const opts = view.state.field(externalSearchOptionsField, false) ?? {
          regex: false,
          caseSensitive: false,
        };
        if (opts.regex) {
          try {
            new RegExp(ext);
          } catch {
            return Decoration.none;
          }
        }
        const sq = new SearchQuery({
          search: ext,
          regexp: opts.regex,
          caseSensitive: opts.caseSensitive,
        });
        if (!sq.valid) return Decoration.none;
        const builder = new RangeSetBuilder<Decoration>();
        const ranges = view.visibleRanges;
        for (let i = 0; i < ranges.length; i++) {
          let { from, to } = ranges[i];
          while (i < ranges.length - 1 && to > ranges[i + 1].from - 500) {
            to = ranges[++i].to;
          }
          const cur = sq.getCursor(view.state, from, to);
          for (let step = cur.next(); !step.done; step = cur.next()) {
            const m = step.value;
            if (m.from >= m.to) continue;
            const selected = view.state.selection.ranges.some(
              (r) => r.from === m.from && r.to === m.to,
            );
            builder.add(m.from, m.to, selected ? externalSelectedMatchMark : externalMatchMark);
          }
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations },
  );

  const clearOnEscape = keymap.of([
    {
      key: 'Escape',
      run(view) {
        const ext = view.state.field(externalSearchQueryField, false) ?? '';
        if (!ext || searchPanelOpen(view.state)) return false;
        view.dispatch({ effects: setExternalSearchQueryEffect.of('') });
        return true;
      },
    },
  ]);

  return [externalSearchQueryField, externalSearchOptionsField, Prec.low(highlighter), clearOnEscape];
}

function activeEditorSearchSpec(
  state: EditorState,
): { search: string; caseSensitive: boolean; regexp: boolean } | null {
  if (searchPanelOpen(state)) {
    const q = getSearchQuery(state);
    if (q.valid && q.search.trim()) {
      return { search: q.search, caseSensitive: q.caseSensitive, regexp: q.regexp };
    }
    return null;
  }
  const ext = state.field(externalSearchQueryField, false);
  if (ext && ext.trim()) {
    const opts = state.field(externalSearchOptionsField, false);
    return {
      search: ext.trim(),
      caseSensitive: opts?.caseSensitive === true,
      regexp: opts?.regex === true,
    };
  }
  return null;
}

// Block decorations (Decoration.replace with `block: true`) MUST come from a
// StateField — CM6 throws "Block decorations may not be specified via plugins"
// if a ViewPlugin emits them. So this whole module is a state field, not a
// view plugin. `relayoutEffect` lets the async Mermaid render (and any other
// out-of-band trigger) ask the field to recompute.
const relayoutEffect = StateEffect.define<null>();

/**
 * #530 — Explicit user fold/unfold toggle for ` ```mermaid ` code blocks in
 * Live Edit mode (`true` = fold code body and show `[+] ```mermaid` + diagram;
 * `false` = expand code body and show `[-] ```mermaid` + code + diagram).
 */
export const toggleMermaidFoldEffect = StateEffect.define<{
  line: number;
  collapsed: boolean;
}>();

const mermaidFoldState = StateField.define<ReadonlyMap<number, boolean>>({
  create: () => new Map(),
  update(map, tr) {
    for (const e of tr.effects) {
      if (e.is(resetBlockFoldOverridesEffect)) {
        return new Map();
      }
    }
    let next: Map<number, boolean> | null = null;
    if (tr.docChanged && map.size > 0) {
      next = new Map();
      for (const [oldLine, val] of map.entries()) {
        if (oldLine >= 1 && oldLine <= tr.startState.doc.lines) {
          const oldPos = tr.startState.doc.line(oldLine).from;
          const newPos = tr.changes.mapPos(oldPos, 1);
          const newLine = tr.state.doc.lineAt(Math.min(newPos, tr.state.doc.length));
          if (/^\s*(`{3,}|~{3,})\s*(?:mermaid|markmap|mm|plantuml|puml|excalidraw(?:\b[^\n]*)?)\s*$/i.test(newLine.text)) {
            next.set(newLine.number, val);
          }
        }
      }
    }
    for (const e of tr.effects) {
      if (e.is(toggleMermaidFoldEffect)) {
        if (!next) next = new Map(map);
        next.set(e.value.line, e.value.collapsed);
      }
    }
    return next ?? map;
  },
});

export const toggleTableFoldEffect = StateEffect.define<{
  line: number;
  collapsed: boolean;
}>();

export const resetBlockFoldOverridesEffect = StateEffect.define<null>();

const tableFoldState = StateField.define<ReadonlyMap<number, boolean>>({
  create: () => new Map(),
  update(map, tr) {
    for (const e of tr.effects) {
      if (e.is(resetBlockFoldOverridesEffect)) {
        return new Map();
      }
    }
    let next: Map<number, boolean> | null = null;
    if (tr.docChanged && map.size > 0) {
      next = new Map();
      for (const [oldLine, val] of map.entries()) {
        if (oldLine >= 1 && oldLine <= tr.startState.doc.lines) {
          const oldPos = tr.startState.doc.line(oldLine).from;
          const newPos = tr.changes.mapPos(oldPos, 1);
          const newLine = tr.state.doc.lineAt(Math.min(newPos, tr.state.doc.length));
          if (newLine.text.includes('|')) {
            next.set(newLine.number, val);
          }
        }
      }
    }
    for (const e of tr.effects) {
      if (e.is(toggleTableFoldEffect)) {
        if (!next) next = new Map(map);
        next.set(e.value.line, e.value.collapsed);
      }
    }
    return next ?? map;
  },
});
import {
  installSvgImageFallbacks,
  isLocalImagePath,
  loadLocalImageDataUrl,
  resolveImageFallbackPaths,
  resolveImageFallbackSrcs,
  resolveImagePath,
  resolveImageSrc,
  rewriteImageUrls,
} from './image-resolve';
import {
  CODE_LINE_FENCE_BODY,
  CODE_LINE_FENCE_OPEN,
  CODE_LINE_INDENTED,
  CODE_LINE_NONE,
  renderMarkdown,
  extractImageRoot,
  extractOutline,
  scanMarkdownCodeLines,
  type OutlineItem,
} from './markdown';

const markdownCodeLinesCache = new WeakMap<EditorState['doc'], Uint8Array>();

/**
 * #1023 — Cached per-line CommonMark code-block map keyed by CM6's immutable
 * `Text` document reference. Re-parses only when the document text changes;
 * selection moves, viewport scrolls, and companion extensions (`cm-live-render`,
 * `cm-live-preview`) hit the WeakMap in O(1).
 */
export function getMarkdownCodeLines(doc: EditorState['doc']): Uint8Array {
  const hit = markdownCodeLinesCache.get(doc);
  if (hit) return hit;
  const lines = scanMarkdownCodeLines(doc.toString());
  markdownCodeLinesCache.set(doc, lines);
  return lines;
}
import {
  expandNoteEmbedsInMarkdown,
  isNoteEmbedTarget,
  loadNoteEmbed,
  normalizeEmbedPathKey,
  parseNoteEmbed,
  type EmbedIndexEntry,
  type ResolvedNoteEmbed,
} from './note-embed';
import { parseTable, type TableModel } from './markdown-table';
import {
  HEADER_ROW,
  applyCellEdit,
  applyCellEditAndAppendRow,
  cellText,
  extractListTablePrefix,
  normalizeCellInput,
  stepCell,
  stepCellVertical,
} from './table-cell-edit';
import { undo as cmUndo, redo as cmRedo } from '@codemirror/commands';
import { findHtmlBlockEnd } from './html-live-render';
import { sanitizeRenderedHtml } from './sanitize-html';
import { openRenderedLink } from './link-open';
import {
  extractImageReferenceDefinitions,
  findMarkdownImagesInLine,
  parseImageAltSize,
} from './md-image-url';
import { plantumlSvgUrl } from './plantuml';
import { renderMarkmapSvg } from './markmap-render';
import { extractExcalidrawFenceId, renderExcalidrawSvg } from './excalidraw';
import {
  bindMermaidInteractions,
  getMermaidRenderStyle,
  peekMermaidSvg,
  renderMermaidCached,
  type MermaidRenderStyle,
} from './mermaid-lazy';
import { getKatex, onRenderDepsChange, renderDepsVersion } from './render-deps';
import {
  parseTldrawFence,
  TLDRAW_DEFAULT_HEIGHT,
  type BoardThemeTokens,
} from './tldraw-board';
import { applyFormat, applyHighlightColor, applyTextColor, type FormatKind } from './md-format';
import {
  isEmptyClipboardEvent,
  getPlainTextFromClipboardData,
  readClipboardTextFallback,
} from './cm-image-paste';

// v4.3.0 issue #57a — live-render math + Mermaid blocks in the editor.
// Mermaid is async; we render lazily into a counter-keyed cache so the
// widget toDOM() can pull a ready SVG without re-rendering. The cache is
// keyed on theme + source text → SVG so the same diagram across multiple panes
// renders once per theme.
//
// #354: this used to render with theme 'default' always, so in a dark theme
// the diagram's dark lines and labels sat on the dark editor background and
// all but vanished. The theme now comes from the editor (same mapping as
// preview), and it's part of the key, so switching theme renders fresh SVG
// instead of reusing the light one.
type MermaidTheme = 'dark' | 'default';
// #522 — the SVG cache and the serial render queue now live in mermaid-lazy,
// shared with the preview pane. This module used to own a private cache AND
// kick off a render for every mermaid fence while building decorations over
// the whole document: opening a note with 50 diagrams started 50 concurrent
// CPU-bound renders and, worse, each completion dispatched a full relayout
// (i.e. 50 more full-document decoration builds). Renders now start only
// from `MermaidWidget.toDOM()`, which CodeMirror calls for visible blocks,
// so off-screen diagrams cost nothing until they scroll into view.

// Pipe table heuristic: a header line, a separator (`---` / `:---:`), then
// at least one body row. We don't try to parse the GFM grammar ourselves —
// markdown-it does that — we only need a cheap detector to decide which
// line ranges to swap with widgets.
// #480 — tables inside blockquotes (`> | a | b |`) carry leading `>` markers;
// strip the quote prefix when checking pipe rows, while requiring every row
// of the table to share the same blockquote nesting depth.
function quoteDepth(line: string): number {
  const m = line.match(/^\s*((?:>\s*)+)/);
  if (!m) return 0;
  return (m[1].match(/>/g) || []).length;
}
function stripQuotePrefix(line: string): string {
  return line.replace(/^\s*(?:>\s*)+/, '');
}
function hasUnescapedPipe(text: string): boolean {
  const n = text.length;
  let p = 0;
  while (p < n) {
    if (text[p] === '`') {
      let ticks = 1;
      while (p + ticks < n && text[p + ticks] === '`') ticks++;
      let q = p + ticks;
      let closed = -1;
      while (q < n) {
        if (text[q] === '`') {
          let ticks2 = 1;
          while (q + ticks2 < n && text[q + ticks2] === '`') ticks2++;
          if (ticks2 === ticks) {
            closed = q + ticks2;
            break;
          }
          q += ticks2;
        } else {
          q++;
        }
      }
      p = closed >= 0 ? closed : p + ticks;
      continue;
    }
    if (text[p] === '\\' && p + 1 < n) {
      p += 2;
      continue;
    }
    if (text[p] === '|') return true;
    p++;
  }
  return false;
}
const LIST_MARKER_PREFIX_RE = /^(\s*(?:[-+*]\s+|\d+[.)]\s+))/;

function stripListPrefixIfTable(line: string): string {
  const afterQuote = stripQuotePrefix(line);
  const m = LIST_MARKER_PREFIX_RE.exec(afterQuote);
  if (!m) return afterQuote;
  const rest = afterQuote.slice(m[0].length);
  if (rest.trimStart().startsWith('|') && hasUnescapedPipe(rest)) {
    return rest;
  }
  return afterQuote;
}

function isPipeRow(line: string, expectedQuoteDepth?: number): boolean {
  if (expectedQuoteDepth !== undefined && quoteDepth(line) !== expectedQuoteDepth) return false;
  const trimmed = stripListPrefixIfTable(line).trim();
  if (!trimmed || trimmed === '|') return false;
  if (/^(?:[-+*]\s|\d+[.)]\s|#{1,6}\s|```|~~~)/.test(trimmed)) return false;
  return hasUnescapedPipe(trimmed);
}
function isSeparatorRow(line: string, expectedQuoteDepth?: number): boolean {
  if (expectedQuoteDepth !== undefined && quoteDepth(line) !== expectedQuoteDepth) return false;
  const trimmed = stripQuotePrefix(line).trim();
  if (!trimmed.includes('|')) return false;
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = inner.split('|');
  if (cells.length === 0) return false;
  let hasRealCell = false;
  for (const c of cells) {
    if (c.trim() === '') continue;
    if (!/^\s*:?-+:?\s*$/.test(c)) return false;
    hasRealCell = true;
  }
  return hasRealCell;
}

// Images report their real height only after they load, and CM6 does not
// re-measure widget heights on its own — until something else triggers a
// measure, the height map (gutter numbers, scroll anchoring, click→pos
// mapping) is off by the full image height. Nudge a lightweight measure pass
// (`solomd:cm-measure` -> `view.requestMeasure()`, NEVER a full decoration
// rebuild) and remember both natural sizes and measured block widget heights
// so off-screen widgets never collapse to ~20px and snap the viewport back up.
const imageNaturalSizes = new Map<string, { w: number; h: number }>();
const widgetHeightMemory = new Map<string, number>();
const MAX_WIDGET_HEIGHT_ENTRIES = 1000;
const widgetResizeObservers = new WeakMap<HTMLElement, ResizeObserver>();
let relayoutTimer: ReturnType<typeof setTimeout> | null = null;
let measureTimer: ReturnType<typeof setTimeout> | null = null;

function fastWidgetHash(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${str.length}:${(h >>> 0).toString(36)}`;
}

export function getRememberedWidgetHeight(key: string): number {
  return widgetHeightMemory.get(key) ?? -1;
}

export function rememberWidgetHeight(key: string, height: number): boolean {
  if (!Number.isFinite(height) || height <= 0) return false;
  const rounded = Math.round(height);
  const prev = widgetHeightMemory.get(key);
  if (prev === rounded) return false;
  if (widgetHeightMemory.size >= MAX_WIDGET_HEIGHT_ENTRIES && !widgetHeightMemory.has(key)) {
    const oldest = widgetHeightMemory.keys().next().value;
    if (oldest !== undefined) widgetHeightMemory.delete(oldest);
  }
  widgetHeightMemory.set(key, rounded);
  return true;
}

function observeWidgetHeight(key: string, el: HTMLElement): void {
  const record = (nudgeMeasure: boolean) => {
    if (!el.isConnected) return;
    const h = el.getBoundingClientRect().height || el.offsetHeight;
    if (!Number.isFinite(h) || h <= 0) return;
    const prev = widgetHeightMemory.get(key);
    const rounded = Math.round(h);
    rememberWidgetHeight(key, rounded);
    if (nudgeMeasure && prev !== undefined && Math.abs(rounded - prev) >= 2) {
      scheduleMeasure();
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => record(false));
  }
  if (typeof ResizeObserver !== 'undefined') {
    let first = true;
    const ro = new ResizeObserver(() => {
      const nudge = !first;
      first = false;
      record(nudge);
    });
    ro.observe(el);
    widgetResizeObservers.set(el, ro);
  }
}

function unobserveWidgetHeight(el: HTMLElement): void {
  const ro = widgetResizeObservers.get(el);
  if (ro) {
    ro.disconnect();
    widgetResizeObservers.delete(el);
  }
}

// KaTeX / highlight.js finished loading: rebuild, so widgets rendered without
// them (see the `deps` field on each) remount with the real output.
onRenderDepsChange(() => {
  try {
    window.dispatchEvent(new CustomEvent('solomd:cm-relayout'));
  } catch {}
});

// #522 — coalesce relayout requests. Every finished mermaid render used to
// dispatch its own event, so N diagrams triggered N full-document decoration
// rebuilds; one timer collapses a burst into a single rebuild.
function scheduleRelayout(): void {
  if (relayoutTimer) return;
  relayoutTimer = setTimeout(() => {
    relayoutTimer = null;
    try {
      window.dispatchEvent(new CustomEvent('solomd:cm-relayout'));
    } catch {}
  }, 50);
}

// Lightweight height-only re-measure: asks CodeMirror to re-read DOM heights
// via `view.requestMeasure()` without rebuilding decorations or remounting
// widgets (preventing scroll-jump + flicker feedback loops on long notes).
function scheduleMeasure(): void {
  if (measureTimer) return;
  measureTimer = setTimeout(() => {
    measureTimer = null;
    try {
      window.dispatchEvent(new CustomEvent('solomd:cm-measure'));
    } catch {}
  }, 32);
}

function trackImageHeights(root: HTMLElement): void {
  for (const img of Array.from(root.querySelectorAll('img'))) {
    const cached = imageNaturalSizes.get(img.src);
    let appliedCachedSize = false;
    if (
      cached &&
      !img.hasAttribute('width') &&
      !img.hasAttribute('height') &&
      !img.style.width &&
      !img.style.height
    ) {
      img.width = cached.w;
      img.height = cached.h;
      appliedCachedSize = true;
    }
    const done = (fromCacheHit = false) => {
      const prev = imageNaturalSizes.get(img.src);
      if (img.naturalWidth && img.naturalHeight) {
        imageNaturalSizes.set(img.src, { w: img.naturalWidth, h: img.naturalHeight });
      }
      // If we already reserved the exact aspect ratio synchronously during
      // `toDOM()` and the cached image matches it, CM6's initial measure
      // already has the real box height — skip redundant measure passes.
      if (
        fromCacheHit &&
        appliedCachedSize &&
        prev &&
        prev.w === img.naturalWidth &&
        prev.h === img.naturalHeight
      ) {
        return;
      }
      scheduleMeasure();
    };
    if (img.complete) {
      // Cache hit: `complete` is already true here, but if natural dimensions
      // were not pre-applied, schedule a single lightweight measure pass.
      done(true);
      continue;
    }
    img.addEventListener('load', () => done(false), { once: true });
    img.addEventListener('error', () => done(false), { once: true });
  }
}

class ImageWidget extends WidgetType {
  private readonly src: string;
  private readonly alt: string;
  private readonly localPath: string | null;
  private readonly lineNumber: number;
  private readonly inline: boolean;
  private readonly cleanAlt: string;
  private readonly width: string | null;
  private readonly height: string | null;
  private readonly fallbackSrcs: string[];
  private readonly fallbackLocalPaths: string[];

  // Plain field assignments, not TS parameter properties: node --test strips
  // types only and rejects parameter-property syntax, and the regression
  // tests below build real decorations through liveBlocksExtension().
  constructor(
    src: string,
    alt: string,
    localPath: string | null = null,
    lineNumber: number = 0,
    inline: boolean = false,
    explicitWidth: string | null = null,
    explicitHeight: string | null = null,
    fallbackSrcs: string[] = [],
    fallbackLocalPaths: string[] = [],
  ) {
    super();
    this.src = src;
    this.alt = alt;
    this.localPath = localPath;
    this.lineNumber = lineNumber;
    this.inline = inline;
    const parsed = parseImageAltSize(alt);
    this.cleanAlt = parsed.alt;
    this.width = explicitWidth || parsed.width;
    this.height = explicitHeight || parsed.height;
    this.fallbackSrcs = fallbackSrcs;
    this.fallbackLocalPaths = fallbackLocalPaths;
  }

  private get heightKey(): string {
    return `img:${this.src}:${this.width ?? ''}:${this.height ?? ''}`;
  }

  get estimatedHeight(): number {
    if (this.inline) return -1;
    const remembered = getRememberedWidgetHeight(this.heightKey);
    if (remembered > 0) return remembered;
    if (this.height) {
      const m = /^(\d+(?:\.\d+)?)(?:px)?$/i.exec(this.height.trim());
      if (m) {
        const px = Math.round(Number(m[1]));
        if (px > 0) return px;
      }
    }
    const cached = imageNaturalSizes.get(this.src);
    if (cached && cached.w > 0 && cached.h > 0) {
      return Math.max(24, Math.round(cached.h * Math.min(1, 760 / cached.w)));
    }
    // #915 — Avoid returning -1 for uncached block images; a stable estimate
    // reduces huge scroll jumps when lazy images enter the viewport.
    return 220;
  }

  eq(other: ImageWidget): boolean {
    return (
      other.src === this.src &&
      other.alt === this.alt &&
      other.localPath === this.localPath &&
      other.lineNumber === this.lineNumber &&
      other.inline === this.inline &&
      other.width === this.width &&
      other.height === this.height &&
      other.fallbackSrcs.length === this.fallbackSrcs.length &&
      other.fallbackSrcs.every((u, idx) => u === this.fallbackSrcs[idx]) &&
      other.fallbackLocalPaths.length === this.fallbackLocalPaths.length &&
      other.fallbackLocalPaths.every((p, idx) => p === this.fallbackLocalPaths[idx])
    );
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement(this.inline ? 'span' : 'div');
    wrap.className = this.inline
      ? 'cm-live-block cm-live-block--image cm-live-block--image-inline'
      : 'cm-live-block cm-live-block--image';
    const img = document.createElement('img');
    img.setAttribute('referrerpolicy', 'no-referrer');
    img.referrerPolicy = 'no-referrer';
    img.alt = this.cleanAlt;
    img.loading = 'lazy';
    img.draggable = false;
    if (this.width) img.style.width = this.width;
    if (this.height) img.style.height = this.height;
    if (this.lineNumber > 0) img.dataset.solomdLine = String(this.lineNumber);
    if (this.localPath) img.dataset.solomdLocalSrc = this.localPath;
    if (this.fallbackLocalPaths.length > 0) {
      img.dataset.solomdFallbackPaths = JSON.stringify(this.fallbackLocalPaths);
    }
    let fallbackIdx = 0;
    let ipcAttempted = false;
    const showBrokenCaption = () => {
      wrap.classList.add('cm-live-block--broken');
      wrap.textContent = `🖼 ${this.cleanAlt || this.src}`;
    };
    const handleImageError = () => {
      // #768 — Try Obsidian vault-root-relative / note-dir fallback URLs first.
      while (fallbackIdx < this.fallbackSrcs.length) {
        const nextUrl = this.fallbackSrcs[fallbackIdx++];
        if (nextUrl && img.src !== nextUrl) {
          img.src = nextUrl;
          return;
        }
      }
      // #814 — If `asset://` / `http://asset.localhost` failed (e.g. Windows proxy/VPN
      // intercepting asset.localhost, UNC path, or SVG/SAF), read via Tauri IPC once.
      const localCandidates = [this.localPath, ...this.fallbackLocalPaths].filter(
        (p): p is string => Boolean(p),
      );
      if (!ipcAttempted && localCandidates.length > 0 && !img.src.startsWith('data:image/')) {
        ipcAttempted = true;
        void loadLocalImageDataUrl(localCandidates).then((dataUrl) => {
          if (dataUrl) {
            img.src = dataUrl;
          } else {
            showBrokenCaption();
          }
        });
        return;
      }
      showBrokenCaption();
    };
    // #814 — Bind `onerror` BEFORE assigning `img.src` so synchronous/cached load
    // failures in WebView2 never miss the fallback chain.
    img.onerror = handleImageError;
    img.src = this.src;
    wrap.appendChild(img);
    // For SAF paths, immediately hydrate from cache/IPC instead of waiting for asset:// error.
    if (this.localPath?.startsWith('saf:')) {
      installSvgImageFallbacks(wrap);
    } else if (img.complete && img.naturalWidth === 0) {
      handleImageError();
    }
    trackImageHeights(wrap);
    if (!this.inline) {
      observeWidgetHeight(this.heightKey, wrap);
    }
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(event: Event): boolean {
    if (event.type === 'contextmenu') return true;
    if (event instanceof MouseEvent && event.button === 2) return true;
    return false;
  }
}

/**
 * #504 — Compute the character offset within a Markdown pipe-table row line
 * (`| col0 | col1 |`) for the `colIdx`-th cell (0-based), ignoring escaped
 * `\|` and pipes inside inline code spans. `clickRatio` (0..1) maps the
 * horizontal click position across the trimmed cell text.
 */
export function findTableCellOffsetInLine(
  lineText: string,
  colIdx: number,
  clickRatio = 1,
): number {
  const n = lineText.length;
  const pipes: number[] = [];
  let p = 0;
  while (p < n) {
    if (lineText[p] === '`') {
      let ticks = 1;
      while (p + ticks < n && lineText[p + ticks] === '`') ticks++;
      let q = p + ticks;
      let closed = -1;
      while (q < n) {
        if (lineText[q] === '`') {
          let ticks2 = 1;
          while (q + ticks2 < n && lineText[q + ticks2] === '`') ticks2++;
          if (ticks2 === ticks) {
            closed = q + ticks2;
            break;
          }
          q += ticks2;
        } else {
          q++;
        }
      }
      p = closed >= 0 ? closed : p + ticks;
      continue;
    }
    if (lineText[p] === '\\' && p + 1 < n) {
      p += 2;
      continue;
    }
    if (lineText[p] === '|') {
      pipes.push(p);
    }
    p++;
  }
  if (pipes.length === 0) return n;
  const prefixLen = (lineText.match(/^\s*(?:>\s*)*/)?.[0] ?? '').length;
  const trimmedEnd = lineText.trimEnd().length;
  const bounds: number[] = [];
  if (pipes[0] !== prefixLen) {
    bounds.push(prefixLen - 1);
  }
  bounds.push(...pipes);
  if (pipes[pipes.length - 1] !== trimmedEnd - 1) {
    bounds.push(n);
  }
  const maxCellIdx = Math.max(0, bounds.length - 2);
  const cellIdx = Math.max(0, Math.min(colIdx, maxCellIdx));
  const cellStart = bounds[cellIdx] + 1;
  const cellEnd = bounds[cellIdx + 1] ?? n;
  const rawCell = lineText.slice(cellStart, cellEnd);
  const firstNonSpace = rawCell.search(/\S/);
  if (firstNonSpace < 0) {
    return Math.min(cellStart + 1, cellEnd);
  }
  const lastNonSpace = rawCell.trimEnd().length;
  const contentStart = cellStart + firstNonSpace;
  const contentEnd = cellStart + lastNonSpace;
  const ratio = Math.max(0, Math.min(1, Number.isFinite(clickRatio) ? clickRatio : 1));
  return contentStart + Math.round((contentEnd - contentStart) * ratio);
}

function dedentTableSource(source: string): string {
  const lines = source.split('\n');
  // #911 — If line 0 starts with a list item marker (`- | a | b |`), strip the
  // marker so the table parser sees the true columns without corrupting col 0.
  if (lines.length > 0 && LIST_MARKER_PREFIX_RE.test(lines[0])) {
    const m = LIST_MARKER_PREFIX_RE.exec(lines[0]);
    if (m && lines[0].slice(m[0].length).trimStart().startsWith('|')) {
      lines[0] = ' '.repeat(m[0].length) + lines[0].slice(m[0].length);
    }
  }
  let minIndent = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = line.match(/^[ \t]*/);
    const indent = m ? m[0].length : 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return lines.join('\n');
  return lines.map((line) => (line.length >= minIndent ? line.slice(minIndent) : line)).join('\n');
}

function tableIndentCols(source: string): number {
  let minCols = Infinity;
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    const lead = /^[ \t]*/.exec(line)?.[0] ?? '';
    let cols = 0;
    for (const ch of lead) cols += ch === '\t' ? 4 - (cols % 4) : 1;
    if (cols < minCols) minCols = cols;
  }
  return Number.isFinite(minCols) && minCols > 0 ? minCols : 0;
}

/**
 * The cell a rebuilt table widget should re-open after a write-back.
 *
 * Committing a cell replaces the whole widget, so the DOM holding the caret is
 * destroyed and cannot be focused again. The replacement reads this at build
 * time and puts the caret back — which is why it is module state and not a
 * field on the widget being thrown away.
 */
let pendingCellFocus: { from: number; row: number; col: number; at: number } | null = null;

export interface ActiveTableCellSession {
  from: number;
  to: number;
  row: number;
  col: number;
  cellEl: HTMLTableCellElement;
  tableEl: HTMLTableElement;
  wrapEl: HTMLElement;
  /** Returns the up-to-date TableModel including any un-flushed edits in the active cell. */
  getCurrentModel: () => TableModel | null;
  /** Cancels pending blur commit (e.g. when a TableToolbar button is about to replace the whole table). */
  cancelCommit: () => void;
}

let activeTableCellSession: ActiveTableCellSession | null = null;

export function getActiveTableCellSession(
  root?: HTMLElement | null,
): ActiveTableCellSession | null {
  if (!activeTableCellSession || !activeTableCellSession.cellEl.isConnected) {
    activeTableCellSession = null;
    return null;
  }
  if (root && !root.contains(activeTableCellSession.cellEl)) {
    return null;
  }
  return activeTableCellSession;
}

export function requestTableCellFocus(from: number, row: number, col: number): void {
  pendingCellFocus = { from, row, col, at: Date.now() };
}

export interface DomTableEditorAdapter {
  source: string;
  from: number;
  to: number;
  filePath?: string;
  isReadOnly: () => boolean;
  commitMarkdown: (markdown: string, nextFocus: { row: number; col: number } | null) => void;
  exitTable: (direction: 'before' | 'after' | 'stay') => void;
  onUndo?: () => boolean;
  onRedo?: () => boolean;
}

export type DomTableBeginState = 'editing' | 'started' | false;

export interface DomTableEditorHandle {
  begin: (ev: MouseEvent, cell: HTMLTableCellElement) => DomTableBeginState;
  focusCell: (row: number, col: number, caret?: 'start' | 'end') => boolean;
  destroy: () => void;
}

function isCaretAtCellBoundary(cell: HTMLElement, boundary: 'start' | 'end'): boolean {
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (!cell.contains(range.startContainer)) return false;
  const testRange = document.createRange();
  testRange.selectNodeContents(cell);
  if (boundary === 'start') {
    testRange.setEnd(range.startContainer, range.startOffset);
  } else {
    testRange.setStart(range.endContainer, range.endOffset);
  }
  return (testRange.toString() ?? '').length === 0;
}

function unwrapEventElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function getCellTextSelectionOffsets(cell: HTMLElement): { text: string; from: number; to: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!cell.contains(range.commonAncestorContainer)) return null;
  const text = cell.textContent ?? '';
  const preRange = document.createRange();
  preRange.selectNodeContents(cell);
  preRange.setEnd(range.startContainer, range.startOffset);
  const from = preRange.toString().length;
  const to = from + range.toString().length;
  return { text, from, to };
}

/**
 * #982 — Normalize browser-reserialized HTML (`&nbsp;` vs `\u00A0`, `&#39;` vs `'`)
 * so `cell.innerHTML` comparison skips unnecessary DOM rebuilds on ordinary typing
 * inside formatted spans, trailing spaces, or links containing apostrophes.
 */
export function normalizeTableCellHtmlForCompare(html: string): string {
  return html.replace(/&nbsp;/g, '\u00A0').replace(/&#39;/g, "'");
}

function restoreCellTextSelection(cell: HTMLElement, selFrom: number, selTo: number): void {
  const sel = window.getSelection();
  if (!sel) return;
  const fullLen = (cell.textContent ?? '').length;
  const from = Math.max(0, Math.min(selFrom, fullLen));
  const to = Math.max(from, Math.min(selTo, fullLen));

  const nextRange = document.createRange();
  if (typeof document.createTreeWalker === 'function' && typeof NodeFilter !== 'undefined') {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    let cur = walker.nextNode() as Text | null;
    while (cur) {
      textNodes.push(cur);
      cur = walker.nextNode() as Text | null;
    }
    let offset = 0;
    let startNode: Node | null = null;
    let startOff = 0;
    let endNode: Node | null = null;
    let endOff = 0;
    const isInsideMarker = (t: Text): boolean =>
      Boolean(t.parentElement?.closest?.('.plain-md-marker'));

    for (let i = 0; i < textNodes.length; i++) {
      const node = textNodes[i];
      const len = node.data.length;
      if (!startNode && from <= offset + len) {
        if (
          from === to &&
          from === offset + len &&
          isInsideMarker(node) &&
          i + 1 < textNodes.length &&
          !isInsideMarker(textNodes[i + 1])
        ) {
          startNode = textNodes[i + 1];
          startOff = 0;
          endNode = textNodes[i + 1];
          endOff = 0;
          break;
        }
        startNode = node;
        startOff = from - offset;
      }
      if (!endNode && to <= offset + len) {
        endNode = node;
        endOff = to - offset;
      }
      offset += len;
    }
    if (!startNode) {
      const lastText = textNodes[textNodes.length - 1] ?? null;
      if (lastText) {
        startNode = lastText;
        startOff = lastText.data.length;
      } else {
        startNode = cell;
        startOff = 0;
      }
    }
    if (!endNode) {
      endNode = startNode;
      endOff = startOff;
    }
    nextRange.setStart(startNode, startOff);
    nextRange.setEnd(endNode, endOff);
  } else {
    let textNode = cell.firstChild;
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) {
      textNode = document.createTextNode(cell.textContent ?? '');
      cell.textContent = '';
      cell.appendChild(textNode);
    }
    nextRange.setStart(textNode, from);
    nextRange.setEnd(textNode, to);
  }
  sel.removeAllRanges();
  sel.addRange(nextRange);
}

function setCellTextAndSelection(cell: HTMLElement, nextText: string, selFrom: number, selTo: number): void {
  const keepStyled = cell.closest?.('[data-table-markers-applied="1"]') != null;
  const styled = keepStyled ? formatTableCellWithMarkers(nextText) : null;
  if (styled != null) {
    cell.innerHTML = styled;
  } else {
    cell.textContent = nextText;
  }
  restoreCellTextSelection(cell, selFrom, selTo);
}

const INLINE_TABLE_FORMATS: ReadonlySet<FormatKind> = new Set([
  'bold',
  'italic',
  'strike',
  'code',
  'highlight',
  'textColor',
  'underline',
  'link',
]);

/**
 * #912 — Apply inline Markdown formatting (`bold`, `italic`, `strike`, `code`,
 * `highlight`, `underline`, `link`) directly to the active DOM table cell so
 * native menu accelerators (`CmdOrCtrl+B`), custom keybindings, and toolbar
 * format buttons never jump to CodeMirror's stale selection outside the table.
 * Block-level formats (`h1`..`h6`, `codeblock`, `quote`, lists) are swallowed
 * cleanly as no-ops while inside a single-line table cell.
 */
export function applyFormatToActiveTableCell(
  kind: FormatKind,
  color?: string,
  root?: HTMLElement | null,
): boolean {
  const session = getActiveTableCellSession(root);
  if (!session) return false;
  if (!INLINE_TABLE_FORMATS.has(kind)) return true;
  const cell = session.cellEl;
  const offsets = getCellTextSelectionOffsets(cell) ?? {
    text: cell.textContent ?? '',
    from: (cell.textContent ?? '').length,
    to: (cell.textContent ?? '').length,
  };
  const edit =
    kind === 'highlight' && color !== undefined
      ? applyHighlightColor(offsets.text, offsets.from, offsets.to, color)
      : kind === 'textColor' && color !== undefined
        ? applyTextColor(offsets.text, offsets.from, offsets.to, color)
        : applyFormat(offsets.text, offsets.from, offsets.to, kind);
  const nextText = offsets.text.slice(0, edit.from) + edit.insert + offsets.text.slice(edit.to);
  setCellTextAndSelection(cell, nextText, edit.selFrom, edit.selTo);
  cell.focus();
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('solomd:table-cell-session'));
  }
  return true;
}

/**
 * #913 — Execute context-menu / command clipboard actions directly inside the
 * active DOM table cell instead of mutating CodeMirror's stale selection.
 */
export async function execClipboardActionInActiveTableCell(
  action: 'selectAll' | 'copy' | 'cut' | 'paste',
  readClipboard: () => Promise<string>,
  writeClipboard: (text: string) => Promise<void>,
  root?: HTMLElement | null,
): Promise<boolean> {
  const session = getActiveTableCellSession(root);
  if (!session) return false;
  const cell = session.cellEl;
  if (action === 'selectAll') {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(cell);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    cell.focus();
    return true;
  }
  const readOffsets = () =>
    getCellTextSelectionOffsets(cell) ?? {
      text: cell.textContent ?? '',
      from: (cell.textContent ?? '').length,
      to: (cell.textContent ?? '').length,
    };
  if (action === 'copy' || action === 'cut') {
    const offsets = readOffsets();
    if (offsets.to <= offsets.from) return true;
    const selected = offsets.text.slice(offsets.from, offsets.to);
    await writeClipboard(selected);
    if (getActiveTableCellSession(root)?.cellEl !== cell) return true;
    if (action === 'cut') {
      const live = readOffsets();
      if (live.to > live.from) {
        const nextText = live.text.slice(0, live.from) + live.text.slice(live.to);
        setCellTextAndSelection(cell, nextText, live.from, live.from);
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new CustomEvent('solomd:table-cell-session'));
        }
      }
    }
    cell.focus();
    return true;
  }
  if (action === 'paste') {
    const raw = await readClipboard();
    if (getActiveTableCellSession(root)?.cellEl !== cell) return true;
    if (raw) {
      const clean = normalizeCellInput(raw);
      const live = readOffsets();
      const nextText = live.text.slice(0, live.from) + clean + live.text.slice(live.to);
      const pos = live.from + clean.length;
      setCellTextAndSelection(cell, nextText, pos, pos);
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('solomd:table-cell-session'));
      }
    }
    cell.focus();
    return true;
  }
  return false;
}

function wrapCellSelectionWithMarkdown(cell: HTMLElement, kind: FormatKind): void {
  const offsets = getCellTextSelectionOffsets(cell);
  if (!offsets) return;
  const edit = applyFormat(offsets.text, offsets.from, offsets.to, kind);
  const nextText = offsets.text.slice(0, edit.from) + edit.insert + offsets.text.slice(edit.to);
  setCellTextAndSelection(cell, nextText, edit.selFrom, edit.selTo);
}

/**
 * #500 — Shared in-place DOM table cell editor used by both CodeMirror's
 * `TableWidget` and the Windows Plain Live Block Editor.
 */
export function bindDomTableCellEditor(
  wrap: HTMLElement,
  adapter: DomTableEditorAdapter,
): DomTableEditorHandle | null {
  const table = wrap.querySelector('table');
  if (!table || adapter.from < 0 || adapter.to < 0) return null;

  wrap.dataset.tableFrom = String(adapter.from);
  wrap.dataset.tableTo = String(adapter.to);

  const head = table.tHead;
  let bodyRow = 0;
  for (const row of Array.from(table.rows)) {
    const r = head && row.parentElement === head ? HEADER_ROW : bodyRow++;
    for (const cell of Array.from(row.cells)) {
      cell.dataset.row = String(r);
      cell.dataset.col = String(cell.cellIndex);
    }
  }

  let active: { cell: HTMLTableCellElement; row: number; col: number; html: string } | null = null;
  let cellComposing = false;
  let written = false;
  let suppressCommit = false;
  const listenerCleanups: Array<() => void> = [];
  const onWrap = <K extends keyof HTMLElementEventMap>(
    type: K,
    listener: (ev: HTMLElementEventMap[K]) => void,
    capture?: boolean,
  ) => {
    wrap.addEventListener(type, listener as EventListener, capture);
    listenerCleanups.push(() => wrap.removeEventListener(type, listener as EventListener, capture));
  };

  const model = () => parseTable(extractListTablePrefix(adapter.source).cleanSource) ?? null;

  const getCurrentModel = (): TableModel | null => {
    const m = model();
    if (!m) return null;
    if (!active) return m;
    const text = normalizeCellInput(active.cell.textContent ?? '');
    if (active.row === HEADER_ROW) {
      if (active.col >= 0 && active.col < m.header.length) {
        const header = m.header.slice();
        header[active.col] = text;
        return { ...m, header };
      }
      return m;
    }
    if (active.row >= 0 && active.row < m.rows.length && active.col >= 0 && active.col < m.header.length) {
      const rows = m.rows.map((r, idx) => {
        if (idx !== active!.row) return r;
        const copy = r.slice();
        copy[active!.col] = text;
        return copy;
      });
      return { ...m, rows };
    }
    return m;
  };

  const notifySession = () => {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('solomd:table-cell-session'));
    }
  };

  const syncSession = () => {
    if (active) {
      activeTableCellSession = {
        from: adapter.from,
        to: adapter.to,
        row: active.row,
        col: active.col,
        cellEl: active.cell,
        tableEl: table,
        wrapEl: wrap,
        getCurrentModel,
        cancelCommit: () => {
          suppressCommit = true;
          leave();
        },
      };
    } else if (activeTableCellSession?.wrapEl === wrap) {
      activeTableCellSession = null;
    }
    notifySession();
  };

  const caretToEdge = (cell: HTMLElement, edge: 'start' | 'end' = 'end') => {
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(edge === 'start');
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };

  const renderCellInlineHtml = (rawText: string): string => {
    const trimmed = rawText.trim();
    if (!trimmed) return '';
    const html = renderMarkdown(trimmed).trim();
    const singlePara = html.match(/^<p>([\s\S]*)<\/p>$/);
    return singlePara ? singlePara[1] : html;
  };

  const leave = (): { row: number; col: number; text: string } | null => {
    const a = active;
    if (!a) return null;
    active = null;
    cellComposing = false;
    const text = a.cell.textContent ?? '';
    a.cell.classList.remove('cm-live-table__cell--editing');
    a.cell.removeAttribute('contenteditable');
    a.cell.removeAttribute('spellcheck');
    a.cell.removeAttribute('tabindex');
    if (!written) {
      // Discussion #627 — If this cell's snapshot was captured before KaTeX
      // finished async loading (`math-pending`), re-render it now that KaTeX
      // is ready instead of restoring stale unrendered `$...$` source.
      if (a.html.includes('math-pending') && getKatex()) {
        a.cell.innerHTML = renderCellInlineHtml(text);
      } else {
        a.cell.innerHTML = a.html;
      }
    }
    syncSession();
    return { row: a.row, col: a.col, text };
  };

  const commit = (
    focus: { row: number; col: number } | null,
    appendRow = false,
  ): boolean => {
    const done = leave();
    if (!done || written || suppressCommit) return false;
    if (appendRow) {
      const appended = applyCellEditAndAppendRow(adapter.source, done.row, done.col, done.text);
      if (!appended) return false;
      written = true;
      const targetFocus = focus ?? { row: appended.nextRow, col: appended.nextCol };
      pendingCellFocus = {
        from: adapter.from,
        row: targetFocus.row,
        col: targetFocus.col,
        at: Date.now(),
      };
      adapter.commitMarkdown(appended.markdown, targetFocus);
      return true;
    }
    const markdown = applyCellEdit(adapter.source, done.row, done.col, done.text);
    if (!markdown || markdown === adapter.source) return false;
    written = true;
    if (focus) {
      pendingCellFocus = { from: adapter.from, row: focus.row, col: focus.col, at: Date.now() };
    }
    adapter.commitMarkdown(markdown, focus);
    return true;
  };

  const start = (cell: HTMLTableCellElement): boolean => {
    if (adapter.isReadOnly()) return false;
    // Discussion #627 — Never re-enter an already-editing cell (prevents
    // capturing raw editing text as `active.html` if a duplicate event fires).
    if (cell.classList?.contains?.('cm-live-table__cell--editing')) return false;
    const m = model();
    if (!m) return false;
    const row = Number(cell.dataset.row ?? HEADER_ROW);
    const col = Number(cell.dataset.col ?? cell.cellIndex);
    if (col < 0 || col >= m.header.length) return false;
    if (row !== HEADER_ROW && (row < 0 || row >= m.rows.length)) return false;
    clearSearchMarksIn(cell);
    lastAnchor = { row, col };
    active = { cell, row, col, html: cell.innerHTML };
    const rawText = cellText(m, row, col);
    // #982 — When `alwaysShowMarkers` is enabled on this table, keep the
    // formatted inline HTML + muted markers inside the editing cell instead of
    // flattening to plain text, eliminating visual jump/format loss on entry.
    const styledHtml =
      wrap.dataset.tableMarkersApplied === '1' ? formatTableCellWithMarkers(rawText) : null;
    if (styledHtml != null) {
      if (normalizeTableCellHtmlForCompare(cell.innerHTML) !== normalizeTableCellHtmlForCompare(styledHtml)) {
        cell.innerHTML = styledHtml;
      }
    } else {
      cell.textContent = rawText;
    }
    cell.classList.add('cm-live-table__cell--editing');
    cell.setAttribute('contenteditable', 'true');
    cell.setAttribute('spellcheck', 'false');
    cell.setAttribute('tabindex', '-1');
    cell.focus({ preventScroll: true });
    syncSession();
    return true;
  };

  const scrollCellIntoView = (cell: HTMLTableCellElement): void => {
    try {
      cell.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    } catch {
      // Fallback for non-standard scrollIntoView implementations.
    }
    const scroller = wrap.closest?.('.plain-block-editor, .plain-live-host, .cm-scroller') as HTMLElement | null;
    if (!scroller || typeof cell.getBoundingClientRect !== 'function' || typeof scroller.getBoundingClientRect !== 'function') {
      return;
    }
    const cellRect = cell.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    if (!(scrollerRect.height > 0) || !(cellRect.height > 0)) return;
    const pad = 8;
    if (cellRect.top < scrollerRect.top + pad) {
      scroller.scrollTop -= scrollerRect.top + pad - cellRect.top;
    } else if (cellRect.bottom > scrollerRect.bottom - pad) {
      scroller.scrollTop += cellRect.bottom - (scrollerRect.bottom - pad);
    }
  };

  const focusCell = (row: number, col: number, caret: 'start' | 'end' = 'end'): boolean => {
    const cell = wrap.querySelector<HTMLTableCellElement>(
      `[data-row="${row}"][data-col="${col}"]`,
    );
    if (!cell || !start(cell)) return false;
    caretToEdge(cell, caret);
    scrollCellIntoView(cell);
    return true;
  };

  let cleanupFirstPressDrag: (() => void) | null = null;
  let cellRange: { r1: number; c1: number; r2: number; c2: number } | null = null;
  let lastAnchor: { row: number; col: number } | null = null;

  const clearCellRange = () => {
    if (!cellRange) return;
    cellRange = null;
    for (const el of Array.from(wrap.querySelectorAll('.cm-live-table__cell--selected'))) {
      el.classList.remove('cm-live-table__cell--selected');
    }
  };

  const applyCellRangeHighlight = () => {
    for (const el of Array.from(wrap.querySelectorAll<HTMLTableCellElement>('th[data-row], td[data-row]'))) {
      if (!cellRange) {
        el.classList.remove('cm-live-table__cell--selected');
        continue;
      }
      const r = Number(el.dataset.row ?? HEADER_ROW);
      const c = Number(el.dataset.col ?? el.cellIndex);
      const rMin = Math.min(cellRange.r1, cellRange.r2);
      const rMax = Math.max(cellRange.r1, cellRange.r2);
      const cMin = Math.min(cellRange.c1, cellRange.c2);
      const cMax = Math.max(cellRange.c1, cellRange.c2);
      const inRange = r >= rMin && r <= rMax && c >= cMin && c <= cMax;
      el.classList.toggle('cm-live-table__cell--selected', inRange);
    }
  };

  const focusWrapForRange = () => {
    if (!wrap.hasAttribute('tabindex')) wrap.setAttribute('tabindex', '-1');
    wrap.focus({ preventScroll: true });
  };

  const begin = (ev: MouseEvent, cell: HTMLTableCellElement): DomTableBeginState => {
    if (adapter.isReadOnly()) return false;
    const row = Number(cell.dataset.row ?? HEADER_ROW);
    const col = Number(cell.dataset.col ?? cell.cellIndex);

    // Shift+Click extends a rectangular multi-cell / multi-row selection from the anchor cell.
    if (ev.shiftKey && lastAnchor && (lastAnchor.row !== row || lastAnchor.col !== col)) {
      cleanupFirstPressDrag?.();
      cleanupFirstPressDrag = null;
      if (active) commit(null);
      if (written) return 'started';
      window.getSelection?.()?.removeAllRanges();
      cellRange = { r1: lastAnchor.row, c1: lastAnchor.col, r2: row, c2: col };
      applyCellRangeHighlight();
      focusWrapForRange();
      return 'started';
    }

    clearCellRange();
    lastAnchor = { row, col };

    if (active && active.cell === cell) {
      // Already editing this cell: do NOT preventDefault on mousedown so the
      // browser natively repositions the caret at the clicked glyph, selects
      // words on double-click, and supports native mouse-drag text selection.
      return 'editing';
    }
    cleanupFirstPressDrag?.();
    cleanupFirstPressDrag = null;
    if (active) commit({ row, col });
    if (written) return 'started';
    if (!start(cell)) return false;

    const range = caretRangeAt(ev.clientX, ev.clientY);
    const sel = typeof window !== 'undefined' ? window.getSelection?.() : null;
    if (range && cell.contains(range.startContainer)) {
      sel?.removeAllRanges();
      sel?.addRange(range);
    } else {
      caretToEdge(cell, 'end');
    }

    // Support BOTH intra-cell text drag selection AND cross-cell / row rectangular
    // drag selection right on the first press.
    if (
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      const initRange = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
      const anchorNode = initRange?.startContainer ?? null;
      const anchorOffset = initRange?.startOffset ?? 0;
      const startX = ev.clientX;
      const startY = ev.clientY;
      let dragging = false;
      const stopDrag = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', stopDrag);
        window.removeEventListener('blur', stopDrag);
        if (cleanupFirstPressDrag === stopDrag) cleanupFirstPressDrag = null;
      };
      const onMove = (moveEv: MouseEvent) => {
        if (!wrap.isConnected) {
          stopDrag();
          return;
        }
        if ((moveEv.buttons & 1) === 0) {
          stopDrag();
          return;
        }
        if (!dragging && Math.abs(moveEv.clientX - startX) + Math.abs(moveEv.clientY - startY) < 3) {
          return;
        }
        dragging = true;
        const hitEl =
          typeof document.elementFromPoint === 'function'
            ? (document.elementFromPoint(moveEv.clientX, moveEv.clientY)?.closest?.('th, td') as HTMLTableCellElement | null)
            : null;
        if (hitEl && wrap.contains(hitEl)) {
          const hitRow = Number(hitEl.dataset.row ?? HEADER_ROW);
          const hitCol = Number(hitEl.dataset.col ?? hitEl.cellIndex);
          if (hitRow !== row || hitCol !== col || cellRange !== null) {
            if (active) {
              leave();
              sel?.removeAllRanges();
              focusWrapForRange();
            }
            cellRange = { r1: row, c1: col, r2: hitRow, c2: hitCol };
            applyCellRangeHighlight();
            return;
          }
        }
        if (
          active &&
          active.cell === cell &&
          cell.isConnected &&
          sel &&
          anchorNode
        ) {
          const headRange = caretRangeAt(moveEv.clientX, moveEv.clientY);
          if (headRange && cell.contains(headRange.startContainer) && typeof sel.setBaseAndExtent === 'function') {
            sel.setBaseAndExtent(anchorNode, anchorOffset, headRange.startContainer, headRange.startOffset);
          }
        }
      };
      cleanupFirstPressDrag = stopDrag;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', stopDrag);
      window.addEventListener('blur', stopDrag);
    }

    return 'started';
  };

  onWrap(
    'keydown',
    (ev: KeyboardEvent) => {
      // Multi-cell / row selection keyboard shortcuts (Copy / Clear / Select All / Escape)
      if (!active && cellRange) {
        const isMod = ev.metaKey || ev.ctrlKey;
        const rMin = Math.min(cellRange.r1, cellRange.r2);
        const rMax = Math.max(cellRange.r1, cellRange.r2);
        const cMin = Math.min(cellRange.c1, cellRange.c2);
        const cMax = Math.max(cellRange.c1, cellRange.c2);
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          clearCellRange();
          return;
        }
        if (isMod && !ev.altKey && ev.key.toLowerCase() === 'a') {
          const m = model();
          if (m) {
            ev.preventDefault();
            ev.stopPropagation();
            cellRange = {
              r1: HEADER_ROW,
              c1: 0,
              r2: m.rows.length > 0 ? m.rows.length - 1 : HEADER_ROW,
              c2: Math.max(0, m.header.length - 1),
            };
            applyCellRangeHighlight();
          }
          return;
        }
        if (isMod && !ev.altKey && ev.key.toLowerCase() === 'c') {
          const m = model();
          if (m) {
            ev.preventDefault();
            ev.stopPropagation();
            const lines: string[] = [];
            for (let r = rMin; r <= rMax; r++) {
              const vals: string[] = [];
              for (let c = cMin; c <= cMax; c++) {
                vals.push(cellText(m, r, c));
              }
              lines.push(vals.join('\t'));
            }
            const tsv = lines.join('\n');
            void navigator.clipboard?.writeText?.(tsv).catch(() => {});
          }
          return;
        }
        if (ev.key === 'Backspace' || ev.key === 'Delete') {
          const m = model();
          if (m && !adapter.isReadOnly()) {
            ev.preventDefault();
            ev.stopPropagation();
            let nextMd: string | null = adapter.source;
            for (let r = rMin; r <= rMax; r++) {
              for (let c = cMin; c <= cMax; c++) {
                if (!nextMd) break;
                nextMd = applyCellEdit(nextMd, r, c, '') ?? nextMd;
              }
            }
            clearCellRange();
            if (nextMd && nextMd !== adapter.source) {
              written = true;
              adapter.commitMarkdown(nextMd, null);
            }
          }
          return;
        }
        // Keep unhandled keys from leaking to CodeMirror while a table range is selected.
        ev.stopPropagation();
        return;
      }
      if (!active) return;
      const here = { row: active.row, col: active.col };
      const isMod = ev.metaKey || ev.ctrlKey;

      // Formatting, Select-All & Undo/Redo shortcuts inside cell
      if (isMod && !ev.altKey) {
        const lower = ev.key.toLowerCase();
        if (lower === 'a' && !ev.shiftKey) {
          ev.preventDefault();
          ev.stopPropagation();
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(active.cell);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          return;
        }
        if (lower === 'b' && !ev.shiftKey) {
          ev.preventDefault();
          ev.stopPropagation();
          wrapCellSelectionWithMarkdown(active.cell, 'bold');
          notifySession();
          return;
        }
        if (lower === 'i' && !ev.shiftKey) {
          ev.preventDefault();
          ev.stopPropagation();
          wrapCellSelectionWithMarkdown(active.cell, 'italic');
          notifySession();
          return;
        }
        if (lower === 'e' && !ev.shiftKey) {
          ev.preventDefault();
          ev.stopPropagation();
          wrapCellSelectionWithMarkdown(active.cell, 'code');
          notifySession();
          return;
        }
        if (lower === 'z' && !ev.shiftKey && adapter.onUndo) {
          ev.preventDefault();
          ev.stopPropagation();
          leave();
          pendingCellFocus = { from: adapter.from, row: here.row, col: here.col, at: Date.now() };
          adapter.onUndo();
          return;
        }
        if (((lower === 'z' && ev.shiftKey) || (lower === 'y' && !ev.shiftKey)) && adapter.onRedo) {
          ev.preventDefault();
          ev.stopPropagation();
          leave();
          pendingCellFocus = { from: adapter.from, row: here.row, col: here.col, at: Date.now() };
          adapter.onRedo();
          return;
        }
      }

      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        leave();
        adapter.exitTable('stay');
        return;
      }

      if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        if (isMod) {
          commit(null);
          adapter.exitTable('after');
          return;
        }
        const m = model();
        const next = m ? stepCellVertical(m, here.row, here.col, ev.shiftKey ? -1 : 1) : null;
        const target = next ?? here;
        if (commit(target)) return;
        if (next && focusCell(next.row, next.col, 'end')) return;
        return;
      }

      if (ev.key === 'Tab') {
        ev.preventDefault();
        ev.stopPropagation();
        const m = model();
        const next = m ? stepCell(m, here.row, here.col, ev.shiftKey ? -1 : 1) : null;
        if (!next && !ev.shiftKey && m) {
          // Pressing Tab on the very last cell of the table appends a new row like Excel.
          commit({ row: m.rows.length, col: 0 }, true);
          return;
        }
        if (commit(next)) return;
        if (next && focusCell(next.row, next.col, 'end')) return;
        leave();
        adapter.exitTable(ev.shiftKey ? 'before' : 'after');
        return;
      }

      if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
        if (ev.shiftKey || ev.altKey || isMod) return;
        ev.preventDefault();
        ev.stopPropagation();
        const dir: -1 | 1 = ev.key === 'ArrowUp' ? -1 : 1;
        const m = model();
        const next = m ? stepCellVertical(m, here.row, here.col, dir) : null;
        if (next) {
          if (commit(next)) return;
          focusCell(next.row, next.col, 'end');
          return;
        }
        commit(null);
        adapter.exitTable(dir < 0 ? 'before' : 'after');
        return;
      }

      if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
        if (ev.shiftKey || ev.altKey || isMod) return;
        const isLeft = ev.key === 'ArrowLeft';
        if (!isCaretAtCellBoundary(active.cell, isLeft ? 'start' : 'end')) {
          return;
        }
        const m = model();
        const next = m ? stepCell(m, here.row, here.col, isLeft ? -1 : 1) : null;
        if (!next) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (commit(next)) return;
        focusCell(next.row, next.col, isLeft ? 'end' : 'start');
      }
    },
    true,
  );

  // #616 — Prevent regular caret/selection/typing keys (ArrowLeft, ArrowRight,
  // Shift+Arrow*, Home/End, Backspace, Vim keys) and input/IME events from
  // bubbling out of the active contenteditable cell into CodeMirror / Vim /
  // window handlers (without this, typing English characters in a table cell
  // bubbles `beforeinput`/`input` to `.cm-content` and replaces the cell on
  // every keystroke so only 1 character appears).
  const syncActiveCellStyledHtml = () => {
    if (!active || cellComposing || wrap.dataset.tableMarkersApplied !== '1') return;
    const cell = active.cell;
    const offsets = getCellTextSelectionOffsets(cell);
    if (!offsets) return;
    const styled = formatTableCellWithMarkers(offsets.text);
    if (styled != null) {
      if (normalizeTableCellHtmlForCompare(cell.innerHTML) !== normalizeTableCellHtmlForCompare(styled)) {
        cell.innerHTML = styled;
        restoreCellTextSelection(cell, offsets.from, offsets.to);
      }
    } else if (cell.querySelector?.('.plain-md-marker, strong, em, del, mark, code, a')) {
      cell.textContent = offsets.text;
      restoreCellTextSelection(cell, offsets.from, offsets.to);
    }
  };

  onWrap('keydown', (ev: KeyboardEvent) => {
    if (active) ev.stopPropagation();
  });
  onWrap('click', (ev: MouseEvent) => {
    if (!active) return;
    const targetEl = unwrapEventElement(ev.target);
    const anchor = targetEl?.closest?.('a') as HTMLAnchorElement | null;
    if (anchor) {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.metaKey || ev.ctrlKey) {
        openRenderedLink(anchor, ev, adapter.filePath);
      }
    }
  });
  for (const evName of [
    'beforeinput',
    'keypress',
    'keyup',
    'compositionupdate',
    'copy',
    'cut',
  ] as const) {
    onWrap(evName, (ev: Event) => {
      if (active) ev.stopPropagation();
    });
  }
  onWrap('compositionstart', (ev: Event) => {
    if (!active) return;
    cellComposing = true;
    ev.stopPropagation();
  });
  onWrap('compositionend', (ev: Event) => {
    if (!active) return;
    cellComposing = false;
    ev.stopPropagation();
    syncActiveCellStyledHtml();
  });
  onWrap('input', (ev: Event) => {
    if (!active) return;
    ev.stopPropagation();
    if ((ev as InputEvent).isComposing || cellComposing) return;
    syncActiveCellStyledHtml();
  });
  // #913 — Stop paste bubbling out of an active table cell, and handle Linux
  // Wayland/WebKitGTK empty clipboardData offers via the OS clipboard fallback.
  onWrap('paste', (ev: ClipboardEvent) => {
    if (!active) return;
    ev.stopPropagation();
    const cd = ev.clipboardData;
    const plain = getPlainTextFromClipboardData(cd);
    if (!isEmptyClipboardEvent(cd) && cd?.getData?.('text/plain')) {
      return;
    }
    ev.preventDefault();
    const cell = active.cell;
    const insertPlain = (raw: string) => {
      if (!raw || !cell.isConnected || active?.cell !== cell) return;
      const clean = normalizeCellInput(raw);
      const offsets = getCellTextSelectionOffsets(cell) ?? {
        text: cell.textContent ?? '',
        from: (cell.textContent ?? '').length,
        to: (cell.textContent ?? '').length,
      };
      const nextText = offsets.text.slice(0, offsets.from) + clean + offsets.text.slice(offsets.to);
      const pos = offsets.from + clean.length;
      setCellTextAndSelection(cell, nextText, pos, pos);
      notifySession();
    };
    if (plain) {
      insertPlain(plain);
      return;
    }
    void readClipboardTextFallback().then(insertPlain);
  });

  onWrap('focusout', (ev: FocusEvent) => {
    const next = ev.relatedTarget as Node | null;
    if (next && wrap.contains(next)) return;
    if (cellRange) clearCellRange();
    if (!active) return;
    if (ev.target !== active.cell) return;
    commit(null);
  });

  if (pendingCellFocus && pendingCellFocus.from === adapter.from) {
    const pending = pendingCellFocus;
    pendingCellFocus = null;
    if (Date.now() - pending.at < 1500) {
      const m = model();
      const clampedRow = m
        ? pending.row < 0
          ? HEADER_ROW
          : m.rows.length > 0
            ? Math.min(pending.row, m.rows.length - 1)
            : HEADER_ROW
        : pending.row;
      const clampedCol = m
        ? Math.max(0, Math.min(pending.col, m.header.length - 1))
        : pending.col;
      requestAnimationFrame(() => {
        if (wrap.isConnected) focusCell(clampedRow, clampedCol, 'end');
      });
    }
  }

  const destroy = () => {
    suppressCommit = true;
    cleanupFirstPressDrag?.();
    cleanupFirstPressDrag = null;
    clearCellRange();
    leave();
    for (const off of listenerCleanups.splice(0)) {
      off();
    }
  };

  return { begin, focusCell, destroy };
}

function syncTableWidgetSearchMarks(wrap: HTMLElement, state: EditorState): HTMLElement | null {
  const spec = activeEditorSearchSpec(state);
  if (!spec) {
    clearSearchMarksIn(wrap);
    return null;
  }
  const marks = applySearchMarksIn(wrap, spec.search, {
    caseSensitive: spec.caseSensitive,
    regex: spec.regexp,
  });
  if (marks.length === 0) return null;
  const from = Number(wrap.dataset.tableFrom ?? -1);
  const to = Number(wrap.dataset.tableTo ?? -1);
  const sel = state.selection.main;
  if (from >= 0 && to >= from && sel.from >= from && sel.to <= to) {
    const source = state.doc.sliceString(from, Math.min(to, state.doc.length));
    const localOffset = Math.max(0, sel.from - from);
    const hitLineOffset = source.slice(0, localOffset).split('\n').length - 1;
    const targetRow = hitLineOffset <= 0 ? HEADER_ROW : hitLineOffset - 2;
    const lineStart = source.lastIndexOf('\n', Math.max(0, localOffset - 1)) + 1;
    const beforeInLine = source.slice(lineStart, localOffset);
    let pipes = 0;
    let lastPipe = -1;
    for (let k = 0; k < beforeInLine.length; k++) {
      if (beforeInLine[k] === '\\') {
        k++;
        continue;
      }
      if (beforeInLine[k] === '|') {
        pipes++;
        lastPipe = k;
      }
    }
    const rawLine = source.slice(lineStart).split('\n')[0] ?? '';
    const hasLeadingPipe = /^\s*\|/.test(rawLine);
    const targetCol = Math.max(0, hasLeadingPipe ? pipes - 1 : pipes);
    const cellEl = wrap.querySelector<HTMLElement>(
      `[data-row="${targetRow}"][data-col="${targetCol}"]`,
    );
    if (cellEl) {
      const cellMarks = marks.filter((m) => cellEl.contains(m));
      if (cellMarks.length > 0) {
        const beforeInCell = beforeInLine.slice(lastPipe + 1);
        const ord = Math.min(
          cellMarks.length - 1,
          findPreviewHitsInText(
            beforeInCell,
            spec.search,
            Infinity,
            spec.caseSensitive,
            spec.regexp,
          ).hits.length,
        );
        const chosen = cellMarks[ord] ?? cellMarks[0];
        chosen.classList.add('ps-mark--current');
        return chosen;
      }
    }
    marks[0].classList.add('ps-mark--current');
    return marks[0];
  }
  return null;
}

const tableEditorHandles = new WeakMap<HTMLElement, DomTableEditorHandle>();

class TableWidget extends WidgetType {
  // Cells can hold math / code: a widget built before KaTeX or highlight.js
  // arrived must not count as equal to the one built after (render-deps.ts).
  private readonly deps = renderDepsVersion();
  private readonly source: string;
  private readonly imageRoot: string | null;
  private readonly filePath?: string;
  private readonly startLine: number;
  // Document range this widget replaces. Cell editing writes back through it;
  // -1 means "unknown" (a widget built without one simply stays read-only).
  private readonly from: number;
  private readonly to: number;
  private readonly hideSourceBtn: boolean;
  private readonly showMarkers: boolean;

  constructor(
    source: string,
    imageRoot: string | null = null,
    filePath?: string,
    startLine: number = 0,
    from: number = -1,
    to: number = -1,
    hideSourceBtn: boolean = false,
    showMarkers: boolean = false,
  ) {
    super();
    this.source = source;
    this.imageRoot = imageRoot;
    this.filePath = filePath;
    this.startLine = startLine;
    this.from = from;
    this.to = to;
    this.hideSourceBtn = hideSourceBtn;
    this.showMarkers = showMarkers;
  }

  private get heightKey(): string {
    return `tbl:${fastWidgetHash(this.source)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    if (remembered > 0) return remembered;
    const rows = Math.max(1, this.source.split('\n').filter((l) => l.trim() !== '').length - 1);
    return Math.min(800, Math.max(72, rows * 34 + 32));
  }

  eq(other: TableWidget): boolean {
    return (
      other.source === this.source &&
      other.imageRoot === this.imageRoot &&
      other.filePath === this.filePath &&
      other.startLine === this.startLine &&
      other.from === this.from &&
      other.to === this.to &&
      other.hideSourceBtn === this.hideSourceBtn &&
      other.showMarkers === this.showMarkers &&
      other.deps === this.deps
    );
  }

  toDOM(view?: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--table';
    // Isolate the table widget from CodeMirror's `.cm-content[contenteditable="true"]`
    // editing host so an active `td[contenteditable="true"]` cell becomes its own
    // independent editing host (otherwise Chromium/WebKit routes `beforeinput`/`input`
    // for ASCII typing to `.cm-content`, overwriting the cell to 1 character!).
    wrap.contentEditable = 'false';
    // Visually align list-indented tables (e.g. pasted after Shift+Enter soft
    // break) under the enclosing list item's body column, matching cm-live-render.
    const indentCols = tableIndentCols(this.source);
    if (indentCols > 0) {
      const marginEm =
        indentCols === 2
          ? 0.95
          : indentCols === 3
            ? 1.15
            : indentCols === 4
              ? 1.65
              : Math.min(8, indentCols * 0.55);
      wrap.style.marginLeft = `${marginEm.toFixed(2)}em`;
    }
    // Render the table source through the same markdown pipeline used by the
    // preview pane so we get GFM alignment, inline formatting, etc. for free.
    // Dedent common leading spaces/tabs so a 4-space indented table nested
    // inside a list item is rendered as a <table> rather than an indented
    // <pre><code> block when sliced out of its parent list context.
    const rawHtml = renderMarkdown(dedentTableSource(this.source));
    wrap.innerHTML = rewriteImageUrls(rawHtml, this.imageRoot, this.filePath, { useRemoteCache: true });
    if (this.showMarkers) {
      applyTableCellMarkers(wrap, parseTable(extractListTablePrefix(this.source).cleanSource));
      wrap.dataset.tableMarkersApplied = '1';
    }
    installSvgImageFallbacks(wrap);
    trackImageHeights(wrap);
    const cellEditor = this.createCellEditor(wrap, view);
    if (cellEditor) {
      tableEditorHandles.set(wrap, cellEditor);
    }

    if (this.startLine > 0 && !this.hideSourceBtn) {
      const srcBtn = document.createElement('button');
      srcBtn.type = 'button';
      srcBtn.className = 'cm-table-source-btn';
      srcBtn.textContent = '</> 源码';
      srcBtn.title = '展开表格 Markdown 源码';
      srcBtn.setAttribute('aria-label', srcBtn.title);
      srcBtn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      srcBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const v = view ?? EditorView.findFromDOM(srcBtn);
        if (!v || this.startLine < 1 || this.startLine > v.state.doc.lines) return;
        const lineObj = v.state.doc.line(this.startLine);
        v.dispatch({
          selection: { anchor: lineObj.from },
          effects: toggleTableFoldEffect.of({ line: this.startLine, collapsed: false }),
        });
        v.focus();
      });
      wrap.appendChild(srcBtn);
    }

    wrap.addEventListener('pointerdown', (ev: PointerEvent) => {
      const target = ev.target as Element | null;
      if (target?.closest?.('.cm-live-table__cell--editing')) {
        ev.stopPropagation();
      }
    });

    // #504 — Clicking a rendered table cell in Live mode places the caret at
    // the exact Markdown table row (header or body row) and column cell offset,
    // and anchors scrollTop so the clicked row stays under the mouse cursor
    // instead of jumping to the very start or end of the table.
    wrap.addEventListener('mousedown', (ev: MouseEvent) => {
      if (ev.button !== 0 || !view || this.startLine <= 0) return;
      const target = ev.target as Element | null;
      if (target?.closest?.('a') && !target.closest('.cm-live-table__cell--editing')) return;
      const cell = target?.closest?.('th, td') as HTMLTableCellElement | null;
      const tr = target?.closest?.('tr') as HTMLTableRowElement | null;
      if (!cell && !tr) return;

      // #500 — a click on a cell edits that cell in place. The caret mapping
      // below is what used to turn the table back into source lines the moment
      // anything needed changing; it stays as the fallback for read-only panes
      // and for clicks that land on a row but not on a cell.
      const beginState = cell ? cellEditor?.begin(ev, cell) : false;
      if (beginState) {
        if (beginState === 'started') {
          ev.preventDefault();
        }
        ev.stopPropagation();
        return;
      }

      let targetLineNum = this.startLine;
      const sectionTag = tr?.parentElement?.tagName;
      if (sectionTag === 'THEAD') {
        targetLineNum = this.startLine;
      } else if (sectionTag === 'TBODY' && tr?.parentElement) {
        const rows = Array.from(tr.parentElement.children).filter((el) => el.tagName === 'TR');
        const rowIdx = Math.max(0, rows.indexOf(tr));
        targetLineNum = this.startLine + 2 + rowIdx;
      } else if (tr) {
        const table = tr.closest('table');
        const allRows = table ? Array.from(table.querySelectorAll('tr')) : [];
        const idx = allRows.indexOf(tr);
        targetLineNum = idx <= 0 ? this.startLine : this.startLine + 1 + idx;
      }
      targetLineNum = Math.max(1, Math.min(view.state.doc.lines, targetLineNum));

      const colIdx = cell ? Math.max(0, cell.cellIndex) : 0;
      let clickRatio = 1;
      if (cell) {
        const rect = cell.getBoundingClientRect();
        const innerLeft = rect.left + 12;
        const innerWidth = Math.max(1, rect.width - 24);
        clickRatio = Math.max(0, Math.min(1, (ev.clientX - innerLeft) / innerWidth));
      }

      const docLine = view.state.doc.line(targetLineNum);
      const colOffset = findTableCellOffsetInLine(docLine.text, colIdx, clickRatio);
      const targetPos = docLine.from + colOffset;
      const clickClientY = ev.clientY;

      ev.preventDefault();
      ev.stopPropagation();
      view.focus();
      view.dispatch({
        selection: { anchor: targetPos },
        userEvent: 'select.pointer',
      });
      requestAnimationFrame(() => {
        const coords = view.coordsAtPos(targetPos);
        if (!coords) return;
        const scroller = view.scrollDOM;
        const scrollerRect = scroller.getBoundingClientRect();
        const desiredY = Math.max(
          scrollerRect.top + 24,
          Math.min(scrollerRect.bottom - 24, clickClientY),
        );
        const delta = coords.top - desiredY;
        if (Math.abs(delta) > 4) {
          scroller.scrollTop += delta;
        }
      });
    });

      if (view) {
        syncTableWidgetSearchMarks(wrap, view.state);
      }

      observeWidgetHeight(this.heightKey, wrap);
      return wrap;
    }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  /**
   * #500 — edit a table cell where it is, instead of falling back to the source.
   */
  private createCellEditor(
    wrap: HTMLElement,
    view?: EditorView,
  ): DomTableEditorHandle | null {
    if (!view || this.from < 0 || this.to < 0) return null;
    return bindDomTableCellEditor(wrap, {
      source: this.source,
      from: this.from,
      to: this.to,
      filePath: this.filePath,
      isReadOnly: () => view.state.readOnly,
      commitMarkdown: (markdown) => {
        view.dispatch({
          changes: { from: this.from, to: this.to, insert: markdown },
          userEvent: 'input.table-cell',
        });
      },
      exitTable: (direction) => {
        const doc = view.state.doc;
        if (direction === 'before') {
          const startLineNo = doc.lineAt(Math.max(0, Math.min(this.from, doc.length))).number;
          if (startLineNo > 1) {
            const prevLine = doc.line(startLineNo - 1);
            view.dispatch({ selection: { anchor: prevLine.to }, scrollIntoView: true });
          } else {
            view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true });
          }
        } else if (direction === 'after') {
          const endLineNo = doc.lineAt(Math.max(0, Math.min(this.to, doc.length))).number;
          if (endLineNo < doc.lines) {
            const nextLine = doc.line(endLineNo + 1);
            view.dispatch({ selection: { anchor: nextLine.from }, scrollIntoView: true });
          } else {
            view.dispatch({
              changes: { from: doc.length, to: doc.length, insert: '\n' },
              selection: { anchor: doc.length + 1 },
              scrollIntoView: true,
            });
          }
        }
        view.focus();
      },
      onUndo: () => cmUndo(view),
      onRedo: () => cmRedo(view),
    });
  }

  ignoreEvent(event: Event): boolean {
    if (event.type === 'selectionchange') return true;
    const target = unwrapEventElement(event.target);
    if (target?.closest?.('a')) return false;
    // When any table cell is actively being edited, ignore all typing/input/IME
    // and clipboard events so CodeMirror never intercepts them on its stale selection.
    if (
      activeTableCellSession &&
      (event.type === 'beforeinput' ||
        event.type === 'input' ||
        event.type === 'keydown' ||
        event.type === 'keypress' ||
        event.type === 'keyup' ||
        event.type === 'compositionstart' ||
        event.type === 'compositionupdate' ||
        event.type === 'compositionend' ||
        event.type === 'copy' ||
        event.type === 'paste' ||
        event.type === 'cut')
    ) {
      return true;
    }
    if (
      target?.classList?.contains?.('cm-live-block--table') &&
      target.querySelector('.cm-live-table__cell--selected')
    ) {
      return true;
    }
    return !!target?.closest?.('th, td, tr');
  }

  ignoreMutation(): boolean {
    return true;
  }
}

function caretRangeAt(x: number, y: number): Range | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (px: number, py: number) => Range | null;
    caretPositionFromPoint?: (px: number, py: number) => { offsetNode: Node; offset: number } | null;
  };
  if (typeof doc.caretRangeFromPoint === 'function') {
    return doc.caretRangeFromPoint(x, y);
  }
  const pos = doc.caretPositionFromPoint?.(x, y);
  if (!pos) return null;
  const range = document.createRange();
  range.setStart(pos.offsetNode, pos.offset);
  range.collapse(true);
  return range;
}

/** Raw block HTML rendered with the same markdown-it pipeline as Preview.vue. */
class HtmlBlockWidget extends WidgetType {
  private readonly deps = renderDepsVersion();
  private readonly source: string;
  private readonly imageRoot: string | null;
  private readonly filePath?: string;
  private readonly lineNumber: number;

  constructor(
    source: string,
    imageRoot: string | null,
    filePath?: string,
    lineNumber: number = 0,
  ) {
    super();
    this.source = source;
    this.imageRoot = imageRoot;
    this.filePath = filePath;
    this.lineNumber = lineNumber;
  }

  get isSvgBlock(): boolean {
    return /^\s*<svg\b/i.test(this.source);
  }

  private get heightKey(): string {
    return `html:${fastWidgetHash(this.source)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    return remembered > 0 ? remembered : 120;
  }

  eq(other: HtmlBlockWidget): boolean {
    return (
      other.source === this.source &&
      other.imageRoot === this.imageRoot &&
      other.filePath === this.filePath &&
      other.lineNumber === this.lineNumber &&
      other.deps === this.deps
    );
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    const isSvg = this.isSvgBlock;
    wrap.className = isSvg
      ? 'cm-live-block cm-live-block--html cm-live-block--svg'
      : 'cm-live-block cm-live-block--html';
    wrap.innerHTML = isSvg
      ? sanitizeRenderedHtml(this.source)
      : rewriteImageUrls(
          renderMarkdown(this.source),
          this.imageRoot,
          this.filePath,
          { useRemoteCache: true },
        );
    if (this.lineNumber > 0) {
      for (const img of Array.from(wrap.querySelectorAll('img'))) {
        img.dataset.solomdLine = String(this.lineNumber);
      }
    }
    if (isSvg) {
      wrap.addEventListener('click', (event) => {
        if (event.button !== 0 || (window.getSelection() && !window.getSelection()!.isCollapsed)) return;
        const view = EditorView.findFromDOM(wrap);
        if (!view) return;
        let anchor: number | null = null;
        try { anchor = view.posAtDOM(wrap); } catch { anchor = null; }
        if (anchor === null && this.lineNumber >= 1 && this.lineNumber <= view.state.doc.lines) {
          anchor = view.state.doc.line(this.lineNumber).from;
        }
        if (anchor !== null) {
          view.dispatch({ selection: { anchor: Math.min(anchor, view.state.doc.length) } });
          view.focus();
        }
      });
    }
    installSvgImageFallbacks(wrap);
    trackImageHeights(wrap);
    this.bindDetailsToggles(wrap);
    observeWidgetHeight(this.heightKey, wrap);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  /**
   * A rendered `<details>` folds in place. Its summary is a control of the
   * rendered view, not an editing gesture: letting the editor take the press
   * put the caret inside the block and replaced this widget with the block's
   * source on the very click that should have folded it, so the disclosure
   * triangle did nothing at all.
   */
  private bindDetailsToggles(wrap: HTMLElement): void {
    for (const summary of Array.from(wrap.querySelectorAll('summary'))) {
      const details = summary.parentElement;
      if (!(details instanceof HTMLDetailsElement)) continue;
      summary.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      summary.addEventListener('click', (event) => {
        // Cancel the native activation and flip `open` ourselves, so exactly
        // one toggle happens per click whatever else handles the event.
        event.preventDefault();
        details.open = !details.open;
        scheduleMeasure();
      });
    }
  }

  ignoreEvent(event: Event): boolean {
    if (event.type === 'contextmenu') return true;
    if (event instanceof MouseEvent && event.button === 2) return true;
    // Summary presses belong to the disclosure (see bindDetailsToggles); every
    // other press in the block keeps revealing the source, as before.
    return event.target instanceof Element && event.target.closest('summary') !== null;
  }
}

// ---------------------------------------------------------------------------
// #836 — Live Edit `[TOC]` Table of Contents block widget.
// Collapses standalone `[TOC]` lines into a clickable outline card while the
// caret is outside; moving the caret onto the `[TOC]` line reveals raw `[TOC]`.
// ---------------------------------------------------------------------------
class TocBlockWidget extends WidgetType {
  private readonly items: readonly OutlineItem[];
  private readonly signature: string;

  constructor(items: readonly OutlineItem[]) {
    super();
    this.items = items;
    this.signature = items.map((h) => `${h.level}:${h.line}:${h.text}`).join('\n');
  }

  private get heightKey(): string {
    return `toc:${fastWidgetHash(this.signature || 'empty')}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    if (remembered > 0) return remembered;
    return Math.min(420, Math.max(56, this.items.length * 24 + 42));
  }

  eq(other: TocBlockWidget): boolean {
    return other.signature === this.signature;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--toc';
    wrap.contentEditable = 'false';

    const header = document.createElement('div');
    header.className = 'cm-live-toc__header';
    header.textContent = 'TOC';
    wrap.appendChild(header);

    if (this.items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cm-live-toc__empty';
      empty.textContent = '(No headings)';
      wrap.appendChild(empty);
      observeWidgetHeight(this.heightKey, wrap);
      return wrap;
    }

    const minLevel = this.items.reduce((m, h) => Math.min(m, h.level), 6);
    const list = document.createElement('ul');
    list.className = 'cm-live-toc__list';

    for (const item of this.items) {
      const li = document.createElement('li');
      li.className = 'cm-live-toc__item';
      li.style.paddingLeft = `${Math.max(0, item.level - minLevel) * 14}px`;

      const link = document.createElement('a');
      link.className = 'cm-live-toc__link';
      link.href = `#${item.slug}`;
      link.textContent = item.text;
      link.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      link.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const targetLine = Math.max(1, Math.min(item.line, view.state.doc.lines));
        const pos = view.state.doc.line(targetLine).from;
        view.dispatch({
          selection: { anchor: pos },
          // #861 — put the heading near the top instead of the window bottom.
          effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 8 }),
        });
        view.focus();
      });

      li.appendChild(link);
      list.appendChild(li);
    }

    wrap.appendChild(list);
    observeWidgetHeight(this.heightKey, wrap);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(event: Event): boolean {
    if (event.type === 'contextmenu') return true;
    if (event instanceof MouseEvent && event.button === 2) return true;
    return event.target instanceof Element && event.target.closest('a.cm-live-toc__link') !== null;
  }
}

// ---------------------------------------------------------------------------
// #837 — Live Edit Obsidian note & block embed widget (`![[Note]]`,
// `![[Note#^id]]`, `![[Note#Heading]]`, `![[E:/.../Note.md]]`).
// ---------------------------------------------------------------------------
interface CachedEmbedRender {
  status: ResolvedNoteEmbed['status'];
  html: string;
  resolvedPath: string | null;
  display: string;
  ts: number;
}

const NOTE_EMBED_CACHE_TTL_MS = 2500;
const noteEmbedRenderCache = new Map<string, CachedEmbedRender>();

async function readWorkspaceEmbedEntries(): Promise<readonly EmbedIndexEntry[]> {
  try {
    const mod = await import('../stores/workspaceIndex');
    const store = mod.useWorkspaceIndexStore();
    return store.entries as readonly EmbedIndexEntry[];
  } catch {
    return [];
  }
}

function formatEmbedNotice(status: ResolvedNoteEmbed['status'], display: string): string {
  if (status === 'cycle') return `检测到循环嵌入：${display}`;
  if (status === 'section-missing') return `未找到嵌入的章节或块：${display}`;
  return `未找到嵌入笔记：${display}`;
}

const embedEditSourceAnnotation = Annotation.define<boolean>();
let activeNoteEmbedPointerCount = 0;
const noteEmbedCleanupFns = new WeakMap<HTMLElement, () => void>();

export function isDomSelectionInsideNoteEmbed(): boolean {
  if (typeof document === 'undefined' || typeof document.getSelection !== 'function') {
    return false;
  }
  const sel = document.getSelection();
  if (!sel) return false;
  const checkNode = (n: Node | null): boolean => {
    const el = n instanceof Element ? n : n?.parentElement;
    return Boolean(el?.closest('.cm-live-block--note-embed, .md-note-embed-card'));
  };
  return checkNode(sel.anchorNode) || checkNode(sel.focusNode);
}

/** #990 — Return selected plain text when BOTH ends of the browser DOM
 *  selection lie inside the same rendered `![[...]]` note embed card (and not
 *  wholly inside its header action buttons). */
export function getNoteEmbedSelectedText(): string {
  if (typeof document === 'undefined' || typeof document.getSelection !== 'function') {
    return '';
  }
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed) return '';
  const findCard = (n: Node | null): Element | null => {
    const el = n instanceof Element ? n : n?.parentElement;
    return el?.closest('.cm-live-block--note-embed, .md-note-embed-card') ?? null;
  };
  const anchorCard = findCard(sel.anchorNode);
  const focusCard = findCard(sel.focusNode);
  if (!anchorCard || anchorCard !== focusCard) return '';
  const inActions = (n: Node | null): boolean => {
    const el = n instanceof Element ? n : n?.parentElement;
    return Boolean(el?.closest('.md-note-embed-card__actions'));
  };
  if (inActions(sel.anchorNode) && inActions(sel.focusNode)) return '';
  return sel.toString();
}

function noteEmbedLineHasWidget(state: EditorState, field: StateField<DecorationSet>, pos: number): boolean {
  const deco = state.field(field, false);
  if (!deco) return false;
  const line = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length)));
  let found = false;
  deco.between(line.from, line.to, (_f, _t, d) => {
    if ((d.spec as { widget?: unknown }).widget instanceof NoteEmbedWidget) {
      found = true;
      return false;
    }
  });
  return found;
}

class NoteEmbedWidget extends WidgetType {
  private readonly deps = renderDepsVersion();
  private readonly raw: string;
  private readonly filePath?: string;

  constructor(raw: string, filePath?: string) {
    super();
    this.raw = raw.trim();
    this.filePath = filePath;
  }

  private get cacheKey(): string {
    return `${this.raw}|${this.filePath ?? ''}|${this.deps}`;
  }

  private get heightKey(): string {
    return `embed:${fastWidgetHash(this.cacheKey)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    return remembered > 0 ? remembered : 96;
  }

  eq(other: NoteEmbedWidget): boolean {
    return (
      other.raw === this.raw &&
      other.filePath === this.filePath &&
      other.deps === this.deps
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const parsed = parseNoteEmbed(this.raw);
    const display = parsed?.display || this.raw;

    const card = document.createElement('div');
    card.className = 'cm-live-block cm-live-block--note-embed md-note-embed-card';
    card.contentEditable = 'false';
    card.style.userSelect = 'text';
    card.style.webkitUserSelect = 'text';

    // #960 — Let users drag-select and copy arbitrary text inside the rendered
    // embed card without CodeMirror stealing mousedown or collapsing to `![[...]]`.
    let activeRelease: (() => void) | null = null;
    const onCardPointerDown = (e: PointerEvent) => {
      e.stopPropagation();
      if (e.button !== 0) return;
      if (activeRelease) activeRelease();
      activeNoteEmbedPointerCount += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeNoteEmbedPointerCount = Math.max(0, activeNoteEmbedPointerCount - 1);
        window.removeEventListener('pointerup', release);
        window.removeEventListener('pointercancel', release);
        window.removeEventListener('blur', release);
        if (activeRelease === release) activeRelease = null;
      };
      activeRelease = release;
      window.addEventListener('pointerup', release);
      window.addEventListener('pointercancel', release);
      window.addEventListener('blur', release);
    };
    card.addEventListener('pointerdown', onCardPointerDown);
    card.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });
    noteEmbedCleanupFns.set(card, () => {
      if (activeRelease) activeRelease();
    });

    const header = document.createElement('div');
    header.className = 'md-note-embed-card__header';

    const titleLink = document.createElement('a');
    titleLink.className = 'md-note-embed-card__title md-wikilink';
    titleLink.href = '#';
    titleLink.textContent = display;
    if (parsed?.target) titleLink.dataset.wikilinkTarget = parsed.target;
    if (parsed?.heading) titleLink.dataset.wikilinkHeading = parsed.heading;
    titleLink.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    titleLink.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (parsed) {
        window.dispatchEvent(
          new CustomEvent('solomd:wiki-open', {
            detail: { target: parsed.target, heading: parsed.heading },
          }),
        );
      }
    });
    header.appendChild(titleLink);

    // #939 — Header actions: copy embedded block content directly in place,
    // or explicitly jump into the raw `![[...]]` source line when desired.
    const isZh = typeof document !== 'undefined' && document.documentElement.lang?.toLowerCase().startsWith('zh');
    const copyLabel = isZh ? '复制' : 'Copy';
    const copiedLabel = isZh ? '已复制 ✓' : 'Copied ✓';
    const sourceLabel = isZh ? '源码' : 'Source';
    let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

    const actions = document.createElement('span');
    actions.className = 'md-note-embed-card__actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'md-note-embed-card__action';
    copyBtn.textContent = copyLabel;
    copyBtn.title = isZh ? '复制嵌入块内容' : 'Copy embedded content';
    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    copyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const text = (body.innerText || body.textContent || '').trim();
      if (!text) return;
      void navigator.clipboard?.writeText(text).then(
        () => {
          copyBtn.textContent = copiedLabel;
          if (copyResetTimer !== null) clearTimeout(copyResetTimer);
          copyResetTimer = setTimeout(() => {
            copyResetTimer = null;
            if (copyBtn.isConnected) copyBtn.textContent = copyLabel;
          }, 1400);
        },
        () => {
          /* ignore clipboard errors */
        },
      );
    });
    actions.appendChild(copyBtn);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'md-note-embed-card__action';
    editBtn.textContent = sourceLabel;
    editBtn.title = isZh ? '编辑嵌入源码' : 'Edit embed source';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    editBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        const pos = view.posAtDOM(card);
        if (typeof pos === 'number' && pos >= 0 && pos <= view.state.doc.length) {
          view.dispatch({
            selection: { anchor: pos },
            effects: EditorView.scrollIntoView(pos, { y: 'center' }),
            annotations: embedEditSourceAnnotation.of(true),
          });
          view.focus();
        }
      } catch {
        /* ignore if detached */
      }
    });
    actions.appendChild(editBtn);

    header.appendChild(actions);
    card.appendChild(header);

    const body = document.createElement('div');
    body.className = 'md-note-embed-card__body';
    body.style.userSelect = 'text';
    body.style.webkitUserSelect = 'text';
    body.style.cursor = 'text';
    card.appendChild(body);

    let resolvedSourcePath: string | null = this.filePath ?? null;

    const applyResult = (res: CachedEmbedRender) => {
      resolvedSourcePath = res.resolvedPath ?? this.filePath ?? null;
      card.classList.toggle('md-note-embed-card--missing', res.status !== 'ok');
      if (res.status === 'ok') {
        body.innerHTML = res.html || '<div class="md-note-embed-card__notice">（空内容）</div>';
        installSvgImageFallbacks(body);
        trackImageHeights(body);
      } else {
        body.innerHTML = '';
        const notice = document.createElement('div');
        notice.className = 'md-note-embed-card__notice';
        notice.textContent = formatEmbedNotice(res.status, res.display);
        body.appendChild(notice);
      }
      scheduleMeasure();
    };

    body.addEventListener('mousedown', (e) => {
      if (e.target instanceof Element && e.target.closest('a')) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    body.addEventListener('click', (e) => {
      const anchor = e.target instanceof Element ? e.target.closest('a') : null;
      if (anchor instanceof HTMLAnchorElement) {
        openRenderedLink(anchor, e, resolvedSourcePath ?? undefined);
      }
    });

    const isSameFile = Boolean(parsed && !parsed.target);
    const cached = !isSameFile ? noteEmbedRenderCache.get(this.cacheKey) : undefined;
    if (cached && Date.now() - cached.ts < NOTE_EMBED_CACHE_TTL_MS) {
      applyResult(cached);
    } else {
      const loading = document.createElement('div');
      loading.className = 'md-note-embed-card__notice';
      loading.textContent = '正在加载嵌入内容…';
      body.appendChild(loading);

      const currentDocContent = isSameFile ? view.state.doc.toString() : undefined;
      void (async () => {
        const entries = await readWorkspaceEmbedEntries();
        const visited = new Set<string>();
        if (this.filePath) visited.add(normalizeEmbedPathKey(this.filePath));

        const loaded = await loadNoteEmbed(this.raw, {
          currentFilePath: this.filePath,
          currentContent: currentDocContent,
          entries,
          visited,
        });

        let renderedHtml = '';
        if (loaded.status === 'ok') {
          const nextVisited = new Set(visited);
          if (loaded.resolvedPath) nextVisited.add(normalizeEmbedPathKey(loaded.resolvedPath));
          const expanded = await expandNoteEmbedsInMarkdown(loaded.markdown, {
            currentFilePath: loaded.resolvedPath ?? this.filePath,
            entries,
            visited: nextVisited,
            maxDepth: 4,
          });
          renderedHtml = rewriteImageUrls(
            renderMarkdown(expanded),
            extractImageRoot(expanded),
            loaded.resolvedPath ?? this.filePath,
            { useRemoteCache: true },
          );
        }

        const entry: CachedEmbedRender = {
          status: loaded.status,
          html: renderedHtml,
          resolvedPath: loaded.resolvedPath,
          display: loaded.display,
          ts: Date.now(),
        };
        if (!isSameFile) {
          noteEmbedRenderCache.set(this.cacheKey, entry);
        }
        if (card.isConnected) {
          applyResult(entry);
        }
      })();
    }

    observeWidgetHeight(this.heightKey, card);
    return card;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(event: Event): boolean {
    // #939 / #960 — Keep clicks, drag-selections, and clipboard copy inside the
    // rendered embed card self-contained so CodeMirror never steals focus,
    // collapses the card back into raw `![[...]]`, or jumps the viewport.
    if (
      event.type === 'mousedown' ||
      event.type === 'mouseup' ||
      event.type === 'mousemove' ||
      event.type === 'click' ||
      event.type === 'dblclick' ||
      event.type === 'pointerdown' ||
      event.type === 'pointermove' ||
      event.type === 'pointerup' ||
      event.type === 'pointercancel' ||
      event.type === 'selectstart' ||
      event.type === 'selectionchange' ||
      event.type === 'dragstart' ||
      event.type === 'contextmenu' ||
      event.type === 'copy'
    ) {
      return true;
    }
    if (event instanceof MouseEvent && event.button === 2) return true;
    return event.target instanceof Element && event.target.closest('a, button') !== null;
  }
}

// v4.3.0 issue #57a — block math (`$$...$$`). Goes through markdown-it so
// it picks up the same KaTeX renderer used in the preview pane. We render
// the wrapping `$$\n…\n$$` literal so markdown-it-katex sees it as block
// math and emits `<span class="katex-display">`.
class MathWidget extends WidgetType {
  private readonly deps = renderDepsVersion();
  private readonly source: string;

  constructor(source: string) {
    super();
    this.source = source;
  }

  private get heightKey(): string {
    return `math:${fastWidgetHash(this.source)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    if (remembered > 0) return remembered;
    // Estimate display-math height before first mount so scrolling through a
    // fresh LaTeX-heavy document never shocks CodeMirror's heightMap by +500px
    // (which causes "Viewport failed to stabilize", flicker, and scroll jumps).
    const contentLines = this.source.split('\n').filter((l) => {
      const t = l.trim();
      return t !== '' && t !== '$$' && t !== '\\[' && t !== '\\]';
    });
    const rowBreaks = (this.source.match(/\\\\/g) ?? []).length;
    const visualRows = Math.max(1, contentLines.length, rowBreaks + 1);
    const hasTallOps =
      /\\(?:frac|dfrac|tfrac|sum|int|prod|lim|begin\{(?:matrix|pmatrix|bmatrix|vmatrix|Bmatrix|Vmatrix|cases|aligned|align|gather|split|array))/.test(
        this.source,
      );
    const rowPx = hasTallOps ? 36 : 26;
    return Math.min(640, Math.max(64, visualRows * rowPx + 36));
  }

  eq(other: MathWidget): boolean {
    return other.source === this.source && other.deps === this.deps;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--math';
    // Isolate KaTeX DOM from CodeMirror's contentEditable surface so IME
    // composition on the line right below a collapsed `$$...$$` block never
    // bleeds into the MathML / aria-hidden spans.
    wrap.contentEditable = 'false';
    try {
      wrap.innerHTML = renderMarkdown(dedentTableSource(this.source));
    } catch (e) {
      wrap.classList.add('cm-live-block--broken');
      wrap.textContent = `∑ ${(e as Error).message}`;
    }
    observeWidgetHeight(this.heightKey, wrap);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(): boolean {
    return false;
  }
}

// v4.5.5 — inline math (`$…$`). Standard markdown parsers don't emit
// inline-math nodes, so cm-live-render's syntax-tree pass can't see them.
// We detect spans with inlineMathSpans() below and replace each with a
// KaTeX render while the caret is off the line (click in → source returns).
class InlineMathWidget extends WidgetType {
  private readonly deps = renderDepsVersion();
  private readonly tex: string;
  private readonly displayMode: boolean;

  constructor(tex: string, displayMode = false) {
    super();
    this.tex = tex;
    this.displayMode = displayMode;
  }

  eq(other: InlineMathWidget): boolean {
    return (
      other.tex === this.tex &&
      other.displayMode === this.displayMode &&
      other.deps === this.deps
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-live-inline-math';
    span.contentEditable = 'false';
    const katex = getKatex();
    if (!katex) {
      span.textContent = this.displayMode ? `\\[${this.tex}\\]` : `$${this.tex}$`;
      return span;
    }
    try {
      span.innerHTML = katex.renderToString(this.tex, {
        throwOnError: false,
        strict: 'ignore',
        displayMode: this.displayMode,
      });
    } catch {
      span.classList.add('cm-live-inline-math--broken');
      span.textContent = this.displayMode ? `\\[${this.tex}\\]` : `$${this.tex}$`;
    }
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

export function inlineMathSpans(
  text: string,
): Array<{ start: number; end: number; tex: string; display?: boolean }> {
  const spans: Array<{ start: number; end: number; tex: string; display?: boolean }> = [];
  const n = text.length;
  const code = new Array<boolean>(n).fill(false);
  for (let p = 0; p < n; ) {
    if (text[p] === '`') {
      let len = 1;
      while (p + len < n && text[p + len] === '`') len++;
      let q = p + len;
      let closed = -1;
      while (q < n) {
        if (text[q] === '`') {
          let len2 = 1;
          while (q + len2 < n && text[q + len2] === '`') len2++;
          if (len2 === len) { closed = q + len2; break; }
          q += len2;
        } else q++;
      }
      if (closed >= 0) { for (let k = p; k < closed; k++) code[k] = true; p = closed; }
      else p += len;
    } else p++;
  }
  let i = 0;
  while (i < n) {
    if (code[i]) { i++; continue; }
    if (text[i] === '\\' && text[i + 1] !== '(' && text[i + 1] !== '[') {
      i += 2;
      continue;
    }
    if (
      text[i] === '\\' &&
      (text[i + 1] === '(' || text[i + 1] === '[')
    ) {
      const isDisplay = text[i + 1] === '[';
      const closeChar = isDisplay ? ']' : ')';
      let j = i + 2;
      let close = -1;
      while (j < n - 1) {
        if (!code[j] && text[j] === '\\' && text[j + 1] === closeChar) {
          let bs = 0;
          let k = j;
          while (k >= i + 2 && text[k] === '\\') { bs++; k--; }
          if (bs % 2 === 1) { close = j; break; }
        }
        j++;
      }
      if (close >= 0) {
        if (isDisplay && isEscapedLinkContinuation(text, close + 2)) {
          i = close + 2;
          continue;
        }
        const content = text.slice(i + 2, close).trim();
        if (content) {
          spans.push({ start: i, end: close + 2, tex: content, ...(isDisplay ? { display: true } : {}) });
        }
        i = close + 2;
        continue;
      }
      i += 2;
      continue;
    }
    if (text[i] !== '$') { i++; continue; }
    if (text[i + 1] === '$') {
      // Skip 3+ `$` runs (`$$$`, `$$$$`) completely so a trailing `$` cannot
      // falsely open an inline `$...$` span (`$$$a$`).
      if (text[i + 2] === '$') {
        while (i < n && text[i] === '$') i++;
        continue;
      }
      // Single-line `$$...$$` embedded with surrounding text (e.g. `$$math$$ extra`,
      // `$$x$$ and $$y$$`). Standalone `$$x$$` lines are claimed by `MathWidget`
      // before `inlineMathSpans()` runs.
      let j = i + 2;
      let close = -1;
      while (j < n - 1) {
        if (text[j] === '\\') { j += 2; continue; }
        if (!code[j] && text[j] === '$' && text[j + 1] === '$') {
          if (text[j + 2] === '$') {
            break;
          }
          close = j;
          break;
        }
        j++;
      }
      if (close > i + 2) {
        const trimmed = text.slice(i + 2, close).trim();
        if (trimmed) {
          spans.push({ start: i, end: close + 2, tex: trimmed, display: true });
        }
        i = close + 2;
        continue;
      }
      i += 2;
      continue;
    }
    if (i + 1 >= n) { i++; continue; }
    let j = i + 1;
    let close = -1;
    while (j < n) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === '$' && !code[j]) { close = j; break; }
      j++;
    }
    if (close < 0) { i++; continue; }
    const content = text.slice(i + 1, close);
    const trimmed = content.trim();
    if (!trimmed) { i = close + 1; continue; }
    const startsWithSpace = /^\s/.test(content);
    const endsWithSpace = /\s$/.test(content);
    // Allow space-padded math like `$ (x,y)$` or `$A=\{x \}$` ONLY when it
    // looks like compact LaTeX/math (not multi-word English prose containing
    // `$HOME/bin and $PATH/lib` or `Use $ (USD) or $ (EUR)`).
    if (startsWithSpace || endsWithSpace) {
      const looksLikeProse = /\b[a-zA-Z]{2,}\s+[a-zA-Z]{2,}\b/.test(trimmed);
      const hasStrongMath =
        /\\[a-zA-Z]+|[=^_{}]/.test(trimmed) || /^\([^()\s]+,[^()\s]+\)$/.test(trimmed);
      if (looksLikeProse || !hasStrongMath) {
        i++;
        continue;
      }
    }
    if (close + 1 < n && /\d/.test(text[close + 1])) { i = close + 1; continue; }
    spans.push({ start: i, end: close + 1, tex: trimmed });
    i = close + 1;
  }
  return spans;
}

// v4.3.0 issue #57a — mermaid fenced blocks. Mermaid is async so we render
// into a module-level cache; toDOM() pulls the SVG when available, falls
// back to a "rendering…" placeholder, then dispatches `solomd:cm-relayout`
// to ask the editor to rebuild decorations once the cache fills.
/** Resolves the owning CodeMirror EditorView from an optional argument or nested DOM element. */
function resolveEditorView(view: EditorView | undefined, el: HTMLElement): EditorView | null {
  if (view) return view;
  const host = (el.closest?.('.cm-editor') as HTMLElement | null) ?? el;
  return EditorView.findFromDOM(host);
}

/** Chains a cleanup callback onto `noteEmbedCleanupFns` so widget `destroy()` clears all timers. */
function registerWidgetCleanup(dom: HTMLElement, fn: () => void): void {
  const prev = noteEmbedCleanupFns.get(dom);
  noteEmbedCleanupFns.set(
    dom,
    prev
      ? () => {
          prev();
          fn();
        }
      : fn,
  );
}

/**
 * #530 — Inline `+` / `−` fold toggle button on the opening ` ```mermaid `
 * fence line so users can expand or collapse the Mermaid source code while
 * keeping the rendered diagram below.
 */
class MermaidFoldToggleWidget extends WidgetType {
  readonly startLine: number;
  readonly endLine: number;
  readonly collapsed: boolean;

  constructor(startLine: number, endLine: number, collapsed: boolean) {
    super();
    this.startLine = startLine;
    this.endLine = endLine;
    this.collapsed = collapsed;
  }

  eq(other: MermaidFoldToggleWidget): boolean {
    return (
      other.startLine === this.startLine &&
      other.endLine === this.endLine &&
      other.collapsed === this.collapsed
    );
  }

  toDOM(view?: EditorView): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cm-mermaid-fold-btn${this.collapsed ? ' is-collapsed' : ' is-expanded'}`;
    btn.textContent = this.collapsed ? '+' : '−';
    btn.title = this.collapsed ? '展开 Mermaid 代码' : '折叠 Mermaid 代码';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-expanded', String(!this.collapsed));
    const handleToggle = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      const v = resolveEditorView(view, btn);
      if (!v) return;
      const doc = v.state.doc;
      if (this.startLine < 1 || this.startLine > doc.lines) return;
      const nextCollapsed = !this.collapsed;
      const openLine = doc.line(this.startLine);
      const closeLineNo = Math.min(this.endLine, doc.lines);
      const blockFrom = openLine.from;
      const blockTo = doc.line(closeLineNo).to;
      const sel = v.state.selection.main;
      const cursorInside =
        nextCollapsed &&
        ((sel.from >= blockFrom && sel.from <= blockTo) ||
          (sel.to >= blockFrom && sel.to <= blockTo));
      // Move caret outside the collapsed replacement range (matching TableFoldToggleWidget)
      // so it never gets trapped on a hidden fence line.
      const safePos = blockFrom > 0 ? blockFrom - 1 : Math.min(doc.length, blockTo + 1);
      v.dispatch({
        ...(cursorInside ? { selection: { anchor: safePos } } : {}),
        effects: toggleMermaidFoldEffect.of({
          line: this.startLine,
          collapsed: nextCollapsed,
        }),
      });
      v.focus();
    };
    btn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener('click', handleToggle);
    return btn;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class TableFoldToggleWidget extends WidgetType {
  readonly startLine: number;
  readonly endLine: number;
  readonly collapsed: boolean;

  constructor(startLine: number, endLine: number, collapsed: boolean) {
    super();
    this.startLine = startLine;
    this.endLine = endLine;
    this.collapsed = collapsed;
  }

  eq(other: TableFoldToggleWidget): boolean {
    return (
      other.startLine === this.startLine &&
      other.endLine === this.endLine &&
      other.collapsed === this.collapsed
    );
  }

  toDOM(): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cm-mermaid-fold-btn cm-table-fold-btn${this.collapsed ? ' is-collapsed' : ' is-expanded'}`;
    btn.textContent = this.collapsed ? '+' : '−';
    btn.title = this.collapsed ? '展开表格源码' : '折叠并渲染表格';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-expanded', String(!this.collapsed));
    const handleToggle = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      const view = EditorView.findFromDOM(btn);
      if (!view) return;
      const doc = view.state.doc;
      if (this.startLine < 1 || this.startLine > doc.lines) return;
      const nextCollapsed = !this.collapsed;
      const openLine = doc.line(this.startLine);
      const closeLineNo = Math.min(this.endLine, doc.lines);
      const blockFrom = openLine.from;
      const blockTo = doc.line(closeLineNo).to;
      const sel = view.state.selection.main;
      const cursorInside =
        nextCollapsed &&
        ((sel.from >= blockFrom && sel.from <= blockTo) ||
          (sel.to >= blockFrom && sel.to <= blockTo));
      const safePos = blockFrom > 0 ? blockFrom - 1 : Math.min(doc.length, blockTo + 1);
      view.dispatch({
        ...(cursorInside ? { selection: { anchor: safePos } } : {}),
        effects: toggleTableFoldEffect.of({
          line: this.startLine,
          collapsed: nextCollapsed,
        }),
      });
    };
    btn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener('click', handleToggle);
    return btn;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function openMermaidZoomOverlay(wrap: HTMLElement, zhOverride?: boolean): void {
  const svg = wrap.querySelector('svg');
  if (!svg) return;
  const zh = zhOverride ?? (typeof document !== 'undefined' && document.documentElement.lang?.startsWith('zh'));
  openImageOverlay({
    source: svg,
    strings: {
      close: zh ? '关闭' : 'Close',
      zoomIn: zh ? '放大' : 'Zoom in',
      zoomOut: zh ? '缩小' : 'Zoom out',
      resetZoom: zh ? '重置缩放' : 'Reset zoom',
      image: zh ? '图片' : 'Image',
      diagram: zh ? '图表' : 'Diagram',
    },
  });
}

// #889 / #886 — shared chart interactions for live-editor diagram widgets:
// setting-gated click-to-zoom plus a right-click menu (zoom / copy / edit).
function chartWidgetZh(opts?: BlockOptions): boolean {
  const locale =
    opts?.getBoardTheme?.().locale ||
    (typeof document !== 'undefined' ? document.documentElement.lang : '') ||
    'en';
  return locale.toLowerCase().startsWith('zh');
}

function chartClickToZoomEnabled(opts?: BlockOptions): boolean {
  return opts?.chartClickToZoom?.() === true;
}

function openChartSourceEditor(wrap: HTMLElement, source: string, zh: boolean): void {
  openDiagramSourceDialog({
    source,
    zh,
    onSave: (next) => {
      const view = EditorView.findFromDOM(wrap);
      if (!view) return;
      const current = view.state.doc.toString();
      const range = findDiagramFenceRange(current, source);
      if (!range) return;
      view.dispatch({
        changes: { from: range.bodyFrom, to: range.bodyTo, insert: next },
      });
    },
  });
}

interface ChartWidgetExtraCallbacks {
  onEditMindmap?: () => void;
  onExpandSource?: () => void;
}

function bindChartWidgetInteractions(
  wrap: HTMLElement,
  source: string,
  opts: BlockOptions | undefined,
  zoom: () => void,
  filePath?: string,
  extra?: (() => void) | ChartWidgetExtraCallbacks,
): void {
  const callbacks: ChartWidgetExtraCallbacks =
    typeof extra === 'function' ? { onEditMindmap: extra } : (extra ?? {});
  const { onEditMindmap, onExpandSource } = callbacks;
  let zoomTimer: ReturnType<typeof setTimeout> | null = null;
  const clearZoomTimer = () => {
    if (zoomTimer) {
      clearTimeout(zoomTimer);
      zoomTimer = null;
    }
  };
  registerWidgetCleanup(wrap, clearZoomTimer);

  wrap.addEventListener('mousedown', (ev) => {
    if ((ev.target as Element | null)?.closest?.('a, button')) return;
    if (ev.button === 0 || ev.button === 2) {
      // #901 — Prevent both left and right mousedown from moving the native
      // DOM caret into the fenced body (which otherwise expanded the code and
      // made the diagram jump away before the right-click menu could open).
      ev.preventDefault();
      ev.stopPropagation();
    }
  });
  wrap.addEventListener('click', (ev) => {
    const anchor = (ev.target as Element | null)?.closest?.('a');
    if (anchor) {
      openRenderedLink(anchor, ev, filePath);
      return;
    }
    if ((ev.target as Element | null)?.closest?.('button')) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (chartClickToZoomEnabled(opts)) {
      if (onExpandSource) {
        // Delay single-click zoom slightly so double-click can still expand source
        // instead of being swallowed by the fullscreen overlay backdrop.
        clearZoomTimer();
        zoomTimer = setTimeout(() => {
          zoomTimer = null;
          if (wrap.isConnected) zoom();
        }, 220);
      } else {
        zoom();
      }
    } else if (onExpandSource) {
      onExpandSource();
    }
  });
  if (onExpandSource) {
    wrap.addEventListener('dblclick', (ev) => {
      if ((ev.target as Element | null)?.closest?.('a, button')) return;
      ev.preventDefault();
      ev.stopPropagation();
      clearZoomTimer();
      onExpandSource();
    });
  }
  wrap.addEventListener('contextmenu', (ev) => {
    if ((ev.target as Element | null)?.closest?.('a')) return;
    clearZoomTimer();
    const svg = wrap.querySelector('svg');
    const zh = chartWidgetZh(opts);
    openChartContextMenu(ev, {
      zh,
      hasSvg: !!svg,
      onZoom: zoom,
      onCopy: () => {
        if (svg) void copyDiagramSvgToClipboard(svg, zh);
      },
      onEdit: () => openChartSourceEditor(wrap, source, zh),
      ...(onEditMindmap ? { onEditMindmap } : {}),
    });
  });
}

interface MermaidWidgetConfig {
  filePath?: string;
  chartOpts?: BlockOptions;
  /** 1-based opening fence line when collapsed (non-Pure-WYSIWYG), used for hover `</> Source` expand button. */
  foldLine?: number;
  /** Whether this widget replaces the entire collapsed fence block (enables hover action bar). */
  isCollapsedBlock?: boolean;
}

class MermaidWidget extends WidgetType {
  /** Whether the cache held a finished result when this widget was built. */
  private readonly settled: boolean;
  private readonly source: string;
  private readonly theme: MermaidTheme;
  private readonly style: MermaidRenderStyle;
  private readonly filePath?: string;
  private readonly chartOpts?: BlockOptions;
  private readonly foldLine?: number;
  private readonly isCollapsedBlock: boolean;

  constructor(
    source: string,
    theme: MermaidTheme,
    config: MermaidWidgetConfig = {},
  ) {
    super();
    this.source = source;
    this.theme = theme;
    this.style = getMermaidRenderStyle();
    this.filePath = config.filePath;
    this.chartOpts = config.chartOpts;
    this.foldLine = config.foldLine;
    this.isCollapsedBlock = config.isCollapsedBlock === true;
    const cached = peekMermaidSvg(theme, source, this.style);
    this.settled = !!(cached && (cached.svg || cached.error));
  }

  private get heightKey(): string {
    return `mermaid:${this.style}:${this.theme}:${fastWidgetHash(this.source)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    return remembered > 0 ? remembered : 220;
  }

  eq(other: MermaidWidget): boolean {
    // Rebuild widget when theme, style, or collapsed toolbar state changes.
    return (
      other.source === this.source &&
      other.theme === this.theme &&
      other.style === this.style &&
      other.filePath === this.filePath &&
      other.settled === this.settled &&
      other.foldLine === this.foldLine &&
      other.isCollapsedBlock === this.isCollapsedBlock
    );
  }

  /** Expands the collapsed Mermaid fence in place and places the caret on the first body line. */
  private expandSource(view: EditorView | undefined, wrap: HTMLElement): void {
    const v = resolveEditorView(view, wrap);
    if (!v || !this.foldLine || this.foldLine < 1 || this.foldLine > v.state.doc.lines) {
      return;
    }
    const openLine = v.state.doc.line(this.foldLine);
    const bodyLine =
      this.foldLine + 1 <= v.state.doc.lines
        ? v.state.doc.line(this.foldLine + 1)
        : openLine;
    v.dispatch({
      selection: { anchor: bodyLine.from },
      effects: toggleMermaidFoldEffect.of({
        line: this.foldLine,
        collapsed: false,
      }),
    });
    v.focus();
  }

  /** Attaches the subtle top-right hover action bar (Source / Copy) on collapsed Mermaid diagrams. */
  private attachHoverActions(wrap: HTMLElement, view?: EditorView): void {
    if (!this.isCollapsedBlock) return;
    const zh = chartWidgetZh(this.chartOpts);
    const bar = document.createElement('div');
    bar.className = 'cm-mermaid-actions';

    if (this.foldLine && this.foldLine > 0) {
      const srcBtn = document.createElement('button');
      srcBtn.type = 'button';
      srcBtn.className = 'cm-mermaid-action-btn cm-mermaid-source-btn';
      srcBtn.textContent = zh ? '</> 源码' : '</> Source';
      srcBtn.title = zh ? '展开 Mermaid 源码' : 'Expand Mermaid source';
      srcBtn.setAttribute('aria-label', srcBtn.title);
      srcBtn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      srcBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.expandSource(view, wrap);
      });
      bar.appendChild(srcBtn);
    }

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'cm-mermaid-action-btn cm-mermaid-copy-btn';
    const copyLabel = zh ? '复制' : 'Copy';
    const copiedLabel = zh ? '已复制 ✓' : 'Copied ✓';
    copyBtn.textContent = copyLabel;
    copyBtn.title = zh ? '复制 Mermaid 源码' : 'Copy Mermaid source';
    copyBtn.setAttribute('aria-label', copyBtn.title);
    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    registerWidgetCleanup(wrap, () => {
      if (resetTimer) {
        clearTimeout(resetTimer);
        resetTimer = null;
      }
    });
    copyBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    copyBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      void copyPlainText(this.source)
        .then(() => {
          if (!copyBtn.isConnected) return;
          copyBtn.textContent = copiedLabel;
          if (resetTimer) clearTimeout(resetTimer);
          resetTimer = setTimeout(() => {
            resetTimer = null;
            if (copyBtn.isConnected) copyBtn.textContent = copyLabel;
          }, 1500);
        })
        .catch(() => {});
    });
    bar.appendChild(copyBtn);

    wrap.appendChild(bar);
  }

  toDOM(view?: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--mermaid';
    wrap.contentEditable = 'false';
    const clickZoom = chartClickToZoomEnabled(this.chartOpts);
    if (clickZoom) wrap.classList.add('cm-live-block--chart-zoomable');
    const canExpand = this.isCollapsedBlock && Boolean(this.foldLine && this.foldLine > 0);
    const onExpand = canExpand ? () => this.expandSource(view, wrap) : undefined;
    const cached = peekMermaidSvg(this.theme, this.source, this.style);
    if (cached?.svg) {
      wrap.innerHTML = cached.svg;
      bindMermaidInteractions(wrap, cached.bindFunctions);
      if (clickZoom) {
        const zoomBtn = document.createElement('button');
        zoomBtn.type = 'button';
        zoomBtn.className = 'cm-mermaid-zoom-btn';
        zoomBtn.title = '放大查看 / Zoom';
        zoomBtn.setAttribute('aria-label', 'Zoom diagram');
        zoomBtn.textContent = '⤢';
        zoomBtn.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
        });
        zoomBtn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          openMermaidZoomOverlay(wrap, chartWidgetZh(this.chartOpts));
        });
        wrap.appendChild(zoomBtn);
      }
      this.attachHoverActions(wrap, view);
      bindChartWidgetInteractions(
        wrap,
        this.source,
        this.chartOpts,
        () => openMermaidZoomOverlay(wrap, chartWidgetZh(this.chartOpts)),
        this.filePath,
        { onExpandSource: onExpand },
      );
    } else if (cached?.error) {
      wrap.classList.add('cm-live-block--broken');
      wrap.textContent = `Mermaid: ${cached.error}`;
      this.attachHoverActions(wrap, view);
      wrap.addEventListener('mousedown', (ev) => {
        if ((ev.target as Element | null)?.closest?.('button')) return;
        if (ev.button === 0 || ev.button === 2) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      });
      if (onExpand) {
        wrap.addEventListener('click', (ev) => {
          if ((ev.target as Element | null)?.closest?.('button')) return;
          ev.preventDefault();
          ev.stopPropagation();
          onExpand();
        });
      }
    } else {
      wrap.textContent = '⌛ Rendering Mermaid…';
      this.attachHoverActions(wrap, view);
      wrap.addEventListener('mousedown', (ev) => {
        if ((ev.target as Element | null)?.closest?.('button')) return;
        if (ev.button === 0 || ev.button === 2) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      });
      // Only widgets CodeMirror actually mounted reach toDOM(), so this is
      // the viewport gate: off-screen diagrams are never queued. `front`
      // keeps a freshly scrolled-into-view diagram ahead of any background
      // work from the preview pane.
      void renderMermaidCached(this.theme, this.source, { front: true, style: this.style }).then(() => {
        // Ask the field to recompute now that the SVG cache is filled. We
        // can't hold an EditorView here (block decorations live in a state
        // field, built without a view), so signal via a window event that
        // the companion relayout plugin turns into a `relayoutEffect`.
        scheduleRelayout();
      });
    }
    if (this.settled) {
      observeWidgetHeight(this.heightKey, wrap);
    }
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(ev: Event): boolean {
    const target = ev.target as Element | null;
    if (target?.closest?.('.cm-mermaid-zoom-btn, .cm-mermaid-actions')) return true;
    if (
      ev.type === 'mousedown' ||
      ev.type === 'click' ||
      ev.type === 'dblclick' ||
      ev.type === 'contextmenu'
    ) {
      return !target?.closest?.('a');
    }
    return false;
  }
}

// v4.10 issue #163 — ```plantuml fence rendered via the configured PlantUML
// server (opt-in; see lib/plantuml.ts for the privacy story). Same reveal
// model as mermaid/tables: cursor inside → source. The <img> reports its
// final size only after load, so onload nudges the relayout plugin to make
// CM re-measure the block height.
class PlantumlWidget extends WidgetType {
  readonly source: string;
  readonly url: string;

  constructor(source: string, url: string) {
    super();
    this.source = source;
    this.url = url;
  }
  private get heightKey(): string {
    return `plantuml:${this.url}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    return remembered > 0 ? remembered : 220;
  }

  eq(other: PlantumlWidget): boolean {
    return other.source === this.source && other.url === this.url;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--plantuml';
    const img = document.createElement('img');
    img.referrerPolicy = 'no-referrer';
    img.alt = 'PlantUML diagram';
    img.src = this.url;
    img.addEventListener('load', () => {
      scheduleMeasure();
    });
    img.addEventListener('error', () => {
      wrap.classList.add('cm-live-block--broken');
      wrap.textContent = 'PlantUML render failed — check the server setting';
      scheduleMeasure();
    });
    wrap.appendChild(img);
    // #901 — Only suppress right-mousedown so right-clicking never expands code,
    // while keeping left-click able to focus/edit the PlantUML fence normally.
    wrap.addEventListener('mousedown', (ev) => {
      if (ev.button === 2) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    });
    observeWidgetHeight(this.heightKey, wrap);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(ev: Event): boolean {
    if (ev.type === 'contextmenu') return true;
    return ev instanceof MouseEvent && ev.type === 'mousedown' && ev.button === 2;
  }
}

// #363 — ```markmap fenced mindmap rendered synchronously as a vector SVG tree.
class MarkmapWidget extends WidgetType {
  readonly source: string;
  readonly chartOpts?: BlockOptions;

  constructor(source: string, chartOpts?: BlockOptions) {
    super();
    this.source = source;
    this.chartOpts = chartOpts;
  }

  private get heightKey(): string {
    return `markmap:${fastWidgetHash(this.source)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    return remembered > 0 ? remembered : 220;
  }

  eq(other: MarkmapWidget): boolean {
    return other.source === this.source;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--mermaid cm-live-block--markmap';
    if (chartClickToZoomEnabled(this.chartOpts)) {
      wrap.classList.add('cm-live-block--chart-zoomable');
    }
    wrap.innerHTML = renderMarkmapSvg(this.source);

    // #887 — graphical mindmap editor entry (hover button, double-click, and
    // the chart context menu's "Mindmap editor" item).
    const zh = chartWidgetZh(this.chartOpts);
    const openMindmapEditor = (ev?: Event) => {
      ev?.preventDefault();
      ev?.stopPropagation();
      window.dispatchEvent(
        new CustomEvent('solomd:mindmap-open', {
          detail: {
            tabId: this.chartOpts?.getTabId?.() ?? '',
            source: this.source,
          },
        }),
      );
    };
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'cm-markmap-edit-btn';
    editBtn.textContent = zh ? '✎ 编辑思维导图' : '✎ Edit Mindmap';
    editBtn.title = zh ? '在图形化思维导图编辑器中打开' : 'Open in the graphical mindmap editor';
    editBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    editBtn.addEventListener('click', openMindmapEditor);
    wrap.appendChild(editBtn);
    wrap.addEventListener('dblclick', (ev) => {
      if ((ev.target as Element | null)?.closest?.('a, button')) return;
      openMindmapEditor(ev);
    });

    bindChartWidgetInteractions(
      wrap,
      this.source,
      this.chartOpts,
      () => openMermaidZoomOverlay(wrap, chartWidgetZh(this.chartOpts)),
      undefined,
      () => openMindmapEditor(),
    );
    observeWidgetHeight(this.heightKey, wrap);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(ev: Event): boolean {
    const target = ev.target as Element | null;
    if (target?.closest?.('a')) return false;
    return (
      ev.type === 'mousedown' ||
      ev.type === 'click' ||
      ev.type === 'dblclick' ||
      ev.type === 'contextmenu'
    );
  }
}

// Gitee #IK9BC3 — ```excalidraw fenced scene rendered synchronously as a vector SVG.
class ExcalidrawWidget extends WidgetType {
  readonly source: string;
  readonly fenceIndex: number;
  readonly boardId: string;
  readonly opts: BlockOptions;

  constructor(source: string, fenceIndex: number, boardId: string, opts: BlockOptions) {
    super();
    this.source = source;
    this.fenceIndex = fenceIndex;
    this.boardId = boardId;
    this.opts = opts;
  }

  private get heightKey(): string {
    return `excalidraw:${fastWidgetHash(this.source)}`;
  }

  get estimatedHeight(): number {
    const remembered = getRememberedWidgetHeight(this.heightKey);
    return remembered > 0 ? remembered : 220;
  }

  eq(other: ExcalidrawWidget): boolean {
    return (
      other.source === this.source &&
      other.fenceIndex === this.fenceIndex &&
      other.boardId === this.boardId
    );
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--mermaid cm-live-block--excalidraw';
    wrap.innerHTML = renderExcalidrawSvg(this.source);

    const locale = this.opts.getBoardTheme?.().locale ?? 'en';
    const isZh = locale.toLowerCase().startsWith('zh');
    const editLabel = isZh ? '✎ 编辑画板' : '✎ Edit Excalidraw';

    const openEditor = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      window.dispatchEvent(
        new CustomEvent('solomd:excalidraw-open', {
          detail: {
            tabId: this.opts.getTabId?.() ?? '',
            fenceIndex: this.fenceIndex,
            boardId: this.boardId,
            sceneJson: this.source,
          },
        }),
      );
    };

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-excalidraw-edit-btn';
    btn.textContent = editLabel;
    btn.title = editLabel;
    btn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener('click', openEditor);
    wrap.appendChild(btn);

    wrap.setAttribute('role', 'button');
    wrap.setAttribute('tabindex', '0');
    wrap.title = isZh ? '点击打开 Excalidraw 交互式画板' : 'Click to edit in Excalidraw';
    wrap.addEventListener('mousedown', (ev) => {
      if (ev.button === 0 || ev.button === 2) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    });
    wrap.addEventListener('click', openEditor);
    wrap.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') openEditor(ev);
    });
    // #898 — Right-click context menu for Excalidraw (Zoom / Copy as Image / Edit).
    wrap.addEventListener('contextmenu', (ev) => {
      const svg = wrap.querySelector('svg');
      openChartContextMenu(ev, {
        zh: isZh,
        hasSvg: !!svg,
        onZoom: () => openMermaidZoomOverlay(wrap, isZh),
        onCopy: () => {
          if (svg) void copyDiagramSvgToClipboard(svg, isZh);
        },
        onEdit: () => openEditor(ev),
      });
    });

    observeWidgetHeight(this.heightKey, wrap);
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = noteEmbedCleanupFns.get(dom);
    if (cleanup) {
      cleanup();
      noteEmbedCleanupFns.delete(dom);
    }
    unobserveWidgetHeight(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

// v4.6 F7 — ```tldraw fenced whiteboard. Unlike mermaid (which collapses only
// when the cursor leaves), the board ALWAYS replaces the fence: the JSON is
// never meant to be hand-edited. The widget mounts a LIVE tldraw editor via the
// dynamic-import adapter (tldraw-runtime.ts) so the rest of the app compiles
// without the dep. Edits debounce 350ms inside the adapter, then splice ONLY
// the fence body back through the writeback callback (→ tabs.setContent),
// exactly like Tolaria's onSnapshotChange → tldrawMarkdown round-trip.
// Track boardIds currently open in inline edit mode so writebacks from user
// strokes (`onSnapshotChange -> tabs.setContent -> CM rebuild`) reuse the live
// mounted TldrawWidget instead of destroying it mid-stroke and reverting to preview.
const activeEditingBoards = new Set<string>();

class TldrawWidget extends WidgetType {
  private readonly boardId: string;
  private readonly height: string;
  private readonly width: string;
  private readonly snapshot: string;
  private readonly opts: BlockOptions;

  constructor(
    boardId: string,
    height: string,
    width: string,
    snapshot: string,
    opts: BlockOptions,
  ) {
    super();
    this.boardId = boardId;
    this.height = height;
    this.width = width;
    this.snapshot = snapshot;
    this.opts = opts;
  }

  eq(other: TldrawWidget): boolean {
    if (
      other.boardId !== this.boardId ||
      other.height !== this.height ||
      other.width !== this.width
    ) {
      return false;
    }
    if (activeEditingBoards.has(this.boardId)) return true;
    return other.snapshot === this.snapshot;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-live-block cm-live-block--tldraw';
    wrap.setAttribute('data-board-id', this.boardId);
    const card = document.createElement('div');
    card.className = 'cm-tldraw-card';
    const h = parseInt(this.height, 10);
    card.style.minHeight = `${Math.min(260, Number.isFinite(h) && h > 0 ? h : 240)}px`;
    if (this.width) card.style.maxWidth = `${this.width}px`;
    wrap.appendChild(card);

    const theme: BoardThemeTokens = this.opts.getBoardTheme?.() ?? {
      colorScheme: 'light',
      locale: 'en',
    };
    const isZh = (theme.locale || '').toLowerCase().startsWith('zh');
    const strings = this.opts.getBoardStrings?.() ?? {
      loading: 'Loading whiteboard…',
      openFull: 'Open fullscreen',
      loadFailed: 'Whiteboard failed to load',
    };

    const toolbar = document.createElement('div');
    toolbar.className = 'cm-tldraw-toolbar';
    const editBtn = document.createElement('button');
    editBtn.className = 'cm-tldraw-fullscreen';
    editBtn.type = 'button';
    editBtn.textContent = isZh ? '✎ 编辑白板' : '✎ Edit';
    editBtn.title = isZh ? '点击进入白板编辑状态' : 'Enter whiteboard edit mode';
    editBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });

    const fullBtn = document.createElement('button');
    fullBtn.className = 'cm-tldraw-fullscreen';
    fullBtn.type = 'button';
    fullBtn.title = strings.openFull;
    fullBtn.setAttribute('aria-label', strings.openFull);
    fullBtn.textContent = '⛶';
    fullBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });

    toolbar.append(editBtn, fullBtn);
    card.appendChild(toolbar);

    const surface = document.createElement('div');
    surface.className = 'cm-tldraw-surface cm-tldraw-surface--preview';
    card.appendChild(surface);

    const boardId = this.boardId;
    let currentSnapshot = this.snapshot;
    let destroyed = false;
    let editing = false;

    const destroyLiveHandle = () => {
      const handle = (wrap as unknown as { __boardHandle?: { destroy(): void } }).__boardHandle;
      if (handle) {
        try {
          handle.destroy();
        } catch {
          /* already gone */
        }
        (wrap as unknown as { __boardHandle?: unknown }).__boardHandle = undefined;
      }
      try {
        (window as any).__solomdBoards?.delete(boardId);
      } catch {
        /* dev-only */
      }
    };

    // #921 — Pressing Esc while a live whiteboard is in edit mode exits back to
    // static preview (deferring when any modal dialog is open or the user is
    // actively typing inside a shape label / unrelated input).
    const onEditEscape = (ev: KeyboardEvent) => {
      if (!editing || destroyed) return;
      if (ev.key !== 'Escape' || ev.isComposing || ev.keyCode === 229) return;
      if (ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body) {
        const tag = active.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || active.isContentEditable) {
          return;
        }
        if (!wrap.contains(active)) return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      renderStaticPreview();
    };

    const renderStaticPreview = () => {
      editing = false;
      activeEditingBoards.delete(boardId);
      window.removeEventListener('keydown', onEditEscape, true);
      destroyLiveHandle();
      card.style.height = '';
      surface.className = 'cm-tldraw-surface cm-tldraw-surface--preview';
      editBtn.textContent = isZh ? '✎ 编辑白板' : '✎ Edit';
      editBtn.title = isZh ? '点击进入白板编辑状态' : 'Enter whiteboard edit mode';
      surface.innerHTML = '';
      const loading = document.createElement('div');
      loading.className = 'cm-tldraw-loading';
      loading.textContent = strings.loading;
      surface.appendChild(loading);
      void import('./tldraw-runtime')
        .then(({ boardToSvg }) => boardToSvg(currentSnapshot, theme))
        .then((svg) => {
          if (destroyed || editing) return;
          surface.innerHTML = '';
          if (svg) {
            surface.innerHTML = svg;
          } else {
            const empty = document.createElement('div');
            empty.className = 'cm-tldraw-loading';
            empty.textContent = isZh ? '空白画板 — 双击或点击「编辑白板」开始绘制' : 'Empty whiteboard — double-click or click Edit to draw';
            surface.appendChild(empty);
          }
          scheduleMeasure();
        })
        .catch(() => {
          if (destroyed || editing) return;
          surface.innerHTML = '';
          const fallback = document.createElement('div');
          fallback.className = 'cm-tldraw-loading';
          fallback.textContent = isZh ? '点击「编辑白板」开始绘制' : 'Click Edit to open whiteboard';
          surface.appendChild(fallback);
        });
    };

    const enterEditMode = () => {
      if (editing || destroyed) return;
      editing = true;
      activeEditingBoards.add(boardId);
      window.addEventListener('keydown', onEditEscape, true);
      card.style.height = `${Number.isFinite(h) && h > 0 ? h : 520}px`;
      surface.className = 'cm-tldraw-surface cm-tldraw-surface--editing';
      editBtn.textContent = isZh ? '✓ 完成' : '✓ Done';
      editBtn.title = isZh ? '退出白板编辑状态（Esc）' : 'Exit whiteboard edit mode (Esc)';
      surface.innerHTML = '';

      const placeholder = document.createElement('div');
      placeholder.className = 'cm-tldraw-loading';
      const spinner = document.createElement('span');
      spinner.className = 'cm-tldraw-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      const loadingLabel = document.createElement('span');
      loadingLabel.textContent = strings.loading;
      placeholder.append(spinner, loadingLabel);
      surface.appendChild(placeholder);

      void import('./tldraw-runtime')
        .then(({ mountBoard }) =>
          mountBoard(surface, {
            snapshot: currentSnapshot,
            theme,
            onSnapshotChange: (snapshotJson) => {
              currentSnapshot = snapshotJson;
              this.opts.onBoardEdit?.(boardId, snapshotJson);
            },
          }),
        )
        .then((handle) => {
          if (destroyed || !editing) {
            handle.destroy();
            return;
          }
          placeholder.remove();
          (wrap as unknown as { __boardHandle?: unknown }).__boardHandle = handle;
          try {
            const reg = ((window as any).__solomdBoards ||= new Map<string, unknown>());
            reg.set(boardId, handle);
          } catch {
            /* dev-only */
          }
        })
        .catch((e) => {
          placeholder.className = 'cm-tldraw-loading cm-live-block--broken';
          placeholder.textContent = `${strings.loadFailed}: ${(e as Error).message}`;
        });
    };

    editBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (editing) renderStaticPreview();
      else enterEditMode();
    });

    fullBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const handle = (wrap as unknown as { __boardHandle?: { getSnapshotString(): string } })
        .__boardHandle;
      const snap = handle?.getSnapshotString?.() ?? currentSnapshot;
      window.dispatchEvent(
        new CustomEvent('solomd:whiteboard-open', {
          detail: {
            boardId: this.boardId,
            tabId: this.opts.getTabId?.() ?? '',
            snapshot: snap,
          },
        }),
      );
    });

    // #899 / #898 — In preview state, double-click enters edit mode, scroll
    // wheel passes cleanly to the document, and right-click shows the chart menu.
    surface.addEventListener('dblclick', (ev) => {
      if (editing) return;
      ev.preventDefault();
      ev.stopPropagation();
      enterEditMode();
    });
    wrap.addEventListener('mousedown', (ev) => {
      if (editing) return;
      if (ev.button === 2) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    });
    wrap.addEventListener('contextmenu', (ev) => {
      if (editing) return;
      const svg = surface.querySelector('svg');
      openChartContextMenu(ev, {
        zh: isZh,
        hasSvg: !!svg,
        onZoom: () => openMermaidZoomOverlay(surface, isZh),
        onCopy: () => {
          if (svg) void copyDiagramSvgToClipboard(svg, isZh);
        },
        onEdit: () => enterEditMode(),
      });
    });

    renderStaticPreview();

    (wrap as unknown as { __destroyBoard?: () => void }).__destroyBoard = () => {
      destroyed = true;
      activeEditingBoards.delete(boardId);
      window.removeEventListener('keydown', onEditEscape, true);
      destroyLiveHandle();
    };

    return wrap;
  }

  destroy(dom: HTMLElement): void {
    // CM calls destroy() when the widget DOM is removed (relayout / unmount).
    // Tear down the tldraw React root so we don't leak an editor per relayout.
    (dom as unknown as { __destroyBoard?: () => void }).__destroyBoard?.();
  }

  // The board owns all pointer/keyboard interaction inside its canvas — let
  // those events through to tldraw rather than routing them to CodeMirror.
  ignoreEvent(): boolean {
    return true;
  }
}

interface BlockOptions {
  /** Workspace context for resolving relative image paths. */
  getImageRoot?: () => string | null;
  /** Active note's filesystem path so relative paths resolve to its dir. */
  getFilePath?: () => string | undefined;
  /** Theme/locale tokens handed to a mounted tldraw board (F7). */
  getBoardTheme?: () => BoardThemeTokens;
  /** Active tab id — the fullscreen overlay writes edits back to it (F7). */
  getTabId?: () => string;
  /**
   * F7 writeback: a whiteboard's snapshot changed. `snapshotJson` is the fresh
   * pretty-printed body to splice into the ```tldraw fence with `boardId`.
   */
  onBoardEdit?: (boardId: string, snapshotJson: string) => void;
  /**
   * F7 i18n: localized strings for the inline board chrome (loading text,
   * fullscreen button tooltip, load-failure prefix). Optional — sensible
   * English fallbacks are used when absent so the widget never shows a raw key.
   */
  getBoardStrings?: () => { loading: string; openFull: string; loadFailed: string };
  /**
   * #354 — Mermaid theme for the current app theme ('dark' for any dark
   * theme). Absent → 'default'. A change takes effect on the next rebuild;
   * the editor dispatches a relayout when the theme changes.
   */
  getMermaidTheme?: () => 'dark' | 'default';
  /** v4.10 #163 — PlantUML opt-in + server; absent/disabled → fences stay source. */
  getPlantuml?: () => { enabled: boolean; server: string };
  /**
   * #353 "Always show Markdown markers": the source stays visible whatever the
   * caret does, so nothing collapses and nothing jumps when a line is clicked.
   * Images still render, as a block below their own (visible) source line;
   * tables, math, HTML blocks and diagrams keep their source. tldraw boards
   * are unaffected — they never reveal source anyway.
   */
  keepSource?: () => boolean;
  /**
   * #605 "Pure WYSIWYG" (`hideActiveLineMarkers && !alwaysShowMarkers`):
   * hovering, clicking, moving the cursor, or selecting text never reveals raw
   * Markdown syntax or `</> 源码` buttons.
   */
  pureWysiwyg?: () => boolean;
  /**
   * #978 — When `alwaysShowMarkers` is on (and not Pure WYSIWYG), show muted
   * inline Markdown markers inside rendered table cells so formatting stays
   * consistent with text outside tables and reduces jump on cell edit.
   */
  showMarkers?: () => boolean;
  /**
   * #889 — Clicking a rendered chart opens the zoom overlay. Off by default;
   * the right-click menu always offers zoom / copy / edit.
   */
  chartClickToZoom?: () => boolean;
}

function buildBlockDecorations(
  state: EditorState,
  opts: BlockOptions,
  revealedSvgLines?: Array<[number, number]>,
): DecorationSet {
        const builder = new RangeSetBuilder<Decoration>();
        const sel = state.selection.main;
        const cursorLine = state.doc.lineAt(sel.from).number;
        const cursorLineEnd = state.doc.lineAt(sel.to).number;
        const keepSource = opts.keepSource?.() === true;
        const pureWysiwyg = !keepSource && opts.pureWysiwyg?.() === true;
        const showTableMarkers = !pureWysiwyg && opts.showMarkers?.() === true;

        // Single pass over the whole doc — for each line, decide:
        //   * is it a standalone image line we should replace? (1 line)
        //   * is it the start of a table block we should collapse? (N lines)
        // Tables are walked as ranges so we don't double-iterate. (We walk
        // the full doc, not just the viewport: block decorations come from a
        // state field, which has no viewport — and CM only renders the
        // visible slice anyway, so this stays cheap.)
        const doc = state.doc;
        const lastLine = doc.lines;
        let excalidrawFenceIndex = 0;
        const sourceLines = Array.from(
          { length: lastLine },
          (_, index) => doc.line(index + 1).text,
        );
        // #457 / #1023 — every line scan below (raw HTML blocks, <img> lines,
        // tables, math, inline math) must stay inert inside code blocks — both
        // fenced code blocks (in every nesting shape and past Lezer's ~3KB
        // synchronous parse horizon) and indented code blocks (4+ spaces / tab,
        // while keeping SoloMD's 4-space indented pipe-table exception #793).
        // Fence OPENING lines (`CODE_LINE_FENCE_OPEN`) stay false here so the
        // dedicated ```mermaid / ```plantuml / ```tldraw / ```markmap /
        // ```excalidraw handlers below still match on them, and are skipped
        // before the table / inline-math scans.
        const codeLines = getMarkdownCodeLines(doc);
        const fenceBody: boolean[] = Array.from(
          codeLines,
          (kind) => kind === CODE_LINE_FENCE_BODY || kind === CODE_LINE_INDENTED,
        );
        const imageRefs = extractImageReferenceDefinitions(sourceLines, fenceBody);
        let lazyDocOutline: OutlineItem[] | null = null;
        let i = 1;

        // #626 — Leading YAML frontmatter block (`---\n...\n---` on line 1).
        // Replace with a collapsible properties card when the caret is outside;
        // moving the caret into lines 1..fmEnd reveals syntax-highlighted YAML.
        if (lastLine >= 2 && sourceLines[0].trim() === '---') {
          let fmEndLine = 0;
          const scanLimit = Math.min(lastLine, 200);
          for (let ln = 2; ln <= scanLimit; ln += 1) {
            const trimmed = sourceLines[ln - 1].trim();
            if (trimmed === '---' || trimmed === '...') {
              fmEndLine = ln;
              break;
            }
          }
          if (fmEndLine >= 2) {
            const cursorInside =
              keepSource ||
              (!pureWysiwyg &&
                ((cursorLine >= 1 && cursorLine <= fmEndLine) ||
                  (cursorLineEnd >= 1 && cursorLineEnd <= fmEndLine)));
            if (!cursorInside) {
              const blockFrom = doc.line(1).from;
              const blockTo = doc.line(fmEndLine).to;
              const yamlBody = sourceLines.slice(1, fmEndLine - 1).join('\n');
              const editPos = fmEndLine >= 2 ? doc.line(2).from : blockFrom;
              builder.add(
                blockFrom,
                blockTo,
                Decoration.replace({
                  widget: new FrontmatterWidget(yamlBody, editPos),
                  block: true,
                }),
              );
            }
            i = fmEndLine + 1;
          }
        }

        while (i <= lastLine) {
          const line = doc.line(i);

          // Fence body (or closing fence): the content is code, never
          // live-renderable markdown — skip every scan below.
          if (fenceBody[i - 1]) {
            i += 1;
            continue;
          }

          // #836 — Standalone `[TOC]` line renders as a clickable Table of
          // Contents block in Live Edit while the caret is outside the line.
          if (/^\s*\[toc\]\s*$/i.test(line.text)) {
            const cursorInside =
              keepSource ||
              (!pureWysiwyg && (cursorLine === i || cursorLineEnd === i));
            if (!cursorInside) {
              if (!lazyDocOutline) {
                lazyDocOutline = extractOutline(sourceLines.join('\n'));
              }
              builder.add(
                line.from,
                line.to,
                Decoration.replace({
                  widget: new TocBlockWidget(lazyDocOutline),
                  block: true,
                }),
              );
            }
            i += 1;
            continue;
          }

          // #837 — Standalone Obsidian note / block embed line (`![[Note]]`,
          // `![[Note#^id]]`, `![[Note#Heading]]`, `![[E:/.../Note.md]]`).
          // Image embeds (`![[pic.png]]`) are excluded by `isNoteEmbedTarget`
          // and continue flowing to `ImageWidget` below.
          const noteEmbedMatch = /^\s*!\[\[([^\[\]\n]+?)\]\]\s*$/.exec(line.text);
          if (noteEmbedMatch && isNoteEmbedTarget(noteEmbedMatch[1])) {
            const cursorInside =
              keepSource ||
              (!pureWysiwyg && (cursorLine === i || cursorLineEnd === i));
            if (!cursorInside) {
              builder.add(
                line.from,
                line.to,
                Decoration.replace({
                  widget: new NoteEmbedWidget(noteEmbedMatch[1], opts.getFilePath?.()),
                  block: true,
                }),
              );
            }
            i += 1;
            continue;
          }

          // Raw block HTML (`<div>…</div>`, `<details>`, `<svg>…</svg>`, HTML tables, etc.).
          // Preview.vue has always rendered this through markdown-it, but live
          // edit previously left the tags visible. Collapse the complete block
          // while the caret is outside; entering or clicking it reveals the source again.
          const htmlEndIndex = findHtmlBlockEnd(sourceLines, i - 1);
          if (htmlEndIndex !== null) {
            const endI = htmlEndIndex + 1;
            const isSvgBlock = /^\s*<svg\b/i.test(line.text);
            const caretInBlock =
              (cursorLine >= i && cursorLine <= endI) ||
              (cursorLineEnd >= i && cursorLineEnd <= endI);
            const cursorInside =
              keepSource ||
              (isSvgBlock ? caretInBlock : !pureWysiwyg && caretInBlock);
            const blockFrom = line.from;
            const blockTo = doc.line(endI).to;
            if (!cursorInside) {
              const source = doc.sliceString(blockFrom, blockTo);
              builder.add(
                blockFrom,
                blockTo,
                Decoration.replace({
                  widget: new HtmlBlockWidget(
                    source,
                    opts.getImageRoot?.() ?? null,
                    opts.getFilePath?.(),
                    i,
                  ),
                  block: true,
                }),
              );
              i = endI + 1;
              continue;
            }
            // When "always show Markdown markers" (`keepSource`) is enabled, keep
            // `<svg>` source editable while rendering the live SVG right below it.
            if (isSvgBlock) {
              if (keepSource) {
                builder.add(blockTo, blockTo, Decoration.widget({
                  widget: new HtmlBlockWidget(doc.sliceString(blockFrom, blockTo), opts.getImageRoot?.() ?? null, opts.getFilePath?.(), i),
                  block: true,
                  side: 1,
                }));
              } else {
                revealedSvgLines?.push([i, endI]);
              }
              i = endI + 1;
              continue;
            }
            // #732 — When the cursor is inside a multi-line HTML wrapper (such
            // as `<div align="center">…</div>` at the top of a README), do NOT
            // skip lines `i+1..endI` — let inner Markdown images/badges/tables
            // still render their live widgets instead of staying raw text.
            i += 1;
            continue;
          }

          // Standalone HTML `<img ...>` line (#446 / #561 / #605).
          // Keep the source line visible above the rendered image by default,
          // or replace the line completely when Pure WYSIWYG (`pureWysiwyg`) is on.
          if (/^\s*<img\b[^>]*>\s*$/i.test(line.text)) {
            const imgHtmlWidget = new HtmlBlockWidget(
              line.text,
              opts.getImageRoot?.() ?? null,
              opts.getFilePath?.(),
              i,
            );
            if (pureWysiwyg) {
              builder.add(
                line.from,
                line.to,
                Decoration.replace({ widget: imgHtmlWidget, block: true }),
              );
            } else {
              builder.add(
                line.to,
                line.to,
                Decoration.widget({ widget: imgHtmlWidget, block: true, side: 1 }),
              );
            }
            i += 1;
            continue;
          }

          // #506 / #561 / #605 — Standalone Markdown image line (`![alt](url)`,
          // `[![alt](img)](link)`, `![[1] alt](url)`, `![alt](<url>)`,
          // `![alt][ref]`, etc.). Keep the Markdown source line visible above
          // the rendered image widget unless Pure WYSIWYG (`pureWysiwyg`) is on.
          const lineImages = findMarkdownImagesInLine(line.text, imageRefs);
          const isStandaloneImage =
            lineImages.length === 1 &&
            line.text.slice(0, lineImages[0].start).trim() === '' &&
            line.text.slice(lineImages[0].end).trim() === '';
          if (isStandaloneImage) {
            const imgSpan = lineImages[0];
            const root = opts.getImageRoot?.() ?? null;
            const filePath = opts.getFilePath?.();
            const src = resolveImageSrc(imgSpan.src, root, filePath);
            const localPath = resolveImagePath(imgSpan.src, root, filePath);
            const fallbackPaths = resolveImageFallbackPaths(imgSpan.src, root, filePath);
            const fallbackSrcs = resolveImageFallbackSrcs(imgSpan.src, root, filePath);
            const needsFallback = isLocalImagePath(localPath);
            const imageWidget = new ImageWidget(
              src,
              imgSpan.alt,
              needsFallback ? localPath : null,
              i,
              false,
              imgSpan.width ?? null,
              imgSpan.height ?? null,
              fallbackSrcs,
              fallbackPaths,
            );
            if (pureWysiwyg) {
              builder.add(
                line.from,
                line.to,
                Decoration.replace({ widget: imageWidget, block: true }),
              );
            } else {
              builder.add(
                line.to,
                line.to,
                Decoration.widget({ widget: imageWidget, block: true, side: 1 }),
              );
            }
            i += 1;
            continue;
          }

          // v4.3.0 issue #57a / #433 — block math (`$$…$$` or `\[…\]`).
          // Recognise either inline `$$E=mc^2$$` / `\[E=mc^2\]` on a single
          // line OR a multi-line block opened with `$$` / `\[` and closed with
          // `$$` / `\]`. We only collapse if the cursor is outside (or pureWysiwyg is on).
          const trimmedLine = line.text.trim();
          const mathKind = classifyDisplayMathLine(trimmedLine, true);
          if (mathKind) {
            const isBracket = trimmedLine.startsWith('\\[');
            // Single-line `$$ ... $$` or `\[ ... \]`?
            if (mathKind === 'single') {
              // Always keep math source editable while the cursor is inside it
              // (even in Pure WYSIWYG mode) so typing or pressing Enter never
              // traps IME composition against an atomic `block: true` widget.
              const cursorInside =
                keepSource || cursorLine === i || cursorLineEnd === i;
              if (!cursorInside) {
                builder.add(
                  line.from,
                  line.to,
                  Decoration.replace({
                    widget: new MathWidget(line.text),
                    block: true,
                  }),
                );
              }
              i += 1;
              continue;
            }
            // Multi-line block — scan forward for the closing `$$` or `\]` line.
            // Cap lookahead and stop on code fences / ATX headings so a stray
            // unclosed `$$` while editing never swallows hundreds of lines below.
            const maxMathEnd = Math.min(lastLine, i + 150);
            let endI = i + 1;
            let closedMath = false;
            while (endI <= maxMathEnd) {
              if (codeLines[endI - 1] !== CODE_LINE_NONE) {
                break;
              }
              const nextTrimmed = doc.line(endI).text.trim();
              if (/^(?:`{3,}|~{3,}|#{1,6}[ \t])/.test(nextTrimmed)) {
                break;
              }
              if (
                isBracket
                  ? endsWithUnescapedCloseBracket(nextTrimmed)
                  : endsWithUnescapedDoubleDollars(nextTrimmed)
              ) {
                closedMath = true;
                break;
              }
              endI += 1;
            }
            if (closedMath && endI <= lastLine) {
              const cursorInside =
                keepSource ||
                (cursorLine >= i && cursorLine <= endI) ||
                (cursorLineEnd >= i && cursorLineEnd <= endI);
              if (!cursorInside) {
                const blockFrom = doc.line(i).from;
                const blockTo = doc.line(endI).to;
                const source = doc.sliceString(blockFrom, blockTo);
                builder.add(
                  blockFrom,
                  blockTo,
                  Decoration.replace({
                    widget: new MathWidget(source),
                    block: true,
                  }),
                );
              }
              i = endI + 1;
              continue;
            }
          }

          // Fenced diagram blocks (`tldraw`, `mermaid`, `markmap`, `excalidraw`,
          // `plantuml`) — gated on `CODE_LINE_FENCE_OPEN` so 4-space paragraph
          // continuations like `Para\n    ```mermaid` are never mistaken for
          // fenced code blocks, and non-diagram fence opening lines skip the
          // table / image / inline-math scans below.
          if (codeLines[i - 1] === CODE_LINE_FENCE_OPEN) {
          // v4.6 F7 — ```tldraw fenced whiteboard. The fence carries
          // id/height/width attributes and a variable-length backtick run
          // (3+, grown past backticks inside the JSON). Unlike every other
          // block here there is NO cursor-inside gating: the board always
          // replaces the fence (the JSON is never hand-edited), so the canvas
          // stays mounted while you type around it.
          const tldrawOpen = /^\s*(`{3,})\s*tldraw\b([^\n]*)$/i.exec(line.text);
          if (tldrawOpen) {
            const ticks = tldrawOpen[1].length;
            const closeRe = new RegExp(`^\\s*\`{${ticks},}\\s*$`);
            let endI = i + 1;
            while (endI <= lastLine && !closeRe.test(doc.line(endI).text)) {
              endI += 1;
            }
            if (endI <= lastLine) {
              const info = `tldraw${tldrawOpen[2]}`;
              let body = '';
              for (let k = i + 1; k < endI; k++) {
                body += (k > i + 1 ? '\n' : '') + doc.line(k).text;
              }
              const fence = parseTldrawFence(info, body) ?? {
                boardId: '',
                height: TLDRAW_DEFAULT_HEIGHT,
                width: '',
                snapshot: body.trim(),
              };
              const blockFrom = doc.line(i).from;
              const blockTo = doc.line(endI).to;
              builder.add(
                blockFrom,
                blockTo,
                Decoration.replace({
                  widget: new TldrawWidget(
                    fence.boardId,
                    fence.height,
                    fence.width,
                    fence.snapshot,
                    opts,
                  ),
                  block: true,
                }),
              );
              i = endI + 1;
              continue;
            }
          }

          // v4.3.0 issue #57a / #372 — ```mermaid fenced block. Pre-render to SVG
          // via the mermaid cache; the widget waits for the SVG and asks
          // CM to rebuild decorations once ready.
          if (/^\s*(`{3,}|~{3,})\s*mermaid\s*$/i.test(line.text)) {
            let endI = i + 1;
            while (endI <= lastLine) {
              const next = doc.line(endI);
              if (/^\s*(`{3,}|~{3,})\s*$/.test(next.text)) break;
              endI += 1;
            }
            if (endI <= lastLine) {
              // Body is between the opening and closing fence.
              let body = '';
              for (let k = i + 1; k < endI; k++) {
                body += (k > i + 1 ? '\n' : '') + doc.line(k).text;
              }
              const blockFrom = doc.line(i).from;
              const blockTo = doc.line(endI).to;
              // #522 — no render kick-off here. This loop covers the whole
              // document (state fields have no viewport), so calling it
              // once per fence meant every diagram rendered on open. The
              // widget's toDOM() starts the render for visible blocks only.
              const mermaidTheme = opts.getMermaidTheme?.() ?? 'default';
              const foldMap = state.field(mermaidFoldState, false);
              const foldOverride = foldMap?.get(i);
              // #530 / #536 — Keep Mermaid source folded when the cursor merely
              // lands on or passes through the fence boundaries (line `i` or `endI`)
              // so arrow-key navigation never causes the page to jump. Only expand
              // when manually unfolded via the `+` button (`foldOverride === false`),
              // when `keepSource` is true, or when selection is strictly on an
              // inner body line (`i + 1 .. endI - 1`, e.g. right after `/mermaid`).
              const cursorInsideBody =
                !pureWysiwyg &&
                ((cursorLine >= i + 1 && cursorLine < endI) ||
                  (cursorLineEnd >= i + 1 && cursorLineEnd < endI));
              const defaultCollapsed = !keepSource;
              const collapsed = pureWysiwyg
                ? true
                : cursorInsideBody
                  ? false
                  : foldOverride !== undefined
                    ? foldOverride
                    : defaultCollapsed;
              if (collapsed) {
                // Replace the entire fence block (including the opening ` ```mermaid `
                // header line) so collapsed diagrams render cleanly without an
                // orphaned code-block header bar; hover reveals lightweight
                // `</> Source` and `Copy` controls matching the live table UX.
                builder.add(
                  blockFrom,
                  blockTo,
                  Decoration.replace({
                    widget: new MermaidWidget(body, mermaidTheme, {
                      filePath: opts.getFilePath?.(),
                      chartOpts: opts,
                      foldLine: pureWysiwyg ? undefined : i,
                      isCollapsedBlock: true,
                    }),
                    block: true,
                  }),
                );
              } else {
                // #372 / #530 — When expanded, show the inline `−` collapse toggle
                // on the opening fence, keep the Mermaid code block editable, and
                // render the live Mermaid diagram directly below the closing fence.
                if (!pureWysiwyg) {
                  builder.add(
                    blockFrom,
                    blockFrom,
                    Decoration.widget({
                      widget: new MermaidFoldToggleWidget(i, endI, false),
                      side: -1,
                    }),
                  );
                }
                builder.add(
                  blockTo,
                  blockTo,
                  Decoration.widget({
                    widget: new MermaidWidget(body, mermaidTheme, {
                      filePath: opts.getFilePath?.(),
                      chartOpts: opts,
                    }),
                    block: true,
                    side: 1,
                  }),
                );
              }
              i = endI + 1;
              continue;
            }
          }

          // #363 — ```markmap / ```mm fenced mindmap block.
          if (/^\s*(`{3,}|~{3,})\s*(markmap|mm)\s*$/i.test(line.text)) {
            let endI = i + 1;
            while (endI <= lastLine) {
              const next = doc.line(endI);
              if (/^\s*(`{3,}|~{3,})\s*$/.test(next.text)) break;
              endI += 1;
            }
            if (endI <= lastLine) {
              let body = '';
              for (let k = i + 1; k < endI; k++) {
                body += (k > i + 1 ? '\n' : '') + doc.line(k).text;
              }
              const blockFrom = doc.line(i).from;
              const blockTo = doc.line(endI).to;
              const foldMap = state.field(mermaidFoldState, false);
              const foldOverride = foldMap?.get(i);
              const cursorInsideBody =
                !pureWysiwyg &&
                ((cursorLine >= i + 1 && cursorLine < endI) ||
                  (cursorLineEnd >= i + 1 && cursorLineEnd < endI));
              const defaultCollapsed = !keepSource;
              const collapsed = pureWysiwyg
                ? true
                : cursorInsideBody
                  ? false
                  : foldOverride !== undefined
                    ? foldOverride
                    : defaultCollapsed;
              if (!pureWysiwyg) {
                builder.add(
                  blockFrom,
                  blockFrom,
                  Decoration.widget({
                    widget: new MermaidFoldToggleWidget(i, endI, collapsed),
                    side: -1,
                  }),
                );
              }
              if (collapsed) {
                const bodyFrom =
                  pureWysiwyg || i + 1 > endI ? blockFrom : doc.line(i + 1).from;
                builder.add(
                  bodyFrom,
                  blockTo,
                  Decoration.replace({
                    widget: new MarkmapWidget(body, opts),
                    block: true,
                  }),
                );
              } else {
                builder.add(
                  blockTo,
                  blockTo,
                  Decoration.widget({
                    widget: new MarkmapWidget(body, opts),
                    block: true,
                    side: 1,
                  }),
                );
              }
              i = endI + 1;
              continue;
            }
          }

          // Gitee #IK9BC3 — ```excalidraw fenced drawing block.
          const excalidrawOpen = /^\s*(`{3,}|~{3,})\s*(excalidraw(?:\b[^\n]*)?)$/i.exec(line.text);
          if (excalidrawOpen) {
            const openTicks = excalidrawOpen[1];
            const closeRe = new RegExp(`^\\s*\\${openTicks[0]}{${openTicks.length},}\\s*$`);
            let endI = i + 1;
            while (endI <= lastLine) {
              const next = doc.line(endI);
              if (closeRe.test(next.text)) break;
              endI += 1;
            }
            if (endI <= lastLine) {
              const curExcalidrawIdx = excalidrawFenceIndex++;
              const boardId = extractExcalidrawFenceId(excalidrawOpen[2]);
              let body = '';
              for (let k = i + 1; k < endI; k++) {
                body += (k > i + 1 ? '\n' : '') + doc.line(k).text;
              }
              const blockFrom = doc.line(i).from;
              const blockTo = doc.line(endI).to;
              const foldMap = state.field(mermaidFoldState, false);
              const foldOverride = foldMap?.get(i);
              const defaultCollapsed = !keepSource;
              const collapsed = pureWysiwyg
                ? true
                : foldOverride !== undefined
                  ? foldOverride
                  : defaultCollapsed;
              if (!pureWysiwyg) {
                builder.add(
                  blockFrom,
                  blockFrom,
                  Decoration.widget({
                    widget: new MermaidFoldToggleWidget(i, endI, collapsed),
                    side: -1,
                  }),
                );
              }
              if (collapsed) {
                const bodyFrom =
                  pureWysiwyg || i + 1 > endI ? blockFrom : doc.line(i + 1).from;
                builder.add(
                  bodyFrom,
                  blockTo,
                  Decoration.replace({
                    widget: new ExcalidrawWidget(body, curExcalidrawIdx, boardId, opts),
                    block: true,
                  }),
                );
              } else {
                builder.add(
                  blockTo,
                  blockTo,
                  Decoration.widget({
                    widget: new ExcalidrawWidget(body, curExcalidrawIdx, boardId, opts),
                    block: true,
                    side: 1,
                  }),
                );
              }
              i = endI + 1;
              continue;
            }
          }

          // v4.10 issue #163 / #536 — ```plantuml / ```puml fence (opt-in).
          const plantumlCfg = opts.getPlantuml?.();
          if (
            plantumlCfg?.enabled &&
            plantumlCfg.server &&
            /^\s*(`{3,}|~{3,})\s*(plantuml|puml)\s*$/i.test(line.text)
          ) {
            let endI = i + 1;
            while (endI <= lastLine) {
              const next = doc.line(endI);
              if (/^\s*(`{3,}|~{3,})\s*$/.test(next.text)) break;
              endI += 1;
            }
            if (endI <= lastLine) {
              let body = '';
              for (let k = i + 1; k < endI; k++) {
                body += (k > i + 1 ? '\n' : '') + doc.line(k).text;
              }
              const blockFrom = doc.line(i).from;
              const blockTo = doc.line(endI).to;
              const foldMap = state.field(mermaidFoldState, false);
              const foldOverride = foldMap?.get(i);
              const cursorInsideBody =
                !pureWysiwyg &&
                ((cursorLine >= i + 1 && cursorLine < endI) ||
                  (cursorLineEnd >= i + 1 && cursorLineEnd < endI));
              const defaultCollapsed = !keepSource;
              const collapsed = pureWysiwyg
                ? true
                : cursorInsideBody
                  ? false
                  : foldOverride !== undefined
                    ? foldOverride
                    : defaultCollapsed;
              if (!pureWysiwyg) {
                builder.add(
                  blockFrom,
                  blockFrom,
                  Decoration.widget({
                    widget: new MermaidFoldToggleWidget(i, endI, collapsed),
                    side: -1,
                  }),
                );
              }
              if (collapsed) {
                const bodyFrom =
                  pureWysiwyg || i + 1 > endI ? blockFrom : doc.line(i + 1).from;
                builder.add(
                  bodyFrom,
                  blockTo,
                  Decoration.replace({
                    widget: new PlantumlWidget(body, plantumlSvgUrl(plantumlCfg.server, body)),
                    block: true,
                  }),
                );
              } else {
                builder.add(
                  blockTo,
                  blockTo,
                  Decoration.widget({
                    widget: new PlantumlWidget(body, plantumlSvgUrl(plantumlCfg.server, body)),
                    block: true,
                    side: 1,
                  }),
                );
              }
              i = endI + 1;
              continue;
            }
          }

          // Opening line of a non-diagram fenced code block (e.g. ```js): never
          // run table, image, or inline-math widgets on the fence info string.
          i += 1;
          continue;
          }

          // Table block — header + separator + ≥0 body rows (including inside blockquotes, #480).
          const tableQuoteDepth = quoteDepth(line.text);
          if (
            isPipeRow(line.text, tableQuoteDepth) &&
            !isSeparatorRow(line.text, tableQuoteDepth) &&
            i + 1 <= lastLine
          ) {
            const sepLine = doc.line(i + 1);
            if (isSeparatorRow(sepLine.text, tableQuoteDepth)) {
              // Walk forward as long as we keep seeing pipe rows at the same quote depth,
              // stopping if a new adjacent table (header + separator row) begins immediately.
              let endI = i + 2;
              while (endI <= lastLine) {
                const next = doc.line(endI);
                if (!isPipeRow(next.text, tableQuoteDepth)) break;
                if (
                  !isSeparatorRow(next.text, tableQuoteDepth) &&
                  endI + 1 <= lastLine &&
                  isSeparatorRow(doc.line(endI + 1).text, tableQuoteDepth)
                ) {
                  break;
                }
                endI += 1;
              }
              const tableEnd = endI - 1; // last pipe row (or separator row for header-only tables)
              if (tableEnd >= i + 1) {
                const blockFrom = doc.line(i).from;
                const blockTo = doc.line(tableEnd).to;
                const source = doc.sliceString(blockFrom, blockTo);
                // #500 / #605 — Standard and list-indented GFM tables stay rendered in
                // Live Edit mode so cells are edited in place like Excel (Nomo,
                // NoteGen, VNote, Typora). In Pure WYSIWYG mode (`pureWysiwyg`),
                // tables stay rendered at all times without the `</> 源码` button.
                const canInlineEdit = tableQuoteDepth === 0 && parseTable(source) !== null;
                const tableFoldMap = state.field(tableFoldState, false);
                const tableFoldOverride = tableFoldMap?.get(i);
                const cursorInsideTable =
                  (cursorLine >= i && cursorLine <= tableEnd) ||
                  (cursorLineEnd >= i && cursorLineEnd <= tableEnd);
                const defaultTableCollapsed =
                  !keepSource && (pureWysiwyg || canInlineEdit || !cursorInsideTable);
                const tableCollapsed = pureWysiwyg
                  ? true
                  : tableFoldOverride !== undefined
                    ? tableFoldOverride
                    : defaultTableCollapsed;
                if (tableCollapsed) {
                  builder.add(
                    blockFrom,
                    blockTo,
                    Decoration.replace({
                      widget: new TableWidget(
                        source,
                        opts.getImageRoot?.() ?? null,
                        opts.getFilePath?.(),
                        i,
                        blockFrom,
                        blockTo,
                        pureWysiwyg,
                        showTableMarkers,
                      ),
                      block: true,
                    }),
                  );
                } else {
                  builder.add(
                    blockFrom,
                    blockFrom,
                    Decoration.widget({
                      widget: new TableFoldToggleWidget(i, tableEnd, false),
                      side: -1,
                    }),
                  );
                }
                i = tableEnd + 1;
                continue;
              }
            }
          }

          // #506 — When `keepSource` is enabled and this non-standalone line
          // (e.g. a list item `- ![alt](url)` or blockquote `> ![alt](url)`)
          // carries a Markdown image, render it below the source line.
          if (keepSource && lineImages.length > 0) {
            const firstImg = lineImages[0];
            const root = opts.getImageRoot?.() ?? null;
            const filePath = opts.getFilePath?.();
            const src = resolveImageSrc(firstImg.src, root, filePath);
            const localPath = resolveImagePath(firstImg.src, root, filePath);
            const fallbackPaths = resolveImageFallbackPaths(firstImg.src, root, filePath);
            const fallbackSrcs = resolveImageFallbackSrcs(firstImg.src, root, filePath);
            const needsFallback = isLocalImagePath(localPath);
            builder.add(
              line.to,
              line.to,
              Decoration.widget({
                widget: new ImageWidget(
                  src,
                  firstImg.alt,
                  needsFallback ? localPath : null,
                  i,
                  false,
                  firstImg.width ?? null,
                  firstImg.height ?? null,
                  fallbackSrcs,
                  fallbackPaths,
                ),
                block: true,
                side: 1,
              }),
            );
            i += 1;
            continue;
          }

          // v4.5.5 / #506 / #605 — inline math (`$…$`) and inline / list-item /
          // blockquote images (`- ![alt](url)`, `> ![alt](url)`, inline `![alt](url)`)
          // on an otherwise-plain line.
          const inlineCursorHere =
            keepSource || (!pureWysiwyg && i >= cursorLine && i <= cursorLineEnd);
          if (!inlineCursorHere) {
            const hasMathCandidate =
              line.text.indexOf('$') !== -1 ||
              line.text.indexOf('\\(') !== -1 ||
              line.text.indexOf('\\[') !== -1;
            if (lineImages.length > 0 || hasMathCandidate) {
              const inlineSpans: Array<{ start: number; end: number; deco: Decoration }> = [];
              const root = lineImages.length > 0 ? (opts.getImageRoot?.() ?? null) : null;
              const filePath = lineImages.length > 0 ? opts.getFilePath?.() : undefined;
              for (const imgSpan of lineImages) {
                const src = resolveImageSrc(imgSpan.src, root, filePath);
                const localPath = resolveImagePath(imgSpan.src, root, filePath);
                const fallbackPaths = resolveImageFallbackPaths(imgSpan.src, root, filePath);
                const fallbackSrcs = resolveImageFallbackSrcs(imgSpan.src, root, filePath);
                const needsFallback = isLocalImagePath(localPath);
                inlineSpans.push({
                  start: imgSpan.start,
                  end: imgSpan.end,
                  deco: Decoration.replace({
                    widget: new ImageWidget(
                      src,
                      imgSpan.alt,
                      needsFallback ? localPath : null,
                      i,
                      true,
                      imgSpan.width ?? null,
                      imgSpan.height ?? null,
                      fallbackSrcs,
                      fallbackPaths,
                    ),
                  }),
                });
              }
              if (hasMathCandidate) {
                for (const mathSpan of inlineMathSpans(line.text)) {
                  const overlapsImage = lineImages.some(
                    (im) => mathSpan.start < im.end && mathSpan.end > im.start,
                  );
                  if (!overlapsImage) {
                    inlineSpans.push({
                      start: mathSpan.start,
                      end: mathSpan.end,
                      deco: Decoration.replace({
                        widget: new InlineMathWidget(mathSpan.tex, !!mathSpan.display),
                      }),
                    });
                  }
                }
              }
              inlineSpans.sort((a, b) => a.start - b.start);
              for (const item of inlineSpans) {
                builder.add(line.from + item.start, line.from + item.end, item.deco);
              }
            }
          }

          i += 1;
        }

        return builder.finish();
}

/**
 * Live-render of standalone images / tables / block-math / Mermaid in the
 * WYSIWYG "live edit" mode. Returns a StateField (block decorations are not
 * allowed from view plugins) plus a companion view plugin that turns the
 * async-Mermaid `solomd:cm-relayout` window event into a field recompute.
 */
export function liveBlocksExtension(opts: BlockOptions = {}) {
  let lastBuiltDeps = renderDepsVersion();
  let revealedSvgLines: Array<[number, number]> = [];
  const buildWithDeps = (state: EditorState) => {
    lastBuiltDeps = renderDepsVersion();
    const nextSvg: Array<[number, number]> = [];
    const deco = buildBlockDecorations(state, opts, nextSvg);
    revealedSvgLines = nextSvg;
    return deco;
  };
  const field = StateField.define<DecorationSet>({
    create: (state) => buildWithDeps(state),
    update(deco, tr) {
      // Rebuild on edits, on a relayout signal (Mermaid SVG ready), and on
      // the drag-end flush. Selection moves rebuild too (cursor entering a
      // block reveals its source), but not mid-drag — see cm-drag-aware.ts.
      const frozen = frozenFieldDuringComposition(tr, deco);
      if (frozen) return frozen;
      if (isImeSafeFlushTransaction(tr)) return buildWithDeps(tr.state);
      if (tr.docChanged) return buildWithDeps(tr.state);
      if (isDragEndTransaction(tr)) {
        if (opts.keepSource?.() === true || opts.pureWysiwyg?.() === true) {
          return deco.map(tr.changes);
        }
        return buildWithDeps(tr.state);
      }
      // Freeze block widget replacements completely during pointer drag so
      // incremental Lezer parsing (~700 lines into a large file) or async
      // Mermaid relayouts cannot mount/unmount widgets mid-drag and shift the
      // document height under the pointer. `isDragEndTransaction` above flushes
      // the final state as soon as the pointer is released.
      if (isDragging(tr.state)) {
        return deco.map(tr.changes);
      }
      if (
        tr.effects.some(
          (e) =>
            e.is(relayoutEffect) ||
            e.is(toggleMermaidFoldEffect) ||
            e.is(toggleTableFoldEffect) ||
            e.is(resetBlockFoldOverridesEffect),
        )
      ) {
        return buildWithDeps(tr.state);
      }
      if (tr.selection) {
        // `buildBlockDecorations` only depends on the 1-indexed start/end line
        // numbers of `selection.main` (and ignores selection altogether when
        // `keepSource` is active). Skipping intra-line selection updates avoids
        // rebuilding all block decorations on every character typed in Find
        // (`a` -> `ab` -> `abc`) or intra-line `Enter` match jumps.
        if (opts.keepSource?.() === true) {
          return deco.map(tr.changes);
        }
        const prevSel = tr.startState.selection.main;
        const nextSel = tr.state.selection.main;
        const prevFromLine = tr.startState.doc.lineAt(prevSel.from).number;
        const prevToLine = tr.startState.doc.lineAt(prevSel.to).number;
        const nextFromLine = tr.state.doc.lineAt(nextSel.from).number;
        const nextToLine = tr.state.doc.lineAt(nextSel.to).number;
        if (prevFromLine !== nextFromLine || prevToLine !== nextToLine) {
          if (opts.pureWysiwyg?.() === true) {
            // In Pure WYSIWYG mode MathWidget and block `<svg>` HtmlBlockWidget
            // reveal their source on cursor entry — rebuild only when moving
            // into/out of one so ordinary navigation stays zero-cost.
            let touchesEditableBlock = false;
            deco.between(
              tr.state.doc.line(nextFromLine).from,
              tr.state.doc.line(nextToLine).to,
              (_f, _t, d) => {
                const w = (d.spec as { widget?: unknown }).widget;
                if (w instanceof MathWidget || (w instanceof HtmlBlockWidget && w.isSvgBlock)) {
                  touchesEditableBlock = true;
                  return false;
                }
              },
            );
            if (!touchesEditableBlock) {
              const prevStartText = tr.state.doc.line(prevFromLine).text.trim();
              const prevEndText = tr.state.doc.line(prevToLine).text.trim();
              const nextStartText = tr.state.doc.line(nextFromLine).text.trim();
              const nextEndText = tr.state.doc.line(nextToLine).text.trim();
              const isMathEdge = (t: string) =>
                t.startsWith('$$') || t.endsWith('$$') || t.startsWith('\\[') || t.endsWith('\\]');
              if (
                isMathEdge(prevStartText) ||
                isMathEdge(prevEndText) ||
                isMathEdge(nextStartText) ||
                isMathEdge(nextEndText) ||
                revealedSvgLines.some(([s, e]) => nextFromLine < s || nextToLine > e)
              ) {
                touchesEditableBlock = true;
              }
            }
            if (!touchesEditableBlock) return deco.map(tr.changes);
          }
          return buildWithDeps(tr.state);
        }
      }
      // Note: Do NOT rebuild full-document block decorations on background
      // incremental Lezer `syntaxTree` parse slices (`!tr.docChanged`).
      // `buildBlockDecorations` already performs a complete synchronous
      // line-level fence scan across all lines on `create` and `docChanged`;
      // rebuilding on every background parse chunk froze Find scrolling on
      // large `.md` files.
      return deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  // Mermaid renders asynchronously; when its SVG cache fills, the widget
  // fires `solomd:cm-relayout` to rebuild decorations and mount the finished SVG.
  // Pure height updates (images loading, <details> toggle, PlantUML load,
  // ResizeObserver) fire `solomd:cm-measure` instead, which only calls
  // `view.requestMeasure()` so widgets are never torn down or remounted.
  const relayout = ViewPlugin.fromClass(
    class {
      private readonly onRelayout: () => void;
      private readonly onMeasure: () => void;
      private destroyed = false;
      private relayoutPending = false;
      constructor(view: EditorView) {
        this.onRelayout = () => {
          // Discussion #627 — Defer `view.dispatch` to a microtask so an async
          // KaTeX / Mermaid load completing mid-CM6-update never throws a
          // re-entrant dispatch error and leaves `math-pending` stuck on screen.
          if (this.destroyed || this.relayoutPending) return;
          this.relayoutPending = true;
          queueMicrotask(() => {
            this.relayoutPending = false;
            if (this.destroyed) return;
            try {
              view.dispatch({ effects: relayoutEffect.of(null) });
            } catch {
              requestAnimationFrame(() => {
                if (this.destroyed) return;
                try {
                  view.dispatch({ effects: relayoutEffect.of(null) });
                } catch {}
              });
            }
          });
        };
        this.onMeasure = () => {
          view.requestMeasure();
        };
        window.addEventListener('solomd:cm-relayout', this.onRelayout);
        window.addEventListener('solomd:cm-measure', this.onMeasure);
        // Discussion #627 — Cold-open race: if KaTeX/hljs finished loading
        // between `StateField.create` and `ViewPlugin` mount, trigger an
        // immediate relayout so formulas in tables/lines render right away.
        if (renderDepsVersion() !== lastBuiltDeps) {
          this.onRelayout();
        }
      }
      destroy() {
        this.destroyed = true;
        window.removeEventListener('solomd:cm-relayout', this.onRelayout);
        window.removeEventListener('solomd:cm-measure', this.onMeasure);
      }
    },
  );

  // #155 — ↑/↓ across a collapsed block widget. CM's default vertical motion
  // has no valid cursor position inside a replaced range, so from the line
  // next to a table/math/mermaid widget it hops clear over the block. Reveal
  // model says the caret should land ON the block's edge line instead, which
  // expands it to source. We compute the default target first and only step
  // in when that target would jump past a collapsed range.
  const arrowIntoBlock = (forward: boolean) => (view: EditorView) => {
    const sel = view.state.selection.main;
    if (!sel.empty || view.state.selection.ranges.length > 1) return false;
    const deco = view.state.field(field, false);
    if (!deco) return false;
    const doc = view.state.doc;
    const fromLine = doc.lineAt(sel.head);
    const def = view.moveVertically(sel, forward);
    const toLineNo = doc.lineAt(def.head).number;
    let handled = false;
    deco.between(0, doc.length, (from, to, d) => {
      if (!(d.spec as { block?: boolean }).block) return;
      // tldraw boards and collapsed Mermaid diagrams (#536) never auto-expand
      // on arrow-key boundary touch, so parking the caret on a replaced edge
      // line traps vertical motion — let default motion hop cleanly over them.
      const widget = (d.spec as { widget?: unknown }).widget;
      if (widget instanceof TldrawWidget || widget instanceof MermaidWidget) return;
      const a = doc.lineAt(from).number;
      const b = doc.lineAt(to).number;
      const jumpedOver = forward
        ? fromLine.number < a && toLineNo > b
        : fromLine.number > b && toLineNo < a;
      if (!jumpedOver) return;
      if (widget instanceof TableWidget) {
        const parsed = parseTable(doc.sliceString(from, to));
        const targetRow = forward
          ? HEADER_ROW
          : parsed && parsed.rows.length > 0
            ? parsed.rows.length - 1
            : HEADER_ROW;
        const wrapEl = view.dom.querySelector<HTMLElement>(
          `.cm-live-block--table[data-table-from="${from}"]`,
        );
        const handle = wrapEl ? tableEditorHandles.get(wrapEl) : null;
        if (handle && handle.focusCell(targetRow, 0, 'end')) {
          handled = true;
          return false;
        }
        requestTableCellFocus(from, targetRow, 0);
        const edge = doc.line(forward ? a : b);
        view.dispatch({
          selection: { anchor: edge.from },
          scrollIntoView: true,
          userEvent: 'select',
        });
        handled = true;
        return false;
      }
      const edge = doc.line(forward ? a : b);
      const col = Math.min(sel.head - fromLine.from, edge.length);
      view.dispatch({
        selection: { anchor: edge.from + col },
        scrollIntoView: true,
        userEvent: 'select',
      });
      handled = true;
      return false;
    });
    return handled;
  };
  const blockArrowKeymap = Prec.high(
    keymap.of([
      { key: 'ArrowUp', run: arrowIntoBlock(false) },
      { key: 'ArrowDown', run: arrowIntoBlock(true) },
    ]),
  );

  // #155 (vim) — the arrow keymap above never sees vim's `j`/`k`, which run
  // through @replit/codemirror-vim's own key handling, so vim motions still
  // hopped clear over collapsed blocks. Instead of chasing vim's dispatch
  // path, catch the *signature* of that hop at the transaction level: an
  // empty-cursor selection moving in one step from the line directly above a
  // collapsed block to the line directly below it (or the reverse). Only a
  // single-line vertical motion produces that pair, so counted jumps (`5j`),
  // searches and `G` stay untouched; pointer selections are excluded
  // explicitly. Retarget to the block's edge line — same reveal model as the
  // arrow fix.
  const vimBlockHop = EditorState.transactionFilter.of((tr) => {
    if (tr.docChanged || !tr.selection) return tr;
    const userEvent = tr.annotation(Transaction.userEvent);
    if (userEvent && userEvent.includes('pointer')) return tr;
    const prev = tr.startState.selection.main;
    const next = tr.newSelection.main;
    if (!prev.empty || !next.empty || tr.newSelection.ranges.length > 1) return tr;
    const doc = tr.startState.doc;
    const fromNo = doc.lineAt(prev.head).number;
    const toNo = doc.lineAt(next.head).number;
    if (Math.abs(toNo - fromNo) < 2) return tr;
    const deco = tr.startState.field(field, false);
    if (!deco) return tr;
    let retarget: number | null = null;
    deco.between(0, doc.length, (from, to, d) => {
      if (!(d.spec as { block?: boolean }).block) return;
      const widget = (d.spec as { widget?: unknown }).widget;
      if (
        widget instanceof TldrawWidget ||
        widget instanceof TableWidget ||
        widget instanceof MermaidWidget
      ) {
        return;
      }
      const a = doc.lineAt(from).number;
      const b = doc.lineAt(to).number;
      const forwardHop = fromNo === a - 1 && toNo === b + 1;
      const backwardHop = fromNo === b + 1 && toNo === a - 1;
      if (!forwardHop && !backwardHop) return;
      const edge = doc.line(forwardHop ? a : b);
      const col = Math.min(prev.head - doc.lineAt(prev.head).from, edge.length);
      retarget = edge.from + col;
      return false;
    });
    if (retarget === null) return tr;
    return [tr, { selection: EditorSelection.cursor(retarget), scrollIntoView: true, sequential: true }];
  });

  const tableSearchHighlighter = ViewPlugin.fromClass(
    class {
      private hadActiveQuery = false;
      constructor(view: EditorView) {
        this.sync(view, false);
      }
      update(update: ViewUpdate) {
        const queryChanged =
          update.transactions.some((tr) =>
            tr.effects.some((e) => e.is(setSearchQuery) || e.is(setExternalSearchQueryEffect)),
          ) || searchPanelOpen(update.startState) !== searchPanelOpen(update.state);
        if (queryChanged || update.docChanged || update.selectionSet || update.viewportChanged) {
          this.sync(update.view, queryChanged || update.selectionSet);
        }
      }
      sync(view: EditorView, scrollCurrent: boolean) {
        const panelActive = searchPanelOpen(view.state) && !!getSearchQuery(view.state).search;
        const extActive = !!(view.state.field(externalSearchQueryField, false) ?? '');
        const active = panelActive || extActive;
        if (!active && !this.hadActiveQuery) return;
        this.hadActiveQuery = active;
        const tables = view.dom.querySelectorAll<HTMLElement>('.cm-live-block--table');
        if (tables.length === 0) return;
        let currentMark: HTMLElement | null = null;
        for (const wrap of Array.from(tables)) {
          const hit = syncTableWidgetSearchMarks(wrap, view.state);
          if (hit) currentMark = hit;
        }
        if (scrollCurrent && currentMark) {
          requestAnimationFrame(() => {
            if (currentMark?.isConnected) {
              try {
                currentMark.scrollIntoView({ block: 'center', behavior: 'auto' });
              } catch {}
            }
          });
        }
      }
    },
  );

  // #960 — Block CodeMirror's DOMObserver from syncing native text selections
  // inside `.cm-live-block--note-embed` onto the underlying `![[...]]` line
  // (which would set `cursorInside = true` and collapse the rendered card back
  // into raw `![[...]]` mid-drag). Explicit keyboard navigation and the card's
  // "Source" button (`embedEditSourceAnnotation`) still reveal source as usual.
  const noteEmbedSelectionShield = EditorState.transactionFilter.of((tr) => {
    if (tr.docChanged || !tr.selection) return tr;
    if (tr.annotation(embedEditSourceAnnotation) || tr.isUserEvent('select.keyboard')) {
      return tr;
    }
    if (activeNoteEmbedPointerCount === 0 && !isDomSelectionInsideNoteEmbed()) {
      return tr;
    }
    const nextSel = tr.newSelection.main;
    if (
      noteEmbedLineHasWidget(tr.startState, field, nextSel.from) ||
      noteEmbedLineHasWidget(tr.startState, field, nextSel.to)
    ) {
      return [];
    }
    return tr;
  });

  // #960 — If the user has an active DOM selection inside a NoteEmbedWidget
  // and presses Ctrl/Cmd+C while focus is still on `.cm-content`, let native
  // copy handle the selected card text instead of CodeMirror copying `![[...]]`.
  const noteEmbedCopyGuard = Prec.highest(
    EditorView.domEventHandlers({
      copy(event: ClipboardEvent) {
        if (!isDomSelectionInsideNoteEmbed()) return false;
        const selectedText = document.getSelection()?.toString() ?? '';
        if (!selectedText) return false;
        if (event.clipboardData) {
          event.clipboardData.setData('text/plain', selectedText);
          event.preventDefault();
          return true;
        }
        return false;
      },
    }),
  );

  return [
    mermaidFoldState,
    tableFoldState,
    field,
    relayout,
    tableSearchHighlighter,
    blockArrowKeymap,
    vimBlockHop,
    noteEmbedSelectionShield,
    noteEmbedCopyGuard,
  ];
}

/** Suggested CSS — pulled out so the editor's theme owns the rule set. */
export const liveBlocksTheme = EditorView.theme({
  // #155 — block widgets must NOT carry vertical margins: CodeMirror measures
  // widget height via the border box, so margin space is invisible to its
  // height map. The resulting drift between the height map and the real DOM
  // below a table/image/math widget made ↑/↓ teleport across whole screens
  // (moveVertically scans with height-map coordinates). Spacing lives in
  // padding instead, which IS measured.
  '.cm-live-block': {
    margin: '0',
    padding: '0.6em 0',
    cursor: 'text',
  },
  '.cm-live-block--image img': {
    maxWidth: '100%',
    height: 'auto',
    borderRadius: '6px',
    display: 'block',
    marginLeft: 'var(--media-margin-left, 0)',
    marginRight: 'var(--media-margin-right, auto)',
  },
  '.cm-live-block--image-inline': {
    display: 'inline-block',
    verticalAlign: 'middle',
    maxWidth: '100%',
    padding: '0.25em 0',
    textIndent: '0',
  },
  '.cm-live-block--html': {
    maxWidth: '100%',
    overflowX: 'auto',
    whiteSpace: 'normal',
    padding: '0.25em 0',
  },
  '.cm-live-block--html > :first-child': {
    marginTop: '0',
  },
  '.cm-live-block--html > :last-child': {
    marginBottom: '0',
  },
  '.cm-live-block--html pre': {
    whiteSpace: 'pre-wrap',
  },
  '.cm-live-block--html img': {
    maxWidth: '100%',
    height: 'auto',
    borderRadius: '6px',
  },
  '.cm-live-block--svg': { cursor: 'pointer', borderRadius: '6px', transition: 'outline-color 0.15s ease', outline: '1px solid transparent' },
  '.cm-live-block--svg:hover': { outlineColor: 'var(--border)' },
  '.cm-live-block--svg svg': { maxWidth: '100%', height: 'auto', display: 'block' },
  // #716 — Standalone HTML <img> tags (e.g. `<img src="..." />`, `<p><img></p>`,
  // `<a><img></a>`, `<figure><img></figure>`, including when markdown-it wraps
  // raw `html_block` tokens inside `<div data-source-line="...">`) honor the
  // unified media alignment setting.
  '.cm-live-block--html > img, .cm-live-block--html > div[data-source-line] > img, .cm-live-block--html > p:has(> img:only-child) > img, .cm-live-block--html > div[data-source-line] > p:has(> img:only-child) > img, .cm-live-block--html > a:only-child > img, .cm-live-block--html > div[data-source-line] > a:only-child > img, .cm-live-block--html > figure > img, .cm-live-block--html > div[data-source-line] > figure > img': {
    display: 'block',
    marginLeft: 'var(--media-margin-left, 0)',
    marginRight: 'var(--media-margin-right, auto)',
  },
  '.cm-live-block--html table': {
    width: '100%',
    borderCollapse: 'collapse',
  },
  '.cm-live-block--html th, .cm-live-block--html td': {
    border: '1px solid var(--border)',
    padding: '6px 12px',
    verticalAlign: 'middle',
  },
  '.cm-live-block--broken': {
    color: 'var(--text-faint)',
    fontStyle: 'italic',
  },
  // #836 — Live Edit clickable `[TOC]` card
  '.cm-live-block--toc': {
    margin: '0.4em 0',
    padding: '0.65em 0.9em',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    background: 'color-mix(in srgb, var(--bg-elev) 65%, transparent)',
    whiteSpace: 'normal',
  },
  '.cm-live-toc__header': {
    fontSize: '0.75em',
    fontWeight: '600',
    letterSpacing: '0.06em',
    textTransform: 'uppercase',
    color: 'var(--text-faint)',
    marginBottom: '0.4em',
  },
  '.cm-live-toc__empty': {
    fontSize: '0.88em',
    color: 'var(--text-faint)',
    fontStyle: 'italic',
  },
  '.cm-live-toc__list': {
    listStyle: 'none',
    margin: '0',
    padding: '0',
  },
  '.cm-live-toc__item': {
    lineHeight: '1.65',
    margin: '0.05em 0',
  },
  '.cm-live-toc__link': {
    color: 'var(--accent)',
    textDecoration: 'none',
    cursor: 'pointer',
  },
  '.cm-live-toc__link:hover': {
    textDecoration: 'underline',
  },
  // #837 — Live Edit Obsidian note/block embed card
  '.cm-live-block--note-embed': {
    whiteSpace: 'normal',
    maxWidth: '100%',
  },
  '.cm-live-block--note-embed .md-note-embed-card__body > :first-child': {
    marginTop: '0',
  },
  '.cm-live-block--note-embed .md-note-embed-card__body > :last-child': {
    marginBottom: '0',
  },
  '.cm-live-block--note-embed img': {
    maxWidth: '100%',
    height: 'auto',
    borderRadius: '6px',
  },
  // #780 — Constrain live table blocks to the editor column width and scroll
  // wide multi-column tables inside their own block container instead of
  // forcing CodeMirror's `.cm-content` inline `flex-basis` past the pane width.
  '.cm-live-block--table': {
    position: 'relative',
    maxWidth: '100%',
    overflowX: 'auto',
    boxSizing: 'border-box',
  },
  '.cm-mermaid-zoom-btn': {
    position: 'absolute',
    bottom: '8px',
    right: '8px',
    width: '28px',
    height: '28px',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    border: '1px solid var(--border)',
    borderRadius: '6px',
    background: 'color-mix(in srgb, var(--bg-elev) 90%, transparent)',
    color: 'var(--text-muted)',
    fontSize: '14px',
    lineHeight: '1',
    cursor: 'pointer',
    opacity: '0',
    transition: 'opacity 0.15s, color 0.15s, border-color 0.15s',
    zIndex: '2',
  },
  '.cm-live-block--mermaid:hover .cm-mermaid-zoom-btn, .cm-mermaid-zoom-btn:focus-visible': {
    opacity: '1',
  },
  '.cm-mermaid-zoom-btn:hover': {
    color: 'var(--accent)',
    borderColor: 'var(--accent)',
  },
  '.cm-mermaid-actions': {
    position: 'absolute',
    top: '6px',
    right: '6px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    opacity: '0',
    transition: 'opacity 0.15s',
    zIndex: '2',
  },
  '.cm-live-block--mermaid:hover .cm-mermaid-actions, .cm-mermaid-actions:focus-within': {
    opacity: '1',
  },
  '.cm-live-block--table .cm-live-table__cell--selected': {
    background: 'color-mix(in srgb, var(--accent) 18%, transparent)',
    boxShadow: 'inset 0 0 0 1px var(--accent)',
    userSelect: 'none',
    WebkitUserSelect: 'none',
  },
  '.cm-table-source-btn': {
    position: 'absolute',
    top: '4px',
    right: '4px',
    zIndex: '2',
    opacity: '0',
    transition: 'opacity 0.15s, color 0.15s, border-color 0.15s',
  },
  '.cm-table-source-btn, .cm-mermaid-action-btn': {
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '24px',
    padding: '3px 8px',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    background: 'color-mix(in srgb, var(--bg-elev) 90%, transparent)',
    color: 'var(--text-muted)',
    fontFamily: 'var(--font-mono)',
    fontSize: '11px',
    lineHeight: '1.3',
    cursor: 'pointer',
    transition: 'color 0.15s, border-color 0.15s',
  },
  '.cm-live-block--table:hover .cm-table-source-btn, .cm-table-source-btn:focus-visible': {
    opacity: '1',
  },
  '.cm-table-source-btn:hover, .cm-mermaid-action-btn:hover': {
    color: 'var(--accent)',
    borderColor: 'var(--accent)',
  },
  '.cm-live-block--table blockquote': {
    margin: '0.2em 0',
    paddingLeft: '1em',
    borderLeft: '3px solid var(--accent)',
    color: 'var(--text-muted)',
  },
  '.cm-live-block--table table': {
    width: '100%',
    borderCollapse: 'collapse',
    margin: '0.4em 0',
    fontSize: '0.95em',
    // Body text runs at 1.8; table rows read better tighter (as in preview).
    lineHeight: '1.6',
  },
  '.cm-live-block--table th, .cm-live-block--table td': {
    border: '1px solid var(--border)',
    padding: '6px 12px',
    textAlign: 'left',
    minWidth: '48px',
    verticalAlign: 'middle',
  },
  // #533 / #791 — Keep empty table rows at 1-line height without `inline-block` +
  // `overflow: hidden` baseline shift that pushed single-line cell text downward.
  '.cm-live-block--html th::after, .cm-live-block--html td::after, .cm-live-block--table th::after, .cm-live-block--table td::after': {
    content: '"\\200b"',
  },
  '.cm-live-block--table thead th': {
    background: 'var(--bg-elev)',
    fontWeight: '600',
  },
  // #957 — Style inline `code` inside rendered live tables, note embeds, and
  // HTML blocks to match Preview / Live Edit inline code pills (`--md-code` / `--md-code-bg`).
  '.cm-live-block--table :not(pre) > code, .cm-live-block--note-embed :not(pre) > code, .cm-live-block--html :not(pre) > code': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.88em',
    color: 'var(--md-code, var(--text))',
    background: 'var(--md-code-bg, var(--bg-elev))',
    padding: '0.12em 0.38em',
    borderRadius: '4px',
    wordBreak: 'break-word',
  },
  '.cm-live-block--table pre, .cm-live-block--note-embed pre': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.88em',
    background: 'var(--md-code-bg, var(--bg-elev))',
    padding: '0.5em 0.75em',
    borderRadius: '6px',
    overflowX: 'auto',
  },
  '.cm-live-block--table pre code, .cm-live-block--note-embed pre code': {
    fontFamily: 'inherit',
    background: 'transparent',
    padding: '0',
    color: 'inherit',
  },
  '.cm-live-block--table .plain-md-marker': {
    color: 'var(--text-faint, #888)',
    fontWeight: '500',
    whiteSpace: 'pre',
  },
  '.cm-live-block--table .plain-md-url': {
    color: 'var(--md-url, var(--accent-text))',
  },
  '.cm-live-block--table .cm-live-table__cell--editing': {
    outline: '2px solid var(--accent)',
    outlineOffset: '-2px',
    background: 'var(--bg)',
    whiteSpace: 'pre-wrap',
    cursor: 'text',
    userSelect: 'text',
    WebkitUserSelect: 'text',
  },
  // v4.3.0 issue #57a — paddings fold in the 0.6em that used to come from the
  // shared margin (see #155 note above) so the visual rhythm is unchanged.
  '.cm-live-block--math': {
    padding: '1em 0',
    maxWidth: '100%',
    boxSizing: 'border-box',
    overflowX: 'auto',
    textAlign: 'var(--media-align, left)',
    userSelect: 'none',
    WebkitUserSelect: 'none',
  },
  // Zero inner vertical margins on rendered math blocks so CodeMirror's
  // border-box height measurement matches the real layout height (#155).
  '.cm-live-block--math p, .cm-live-block--math .md-math-block, .cm-live-block--math .katex-display': {
    margin: '0',
  },
  // #719 — KaTeX's own `.katex-display` and `.katex-display > .katex` default
  // to `text-align: center`, which overrides `.cm-live-block--math` for multi-line
  // `$$...$$` display math blocks. Override them directly to honor `--media-align`.
  '.cm-live-block--math .katex-display, .cm-live-block--math .katex-display > .katex': {
    textAlign: 'var(--media-align, left)',
  },
  // #573 / #907 — Inline \dfrac / \frac inside consecutive list items or lines
  // overflows a `display: inline` (line-height: 1.2) span and collides
  // vertically. Promoting fraction-bearing inline math to `inline-block`
  // makes the line box expand, and resetting `textIndent: '0'` stops it from
  // inheriting `.cm-md-list-line`'s negative hanging `text-indent` (which
  // shifted the formula leftward onto the preceding list text).
  '.cm-live-inline-math': {
    textIndent: '0',
  },
  '.cm-live-inline-math:has(.mfrac)': {
    display: 'inline-block',
    margin: '0.2em 0',
    textIndent: '0',
  },
  // #530 — Left-align Mermaid diagrams like images (instead of centered), and
  // style the `+` / `−` fold toggle button on the opening ` ```mermaid ` line.
  '.cm-live-block--mermaid': {
    position: 'relative',
    padding: '0.8em 0 1.2em 0',
    maxWidth: '100%',
    boxSizing: 'border-box',
    overflowX: 'auto',
    textAlign: 'var(--media-align, left)',
  },
  // #889 — Only show the zoom cursor when click-to-zoom is enabled.
  '.cm-live-block--chart-zoomable': {
    cursor: 'zoom-in',
  },
  '.cm-live-block--mermaid svg': {
    maxWidth: '100%',
    height: 'auto',
    display: 'block',
    marginTop: '0',
    marginBottom: '0',
    marginLeft: 'var(--media-margin-left, 0)',
    marginRight: 'var(--media-margin-right, auto)',
  },
  '.cm-mermaid-fold-btn': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '16px',
    height: '16px',
    marginRight: '6px',
    padding: '0',
    border: '1px solid var(--border)',
    borderRadius: '3px',
    background: 'color-mix(in srgb, var(--bg-elev) 85%, transparent)',
    color: 'var(--text-muted)',
    fontFamily: 'var(--font-mono)',
    fontSize: '12px',
    fontWeight: '600',
    lineHeight: '1',
    cursor: 'pointer',
    userSelect: 'none',
    verticalAlign: 'middle',
    transition: 'color 0.15s, border-color 0.15s, background 0.15s',
  },
  '.cm-mermaid-fold-btn:hover': {
    color: 'var(--accent)',
    borderColor: 'var(--accent)',
    background: 'color-mix(in srgb, var(--accent-soft) 50%, var(--bg-elev))',
  },
  // v4.10 #163
  '.cm-live-block--plantuml': {
    padding: '1.2em 0',
    textAlign: 'center',
  },
  '.cm-live-block--plantuml img': {
    maxWidth: '100%',
    height: 'auto',
  },
  // v4.6 F7 — tldraw whiteboard card. A bordered surface hosting the live
  // canvas; the inner `.cm-tldraw-surface` fills it so tldraw can measure.
  // The bordered card is an inner element (`.cm-tldraw-card`) so the outer
  // block can keep its measurable padding (#155) without the border growing
  // around it.
  '.cm-live-block--tldraw': {
    width: '100%',
  },
  '.cm-tldraw-card': {
    position: 'relative',
    width: '100%',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    overflow: 'hidden',
    background: 'var(--bg)',
  },
  '.cm-tldraw-surface': {
    position: 'absolute',
    inset: '0',
  },
  '.cm-tldraw-loading': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: '8px',
    height: '100%',
    color: 'var(--text-faint)',
    fontStyle: 'italic',
    fontSize: '13px',
  },
  '.cm-tldraw-spinner': {
    width: '14px',
    height: '14px',
    border: '2px solid var(--border)',
    borderTopColor: 'var(--accent, var(--text-faint))',
    borderRadius: '50%',
    animation: 'cm-tldraw-spin 0.7s linear infinite',
    flex: '0 0 auto',
  },
  '@keyframes cm-tldraw-spin': {
    to: { transform: 'rotate(360deg)' },
  },
  '.cm-tldraw-toolbar': {
    position: 'absolute',
    top: '6px',
    right: '6px',
    zIndex: '5',
    display: 'flex',
    gap: '4px',
  },
  '.cm-tldraw-fullscreen': {
    appearance: 'none',
    border: '1px solid var(--border)',
    background: 'var(--bg)',
    color: 'var(--text)',
    borderRadius: '6px',
    width: '26px',
    height: '26px',
    lineHeight: '1',
    cursor: 'pointer',
    fontSize: '14px',
    opacity: '0.85',
  },
  '.cm-tldraw-fullscreen:hover': {
    opacity: '1',
  },
  '.cm-live-block--excalidraw': {
    position: 'relative',
    cursor: 'pointer',
    border: '1px solid var(--border)',
    borderRadius: '8px',
    padding: '12px',
    background: 'var(--bg)',
    transition: 'border-color 0.15s ease, box-shadow 0.15s ease',
  },
  '.cm-live-block--excalidraw:hover': {
    borderColor: 'var(--accent, #3b82f6)',
    boxShadow: '0 0 0 1px var(--accent, #3b82f6)',
  },
  '.cm-excalidraw-edit-btn': {
    position: 'absolute',
    top: '8px',
    right: '8px',
    zIndex: '4',
    appearance: 'none',
    border: '1px solid var(--border)',
    background: 'var(--bg)',
    color: 'var(--text)',
    borderRadius: '6px',
    padding: '3px 9px',
    fontSize: '12px',
    fontWeight: '500',
    lineHeight: '1.3',
    cursor: 'pointer',
    opacity: '0.88',
    boxShadow: '0 1px 3px rgba(0, 0, 0, 0.08)',
  },
  '.cm-excalidraw-edit-btn:hover': {
    opacity: '1',
    borderColor: 'var(--accent, #3b82f6)',
    color: 'var(--accent, #3b82f6)',
  },
  // #887 — markmap widget: hover edit button into the graphical editor.
  '.cm-live-block--markmap': {
    position: 'relative',
  },
  '.cm-markmap-edit-btn': {
    position: 'absolute',
    top: '8px',
    right: '8px',
    zIndex: '4',
    appearance: 'none',
    border: '1px solid var(--border)',
    background: 'var(--bg)',
    color: 'var(--text)',
    borderRadius: '6px',
    padding: '3px 9px',
    fontSize: '12px',
    fontWeight: '500',
    lineHeight: '1.3',
    cursor: 'pointer',
    opacity: '0.88',
    boxShadow: '0 1px 3px rgba(0, 0, 0, 0.08)',
  },
  '.cm-markmap-edit-btn:hover': {
    opacity: '1',
    borderColor: 'var(--accent, #2563eb)',
    color: 'var(--accent, #2563eb)',
  },
});

// Re-exported helpers in case the editor wants to wire up the imageRoot
// extractor from outside.
export { extractImageRoot };
