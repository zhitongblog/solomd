/**
 * CodeMirror 6 extension for `[[wikilink]]` syntax (F1 of v2.0).
 *
 * Provides:
 *   - Decoration: `[[X]]` rendered as a styled span (resolved → green, unresolved → red dashed).
 *   - Click handling: Cmd/Ctrl+click on a wikilink resolves the target via the
 *     workspace index store and emits `solomd:wiki-open` (App.vue listens and
 *     opens the file).
 *   - Autocomplete: typing `[[` opens a dropdown of matching workspace files.
 *
 * Resolution is fuzzy: stem (case-insensitive) → title (H1 / front-matter
 * title) → substring of stem. Misses are still rendered (red dashed) so the
 * user can act.
 */
import {
  Decoration,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from '@codemirror/view';
import { frozenDuringComposition } from './cm-ime-guard';
import type { DecorationSet } from '@codemirror/view';
import type {
  CompletionContext,
  CompletionResult,
  Completion,
} from '@codemirror/autocomplete';
import type { Extension } from '@codemirror/state';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { isAbsoluteLocalPath, parseWikilinkTarget } from './obsidian-wikilinks';

const WIKILINK_RE = /\[\[([^\[\]\n]+?)\]\]/g;

function parseInner(inner: string): { target: string; alias?: string; heading?: string } {
  const parsed = parseWikilinkTarget(inner);
  return {
    target: parsed.target,
    alias: parsed.alias,
    heading: parsed.heading,
  };
}

function isResolved(target: string, heading?: string): boolean {
  // #825 — Same-file anchors (`[[#Heading]]`, `[[#^blockid]]`) and explicit
  // absolute local paths (`[[C:/.../note.md]]`, `[[/Users/.../note.md]]`) are
  // always treated as valid clickable links rather than missing workspace notes.
  if (!target.trim()) return Boolean(heading);
  if (isAbsoluteLocalPath(target)) return true;
  const t = target.trim().toLowerCase();
  if (!t) return false;
  try {
    const idx = useWorkspaceIndexStore();
    if (!idx.ready || idx.entries.length === 0) return true; // assume valid until index ready
    // 1. stem exact — mirrors Rust workspace_index_resolve step 1
    if (idx.byStem.has(t)) return true;
    // 2. title exact
    for (const e of idx.entries) {
      if (e.title && e.title.toLowerCase() === t) return true;
    }
    // 3. alias (frontmatter aliases / alias)
    for (const e of idx.entries) {
      const fm = e.frontmatter as Record<string, unknown> | null;
      if (!fm) continue;
      const raw = (fm as Record<string, unknown>)['aliases'] ?? (fm as Record<string, unknown>)['alias'];
      if (typeof raw === 'string' && raw.trim().toLowerCase() === t) return true;
      if (Array.isArray(raw)) {
        for (const v of raw) {
          if (typeof v === 'string' && v.trim().toLowerCase() === t) return true;
        }
      }
    }
    // 4. path-suffix — handles Obsidian-style [[folder/note]] including Thai, e.g.
    //    [[02_drafts/20260515_ep02_โรงหล่อวิจิตรบันลือ]] → path ends with /02_drafts/...md
    const norm = t.replace(/\\/g, '/');
    const noExt = norm.endsWith('.md') ? norm.slice(0, -3) : norm;
    for (const e of idx.entries) {
      const p = e.path.replace(/\\/g, '/').toLowerCase();
      if (p.endsWith(`/${norm}`) || p.endsWith(`/${noExt}`) || p.endsWith(`/${noExt}.md`)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

class WikilinkWidget extends WidgetType {
  constructor(readonly inner: string, readonly resolved: boolean, readonly display: string) {
    super();
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = `cm-wikilink ${this.resolved ? 'cm-wikilink--ok' : 'cm-wikilink--missing'}`;
    span.textContent = this.display;
    span.title = this.resolved
      ? `Open ${this.inner} (Cmd/Ctrl+click)`
      : `${this.inner} not found in workspace — Cmd/Ctrl+click to create`;
    span.setAttribute('data-wikilink', this.inner);
    return span;
  }
  ignoreEvent(): boolean {
    return false;
  }
  eq(other: WidgetType): boolean {
    return (
      other instanceof WikilinkWidget &&
      other.inner === this.inner &&
      other.resolved === this.resolved &&
      other.display === this.display
    );
  }
}

const wikilinkMatcher = new MatchDecorator({
  regexp: WIKILINK_RE,
  decoration: (m, view, pos) => {
    // #837 — Skip Obsidian embeds `![[...]]` (handled by ImageWidget for images
    // and NoteEmbedWidget for Markdown notes/blocks) without using RegExp
    // lookbehind (keeps Safari <16.4 compatibility per #770).
    if (pos > 0 && view.state.sliceDoc(pos - 1, pos) === '!') return null;
    const inner = m[1] || '';
    const parsed = parseInner(inner);
    const fullTarget = parsed.heading
      ? parsed.target
        ? `${parsed.target}#${parsed.heading}`
        : `#${parsed.heading}`
      : parsed.target;
    const display =
      parsed.alias ||
      (parsed.heading ? (parsed.target ? `${parsed.target}#${parsed.heading}` : `#${parsed.heading}`) : parsed.target);
    const resolved = isResolved(parsed.target, parsed.heading);
    return Decoration.replace({
      widget: new WikilinkWidget(fullTarget, resolved, display),
    });
  },
});

class WikilinkPluginValue {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = wikilinkMatcher.createDeco(view);
  }
  update(update: ViewUpdate) {
    // IME composition guard (#108) — see cm-ime-guard.ts.
    const frozen = frozenDuringComposition(update, this.decorations);
    if (frozen) {
      this.decorations = frozen;
      return;
    }
    this.decorations = wikilinkMatcher.updateDeco(update, this.decorations);
  }
}

const wikilinkPlugin = ViewPlugin.fromClass(WikilinkPluginValue, {
  decorations: (v) => v.decorations,
  eventHandlers: {
    mousedown(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (!target) return false;
      const link = target.closest('.cm-wikilink');
      if (!link) return false;
      if (!(e.metaKey || e.ctrlKey)) return false;
      const inner = link.getAttribute('data-wikilink') || '';
      if (!inner) return false;
      const parsed = parseInner(inner);
      e.preventDefault();
      // Defer resolution to App.vue (it has access to the files composable).
      window.dispatchEvent(
        new CustomEvent('solomd:wiki-open', {
          detail: { target: parsed.target, heading: parsed.heading },
        }),
      );
      return true;
    },
  },
});

const wikilinkTheme = EditorView.theme({
  '.cm-wikilink': {
    cursor: 'pointer',
    padding: '0 2px',
    borderRadius: '3px',
    transition: 'background 0.12s',
  },
  '.cm-wikilink--ok': {
    color: 'var(--accent, #ff9f40)',
    backgroundColor: 'color-mix(in srgb, var(--accent, #ff9f40) 12%, transparent)',
  },
  '.cm-wikilink--ok:hover': {
    backgroundColor: 'color-mix(in srgb, var(--accent, #ff9f40) 22%, transparent)',
    textDecoration: 'underline',
  },
  '.cm-wikilink--missing': {
    color: 'var(--text-muted, #888)',
    backgroundColor: 'transparent',
    border: '1px dashed color-mix(in srgb, currentColor 60%, transparent)',
    padding: '0 4px',
  },
  '.cm-wikilink--missing:hover': {
    color: '#d63939',
    borderColor: '#d63939',
  },
});

// ---- Autocomplete ---------------------------------------------------------

function wikilinkComplete(context: CompletionContext): CompletionResult | null {
  // #108: never run completion while an IME composition is active. With
  // autocompletion's activateOnTyping, every pinyin keystroke would start a
  // query whose accept() dispatches a transaction mid-composition, which
  // aborts the Sogou IME on Windows/WebView2 (intermittent "吃字"). Verified
  // via live trace: guarding the sources here eliminates the dropped chars.
  if (context.view?.composing) return null;
  // Match `[[query` up to cursor.
  const match = context.matchBefore(/\[\[([^\[\]\n]*)$/);
  if (!match) return null;
  const query = match.text.slice(2);
  if (!context.explicit && query.length === 0) {
    // Don't autoshow on empty `[[`; user can press Ctrl+Space if they want to.
    return null;
  }
  let entries: { stem: string; name: string; title: string | null }[] = [];
  try {
    const idx = useWorkspaceIndexStore();
    entries = idx.entries.map((e) => ({
      stem: e.stem,
      name: e.name,
      title: e.title || null,
    }));
  } catch {
    return null;
  }
  const q = query.toLowerCase();
  const ranked = entries
    .map((e) => {
      const stemLc = e.stem.toLowerCase();
      const titleLc = (e.title || '').toLowerCase();
      let score = 0;
      if (stemLc === q) score = 100;
      else if (stemLc.startsWith(q)) score = 90;
      else if (titleLc === q) score = 80;
      else if (titleLc.startsWith(q)) score = 70;
      else if (stemLc.includes(q)) score = 50;
      else if (titleLc.includes(q)) score = 40;
      return { e, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.e.stem.localeCompare(b.e.stem))
    .slice(0, 30);

  const options: Completion[] = ranked.map(({ e }) => ({
    label: e.stem,
    detail: e.title && e.title !== e.stem ? e.title : undefined,
    apply: (view: EditorView, _completion: Completion, from: number, to: number) => {
      // Insert `stem]]` and place cursor *after* the closing brackets.
      const insertText = `${e.stem}]]`;
      view.dispatch({
        changes: { from, to, insert: insertText },
        selection: { anchor: from + insertText.length },
      });
    },
  }));
  return {
    from: match.from + 2, // after the `[[`
    options,
    validFor: /^[^\[\]\n]*$/,
  };
}

/** Decoration + click + theme only (no autocompletion). The matching
 * `wikilinkComplete` source is exported separately and combined in
 * Editor.vue with the other markdown autocompletion sources, since CM6
 * doesn't allow multiple `autocompletion({ override })` extensions to
 * coexist. */
export function wikilinkExtension(): Extension {
  return [wikilinkPlugin, wikilinkTheme];
}

export { wikilinkComplete };
