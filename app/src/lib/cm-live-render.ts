/**
 * cm-live-render.ts — WYSIWYG "live edit" CM6 extension for SoloMD v2.3
 *
 * Goes further than `cm-live-preview.ts`. The preview-style extension hides
 * a few marker characters and lets the HighlightStyle do the rest. This
 * extension is the editor-only "live edit" mode (Typora / Obsidian Live
 * Preview equivalent) — it RENDERS markdown formatting inline:
 *
 *   - `# Heading` → larger bold heading; the `#` is hidden when the caret
 *     is on a different line.
 *   - `**bold**` → bold text; `**` markers hidden when caret is outside.
 *   - `*italic*` / `_italic_` → italic; markers hidden when caret outside.
 *   - `` `code` `` → monospace + bg; backticks hidden when caret outside.
 *   - `[label](url)` → blue + underlined; raw form revealed when caret
 *     enters either the label or the URL part.
 *   - `- item`, `* item`, `1. item` → list bullet/number stays visible
 *     because that IS the visual rendering for a list — but we slim down
 *     the spacing and color it like the preview.
 *   - `> quote` → indented + left bar via a `Decoration.line` class; the
 *     `>` itself stays visible (Typora hides it; we keep it because hiding
 *     the `>` makes new-line-into-quote ergonomics worse).
 *   - Fenced code blocks (`` ``` ``) → grey background; existing syntax
 *     coloring from the markdown package handles the inner tokens.
 *   - `~~strike~~` → strikethrough; markers hidden when caret outside.
 *
 * Caret reveal model: a marker decoration is suppressed (raw markdown
 * shown) when the user's selection touches the same LINE as the marker.
 * Multi-line selections naturally reveal everything they cross.
 *
 * Performance: decoration recompute happens on `docChanged`,
 * `selectionSet`, or `viewportChanged` only, and only iterates the
 * syntax tree over `view.visibleRanges` — i.e. O(viewport) not O(doc).
 *
 * CJK note: the lezer-markdown parser emits `EmphasisMark` nodes
 * regardless of full-width punctuation around markers, so `**粗体**`
 * just works. We don't post-filter on character classes.
 */

import { foldState, syntaxTree, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { StateEffect, StateField, type EditorState, type Range } from '@codemirror/state';
import { hljsFallbackExtension } from './cm-hljs-fallback';
import { getMarkdownCodeLines, inlineMathSpans } from './cm-live-blocks';
import { CODE_LINE_NONE } from './markdown';
import {
  classifyDisplayMathLine,
  endsWithUnescapedCloseBracket,
  endsWithUnescapedDoubleDollars,
} from './math-delimiters';

// Minimal structural view of a lezer `SyntaxNode`. `@lezer/common` is only a
// transitive dependency (not in our package.json), so we describe just the
// tree-walk fields we touch rather than importing the real type.
export interface MdSyntaxNode {
  name: string;
  from: number;
  to: number;
  parent: MdSyntaxNode | null;
  firstChild: MdSyntaxNode | null;
  nextSibling: MdSyntaxNode | null;
}
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { frozenDuringComposition, isImeSafeFlushTransaction } from './cm-ime-guard';
import { tags as t } from '@lezer/highlight';
import { isDragging, isDragEndTransaction } from './cm-drag-aware';
import {
  findHtmlBlockEnd,
  findInlineHtmlSpans,
  findInlineSvgSpans,
  findMarkSpans,
  findSupSubSpans,
  maskInlineCode,
  type LiveInlineHtmlKind,
} from './html-live-render';
import { sanitizeRenderedHtml } from './sanitize-html';
import {
  copyPlainText,
  dedentFenced,
  dedentIndented,
  extractRunnableFenceLanguage,
  renderRunOutput,
  runCodeBlock,
  type CodeRunOptions,
  type CodeRunResult,
} from './code-copy';
import { toggleCodeBlockFoldAtLine } from './cm-heading-fold';
import { isStandaloneImageLine } from './md-image-url';

class InlineSvgWidget extends WidgetType {
  private readonly source: string;
  constructor(source: string) { super(); this.source = source; }
  eq(other: InlineSvgWidget): boolean { return other.source === this.source; }
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-live-inline-svg';
    span.innerHTML = sanitizeRenderedHtml(this.source);
    span.addEventListener('click', (event) => {
      if (event.button !== 0 || (window.getSelection() && !window.getSelection()!.isCollapsed)) return;
      const view = EditorView.findFromDOM(span);
      if (!view) return;
      try {
        view.dispatch({ selection: { anchor: Math.min(view.posAtDOM(span), view.state.doc.length) } });
        view.focus();
      } catch { /* ignore if detached */ }
    });
    return span;
  }
  ignoreEvent(): boolean { return false; }
}

// ---------------------------------------------------------------------------
// Marker nodes that we hide off-line. Brackets/parens for links and
// backticks for inline code are included here so the rendered text reads
// like a real preview. When the caret is on the same line the marker is
// revealed so it stays editable.
// ---------------------------------------------------------------------------
const HIDDEN_MARK_NODES = new Set<string>([
  'HeaderMark',     // `#`, `##`, …
  'EmphasisMark',   // `*`, `_`
  'StrikethroughMark', // `~~`
  'CodeMark',       // backticks for inline code AND fenced code
  'LinkMark',       // `[`, `]`, `(`, `)` around links
  'QuoteMark',      // `>` at start of blockquote lines
  'LinkTitle',      // optional title in `[label](url "title")`
  'CodeInfo',       // language tag after ``` — visually noisy off-line
]);

// `URL` nodes are special: inside `[label](url)` we want to hide them so
// only the label shows; inside an Autolink (`<https://x.com>`) the URL
// IS the visible text and hiding it would erase the link. We handle URL
// in the iterate callback by checking the parent.

// Inline mark decorations applied on top of the existing token highlight.
// Class names follow `cm-md-…` so theme overrides are easy.
const headingClass = (level: number) =>
  Decoration.mark({ class: `cm-md-h cm-md-h${level}`, inclusive: false });
const strongMark = Decoration.mark({ class: 'cm-md-strong' });
const emMark = Decoration.mark({ class: 'cm-md-em' });
const strikeMark = Decoration.mark({ class: 'cm-md-strike' });
const codeMark = Decoration.mark({ class: 'cm-md-code' });
const linkMark = Decoration.mark({ class: 'cm-md-link' });
const urlMark = Decoration.mark({ class: 'cm-md-url' });
const htmlUnderlineMark = Decoration.mark({ class: 'cm-md-html-u' });
const htmlMarkMark = Decoration.mark({ class: 'cm-md-html-mark' });
const htmlSubMark = Decoration.mark({ class: 'cm-md-html-sub' });
const htmlSupMark = Decoration.mark({ class: 'cm-md-html-sup' });
const htmlKbdMark = Decoration.mark({ class: 'cm-md-html-kbd' });

function inlineHtmlMark(kind: LiveInlineHtmlKind, bgColor?: string, textColor?: string): Decoration {
  switch (kind) {
    case 'strong': return strongMark;
    case 'em': return emMark;
    case 'underline': return htmlUnderlineMark;
    case 'strike': return strikeMark;
    case 'mark': {
      if (bgColor || textColor) {
        const styles: string[] = [];
        if (bgColor) styles.push(`background-color: ${bgColor}`);
        if (textColor) styles.push(`color: ${textColor}`);
        return Decoration.mark({
          class: 'cm-md-html-mark',
          attributes: { style: styles.join('; ') },
        });
      }
      return htmlMarkMark;
    }
    case 'span': {
      const styles: string[] = [];
      if (textColor) styles.push(`color: ${textColor}`);
      if (bgColor) styles.push(`background-color: ${bgColor}`);
      return Decoration.mark({
        class: 'cm-md-html-span',
        attributes: { style: styles.join('; ') },
      });
    }
    case 'sub': return htmlSubMark;
    case 'sup': return htmlSupMark;
    case 'code': return codeMark;
    case 'kbd': return htmlKbdMark;
  }
}

// Block-level line decorations.
const lineClass = (cls: string) => Decoration.line({ class: cls });
const quoteLine = lineClass('cm-md-quote-line');
const fencedLine = lineClass('cm-md-fenced-line');
const calloutLine = (kind: CalloutKind) =>
  lineClass(`cm-md-quote-line cm-md-callout-line cm-md-callout--${kind}`);

// #836 — GitHub/Obsidian callouts (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`,
// `> [!WARNING]`, `> [!CAUTION]`) rendered in Live Edit with the same visual
// language as Preview's `.md-callout--*` and Typora.
type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';
const CALLOUT_KIND_ALIAS: Record<string, CalloutKind> = {
  note: 'note',
  info: 'note',
  tip: 'tip',
  success: 'tip',
  important: 'important',
  warning: 'warning',
  danger: 'caution',
  caution: 'caution',
};
const CALLOUT_HEADER_RE =
  /^(\s*(?:>\s*)+)(\[!(NOTE|INFO|TIP|SUCCESS|IMPORTANT|WARNING|DANGER|CAUTION)\])(?:[ \t]+.*)?[ \t]*$/i;
const FENCED_CALLOUT_OPEN_RE =
  /^(\s*)(:{3,})\s*(?:alert-)?(info|note|tip|success|important|warning|danger|caution)\b(.*)$/i;
const CALLOUT_META: Record<CalloutKind, { icon: string; label: string }> = {
  note: { icon: 'ℹ️', label: 'Note' },
  tip: { icon: '💡', label: 'Tip' },
  important: { icon: '❗', label: 'Important' },
  warning: { icon: '⚠️', label: 'Warning' },
  caution: { icon: '🛑', label: 'Caution' },
};

class CalloutLabelWidget extends WidgetType {
  readonly kind: CalloutKind;
  readonly customTitle: string;
  constructor(kind: CalloutKind, customTitle = '') {
    super();
    this.kind = kind;
    this.customTitle = customTitle;
  }
  eq(other: CalloutLabelWidget) {
    return other.kind === this.kind && other.customTitle === this.customTitle;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = `cm-md-callout-label cm-md-callout-label--${this.kind}`;
    const meta = CALLOUT_META[this.kind];
    span.textContent = this.customTitle ? `${meta.icon} ${this.customTitle}` : `${meta.icon} ${meta.label}`;
    return span;
  }
}
// 5.0 §5 — quotes and code blocks are rounded cards. Each line paints its own
// background, so the first and last line of a block carry the corners (and
// the card's inner top/bottom padding). Line decorations on the same line
// merge their classes, so these ride alongside quoteLine / fencedLine.
const blockFirstLine = lineClass('cm-md-block-first');
const blockLastLine = lineClass('cm-md-block-last');
const headingLine = (level: number) => lineClass(`cm-md-heading-line cm-md-heading-line-${level}`);

const hideDeco = Decoration.replace({});
// #353 "Always show Markdown markers": the markers stay in the text, dimmed,
// instead of being replaced. Styling (heading size, bold, …) is unchanged.
const markerMark = Decoration.mark({ class: 'cm-md-marker' });

// ---------------------------------------------------------------------------
// List + horizontal-rule rendering (v4.7.1). Off the caret line we render
// the markdown the way a preview would; on the caret line the raw source is
// revealed so it stays editable — same model as the inline marks above.
//   - `- item` / `* item` / `+ item` → the marker becomes a • bullet glyph.
//   - `1. item`                       → number kept (it IS the visual), just
//                                       styled; not replaced.
//   - `- [ ] item`                    → the dash is hidden so the checkbox
//                                       (rendered by cm-task-list.ts) leads.
//   - `---` / `***` / `___`           → a real <hr> rule.
// ---------------------------------------------------------------------------
// Widgets carry their own inline styling so they render correctly under BOTH
// the liveEdit theme (here) and the edit-mode livePreview extension
// (cm-live-preview.ts), which reuses these via the exports below.
const BULLET_SYMBOLS = ['•', '◦', '▪'] as const;

class BulletWidget extends WidgetType {
  readonly widthEm: number;
  readonly depth: number;
  constructor(
    widthEm: number = 0,
    depth: number = 0,
  ) {
    super();
    this.widthEm = widthEm;
    this.depth = depth;
  }
  eq(other: BulletWidget) {
    return this.widthEm === other.widthEm && this.depth === other.depth;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = this.widthEm > 0 ? 'cm-md-bullet cm-md-list-prefix' : 'cm-md-bullet';
    const symbol = BULLET_SYMBOLS[Math.max(0, this.depth) % BULLET_SYMBOLS.length];
    span.textContent = symbol;
    span.style.color = 'var(--md-list, var(--text-3))';
    span.style.fontWeight = '700';
    if (this.widthEm > 0) {
      span.style.display = 'inline-block';
      span.style.width = `${this.widthEm.toFixed(2)}em`;
      span.style.textIndent = '0';
      span.style.whiteSpace = 'pre';
    }
    span.setAttribute('aria-hidden', 'true');
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

class HrWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const hr = document.createElement('hr');
    hr.className = 'cm-md-hr';
    hr.style.display = 'inline-block';
    hr.style.width = '100%';
    hr.style.height = '0';
    hr.style.margin = '0.2em 0';
    hr.style.border = 'none';
    hr.style.borderTop = '1px solid var(--md-hr, var(--border))';
    hr.style.verticalAlign = 'middle';
    return hr;
  }
}

export const bulletDeco = Decoration.replace({ widget: new BulletWidget() });
const bulletDecoByDepth = [
  bulletDeco,
  Decoration.replace({ widget: new BulletWidget(0, 1) }),
  Decoration.replace({ widget: new BulletWidget(0, 2) }),
] as const;
export function bulletDecoForDepth(depth: number): Decoration {
  return bulletDecoByDepth[Math.max(0, depth) % bulletDecoByDepth.length];
}
export const hrDeco = Decoration.replace({ widget: new HrWidget() });

// Does the `ListMark`'s ListItem hold a GFM TaskMarker (`[ ]` / `[x]`)?
// Those are already rendered as a checkbox by cm-task-list.ts, so we hide the
// leading dash instead of swapping in a bullet.
export function listItemHasTask(listMark: MdSyntaxNode): boolean {
  const item = listMark.parent; // ListItem
  if (!item) return false;
  for (let child = item.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TaskMarker' || child.name === 'Task') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Code-block copy button (v4.11.18)
//
// Live-edit renders a fenced block like a preview would — the ``` lines are
// hidden — but a drag-select still yields the *source*: the fence lines and,
// for a block nested in a list, the container's leading indentation. Users
// copying a snippet into a terminal had to strip that by hand. So the block
// gets the same one-click copy button the preview pane has had since #195,
// and it copies the code the way a renderer would: fences dropped, the
// block's own indentation removed, code-relative indentation kept.
// ---------------------------------------------------------------------------

/** Label getter, installed by Editor.vue so the button follows the UI
 *  language without this module importing the i18n store. */
let copyLabelGetter: () => string = () => 'Copy';

export function setLiveEditCopyLabel(getter: () => string): void {
  copyLabelGetter = getter;
}

/** #751 — Opt-in local code runner configuration getter, installed by Editor.vue
 *  so CodeMirror Live Edit shows the ▶ Run button on supported fenced code blocks
 *  without importing Pinia stores here. */
let codeRunConfigGetter: () => CodeRunOptions | null = () => null;

export function setLiveEditCodeRunConfig(getter: () => CodeRunOptions | null): void {
  codeRunConfigGetter = getter;
}

let nextCodeRunWidgetId = 1;
const scrolledCodeRunIds = new Set<number>();

export const startLiveCodeRunOutput = StateEffect.define<{
  id: number;
  anchorPos: number;
  pendingLabel: string;
  opts: CodeRunOptions;
}>();

export const resolveLiveCodeRunOutput = StateEffect.define<{
  id: number;
  result: CodeRunResult | { error: string };
  opts: CodeRunOptions;
}>();

export const clearLiveCodeRunOutput = StateEffect.define<{ id: number }>();

class CodeRunOutputWidget extends WidgetType {
  readonly id: number;
  readonly result: CodeRunResult | { error: string } | null;
  readonly pendingLabel: string;
  readonly opts: CodeRunOptions;

  constructor(
    id: number,
    result: CodeRunResult | { error: string } | null,
    opts: CodeRunOptions,
    pendingLabel = '',
  ) {
    super();
    this.id = id;
    this.result = result;
    this.opts = opts;
    this.pendingLabel = pendingLabel;
  }

  eq(other: CodeRunOutputWidget) {
    return (
      other.id === this.id &&
      other.result === this.result &&
      other.pendingLabel === this.pendingLabel
    );
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-code-run-panel';
    wrap.contentEditable = 'false';
    wrap.addEventListener('mousedown', (ev) => ev.stopPropagation());
    wrap.addEventListener('click', (ev) => ev.stopPropagation());
    const clearThis = () => {
      try {
        view.dispatch({
          effects: clearLiveCodeRunOutput.of({ id: this.id }),
        });
      } catch {
        /* view may be torn down */
      }
    };
    if (this.result === null) {
      const panel = document.createElement('div');
      panel.className = 'code-run-output';
      const header = document.createElement('div');
      header.className = 'code-run-output__header';
      const status = document.createElement('span');
      status.className = 'code-run-output__status';
      status.textContent = `⏳ ${this.pendingLabel || 'Running…'}`;
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'code-run-output__btn';
      clearBtn.textContent = this.opts.clearLabel || '×';
      clearBtn.addEventListener('click', clearThis);
      header.append(status, clearBtn);
      panel.append(header);
      wrap.append(panel);
      return wrap;
    }
    renderRunOutput(wrap, this.result, this.opts, clearThis);
    if (!scrolledCodeRunIds.has(this.id)) {
      scrolledCodeRunIds.add(this.id);
      if (scrolledCodeRunIds.size > 200) scrolledCodeRunIds.clear();
      requestAnimationFrame(() => {
        if (wrap.isConnected) {
          wrap.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      });
    }
    return wrap;
  }

  ignoreEvent() {
    return true;
  }
}

function hasPendingCodeRunAt(state: EditorState, anchorPos: number): boolean {
  const field = state.field(liveCodeRunOutputField, false);
  if (!field) return false;
  let running = false;
  const cursor = field.iter();
  while (cursor.value) {
    const w = cursor.value.spec.widget;
    if (cursor.from === anchorPos && w instanceof CodeRunOutputWidget && w.result === null) {
      running = true;
      break;
    }
    cursor.next();
  }
  return running;
}

export const liveCodeRunOutputField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(deco, tr) {
    let next = tr.docChanged ? deco.map(tr.changes) : deco;
    for (const eff of tr.effects) {
      if (eff.is(startLiveCodeRunOutput)) {
        const clamped = Math.max(0, Math.min(eff.value.anchorPos, tr.state.doc.length));
        const pos = tr.state.doc.lineAt(clamped).to;
        next = next.update({
          filter: (from) => from !== pos,
          add: [
            Decoration.widget({
              widget: new CodeRunOutputWidget(
                eff.value.id,
                null,
                eff.value.opts,
                eff.value.pendingLabel,
              ),
              block: true,
              side: 1,
            }).range(pos),
          ],
        });
      } else if (eff.is(resolveLiveCodeRunOutput)) {
        // Locate the mapped position of the running placeholder by unique id so
        // edits made above the block while the script executed never misplace output.
        let mappedPos: number | null = null;
        const cursor = next.iter();
        while (cursor.value) {
          const w = cursor.value.spec.widget;
          if (w instanceof CodeRunOutputWidget && w.id === eff.value.id) {
            mappedPos = cursor.from;
            break;
          }
          cursor.next();
        }
        if (mappedPos === null) continue;
        const pos = tr.state.doc.lineAt(Math.max(0, Math.min(mappedPos, tr.state.doc.length))).to;
        next = next.update({
          filter: (_from, _to, value) => {
            const w = value.spec.widget;
            return !(w instanceof CodeRunOutputWidget && w.id === eff.value.id);
          },
          add: [
            Decoration.widget({
              widget: new CodeRunOutputWidget(eff.value.id, eff.value.result, eff.value.opts),
              block: true,
              side: 1,
            }).range(pos),
          ],
        });
      } else if (eff.is(clearLiveCodeRunOutput)) {
        next = next.update({
          filter: (_from, _to, value) => {
            const w = value.spec.widget;
            return !(w instanceof CodeRunOutputWidget && w.id === eff.value.id);
          },
        });
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

class CodeCopyWidget extends WidgetType {
  readonly doc: { line(n: number): { text: string } };
  readonly isFenced: boolean;
  readonly startLine: number;
  readonly endLine: number;
  readonly runnableLang: string | null;
  readonly canFold: boolean;
  constructor(
    doc: { line(n: number): { text: string } },
    isFenced: boolean,
    startLine: number,
    endLine: number,
    runnableLang: string | null = null,
    canFold = false,
  ) {
    super();
    this.doc = doc;
    this.isFenced = isFenced;
    this.startLine = startLine;
    this.endLine = endLine;
    this.runnableLang = runnableLang;
    this.canFold = canFold;
  }

  eq(other: CodeCopyWidget) {
    return (
      other.doc === this.doc &&
      other.isFenced === this.isFenced &&
      other.startLine === this.startLine &&
      other.endLine === this.endLine &&
      other.runnableLang === this.runnableLang &&
      other.canFold === this.canFold
    );
  }

  toDOM(view: EditorView) {
    const label = copyLabelGetter();
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'cm-md-code-copy';
    copyBtn.textContent = label;
    copyBtn.title = label;
    copyBtn.setAttribute('aria-label', label);
    // Inside `.cm-content` (contenteditable) a plain button still steals the
    // selection on mousedown — cancel that so clicking Copy never moves the
    // caret or scrolls the block.
    copyBtn.contentEditable = 'false';
    copyBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    copyBtn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      try {
        const code = codeBlockClipboardText(
          this.doc,
          this.isFenced,
          this.startLine,
          this.endLine,
        );
        await copyPlainText(code);
        copyBtn.textContent = '✓';
        window.setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = copyLabelGetter();
        }, 1200);
      } catch {
        /* clipboard denied — leave the label alone rather than toast from
           inside a CM widget. */
      }
    });

    const runOpts = this.runnableLang ? codeRunConfigGetter() : null;
    const canFold = this.canFold;
    const hasRun = !!(this.runnableLang && runOpts?.enabled);
    if (!canFold && !hasRun) {
      return copyBtn;
    }

    const actions = document.createElement('span');
    actions.className = 'cm-md-code-actions';
    actions.contentEditable = 'false';
    actions.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });

    if (canFold) {
      const foldBtn = document.createElement('button');
      foldBtn.type = 'button';
      foldBtn.className = 'cm-md-code-fold';
      foldBtn.textContent = '▾';
      foldBtn.title = 'Fold / unfold code block';
      foldBtn.setAttribute('aria-label', 'Fold / unfold code block');
      foldBtn.contentEditable = 'false';
      foldBtn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      foldBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        toggleCodeBlockFoldAtLine(view, this.startLine);
      });
      actions.appendChild(foldBtn);
    }

    if (!hasRun || !this.runnableLang || !runOpts) {
      actions.appendChild(copyBtn);
      return actions;
    }

    // #751 — When opt-in local code execution is enabled and the fence language
    // is supported, show a ▶ Run button right next to Copy in Live Edit mode.
    const lang = this.runnableLang;

    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'cm-md-code-run';
    runBtn.textContent = `▶ ${runOpts.label}`;
    runBtn.title = `${runOpts.label} (${lang})`;
    runBtn.setAttribute('aria-label', runOpts.label);
    runBtn.contentEditable = 'false';
    runBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    runBtn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const safeLine = Math.min(this.endLine, view.state.doc.lines);
      const anchorPos = view.state.doc.line(safeLine).to;
      if (runBtn.disabled || hasPendingCodeRunAt(view.state, anchorPos)) return;
      const liveOpts = codeRunConfigGetter() || runOpts;
      const runId = nextCodeRunWidgetId++;
      runBtn.disabled = true;
      runBtn.textContent = liveOpts.runningLabel || '…';
      try {
        view.dispatch({
          effects: startLiveCodeRunOutput.of({
            id: runId,
            anchorPos,
            pendingLabel: liveOpts.runningLabel || 'Running…',
            opts: liveOpts,
          }),
        });
        const code = codeBlockClipboardText(
          view.state.doc,
          this.isFenced,
          this.startLine,
          this.endLine,
        );
        const result = await runCodeBlock(lang, code, liveOpts);
        view.dispatch({
          effects: resolveLiveCodeRunOutput.of({ id: runId, result, opts: liveOpts }),
        });
      } finally {
        if (runBtn.isConnected) {
          runBtn.disabled = false;
          const fresh = codeRunConfigGetter() || runOpts;
          runBtn.textContent = `▶ ${fresh.label}`;
        }
      }
    });

    actions.append(runBtn, copyBtn);
    return actions;
  }

  ignoreEvent() {
    return true;
  }
}

/**
 * The text a copy button should put on the clipboard for the code block
 * spanning `startLine`..`endLine` (1-indexed, inclusive).
 *
 * Fenced blocks: drop the opening line and the closing fence (an
 * unterminated block at EOF has none), then strip at most the opening
 * fence's own indentation from each body line — CommonMark's rule, so a
 * fence nested in a list loses the list indent while a Python body keeps
 * its own. Indented (4-space) blocks: strip the whitespace prefix common
 * to every line, which is exactly the indentation that made it a block.
 *
 * Exported for the self-test harness.
 */
export function codeBlockClipboardText(
  doc: { line(n: number): { text: string } },
  isFenced: boolean,
  startLine: number,
  endLine: number,
): string {
  let bodyStart = startLine;
  let bodyEnd = endLine;
  if (isFenced) {
    bodyStart = startLine + 1;
    if (endLine > startLine && /^[ \t]*(`{3,}|~{3,})[ \t]*$/.test(doc.line(endLine).text)) {
      bodyEnd = endLine - 1;
    }
  }
  if (bodyEnd < bodyStart) return '';
  const lines: string[] = [];
  for (let n = bodyStart; n <= bodyEnd; n += 1) lines.push(doc.line(n).text);
  const text = lines.join('\n');
  if (!isFenced) return dedentIndented(text);
  const fenceIndent = /^[ \t]*/.exec(doc.line(startLine).text)?.[0] ?? '';
  return dedentFenced(text, fenceIndent);
}

// Heading nodes 1..6 → level
const HEADING_LEVELS: Record<string, number> = {
  ATXHeading1: 1, ATXHeading2: 2, ATXHeading3: 3,
  ATXHeading4: 4, ATXHeading5: 5, ATXHeading6: 6,
  SetextHeading1: 1, SetextHeading2: 2,
};

function frontMatterEndPos(doc: { lines: number; line: (n: number) => { text: string; to: number } }): number {
  if (doc.lines < 2) return 0;
  const first = doc.line(1).text.replace(/^\uFEFF/, '').trim();
  if (first !== '---') return 0;
  const maxLines = Math.min(doc.lines, 100);
  for (let n = 2; n <= maxLines; n += 1) {
    const t = doc.line(n).text.trim();
    if (t === '---' || t === '...') {
      return doc.line(n).to;
    }
  }
  return 0;
}

export function buildDecorations(
  view: EditorView,
  showMarkers = false,
  hideActiveLineMarkers = false,
): DecorationSet {
  const sel = view.state.selection.main;
  const dragging = isDragging(view.state);
  const suppressCaretReveal = dragging || hideActiveLineMarkers;
  const realFromLine = dragging ? -1 : view.state.doc.lineAt(sel.from).number;
  const realToLine = dragging ? -1 : view.state.doc.lineAt(sel.to).number;
  const fromLine = suppressCaretReveal ? -1 : realFromLine;
  const toLine = suppressCaretReveal ? -1 : realToLine;
  const tree = syntaxTree(view.state);
  const fmEnd = frontMatterEndPos(view.state.doc);

  // We collect into a flat list of `Range<Decoration>` and then call
  // `Decoration.set(ranges, /* sort */ true)` — that's the documented
  // forgiving path for adding line + mark decorations together. The
  // `sort=true` arg lets CM6 sort by (from, startSide) for us, which is
  // necessary because line and mark decorations have different sides.
  const ranges: Range<Decoration>[] = [];

  const seenQuoteLines = new Set<number>();
  const seenFencedLines = new Set<number>();
  const seenCopyBlocks = new Set<number>();
  const seenHeadingLines = new Set<number>();
  const seenListLines = new Set<number>();
  const seenInlineHtmlLines = new Set<number>();
  const seenDefLines = new Set<number>();
  const pendingInlineSvgs: Array<{ from: number; to: number; source: string }> = [];

  // Collect line numbers belonging to closed `$$...$$` / `\[...\]` math blocks
  // (skipping fenced code blocks) so we never emit overlapping Markdown
  // decorations (`EmphasisMark` on `_`, `Escape` on `\\`, `^...^` sup/sub)
  // inside a `MathWidget` block replacement.
  const mathBlockLines = new Set<number>();
  const svgBlockLines = new Set<number>();
  const codeLines = getMarkdownCodeLines(view.state.doc);
  {
    const doc = view.state.doc;
    let docLines: string[] | null = null;
    let maxVisLine = 0;
    for (const { to } of view.visibleRanges) {
      const ln = doc.lineAt(Math.min(to, doc.length)).number;
      if (ln > maxVisLine) maxVisLine = ln;
    }
    const scanLimit = Math.min(doc.lines, maxVisLine + 50);
    for (let ln = 1; ln <= scanLimit; ln += 1) {
      if (codeLines[ln - 1] !== CODE_LINE_NONE) continue;
      const trimmed = doc.line(ln).text.trim();
      if (trimmed.startsWith('<') && /^<svg(?=[\s/>]|$)/i.test(trimmed)) {
        if (!docLines) docLines = doc.toString().split('\n');
        const relEnd = findHtmlBlockEnd(docLines, ln - 1);
        if (relEnd !== null) {
          for (let k = ln; k <= relEnd + 1; k += 1) svgBlockLines.add(k);
          ln = relEnd + 1;
          continue;
        }
      }
      const mathKind = classifyDisplayMathLine(trimmed, true);
      if (mathKind) {
        const isBracket = trimmed.startsWith('\\[');
        if (mathKind === 'single') {
          mathBlockLines.add(ln);
          continue;
        }
        const maxMathEnd = Math.min(doc.lines, ln + 150);
        let endLn = ln + 1;
        let closedMath = false;
        while (endLn <= maxMathEnd) {
          if (codeLines[endLn - 1] !== CODE_LINE_NONE) {
            break;
          }
          const nt = doc.line(endLn).text.trim();
          if (/^(?:`{3,}|~{3,}|#{1,6}[ \t])/.test(nt)) {
            break;
          }
          if (
            isBracket
              ? endsWithUnescapedCloseBracket(nt)
              : endsWithUnescapedDoubleDollars(nt)
          ) {
            closedMath = true;
            break;
          }
          endLn += 1;
        }
        if (closedMath && endLn <= doc.lines) {
          for (let k = ln; k <= endLn; k += 1) mathBlockLines.add(k);
          ln = endLn;
        }
      }
    }
  }

  // Lazy per-line cache of inline math (`$...$`, `\(...\)`, `\[...\]`) ranges
  // in document coordinates so we NEVER emit overlapping `hideDeco` / `Emphasis`
  // / `Escape` / `sup` / `sub` / HTML decorations on top of `InlineMathWidget`.
  const inlineMathCache = new Map<number, Array<{ from: number; to: number }>>();
  const getLineInlineMath = (lineNo: number): Array<{ from: number; to: number }> => {
    const hit = inlineMathCache.get(lineNo);
    if (hit) return hit;
    if (codeLines[lineNo - 1] !== CODE_LINE_NONE) {
      inlineMathCache.set(lineNo, []);
      return [];
    }
    const lineObj = view.state.doc.line(lineNo);
    const t = lineObj.text;
    let list: Array<{ from: number; to: number }> = [];
    if (t.includes('$') || t.includes('\\(') || t.includes('\\[')) {
      const spans = inlineMathSpans(t);
      if (spans.length > 0) {
        list = spans.map((s) => ({ from: lineObj.from + s.start, to: lineObj.from + s.end }));
      }
    }
    inlineMathCache.set(lineNo, list);
    return list;
  };
  const overlapsInlineMath = (startPos: number, endPos: number, startLine: number, endLine: number): boolean => {
    if (endPos <= startPos) return false;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      // InlineMathWidget is suppressed while caret is on the line (unless Pure WYSIWYG)
      if (!hideActiveLineMarkers && ln >= fromLine && ln <= toLine) continue;
      const spans = getLineInlineMath(ln);
      for (const s of spans) {
        if (startPos < s.to && endPos > s.from) return true;
      }
    }
    return false;
  };
  const containsInlineMathStrictly = (startPos: number, endPos: number, startLine: number, endLine: number): boolean => {
    if (endPos <= startPos) return false;
    let hasEnclosed = false;
    for (let ln = startLine; ln <= endLine; ln += 1) {
      if (!hideActiveLineMarkers && ln >= fromLine && ln <= toLine) continue;
      const spans = getLineInlineMath(ln);
      for (const s of spans) {
        if (startPos < s.to && endPos > s.from) {
          // If the container only encloses the math span (startPos <= s.from && endPos >= s.to),
          // keep formatting the outer container (`**加法 \(a+b\)**`); only reject if it crosses
          // inside a math span boundary (`$x_1$ and $x_2$`).
          if (startPos > s.from || endPos < s.to) return false;
          hasEnclosed = true;
        }
      }
    }
    return hasEnclosed;
  };
  const INLINE_CONTAINERS = new Set([
    'Emphasis',
    'StrongEmphasis',
    'Strikethrough',
    'InlineCode',
    'Link',
  ]);
  // #836 — Track `[!NOTE]`/`[!TIP]`/... header marker spans inside callouts so
  // Lezer's `Link` / `LinkMark` rules never underline `!tip` as a broken link.
  const calloutMarkerRanges: Array<{ from: number; to: number }> = [];
  const overlapsCalloutMarker = (startPos: number, endPos: number): boolean => {
    for (const r of calloutMarkerRanges) {
      if (startPos < r.to && endPos > r.from) return true;
    }
    return false;
  };
  const BLOCK_CONTAINERS = new Set([
    'Document',
    'Paragraph',
    'Blockquote',
    'BulletList',
    'OrderedList',
    'ListItem',
  ]);

  for (const { from, to } of view.visibleRanges) {
    const firstVisibleLine = view.state.doc.lineAt(from).number;
    const lastVisibleLine = view.state.doc.lineAt(
      Math.min(to, view.state.doc.length),
    ).number;
    tree.iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        const nFrom = node.from;
        const nTo = node.to;
        // Do not misparse leading YAML front-matter (`---\ninbox: true\n---`)
        // as a HorizontalRule (<hr>) on line 1 + a SetextHeading2 on the
        // closing `---` (which hid the opening `---` and left `inbox: true\n---`
        // exposed as an H2 heading).
        if (fmEnd > 0 && nFrom < fmEnd && name !== 'Document') {
          return false;
        }
        const lineAtNode = view.state.doc.lineAt(nFrom).number;
        const lineEndAtNode = view.state.doc.lineAt(
          Math.min(nTo, view.state.doc.length),
        ).number;
        if (
          !BLOCK_CONTAINERS.has(name) &&
          (mathBlockLines.has(lineAtNode) || mathBlockLines.has(lineEndAtNode))
        ) {
          return false;
        }
        // Skip inline Markdown nodes / marks that overlap an active `InlineMathWidget`
        // (e.g. `\{`, `\_`, `$x_1$ and $x_2$` emphasis, `$a * b * c$`), preventing
        // conflicting decorations on top of InlineMathWidget. Keep outer wrapper
        // containers that strictly enclose a math span (e.g. `**加法 \(a+b\)**`).
        if (
          (INLINE_CONTAINERS.has(name) || HIDDEN_MARK_NODES.has(name) || name === 'Escape' || name === 'URL') &&
          overlapsInlineMath(nFrom, nTo, lineAtNode, lineEndAtNode)
        ) {
          if (INLINE_CONTAINERS.has(name) && containsInlineMathStrictly(nFrom, nTo, lineAtNode, lineEndAtNode)) {
            // Let the outer container style apply; inner marks inside the math span
            // will still be skipped individually when visited.
          } else {
            return false;
          }
        }
        const caretTouches = lineEndAtNode >= fromLine && lineAtNode <= toLine;
        const nodeLineText =
          lineAtNode === lineEndAtNode ? view.state.doc.line(lineAtNode).text : '';
        // #561 / #605 — Standalone image lines keep their Markdown source line
        // visible above the rendered ImageWidget by default, unless Pure WYSIWYG
        // (`hideActiveLineMarkers`) is enabled where all raw syntax stays hidden.
        const onStandaloneImage =
          !hideActiveLineMarkers &&
          nodeLineText !== '' &&
          isStandaloneImageLine(nodeLineText);

        // #506 / #605 — When `showMarkers` is off and the caret does not reveal
        // source (`!caretTouches`), `liveBlocksExtension` replaces the `Image`
        // range with an `ImageWidget`. Skip emitting overlapping `hideDeco`
        // replacements on child nodes inside that `Image`.
        if (name === 'Image' && !onStandaloneImage && !showMarkers && !caretTouches) {
          return false;
        }

        // ---- Marker hiding (off-line only) ----
        if (HIDDEN_MARK_NODES.has(name)) {
          if (name === 'LinkMark' && overlapsCalloutMarker(nFrom, nTo)) {
            return;
          }
          // #530 / #605 — Keep ` ```mermaid ` visible on the opening fence line next
          // to the `+`/`−` fold toggle button unless Pure WYSIWYG is on.
          const isMermaidHeaderMark =
            !hideActiveLineMarkers &&
            (name === 'CodeMark' || name === 'CodeInfo') &&
            /^\s*(`{3,}|~{3,})\s*(?:mermaid\s*|excalidraw(?:\b[^\n]*)?)$/i.test(
              view.state.doc.lineAt(nFrom).text,
            );
          if (showMarkers || isMermaidHeaderMark || onStandaloneImage) {
            // Dimmed, never removed — so the line looks the same whether or
            // not the caret is on it (#353 / #530 / #561).
            if (nTo > nFrom) ranges.push(markerMark.range(nFrom, nTo));
            return;
          }
          if (!caretTouches && nTo > nFrom) {
            // v4.3.5 #83 — for ATX heading marks (`#`, `##`, …) also hide
            // the single trailing space that separates the marker from
            // the heading text. Without this, the space character remains
            // and renders at the heading line's font-size, so H1 (1.85em
            // space) visibly indents further than H4 (1.1em space) etc.
            // Headings end up looking left-staggered instead of aligned.
            let hideTo = nTo;
            if (name === 'HeaderMark') {
              const line = view.state.doc.lineAt(nFrom);
              // Setext headings put `HeaderMark` on the underline (---/===)
              // line, with no following space to eat. Only widen for ATX.
              if (line.from === nFrom && nTo - nFrom <= 6) {
                const after = view.state.doc.sliceString(nTo, Math.min(nTo + 1, view.state.doc.length));
                if (after === ' ') hideTo = nTo + 1;
              }
            }
            ranges.push(hideDeco.range(nFrom, hideTo));
          }
          return;
        }

        // ---- URL: hide only when it's the destination part of a real
        //      `[label](url)` link. Bare GFM URLs (`https://x.com`) and
        //      autolinks (`<https://x.com>`) make the URL the visible link
        //      text, so they get `linkMark` (#431). ----
        if (name === 'URL') {
          const parent = node.node.parent;
          // GFM also emits a URL node for a URL-valued label (#395).
          // Only the URL immediately following `(` is the destination.
          const previous = node.node.prevSibling;
          const inLabeledLink =
            (parent?.name === 'Link' || parent?.name === 'Image') &&
            previous?.name === 'LinkMark' &&
            view.state.doc.sliceString(previous.from, previous.to) === '(';
          if (inLabeledLink) {
            if (!showMarkers && !onStandaloneImage && !caretTouches && nTo > nFrom) {
              ranges.push(hideDeco.range(nFrom, nTo));
            } else if (nTo > nFrom) {
              ranges.push(urlMark.range(nFrom, nTo));
            }
          } else if (nTo > nFrom) {
            ranges.push(linkMark.range(nFrom, nTo));
            ranges.push(urlMark.range(nFrom, nTo));
          }
          return;
        }

        // ---- Headings: line class for sizing + heading mark on text ----
        if (HEADING_LEVELS[name]) {
          const level = HEADING_LEVELS[name];
          const isSetext = name === 'SetextHeading1' || name === 'SetextHeading2';
          let lastContentLine = lineAtNode;
          if (isSetext) {
            let underlineLine = lineEndAtNode;
            for (let ch = node.node.firstChild; ch; ch = ch.nextSibling) {
              if (ch.name === 'HeaderMark') {
                underlineLine = view.state.doc.lineAt(ch.from).number;
                break;
              }
            }
            lastContentLine = Math.max(lineAtNode, underlineLine - 1);
          }
          for (
            let ln = Math.max(firstVisibleLine, lineAtNode);
            ln <= Math.min(lastVisibleLine, lastContentLine);
            ln += 1
          ) {
            const lineObj = view.state.doc.line(ln);
            if (!seenHeadingLines.has(lineObj.from)) {
              seenHeadingLines.add(lineObj.from);
              ranges.push(headingLine(level).range(lineObj.from));
            }
          }
          if (nFrom < nTo) {
            ranges.push(
              headingClass(level).range(nFrom, Math.min(nTo, view.state.doc.length)),
            );
          }
          return;
        }

        // ---- Inline strong / emphasis / strike ----
        if (name === 'StrongEmphasis' && nFrom < nTo) {
          ranges.push(strongMark.range(nFrom, nTo));
          return;
        }
        if (name === 'Emphasis' && nFrom < nTo) {
          ranges.push(emMark.range(nFrom, nTo));
          return;
        }
        if (name === 'Strikethrough' && nFrom < nTo) {
          ranges.push(strikeMark.range(nFrom, nTo));
          return;
        }

        // ---- Inline code ----
        if (name === 'InlineCode' && nFrom < nTo) {
          ranges.push(codeMark.range(nFrom, nTo));
          return;
        }

        // ---- Links ----
        if (name === 'Link' && nFrom < nTo) {
          if (overlapsCalloutMarker(nFrom, nTo)) return;
          ranges.push(linkMark.range(nFrom, nTo));
          return;
        }

        // ---- Blockquote & GitHub/Obsidian Callout line styling (#836) ----
        if (name === 'Blockquote') {
          const startLine = view.state.doc.lineAt(nFrom).number;
          const endLine = view.state.doc.lineAt(
            Math.min(nTo, view.state.doc.length),
          ).number;
          const firstLineObj = view.state.doc.line(startLine);
          const calloutMatch = CALLOUT_HEADER_RE.exec(firstLineObj.text);
          const calloutKind = calloutMatch
            ? CALLOUT_KIND_ALIAS[calloutMatch[3].toLowerCase()] ?? null
            : null;
          if (calloutMatch && calloutKind) {
            const markerFrom = firstLineObj.from + calloutMatch[1].length;
            const markerTo = markerFrom + calloutMatch[2].length;
            calloutMarkerRanges.push({ from: markerFrom, to: markerTo });
            const caretOnHeader = startLine >= fromLine && startLine <= toLine;
            if (!showMarkers && !caretOnHeader) {
              ranges.push(
                Decoration.replace({
                  widget: new CalloutLabelWidget(calloutKind),
                }).range(markerFrom, markerTo),
              );
            }
          }
          const loopStart = Math.max(startLine, firstVisibleLine);
          const loopEnd = Math.min(endLine, lastVisibleLine);
          const lineDeco = calloutKind ? calloutLine(calloutKind) : quoteLine;
          for (let ln = loopStart; ln <= loopEnd; ln++) {
            const lineObj = view.state.doc.line(ln);
            if (!seenQuoteLines.has(lineObj.from)) {
              seenQuoteLines.add(lineObj.from);
              ranges.push(lineDeco.range(lineObj.from));
              if (ln === startLine) ranges.push(blockFirstLine.range(lineObj.from));
              if (ln === endLine) ranges.push(blockLastLine.range(lineObj.from));
            }
          }
          return;
        }

        // ---- Fenced code block background + copy button ----
        if (name === 'FencedCode' || name === 'CodeBlock') {
          const rawStartLine = view.state.doc.lineAt(nFrom).number;
          const rawEndLine = view.state.doc.lineAt(
            Math.min(nTo, view.state.doc.length),
          ).number;
          const isFenced = name === 'FencedCode';
          const codeSegments: Array<[number, number]> = [];
          if (isFenced) {
            codeSegments.push([rawStartLine, rawEndLine]);
          } else {
            // Split Lezer `CodeBlock` around interior `CODE_LINE_NONE` gaps
            // (such as #793 indented pipe tables or multi-paragraph footnote
            // continuations sandwiched between indented code blocks).
            let segStart = -1;
            for (let ln = rawStartLine; ln <= rawEndLine; ln += 1) {
              if (codeLines[ln - 1] !== CODE_LINE_NONE) {
                if (segStart < 0) segStart = ln;
              } else if (segStart >= 0) {
                codeSegments.push([segStart, ln - 1]);
                segStart = -1;
              }
            }
            if (segStart >= 0) codeSegments.push([segStart, rawEndLine]);
          }
          if (codeSegments.length === 0) return;
          for (const [startLine, endLine] of codeSegments) {
          const firstLineObj = view.state.doc.line(startLine);
          let inBlockquote = seenQuoteLines.has(firstLineObj.from) || /^\s*>/.test(firstLineObj.text);
          if (!inBlockquote) {
            let anc = (node.node as unknown as MdSyntaxNode).parent;
            while (anc) {
              if (anc.name === 'Blockquote') {
                inBlockquote = true;
                break;
              }
              anc = anc.parent;
            }
          }
          const fenceIndentCols =
            isFenced && !inBlockquote ? Math.max(0, nFrom - firstLineObj.from) : 0;
          let fencedMarginLeft = '';
          if (fenceIndentCols > 0) {
            let indentEm = Math.min(8, fenceIndentCols * 0.58);
            let cur = (node.node as unknown as MdSyntaxNode).parent;
            while (cur) {
              if (cur.name === 'ListItem') {
                for (let ch = cur.firstChild; ch; ch = ch.nextSibling) {
                  if (ch.name === 'ListMark') {
                    const markLine = view.state.doc.lineAt(ch.from);
                    const mark = view.state.doc.sliceString(ch.from, ch.to);
                    const isBullet = mark === '-' || mark === '*' || mark === '+';
                    const leadSpaces = ch.from - markLine.from;
                    const markLen = ch.to - ch.from;
                    let listDepth = 0;
                    for (let p = cur.parent; p; p = p.parent) {
                      if (p.name === 'BulletList' || p.name === 'OrderedList') listDepth++;
                    }
                    const depth = Math.max(0, listDepth - 1);
                    const baseIndentEm = 0.75;
                    const markEm = isBullet
                      ? 0.95
                      : markLen <= 2
                        ? 1.15
                        : markLen === 3
                          ? 1.65
                          : Math.min(6, markLen * 0.55 + 0.15);
                    const leadEm =
                      leadSpaces > 0
                        ? Math.min(10, Math.max(depth * 1.4, leadSpaces * 0.55))
                        : 0;
                    indentEm = baseIndentEm + Math.min(12, leadEm + markEm);
                    break;
                  }
                }
                break;
              }
              cur = cur.parent;
            }
            // `.cm-md-fenced-line` sets `font-size: 0.8125em`, so scale `em`
            // by `1 / 0.8125` to match the list item's parent-font `em` indent.
            fencedMarginLeft = `${(indentEm / 0.8125).toFixed(2)}em`;
          }
          const bodyStart = isFenced ? startLine + 1 : startLine;
          const hasClosingFence =
            isFenced &&
            endLine > startLine &&
            /^\s*(?:>\s*)*(`{3,}|~{3,})\s*$/.test(view.state.doc.line(endLine).text);
          const bodyEnd = hasClosingFence ? endLine - 1 : endLine;
          const loopStart = Math.max(startLine, firstVisibleLine);
          const loopEnd = Math.min(endLine, lastVisibleLine);
          for (let ln = loopStart; ln <= loopEnd; ln++) {
            const lineObj = view.state.doc.line(ln);
            if (!seenFencedLines.has(lineObj.from)) {
              seenFencedLines.add(lineObj.from);
              const leadingSpaces = /^[ ]*/.exec(lineObj.text)?.[0].length ?? 0;
              const stripCols = !showMarkers && fenceIndentCols > 0
                ? Math.min(fenceIndentCols, leadingSpaces)
                : 0;
              const styleParts: string[] = [];
              if (fencedMarginLeft) styleParts.push(`margin-left: ${fencedMarginLeft};`);
              if (stripCols > 0) styleParts.push(`text-indent: -${stripCols}ch;`);
              const styleAttr = styleParts.length > 0 ? styleParts.join(' ') : undefined;
              if (ln >= bodyStart && ln <= bodyEnd) {
                const attrs: Record<string, string> = {
                  'data-cb-line': String(ln - bodyStart + 1),
                };
                if (styleAttr) attrs.style = styleAttr;
                ranges.push(
                  Decoration.line({
                    class: 'cm-md-fenced-line cm-md-fenced-body-line',
                    attributes: attrs,
                  }).range(lineObj.from),
                );
              } else if (styleAttr) {
                ranges.push(
                  Decoration.line({
                    class: 'cm-md-fenced-line',
                    attributes: { style: styleAttr },
                  }).range(lineObj.from),
                );
              } else {
                ranges.push(fencedLine.range(lineObj.from));
              }
              if (ln === startLine) ranges.push(blockFirstLine.range(lineObj.from));
              if (ln === endLine) ranges.push(blockLastLine.range(lineObj.from));
            }
          }
          // v4.11.18 — the copy button rides the block's first line and is
          // positioned into its top-right corner by CSS. Only emit it when
          // that line is inside the range we're building decorations for
          // (ViewPlugin decorations must stay within the viewport), and only
          // once per block when a block straddles two visible ranges.
          const firstLine = view.state.doc.line(startLine);
          if (
            firstLine.from >= from
            && firstLine.from <= to
            && !seenCopyBlocks.has(firstLine.from)
          ) {
            seenCopyBlocks.add(firstLine.from);
            let hasNonEmptyBody = false;
            for (let probe = bodyStart; probe <= bodyEnd; probe += 1) {
              if (view.state.doc.line(probe).text.trim().length > 0) {
                hasNonEmptyBody = true;
                break;
              }
            }
            if (hasNonEmptyBody) {
              const runCfg = codeRunConfigGetter();
              const runnableLang =
                isFenced && runCfg?.enabled
                  ? extractRunnableFenceLanguage(firstLine.text)
                  : null;
              const foldingActive = Boolean(view.state.field(foldState, false));
              ranges.push(
                Decoration.widget({
                  widget: new CodeCopyWidget(
                    view.state.doc,
                    isFenced,
                    startLine,
                    endLine,
                    runnableLang,
                    foldingActive && isFenced && endLine > startLine,
                  ),
                  side: -1,
                }).range(firstLine.from),
              );
            }
          }
          }
          return;
        }

        // ---- List markers (v4.7.1) + hanging indent (#469) ----
        // Bullets (`-`/`*`/`+`) become a • glyph; ordered numbers stay; a
        // task item's dash is hidden so the checkbox widget leads. Revealed
        // (raw) on the caret line so the marker stays editable.
        // #469: apply a matched `padding-left: X; text-indent: -X` line
        // decoration so soft-wrapped continuation lines hang aligned with the
        // list item body instead of wrapping back under the number/bullet.
        if (name === 'ListMark') {
          const lineObj = view.state.doc.lineAt(nFrom);
          const mark = view.state.doc.sliceString(nFrom, nTo);
          const isBullet = mark === '-' || mark === '*' || mark === '+';
          const isTask = isBullet && listItemHasTask(node.node as unknown as MdSyntaxNode);
          const after = view.state.doc.sliceString(
            nTo,
            Math.min(nTo + 1, view.state.doc.length),
          );
          const prefixTo = after === ' ' ? nTo + 1 : nTo;
          if (!seenListLines.has(lineObj.from)) {
            seenListLines.add(lineObj.from);
            // #678 — When a list item lives inside a blockquote (`> - item`),
            // exclude the leading `> ` quote prefix from `leadSpaces` and add
            // `.cm-md-quote-line`'s 16px left padding so blockquote list markers
            // align with plain blockquote text instead of clobbering padding.
            const quotePrefixMatch = /^(?:[ \t]*>[ \t]?)+/.exec(lineObj.text);
            const inQuote = !!quotePrefixMatch;
            const quotePrefixLen = quotePrefixMatch ? quotePrefixMatch[0].length : 0;
            const leadSpaces = Math.max(0, nFrom - (lineObj.from + quotePrefixLen));
            const markLen = nTo - nFrom;
            // #640 — Compute list nesting depth from ancestor list nodes so:
            //  1. Each nesting level gets a clear ~4-space visual indent (`1.4em`)
            //  2. Bullet markers cycle `•` → `◦` → `▪` across levels
            //  3. Leading indent is placed strictly BEFORE the marker so the gap
            //     between marker and item text is identical at every level.
            let listDepth = 0;
            for (let p = node.node.parent; p; p = p.parent) {
              if (p.name === 'BulletList' || p.name === 'OrderedList') listDepth++;
            }
            const depth = Math.max(0, listDepth - 1);
            // #486 / #617 — Keep list markers tight and natural next to body text
            // while still preserving hanging-indent alignment across wrapped lines:
            // bullets `• ` take 0.95em, 1-digit `1.`..`9.` take 1.15em, 2-digit
            // `10.`..`99.` take 1.65em, and 3+ digits scale smoothly.
            const markEm = isBullet
              ? 0.95
              : markLen <= 2
                ? 1.15
                : markLen === 3
                  ? 1.65
                  : Math.min(6, markLen * 0.55 + 0.15);
            const leadEm =
              leadSpaces > 0
                ? Math.min(10, Math.max(depth * 1.4, leadSpaces * 0.55))
                : 0;
            // Give top-level list lines a base left indentation (`0.75em`) so bullets
            // and ordered markers sit indented relative to headings/paragraphs (matching
            // Preview/Split mode) while preserving hanging-indent alignment on wrapped lines.
            // Inside a blockquote, start flush with the blockquote's 16px text edge.
            const baseIndentEm = inQuote ? 0 : 0.75;
            const indentEm = Math.min(12, leadEm + markEm);
            const padLeftStr = inQuote
              ? `calc(16px + ${indentEm.toFixed(2)}em)`
              : `${(baseIndentEm + indentEm).toFixed(2)}em`;
            const textIndentStr = `-${indentEm.toFixed(2)}em`;
            ranges.push(
              Decoration.line({
                class: 'cm-md-list-line',
                attributes: {
                  style: `padding-left: ${padLeftStr}; text-indent: ${textIndentStr};`,
                },
              }).range(lineObj.from),
            );
            // #486 / #640 — Give leading spaces/tabs their own fixed-width inline-block
            // (`leadEm`) and the marker + trailing space its own fixed-width
            // inline-block (`markEm`) so proportional-font spaces never inflate
            // the gap AFTER the marker on nested levels.
            const leadLimit = lineObj.from + quotePrefixLen;
            let leadFrom = nFrom;
            while (leadFrom > leadLimit) {
              const ch = view.state.doc.sliceString(leadFrom - 1, leadFrom);
              if (ch === ' ' || ch === '\t') leadFrom--;
              else break;
            }
            const spanLeadEm =
              leadFrom === leadLimit
                ? leadEm
                : nFrom > leadFrom
                  ? Math.min(10, Math.max(depth * 1.4, (nFrom - leadFrom) * 0.55))
                  : 0;
            if (nFrom > leadFrom && spanLeadEm > 0) {
              ranges.push(
                Decoration.mark({
                  class: 'cm-md-list-indent',
                  attributes: {
                    style: `display: inline-block; min-width: ${spanLeadEm.toFixed(2)}em; text-indent: 0; white-space: pre;`,
                  },
                }).range(leadFrom, nFrom),
              );
            }
            if (!isTask && (after === ' ' || after === '\t')) {
              if (!showMarkers && !caretTouches && isBullet && nTo > nFrom) {
                ranges.push(
                  Decoration.replace({
                    widget: new BulletWidget(markEm, depth),
                  }).range(nFrom, prefixTo),
                );
                return;
              }
              // #693 — While the caret is actively on this list line, avoid
              // wrapping `- ` / `1. ` in `display: inline-block` so typing `- `
              // followed by text on Windows WebView2 never hits an inline-block
              // boundary caret jump.
              ranges.push(
                Decoration.mark({
                  class: 'cm-md-list-prefix',
                  attributes: {
                    style: caretTouches
                      ? 'white-space: pre; font-variant-numeric: tabular-nums;'
                      : `display: inline-block; width: ${markEm.toFixed(2)}em; text-indent: 0; white-space: pre; font-variant-numeric: tabular-nums;`,
                  },
                }).range(nFrom, prefixTo),
              );
            } else if (isTask && (showMarkers || caretTouches) && (after === ' ' || after === '\t')) {
              // #897 — task-list dash stays raw while markers are visible (the
              // checkbox widget only mounts when markers are hidden); colour it
              // like any other list marker without changing its layout.
              ranges.push(
                Decoration.mark({ class: 'cm-md-list-prefix' }).range(nFrom, prefixTo),
              );
            }
          }
          if (showMarkers || caretTouches || nTo <= nFrom) return;
          if (!isBullet) return; // ordered list ("1.", "2)") keeps its number
          if (isTask) {
            // Hide "- " (dash + trailing space) — the checkbox renders the item.
            ranges.push(hideDeco.range(nFrom, prefixTo));
          } else {
            let listDepth = 0;
            for (let p = node.node.parent; p; p = p.parent) {
              if (p.name === 'BulletList' || p.name === 'OrderedList') listDepth++;
            }
            const depth = Math.max(0, listDepth - 1);
            ranges.push(
              depth > 0
                ? Decoration.replace({ widget: new BulletWidget(0, depth) }).range(nFrom, nTo)
                : bulletDeco.range(nFrom, nTo),
            );
          }
          return;
        }

        // ---- Horizontal rule (v4.7.1): `---` / `***` / `___` → <hr> ----
        if (name === 'HorizontalRule') {
          if (showMarkers || caretTouches || nTo <= nFrom) return;
          ranges.push(hrDeco.range(nFrom, nTo));
          return;
        }

        // ---- Backslash escapes (`\#`, `\*`, `\[`, etc.) ----
        if (name === 'Escape' && nTo - nFrom >= 2) {
          if (showMarkers || caretTouches) {
            ranges.push(markerMark.range(nFrom, nFrom + 1));
          } else {
            ranges.push(hideDeco.range(nFrom, nFrom + 1));
          }
          return;
        }
      },
    });

    // Paired inline HTML is valid Markdown, but CodeMirror's live editor used
    // to leave tags such as `<strong>` and `<sup>` visible; ditto the
    // markdown-it-mark `==highlight==` the preview renders (#199). Hide the
    // paired markers and style their contents while the caret is off the
    // line. Moving the caret onto the line reveals the exact source for
    // editing. Fenced-code lines and inline-code spans are skipped — they
    // must show their source verbatim.
    for (let lineNo = firstVisibleLine; lineNo <= lastVisibleLine; lineNo += 1) {
      if (seenInlineHtmlLines.has(lineNo)) continue;
      seenInlineHtmlLines.add(lineNo);
      if (mathBlockLines.has(lineNo) || svgBlockLines.has(lineNo)) continue;
      const line = view.state.doc.line(lineNo);
      if (seenFencedLines.has(line.from)) continue;
      const rawText = line.text;
      if (!showMarkers && lineNo >= fromLine && lineNo <= toLine) continue;
      const hasAngle = rawText.includes('<');
      const hasMarkEq = rawText.includes('==');
      const hasSupSub = rawText.includes('^') || rawText.includes('~');
      if (!hasAngle && !hasMarkEq && !hasSupSub) continue;
      const base = line.from;
      let scanText = rawText.includes('`') ? maskInlineCode(rawText) : rawText;
      // Mask out inline math spans (`$...$`, `\(...\)`, `\[...\]`) so `<...>`
      // (`$a < b$ and $c > d$`), `^...^` (`$x^2$`), `~...~`, and `==` inside LaTeX
      // never emit conflicting decorations on top of InlineMathWidget (including
      // when `alwaysShowMarkers` is enabled).
      if (rawText.includes('$') || rawText.includes('\\(') || rawText.includes('\\[')) {
        const mathSpans = getLineInlineMath(lineNo);
        if (mathSpans.length > 0) {
          const chars = scanText.split('');
          for (const ms of mathSpans) {
            const relFrom = Math.max(0, ms.from - base);
            const relTo = Math.min(chars.length, ms.to - base);
            for (let k = relFrom; k < relTo; k += 1) chars[k] = ' ';
          }
          scanText = chars.join('');
        }
      }
      const tagDeco = showMarkers ? markerMark : hideDeco;
      const caretOnRealLine = realFromLine > 0 && lineNo >= realFromLine && lineNo <= realToLine;
      if (hasAngle && !showMarkers && !caretOnRealLine) {
        const inlineSvgs = findInlineSvgSpans(rawText.includes('`') ? maskInlineCode(rawText) : rawText);
        if (inlineSvgs.length > 0) {
          const lineMathSpans = rawText.includes('$') || rawText.includes('\\(') || rawText.includes('\\[') ? getLineInlineMath(lineNo) : [];
          const chars = scanText.split('');
          for (const svgSpan of inlineSvgs) {
            const absFrom = base + svgSpan.from;
            const absTo = base + svgSpan.to;
            const rawSvg = rawText.slice(svgSpan.from, svgSpan.to);
            if (lineMathSpans.some((ms) => ms.from < absTo && ms.to > absFrom) || rawSvg.includes('![')) continue;
            pendingInlineSvgs.push({ from: absFrom, to: absTo, source: rawSvg });
            for (let k = svgSpan.from; k < svgSpan.to; k += 1) chars[k] = ' ';
          }
          scanText = chars.join('');
        }
      }
      if (hasAngle) {
        for (const span of findInlineHtmlSpans(scanText)) {
          ranges.push(tagDeco.range(base + span.openFrom, base + span.openTo));
          if (span.contentTo > span.contentFrom) {
            ranges.push(
              inlineHtmlMark(span.kind, span.bgColor, span.textColor).range(
                base + span.contentFrom,
                base + span.contentTo,
              ),
            );
          }
          ranges.push(tagDeco.range(base + span.closeFrom, base + span.closeTo));
        }
      }
      if (hasMarkEq) {
        for (const span of findMarkSpans(scanText)) {
          ranges.push(tagDeco.range(base + span.openFrom, base + span.openTo));
          ranges.push(
            htmlMarkMark.range(base + span.contentFrom, base + span.contentTo),
          );
          ranges.push(tagDeco.range(base + span.closeFrom, base + span.closeTo));
        }
      }
      if (hasSupSub) {
        for (const span of findSupSubSpans(scanText)) {
          ranges.push(tagDeco.range(base + span.openFrom, base + span.openTo));
          if (span.contentTo > span.contentFrom) {
            ranges.push(
              inlineHtmlMark(span.kind, span.bgColor, span.textColor).range(
                base + span.contentFrom,
                base + span.contentTo,
              ),
            );
          }
          ranges.push(tagDeco.range(base + span.closeFrom, base + span.closeTo));
        }
      }
    }

    // #904 — Fenced container callouts (`:::alert-xxx` / `:::xxx` ... `:::`) in Live Edit.
    {
      const doc = view.state.doc;
      const isInsideCodeBlock = (pos: number): boolean => {
        for (let node: { name: string; parent: any } | null = tree.resolveInner(pos, 1); node; node = node.parent) {
          if (node.name === 'FencedCode' || node.name === 'CodeBlock') return true;
        }
        return false;
      };
      const scanStart = Math.max(1, firstVisibleLine - 60);
      const scanEnd = Math.min(doc.lines, lastVisibleLine + 60);
      for (let ln = scanStart; ln <= scanEnd; ln += 1) {
        const openLine = doc.line(ln);
        if (seenFencedLines.has(openLine.from) || isInsideCodeBlock(openLine.from)) continue;
        const m = FENCED_CALLOUT_OPEN_RE.exec(openLine.text);
        if (!m) continue;
        const fenceLen = m[2].length;
        const kind = CALLOUT_KIND_ALIAS[m[3].toLowerCase()] ?? 'note';
        const customTitle = (m[4] || '').trim();
        const closeRe = new RegExp(`^\\s*:{${fenceLen},}\\s*$`);
        let closeLn = -1;
        let innerFenceChar = '';
        let innerFenceLen = 0;
        for (let k = ln + 1; k <= Math.min(doc.lines, ln + 200); k += 1) {
          const t = doc.line(k).text;
          const fm = /^\s*(`{3,}|~{3,})/.exec(t);
          if (!innerFenceChar && fm) {
            innerFenceChar = fm[1][0];
            innerFenceLen = fm[1].length;
            continue;
          }
          if (innerFenceChar) {
            const fc = new RegExp(`^\\s*\\${innerFenceChar}{${innerFenceLen},}\\s*$`);
            if (fc.test(t)) {
              innerFenceChar = '';
              innerFenceLen = 0;
            }
            continue;
          }
          if (closeRe.test(t)) {
            closeLn = k;
            break;
          }
        }
        if (closeLn < 0) continue;
        const lineDeco = calloutLine(kind);
        const loopStart = Math.max(ln, firstVisibleLine);
        const loopEnd = Math.min(closeLn, lastVisibleLine);
        for (let k = loopStart; k <= loopEnd; k += 1) {
          const lineObj = doc.line(k);
          if (!seenQuoteLines.has(lineObj.from)) {
            seenQuoteLines.add(lineObj.from);
            ranges.push(lineDeco.range(lineObj.from));
            if (k === ln) ranges.push(blockFirstLine.range(lineObj.from));
            if (k === closeLn) ranges.push(blockLastLine.range(lineObj.from));
          }
        }
        if (ln >= firstVisibleLine && ln <= lastVisibleLine) {
          const caretOnOpen = !hideActiveLineMarkers && ln >= fromLine && ln <= toLine;
          if (!showMarkers && !caretOnOpen) {
            ranges.push(
              Decoration.replace({
                widget: new CalloutLabelWidget(kind, customTitle),
              }).range(openLine.from + m[1].length, openLine.to),
            );
          } else if (showMarkers) {
            ranges.push(markerMark.range(openLine.from + m[1].length, openLine.from + m[1].length + fenceLen));
          }
        }
        if (closeLn >= firstVisibleLine && closeLn <= lastVisibleLine) {
          const closeLineObj = doc.line(closeLn);
          const caretOnClose = !hideActiveLineMarkers && closeLn >= fromLine && closeLn <= toLine;
          if (!showMarkers && !caretOnClose) {
            ranges.push(hideDeco.range(closeLineObj.from, closeLineObj.to));
          } else if (showMarkers && closeLineObj.to > closeLineObj.from) {
            ranges.push(markerMark.range(closeLineObj.from, closeLineObj.to));
          }
        }
        ln = closeLn;
      }
    }

    // #285 — Definition list (`Term\n: Definition`) styling in Live Edit mode.
    for (let lineNo = firstVisibleLine; lineNo <= lastVisibleLine; lineNo += 1) {
      if (seenDefLines.has(lineNo)) continue;
      if (mathBlockLines.has(lineNo)) continue;
      const line = view.state.doc.line(lineNo);
      if (seenFencedLines.has(line.from)) continue;
      const ddMatch = line.text.match(/^[ ]{0,3}([:~])([ \t]+)(.+)$/);
      if (!ddMatch) continue;
      // Check if preceded by a non-empty term line or another `: def` line
      let prevNo = lineNo - 1;
      if (prevNo >= 1 && view.state.doc.line(prevNo).text.trim() === '') {
        prevNo -= 1;
      }
      if (prevNo < 1) continue;
      const prevLine = view.state.doc.line(prevNo);
      if (seenFencedLines.has(prevLine.from) || prevLine.text.trim() === '') continue;
      const prevIsDd = /^[ ]{0,3}[:~][ \t]+/.test(prevLine.text);
      const prevIsTerm =
        !prevIsDd &&
        !/^\s*(?:#{1,6}[ \t]|`{3,}|~{3,}|>|[-*+][ \t]|\d+[.)][ \t]|\||<(?:!--|[a-zA-Z/]))/.test(
          prevLine.text,
        );
      if (!prevIsDd && !prevIsTerm) continue;
      if (prevIsTerm && !seenDefLines.has(prevNo)) {
        seenDefLines.add(prevNo);
        ranges.push(
          Decoration.line({ class: 'cm-md-dt-line' }).range(prevLine.from),
        );
      }
      seenDefLines.add(lineNo);
      ranges.push(Decoration.line({ class: 'cm-md-dd-line' }).range(line.from));
      const caretOnLine = lineNo >= fromLine && lineNo <= toLine;
      const colonStart = line.from + line.text.indexOf(ddMatch[1]);
      const colonEnd = colonStart + ddMatch[1].length + ddMatch[2].length;
      if (!showMarkers && !caretOnLine) {
        ranges.push(hideDeco.range(line.from, colonEnd));
      } else {
        ranges.push(markerMark.range(colonStart, colonStart + 1));
      }
    }
  }

  if (pendingInlineSvgs.length > 0) {
    const filtered = ranges.filter((r) => {
      if (r.from === r.to || !(r.value === hideDeco || 'widget' in (r.value.spec as Record<string, unknown>))) return true;
      return !pendingInlineSvgs.some((s) => r.from < s.to && r.to > s.from);
    });
    for (const s of pendingInlineSvgs) filtered.push(Decoration.replace({ widget: new InlineSvgWidget(s.source) }).range(s.from, s.to));
    return Decoration.set(filtered, true);
  }

  // sort = true so CM6 handles (from, side) ordering regardless of the
  // mixed line/mark/replace decorations we collected.
  return Decoration.set(ranges, true);
}

const makeLiveRenderPlugin = (showMarkers: boolean, hideActiveLineMarkers = false) => ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildDecorations(view, showMarkers, hideActiveLineMarkers);
    }

    update(u: ViewUpdate) {
      // IME composition guard (#108) — don't rebuild decorations on the
      // composing line while a Windows IME (Sogou) candidate window is open,
      // or the mid-composition DOM swap drops the composition ("吃字").
      const frozen = frozenDuringComposition(u, this.decorations);
      if (frozen) {
        this.decorations = frozen;
        return;
      }
      // See cm-drag-aware.ts — freeze marker toggles during pointer drag
      // so Windows WebView2 doesn't lose pointer capture mid-selection.
      const dragEnded =
        !hideActiveLineMarkers && !showMarkers && u.transactions.some(isDragEndTransaction);
      const imeFlush = u.transactions.some(isImeSafeFlushTransaction);
      const treeChanged = syntaxTree(u.state) !== syntaxTree(u.startState);
      if (u.docChanged || u.viewportChanged || dragEnded || imeFlush || treeChanged) {
        this.decorations = buildDecorations(u.view, showMarkers, hideActiveLineMarkers);
        return;
      }
      // With markers always shown nothing depends on the caret, so a
      // selection move keeps the exact same decorations — no rebuild, no jump.
      // Same when `hideActiveLineMarkers` (#303) is enabled and the caret moves
      // between collapsed positions.
      if (!showMarkers && u.selectionSet && !isDragging(u.state)) {
        const prevSel = u.startState.selection.main;
        const nextSel = u.state.selection.main;
        const prevFromLine = u.startState.doc.lineAt(prevSel.from).number;
        const prevToLine = u.startState.doc.lineAt(prevSel.to).number;
        const nextFromLine = u.state.doc.lineAt(nextSel.from).number;
        const nextToLine = u.state.doc.lineAt(nextSel.to).number;
        if (hideActiveLineMarkers) {
          if (prevFromLine === nextFromLine && prevToLine === nextToLine) return;
          const hasSvg = (d: EditorState['doc'], ln: number) => /<svg\b/i.test(d.line(ln).text);
          if (!hasSvg(u.startState.doc, prevFromLine) && !hasSvg(u.startState.doc, prevToLine) && !hasSvg(u.state.doc, nextFromLine) && !hasSvg(u.state.doc, nextToLine)) return;
          this.decorations = buildDecorations(u.view, showMarkers, hideActiveLineMarkers);
          return;
        }
        // Skip full-viewport decoration rebuild when cursor moves within the same line.
        if (prevFromLine === nextFromLine && prevToLine === nextToLine && prevSel.empty === nextSel.empty) {
          return;
        }
        this.decorations = buildDecorations(u.view, showMarkers, hideActiveLineMarkers);
      }
    }
  },
  { decorations: (v) => v.decorations }
);

// Rich syntax highlighting — same palette as cm-live-preview.ts but kept
// here so live-edit can be used independently of the live-preview toggle.
const liveEditHighlightStyle = HighlightStyle.define([
  // 5.0 / #588 / #589 — gradual heading scale & 6 distinct heading colours.
  { tag: t.heading1, fontWeight: '700', color: 'var(--md-h1)' },
  { tag: t.heading2, fontWeight: '650', color: 'var(--md-h2)' },
  { tag: t.heading3, fontWeight: '620', color: 'var(--md-h3)' },
  { tag: t.heading4, fontWeight: '600', color: 'var(--md-h4)' },
  { tag: t.heading5, fontWeight: '600', color: 'var(--md-h5)' },
  { tag: t.heading6, fontWeight: '600', color: 'var(--md-h6)' },
  { tag: t.strong, fontWeight: '700', color: 'var(--md-strong)' },
  { tag: t.emphasis, fontStyle: 'italic', color: 'var(--md-em)' },
  { tag: t.strikethrough, textDecoration: 'line-through', color: 'var(--text-muted)' },
  { tag: t.link, color: 'var(--md-link, var(--accent-text))' },
  { tag: t.url, color: 'var(--md-url, var(--accent-text))' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)', color: 'var(--text)' },
  { tag: t.quote, color: 'var(--md-quote, var(--text-2))' },
  { tag: t.contentSeparator, color: 'var(--md-hr, var(--text-3))' },
  { tag: t.processingInstruction, color: 'var(--text-3)' },
  // Code-block syntax (nested Lezer languages)
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.modifier, t.self], color: 'var(--syn-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp, t.escape], color: 'var(--syn-string)' },
  { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom], color: 'var(--syn-number)' },
  { tag: t.comment, color: 'var(--syn-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: 'var(--syn-function)' },
  { tag: [t.definition(t.variableName), t.constant(t.variableName), t.variableName], color: 'var(--syn-variable)' },
  { tag: [t.typeName, t.className, t.namespace, t.labelName], color: 'var(--syn-type)' },
  { tag: [t.propertyName, t.definition(t.propertyName)], color: 'var(--syn-property)' },
  { tag: t.operator, color: 'var(--syn-operator)' },
  { tag: t.punctuation, color: 'var(--text-muted)' },
  { tag: t.bracket, color: 'var(--text-muted)' },
  { tag: t.tagName, color: 'var(--syn-keyword)' },
  { tag: t.attributeName, color: 'var(--syn-property)' },
  { tag: t.attributeValue, color: 'var(--syn-string)' },
]);

const liveEditTheme = EditorView.theme({
  '.cm-line': {
    fontVariantLigatures: 'none',
  },
  // #353 — markers left visible by "Always show Markdown markers": keep the
  // line's size/weight (so nothing reflows) but mute the colour.
  '.cm-md-marker': {
    color: 'var(--text-faint)',
    fontWeight: 'normal',
    fontStyle: 'normal',
  },
  // Heading lines — use line-decoration to size whole line so layout
  // doesn't jump when markers are revealed/hidden.
  // Note: do NOT set a custom lineHeight here (keeps CodeMirror's posAtCoords accurate).
  '.cm-md-heading-line-1': {
    fontSize: '1.85em',
    fontWeight: '700',
    letterSpacing: '-0.015em',
    paddingTop: '0.2em',
    paddingBottom: '0.1em',
    color: 'var(--md-h1)',
  },
  '.cm-md-heading-line-2': {
    fontSize: '1.52em',
    fontWeight: '650',
    paddingTop: '0.28em',
    color: 'var(--md-h2)',
  },
  '.cm-md-heading-line-3': {
    fontSize: '1.30em',
    fontWeight: '620',
    paddingTop: '0.22em',
    color: 'var(--md-h3)',
  },
  '.cm-md-heading-line-4': {
    fontSize: '1.15em',
    fontWeight: '600',
    paddingTop: '0.16em',
    color: 'var(--md-h4)',
  },
  '.cm-md-heading-line-5': {
    fontSize: '1.04em',
    fontWeight: '600',
    color: 'var(--md-h5)',
  },
  '.cm-md-heading-line-6': {
    fontSize: '0.95em',
    fontWeight: '600',
    color: 'var(--md-h6)',
  },

  // Heading text color (from the heading mark). The line decoration sets
  // size; this paints the color so emphasis/strong inside a heading
  // inherit cleanly.
  '.cm-md-h1': { color: 'var(--md-h1)' },
  '.cm-md-h2': { color: 'var(--md-h2)' },
  '.cm-md-h3': { color: 'var(--md-h3)' },
  '.cm-md-h4': { color: 'var(--md-h4)' },
  '.cm-md-h5': { color: 'var(--md-h5)' },
  '.cm-md-h6': { color: 'var(--md-h6)' },

  '.cm-md-strong': { fontWeight: '700', color: 'var(--md-strong)' },
  '.cm-md-em': { fontStyle: 'italic', color: 'var(--md-em)' },
  '.cm-md-html-span .cm-md-strong, .cm-md-html-span .cm-md-em': { color: 'inherit' },
  '.cm-md-strike': { textDecoration: 'line-through', color: 'var(--text-muted)' },
  '.cm-md-html-u': { textDecoration: 'underline' },
  '.cm-md-html-mark': {
    backgroundColor: 'var(--mark-bg, rgba(255, 212, 0, 0.52))',
    padding: '0 0.14em',
    borderRadius: '2px',
  },
  '.cm-md-html-sub': { fontSize: '0.75em', verticalAlign: 'sub' },
  '.cm-md-html-sup': { fontSize: '0.75em', verticalAlign: 'super' },
  '.cm-md-html-kbd': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.82em',
    backgroundColor: 'var(--md-code-bg)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    padding: '0.05em 0.3em',
  },

  // 5.0 §5 — inline code: --fill-1 chip, --md-code text (falls back to body colour).
  '.cm-md-code': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.875em',
    color: 'var(--md-code, var(--text))',
    backgroundColor: 'var(--fill-1)',
    padding: '0.12em 0.35em',
    borderRadius: 'var(--r-xs)',
  },
  // The highlighter paints the inner monospace token span with `--text`;
  // re-assert `--md-code` on it (markers keep their dimmed .cm-md-marker colour).
  '.cm-md-code span:not(.cm-md-marker)': {
    color: 'var(--md-code, var(--text))',
  },

  '.cm-md-link': {
    color: 'var(--md-link, var(--accent-text))',
    textDecoration: 'underline',
    textDecorationColor: 'color-mix(in srgb, var(--md-link, var(--accent-text)) 35%, transparent)',
    textUnderlineOffset: '3px',
    cursor: 'pointer',
  },
  // #897 — bare URLs, autolinks and the visible `(url)` part of `[label](url)`
  // use `--md-url`; listed after .cm-md-link so it wins inside the link mark.
  '.cm-md-url': {
    color: 'var(--md-url, var(--accent-text))',
    textDecorationColor: 'color-mix(in srgb, var(--md-url, var(--accent-text)) 35%, transparent)',
  },

  // v4.7.1 — bullet glyph that replaces a `-`/`*`/`+` list marker off-line.
  '.cm-md-bullet': {
    color: 'var(--md-list, var(--text-3))',
    fontWeight: '700',
  },
  '.cm-md-list-prefix': {
    whiteSpace: 'pre',
    color: 'var(--md-list, var(--text-3))',
  },

  // v4.7.1 — `---` / `***` / `___` rendered as a real rule off-line. The
  // widget replaces the whole marker run, so make it span the text column.
  '.cm-md-hr': {
    display: 'inline-block',
    width: '100%',
    height: '0',
    margin: '0.2em 0',
    border: 'none',
    borderTop: '1px solid var(--md-hr, var(--border))',
    verticalAlign: 'middle',
  },

  // #588 — quote: distinct `--md-quote-bg` card + left accent bar so quotes and
  // fenced code blocks (`--md-code-bg`) are visually unmistakable.
  '.cm-md-quote-line': {
    padding: '0 16px',
    color: 'var(--md-quote, var(--text-2))',
    backgroundColor: 'var(--md-quote-bg, var(--bg-elev))',
    borderLeft: '3px solid var(--md-quote-border, var(--accent))',
  },
  // #836 — GitHub/Obsidian callouts in Live Edit (same palette as `.md-callout--*`)
  '.cm-md-callout--note': {
    borderLeftColor: '#316dca',
    backgroundColor: 'color-mix(in srgb, #316dca 7%, var(--bg))',
  },
  '.cm-md-callout--tip': {
    borderLeftColor: '#347d39',
    backgroundColor: 'color-mix(in srgb, #347d39 7%, var(--bg))',
  },
  '.cm-md-callout--important': {
    borderLeftColor: '#8256d0',
    backgroundColor: 'color-mix(in srgb, #8256d0 7%, var(--bg))',
  },
  '.cm-md-callout--warning': {
    borderLeftColor: '#a8750a',
    backgroundColor: 'color-mix(in srgb, #a8750a 7%, var(--bg))',
  },
  '.cm-md-callout--caution': {
    borderLeftColor: '#c93c37',
    backgroundColor: 'color-mix(in srgb, #c93c37 7%, var(--bg))',
  },
  '.cm-md-callout-label': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    fontWeight: '600',
    fontSize: '0.92em',
    letterSpacing: '0.01em',
  },
  '.cm-md-callout-label--note': { color: '#316dca' },
  '.cm-md-callout-label--tip': { color: '#347d39' },
  '.cm-md-callout-label--important': { color: '#8256d0' },
  '.cm-md-callout-label--warning': { color: '#a8750a' },
  '.cm-md-callout-label--caution': { color: '#c93c37' },
  // #836 — Code blocks nested inside blockquotes keep a straight continuous left quote bar
  '.cm-md-quote-line.cm-md-fenced-line': {
    paddingLeft: '24px',
    backgroundColor: 'var(--md-code-bg, var(--bg-elev))',
    borderRadius: '0',
  },
  // #285 — Definition list (`Term\n: Definition`) styling in Live Edit mode.
  '.cm-md-dt-line': {
    fontWeight: '600',
    color: 'var(--text)',
  },
  '.cm-md-dd-line': {
    paddingLeft: '1.65em',
    boxShadow: 'inset 2px 0 0 0 var(--border)',
    color: 'var(--text-2)',
  },
  '.cm-live-inline-svg': {
    display: 'inline-flex',
    alignItems: 'center',
    verticalAlign: 'middle',
    cursor: 'pointer',
  },
  '.cm-live-inline-svg svg': {
    maxWidth: '100%',
    height: 'auto',
  },

  // #588 — code block: `--md-code-bg` card, 10px corners, 13px mono.
  '.cm-md-fenced-line': {
    padding: '0 16px',
    backgroundColor: 'var(--md-code-bg, var(--bg-elev))',
    fontFamily: 'var(--font-mono)',
    fontSize: '0.8125em',
    // Containing block for the copy button that rides the block's first line.
    position: 'relative',
  },
  '.cm-md-block-first': {
    paddingTop: '10px',
    borderTopLeftRadius: 'var(--r-lg)',
    borderTopRightRadius: 'var(--r-lg)',
  },
  '.cm-md-block-last': {
    paddingBottom: '10px',
    borderBottomLeftRadius: 'var(--r-lg)',
    borderBottomRightRadius: 'var(--r-lg)',
  },
  '.cm-md-quote-line.cm-md-block-first': {
    borderTopLeftRadius: '4px',
  },
  '.cm-md-quote-line.cm-md-block-last': {
    borderBottomLeftRadius: '4px',
  },
  // A code block's first and last lines are its (hidden) fences, which are
  // already a line of air each — the card needs no extra inset there.
  '.cm-md-fenced-line.cm-md-block-first': { paddingTop: '2px' },
  '.cm-md-fenced-line.cm-md-block-last': { paddingBottom: '2px' },
  // #454 — code block line numbers in CodeMirror Live-Edit mode when enabled.
  '.cb-numbered-on & .cm-md-fenced-line.cm-md-fenced-body-line': {
    paddingLeft: '3.6em',
  },
  '.cb-numbered-on & .cm-md-fenced-line.cm-md-fenced-body-line::before': {
    content: 'attr(data-cb-line)',
    position: 'absolute',
    left: '0',
    width: '2.6em',
    paddingRight: '0.6em',
    textAlign: 'right',
    color: 'var(--text-faint)',
    borderRight: '1px solid var(--border)',
    userSelect: 'none',
    pointerEvents: 'none',
  },

  // v4.11.18 — code-block copy button. Same visual language as the preview
  // pane's `.code-copy-button` (styles/main.css), sized down a notch so it
  // fits inside a single editor line.
  '.cm-md-code-copy': {
    position: 'absolute',
    zIndex: '3',
    top: '6px',
    right: '8px',
    minWidth: '42px',
    height: '20px',
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: '5px',
    background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
    color: 'var(--text-muted)',
    font: '11px/18px var(--font-ui)',
    cursor: 'pointer',
    opacity: '0.55',
    userSelect: 'none',
    transition: 'opacity 0.15s, color 0.15s, border-color 0.15s',
  },
  '.cm-md-code-copy:hover, .cm-md-code-copy:focus-visible': {
    opacity: '1',
    color: 'var(--accent)',
    borderColor: 'var(--accent)',
    outline: 'none',
  },
  // #751 — Action container holding ▶ Run + Copy buttons in Live Edit mode.
  '.cm-md-code-actions': {
    position: 'absolute',
    zIndex: '3',
    top: '6px',
    right: '8px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    userSelect: 'none',
  },
  '.cm-md-code-actions .cm-md-code-copy': {
    position: 'static',
    top: 'auto',
    right: 'auto',
  },
  '.cm-md-code-run': {
    minWidth: '48px',
    height: '20px',
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: '5px',
    background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
    color: 'var(--accent)',
    font: '11px/18px var(--font-ui)',
    fontWeight: '500',
    cursor: 'pointer',
    opacity: '0.82',
    userSelect: 'none',
    transition: 'opacity 0.15s, color 0.15s, border-color 0.15s, background 0.15s',
  },
  '.cm-md-code-run:hover, .cm-md-code-run:focus-visible': {
    opacity: '1',
    borderColor: 'var(--accent)',
    background: 'color-mix(in srgb, var(--accent) 12%, var(--bg))',
    outline: 'none',
  },
  '.cm-md-code-run:disabled': {
    opacity: '0.5',
    cursor: 'wait',
  },
  '.cm-md-code-run-panel': {
    margin: '4px 0 8px',
    userSelect: 'text',
  },

  // #82 / #44 — selection highlight inside code was invisible in live-edit.
  // Inline `.cm-md-code` and `.cm-md-fenced-line` paint an opaque
  // `--md-code-bg`, and CM6's `layer` extension writes inline
  // `style="z-index: -2"` on `.cm-selectionLayer`, parking the selection
  // BENEATH those backgrounds. `!important` beats the inline style so the
  // selection layer sits above the code bg; 45% alpha keeps the code text
  // readable through the highlight. (The same fix already lives in
  // cm-live-preview.ts — the earlier patches only covered that mode, not
  // this one, which is the WYSIWYG "live edit" the reporters actually use.)
  // #368 — raised above the text, the selection rectangles would intercept
  // clicks inside the selection (CodeMirror never sees the mousedown, so a
  // click can't collapse it — fatal after Select All). Keep it click-through.
  '.cm-selectionLayer': { zIndex: '2 !important', pointerEvents: 'none' },
  '.cm-selectionBackground': {
    backgroundColor: 'var(--accent-soft) !important',
  },
});

/**
 * Bundle for the v2.3 "live edit" view mode. Wire into Editor.vue as the
 * rich-extensions value when `viewMode === 'liveEdit'` and the tab is
 * markdown.
 *
 * v3.6 (issue #44): pass the optional `blocks` extensions in to add
 * image / table live-render widgets (cm-live-blocks). The caller is
 * responsible for building those with workspace + file-path context;
 * we just splice them into the bundle so they live in the same
 * compartment as the rest of the live-edit machinery.
 */
const liveRenderPlugin = makeLiveRenderPlugin(false, false);
const liveRenderPluginHideActive = makeLiveRenderPlugin(false, true);
const liveRenderPluginShowMarkers = makeLiveRenderPlugin(true, false);

export function liveEditExtension(
  blocks: any[] = [],
  opts: { showMarkers?: boolean; hideActiveLineMarkers?: boolean } = {},
) {
  return [
    syntaxHighlighting(liveEditHighlightStyle),
    hljsFallbackExtension(),
    opts.showMarkers
      ? liveRenderPluginShowMarkers
      : opts.hideActiveLineMarkers
        ? liveRenderPluginHideActive
        : liveRenderPlugin,
    liveCodeRunOutputField,
    liveEditTheme,
    ...blocks,
  ];
}

// ---------------------------------------------------------------------------
// Self-test hook (used by dev-mcp `solomd_get_editor_decorations`).
//
// We expose a tiny window-level helper that, when the editor is mounted,
// reports the current visible-range decoration counts. The Tauri webview
// can't be poked directly from MCP, so this isn't called by the MCP
// server itself — instead the MCP tool returns "look at the DOM by
// querying `.cm-md-heading-line-1` etc.". We document the class names
// there as the contract.
// ---------------------------------------------------------------------------

/**
 * Stable list of class names this extension emits, exported so the dev-mcp
 * `solomd_get_editor_decorations` tool (and any future automated tests)
 * can assert on them.
 */
export const LIVE_EDIT_CLASSES = [
  'cm-md-heading-line-1',
  'cm-md-heading-line-2',
  'cm-md-heading-line-3',
  'cm-md-heading-line-4',
  'cm-md-heading-line-5',
  'cm-md-heading-line-6',
  'cm-md-strong',
  'cm-md-em',
  'cm-md-strike',
  'cm-md-html-u',
  'cm-md-html-mark',
  'cm-md-html-sub',
  'cm-md-html-sup',
  'cm-md-html-kbd',
  'cm-md-code',
  'cm-md-link',
  'cm-md-quote-line',
  'cm-md-fenced-line',
  'cm-md-block-first',
  'cm-md-block-last',
  'cm-md-code-copy',
  'cm-md-bullet',
  'cm-md-hr',
  'cm-md-marker',
] as const;
