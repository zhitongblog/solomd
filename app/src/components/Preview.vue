<script setup lang="ts">
import { computed, ref, watch, onMounted, onBeforeUnmount, nextTick } from 'vue';
import { bindMermaidInteractions, renderMermaidCached } from '../lib/mermaid-lazy';
import { mermaidThemeFor } from '../lib/themes';
import { openRenderedLink } from '../lib/link-open';
import { findNearestAnchorLine } from '../lib/external-reload-scroll';
import { renderMarkdown, extractImageRoot } from '../lib/markdown';
import { togglePreviewTask } from '../lib/preview-task-toggle';
import { useRenderDepsVersion } from '../composables/useRenderDepsVersion';
import { plantumlSvgUrl } from '../lib/plantuml';
import { installSvgImageFallbacks, rewriteImageUrls } from '../lib/image-resolve';
import { openImageOverlay, type OverlayStrings } from '../lib/image-overlay';
import {
  copyDiagramSvgToClipboard,
  openChartContextMenu,
  openDiagramSourceDialog,
  replaceDiagramSource,
} from '../lib/diagram-actions';
import { svgToPngBlob, diagramBackground } from '../lib/mermaid-export';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { documentDir, join } from '@tauri-apps/api/path';
import { invoke } from '@tauri-apps/api/core';
import { isAndroid, isIOS } from '../lib/platform';
import { pickAndroidSaveUri } from '../lib/android-save';
import { useToastsStore } from '../stores/toasts';
import { useI18n } from '../i18n';
import { useSettingsStore, themeFamily } from '../stores/settings';
import { useTabsStore } from '../stores/tabs';
import { useWorkspaceStore } from '../stores/workspace';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import {
  expandNoteEmbedsInMarkdown,
  loadNoteEmbed,
  normalizeEmbedPathKey,
  type EmbedIndexEntry,
} from '../lib/note-embed';
import PreviewSearch from './PreviewSearch.vue';
import { applySearchMarksIn, clearSearchMarksIn } from '../lib/preview-search-hits';
import {
  attachCodeCopyButtons as attachSharedCodeCopyButtons,
  setAllCodeBlocksFolded,
} from '../lib/code-copy';
import { serializePreviewRangeWithTable } from '../lib/preview-copy';
import { syncGithubRenderStyleTag } from '../lib/github-markdown-style';
import { writePngToClipboard } from '../lib/image-clipboard';
import {
  isSameTabReload,
  previewScrollMemory,
  tabTopLineMemory,
  tabViewportAnchorMemory,
} from '../lib/scroll-memory';

const props = withDefaults(
  defineProps<{
    source: string;
    filePath?: string;
    /**
     * v4.6 — id of the tab this preview renders. Needed to write back edits
     * (editable display-math) to the right tab via the store. Omitted in
     * read-only contexts (e.g. Slideshow), which disables in-place editing.
     */
    tabId?: string;
    /**
     * v2.4: which "skin" the rendered prose should use.
     *  - `default` — the standard editor preview pane (constrained max-width
     *    inside a sidebar, used in split / preview view modes).
     *  - `reading` — full-bleed serif reading mode (no chrome around it,
     *    centered prose, larger type, book-like spacing).
     */
    skin?: 'default' | 'reading';
  }>(),
  { skin: 'default' },
);
// #350 — source line of the block at the top of the preview, so the outline
// can follow the reading position in preview mode.
const emit = defineEmits<{ (e: 'topline', line: number): void }>();
const settings = useSettingsStore();
const tabs = useTabsStore();
const workspace = useWorkspaceStore();
const workspaceIndex = useWorkspaceIndexStore();
const { t } = useI18n();
const host = ref<HTMLDivElement | null>(null);
const scrollHostRef = ref<HTMLDivElement | null>(null);
const searchOpen = ref(false);
const searchRef = ref<InstanceType<typeof PreviewSearch> | null>(null);

// ── Editable display math (double-click a $$…$$ formula to edit its LaTeX) ──
const mathEdit = ref<
  null | { fromLine: number; toLine: number; top: number; left: number; width: number }
>(null);
const mathDraft = ref('');
const mathTextarea = ref<HTMLTextAreaElement | null>(null);

/**
 * Locate the `$$…$$` block whose opening `$$` is at/near 1-indexed `startLine`
 * and return its 0-indexed inclusive line range plus the inner LaTeX.
 */
function findMathBlock(
  source: string,
  startLine: number,
): { from: number; to: number; latex: string } | null {
  const lines = source.split('\n');
  let openIdx = -1;
  let openDelim: '$$' | '\\[' = '$$';
  for (let k = startLine - 1; k >= 0 && k < Math.min(lines.length, startLine + 1); k++) {
    if (k >= 0 && lines[k]?.includes('$$')) {
      openIdx = k;
      openDelim = '$$';
      break;
    }
    if (k >= 0 && lines[k]?.includes('\\[')) {
      openIdx = k;
      openDelim = '\\[';
      break;
    }
  }
  if (openIdx === -1) return null;
  const closeDelim = openDelim === '\\[' ? '\\]' : '$$';
  const openLine = lines[openIdx];
  const openPos = openLine.indexOf(openDelim);
  const afterOpen = openLine.slice(openPos + openDelim.length);
  // Single-line: $$ latex $$ or \[ latex \]
  const sameClose = afterOpen.indexOf(closeDelim);
  if (sameClose !== -1) {
    return { from: openIdx, to: openIdx, latex: afterOpen.slice(0, sameClose).trim() };
  }
  // Multi-line: find the closing delimiter
  let closeIdx = -1;
  for (let k = openIdx + 1; k < lines.length; k++) {
    if (lines[k].includes(closeDelim)) { closeIdx = k; break; }
  }
  if (closeIdx === -1) return null;
  const closeLine = lines[closeIdx];
  const tail = closeLine.slice(0, closeLine.indexOf(closeDelim));
  const latex = [afterOpen, ...lines.slice(openIdx + 1, closeIdx), tail]
    .join('\n')
    .replace(/^\s*\n|\n\s*$/g, '')
    .trim();
  return { from: openIdx, to: closeIdx, latex };
}

function onPreviewDblClick(e: MouseEvent) {
  if (!props.tabId) return;
  const block = (e.target as HTMLElement).closest('.md-math-block') as HTMLElement | null;
  if (!block) return;
  const startLine = Number(block.getAttribute('data-source-line') || 0);
  if (!startLine) return;
  const found = findMathBlock(props.source || '', startLine);
  if (!found) return;
  e.preventDefault();
  e.stopPropagation();
  const rect = block.getBoundingClientRect();
  mathEdit.value = {
    fromLine: found.from,
    toLine: found.to,
    top: rect.bottom + 6,
    left: rect.left,
    width: Math.min(Math.max(rect.width, 300), 620),
  };
  mathDraft.value = found.latex;
  nextTick(() => {
    mathTextarea.value?.focus();
    mathTextarea.value?.select();
  });
}

function saveMathEdit() {
  if (!mathEdit.value || !props.tabId) return;
  const lines = (props.source || '').split('\n');
  const replacement = ('$$\n' + mathDraft.value.trim() + '\n$$').split('\n');
  lines.splice(mathEdit.value.fromLine, mathEdit.value.toLine - mathEdit.value.fromLine + 1, ...replacement);
  tabs.setContent(props.tabId, lines.join('\n'));
  mathEdit.value = null;
}

function cancelMathEdit() {
  mathEdit.value = null;
}

// ── Clickable task checkboxes ──
// renderMarkdown emits them `disabled` so exported HTML/PDF stay static; the
// in-app preview of a real tab re-enables them and writes the toggle back to
// the tab (the editor follows the store, as for the math edit above).
function enableTaskCheckboxes() {
  if (!host.value || !props.tabId) return;
  for (const box of Array.from(host.value.querySelectorAll<HTMLInputElement>('input.task-list-item-checkbox'))) {
    box.disabled = false;
  }
}

function onTaskCheckboxClick(e: MouseEvent) {
  const box = e.target as HTMLElement;
  if (!(box instanceof HTMLInputElement) || !box.classList.contains('task-list-item-checkbox')) return;
  if (!props.tabId || !host.value) {
    e.preventDefault();
    return;
  }
  // The click has already flipped `checked`; the state the user saw is the opposite.
  const wasChecked = !box.checked;
  const all = Array.from(host.value.querySelectorAll('input.task-list-item-checkbox'));
  const li = box.closest('li.task-list-item');
  const dataLine = Number(li?.getAttribute('data-line') || 0);
  // The editor syncs into the store on a debounce; flush first so the toggle
  // is applied to what is on screen, not to text a few keystrokes old.
  window.dispatchEvent(new Event('solomd:flush-content-sync'));
  const tab = tabs.tabs.find((x) => x.id === props.tabId);
  const next = togglePreviewTask(tab?.content ?? props.source ?? '', dataLine, all.indexOf(box), wasChecked);
  if (next === null) {
    e.preventDefault();
    return;
  }
  tabs.setContent(props.tabId, next);
}

function onMathKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') { e.preventDefault(); cancelMathEdit(); }
  else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveMathEdit(); }
}

const renderDepsVersion = useRenderDepsVersion();

// #756 — Keep the scoped GitHub Markdown stylesheet synchronized whenever the
// user toggles between "Default" and "GitHub" render style.
watch(
  () => settings.renderStyle,
  (style) => {
    syncGithubRenderStyleTag(style === 'github');
  },
  { immediate: true },
);

const html = computed(() => {
  // #141 — establish a reactive dep on the hard-breaks toggle so flipping the
  // setting re-renders immediately (renderMarkdown reads the md singleton's
  // option, which isn't reactive by itself).
  void settings.markdownHardBreaks;
  // Same reactive-dep trick for the numbered-heading toggle (preprocessMarkdown
  // reads a module-level flag that isn't reactive on its own).
  void settings.markdownAutoNumberHeadings;
  // #216 — and for the smart-quotes toggle (md singleton rule state).
  void settings.smartQuotes;
  // And for KaTeX / highlight.js arriving after the first render.
  void renderDepsVersion.value;
  const source = props.source || '';
  return rewriteImageUrls(renderMarkdown(source), extractImageRoot(source), props.filePath, {
    useRemoteCache: true,
  });
});

// #837 — Hydrate Obsidian note & block embeds (`![[Note]]`, `![[Note#^id]]`,
// `![[Note#Heading]]`, `![[E:/.../Note.md]]`) emitted as `.md-note-embed`
// placeholders by markdown-it. Runs before PlantUML/Mermaid/image/copy hooks
// so diagrams, images, and code blocks inside embedded notes hydrate too.
let noteEmbedRenderSeq = 0;

async function processNoteEmbeds() {
  if (!host.value) return;
  const nodes = Array.from(
    host.value.querySelectorAll<HTMLElement>('.md-note-embed[data-embed-raw]'),
  );
  if (nodes.length === 0) return;

  const seq = ++noteEmbedRenderSeq;
  const entries = workspaceIndex.entries as readonly EmbedIndexEntry[];
  const visited = new Set<string>();
  if (props.filePath) visited.add(normalizeEmbedPathKey(props.filePath));

  for (const node of nodes) {
    if (seq !== noteEmbedRenderSeq || !host.value || !node.isConnected) return;
    const raw = node.dataset.embedRaw || '';
    if (!raw) continue;

    const loaded = await loadNoteEmbed(raw, {
      currentFilePath: props.filePath,
      currentContent: props.source,
      entries,
      visited,
    });
    if (seq !== noteEmbedRenderSeq || !host.value || !node.isConnected) return;

    const card = document.createElement('div');
    card.className = 'md-note-embed-card';

    const header = document.createElement('div');
    header.className = 'md-note-embed-card__header';
    const titleLink = document.createElement('a');
    titleLink.className = 'md-note-embed-card__title md-wikilink';
    titleLink.href = '#';
    titleLink.textContent = loaded.display;
    if (node.dataset.embedTarget) titleLink.dataset.wikilinkTarget = node.dataset.embedTarget;
    if (node.dataset.embedHeading) titleLink.dataset.wikilinkHeading = node.dataset.embedHeading;
    header.appendChild(titleLink);
    card.appendChild(header);

    const body = document.createElement('div');
    body.className = 'md-note-embed-card__body';

    if (loaded.status === 'ok') {
      const nextVisited = new Set(visited);
      if (loaded.resolvedPath) nextVisited.add(normalizeEmbedPathKey(loaded.resolvedPath));
      const expanded = await expandNoteEmbedsInMarkdown(loaded.markdown, {
        currentFilePath: loaded.resolvedPath ?? props.filePath,
        entries,
        visited: nextVisited,
        maxDepth: 4,
      });
      if (seq !== noteEmbedRenderSeq || !host.value || !node.isConnected) return;
      const rendered = rewriteImageUrls(
        renderMarkdown(expanded),
        extractImageRoot(expanded),
        loaded.resolvedPath ?? props.filePath,
        { useRemoteCache: true },
      );
      body.innerHTML = rendered || '<div class="md-note-embed-card__notice">（空内容）</div>';
      installSvgImageFallbacks(body);
    } else {
      card.classList.add('md-note-embed-card--missing');
      const notice = document.createElement('div');
      notice.className = 'md-note-embed-card__notice';
      notice.textContent =
        loaded.status === 'cycle'
          ? `检测到循环嵌入：${loaded.display}`
          : loaded.status === 'section-missing'
            ? `未找到嵌入的章节或块：${loaded.display}`
            : `未找到嵌入笔记：${loaded.display}`;
      body.appendChild(notice);
    }

    card.appendChild(body);

    // Promote standalone `<p><span class="md-note-embed">...</span></p>` to a
    // block card so valid HTML structure and margins are preserved.
    const parent = node.parentElement;
    if (
      parent &&
      parent.tagName === 'P' &&
      Array.from(parent.childNodes).every(
        (ch) => ch === node || (ch.nodeType === Node.TEXT_NODE && !ch.textContent?.trim()),
      )
    ) {
      const srcLine = parent.getAttribute('data-source-line');
      if (srcLine) card.setAttribute('data-source-line', srcLine);
      parent.replaceWith(card);
    } else {
      node.replaceWith(card);
    }
  }
}

// v4.10 issue #163 — render ```plantuml fences through the configured
// PlantUML server. Opt-in (`plantumlEnabled`); when off the fence stays a
// plain code block. Display is an <img> (no fetch → no CORS); onerror keeps
// the source visible with a hint instead of a broken image.
function processPlantuml() {
  if (!host.value) return;
  if (!settings.plantumlEnabled || !settings.plantumlServer) return;
  const blocks = host.value.querySelectorAll(
    'pre > code.language-plantuml, pre > code.language-puml',
  );
  for (const block of Array.from(blocks)) {
    const pre = block.parentElement as HTMLElement | null;
    if (!pre || pre.dataset.rendered === '1') continue;
    const code = (block.textContent || '').trim();
    const wrap = document.createElement('div');
    wrap.className = 'plantuml-block';
    const img = document.createElement('img');
    img.alt = 'PlantUML diagram';
    img.loading = 'lazy';
    img.src = plantumlSvgUrl(settings.plantumlServer, code);
    img.addEventListener('error', () => {
      const err = document.createElement('pre');
      err.className = 'plantuml-error';
      err.textContent = `PlantUML render failed (${settings.plantumlServer})\n\n${code}`;
      wrap.replaceWith(err);
    });
    wrap.appendChild(img);
    pre.replaceWith(wrap);
  }
}

// #522 — viewport-gated mermaid rendering through the page-wide SVG cache.
// The old loop rendered every diagram in the note, one `await` after the
// next, as soon as the preview HTML changed: a note with dozens of diagrams
// locked the main thread for up to a minute (each render is CPU-bound JS,
// and a chain of already-resolved promises never hands the event loop back
// to input or frames). Worse, the HTML is rebuilt on every keystroke in
// split view, so those renders ran again for each character typed.
//
// Now an IntersectionObserver queues the diagrams near the viewport first,
// through `renderMermaidCached` (one render at a time, yielding between
// jobs, cached by theme+source and shared with the live editor). The rest
// follow at low priority so the note is fully rendered well before the
// reader reaches it and scrolling doesn't shift under them. Late renders
// bind their own overlay handlers because the post-render pass has finished.
let mermaidViewportObserver: IntersectionObserver | null = null;

// #522 follow-up — `await processMermaid()` no longer means the diagrams are
// in the DOM: it only *queues* them. Restoring the reading position while the
// fences are still short <pre> placeholders clamps scrollTop to the bottom
// of that short document, and scrollToSourceLineQuiet / onHostScroll then
// wrote that bogus value back into the tab memory — so every subsequent open
// landed at the end of the note and the real position was lost. Keep the
// memory untouched until the render burst settles, then re-apply the saved
// anchor against the final layout.
let restoringTabScroll = false;
let explicitLineJumped = false;
let mermaidRenderPending = false;
let pendingImageLoads = 0;
let mermaidSettleTimer: ReturnType<typeof setTimeout> | null = null;
let userScrolledDuringRender = false;

/** A wheel / key / pointer gesture means the user owns the viewport now. */
function markMermaidUserIntent(): void {
  userScrolledDuringRender = true;
}

/** Only persist a scroll offset once the DOM has its final height (diagrams + images). */
function canPersistScrollMemory(): boolean {
  return (
    !restoringTabScroll &&
    ((!mermaidRenderPending && pendingImageLoads <= 0) || userScrolledDuringRender)
  );
}

/**
 * Debounced re-restore once the render queue goes quiet. Every finished
 * diagram refreshes the timer; the last one leaves the document at its final
 * height, which is the only moment a saved pixel / line anchor is meaningful.
 */
function scheduleMermaidScrollRestore(): void {
  if (mermaidSettleTimer) clearTimeout(mermaidSettleTimer);
  mermaidSettleTimer = setTimeout(() => {
    mermaidSettleTimer = null;
    mermaidRenderPending = false;
    if (!props.tabId || explicitLineJumped || userScrolledDuringRender) return;
    if (!(previewScrollMemory.has(props.tabId) || tabTopLineMemory.has(props.tabId))) return;
    restoreTabScroll(props.tabId);
  }, 120);
}

async function processMermaid() {
  if (!host.value) return;
  const blocks = host.value.querySelectorAll('pre > code.language-mermaid');
  if (!blocks.length) return;   // a note without diagrams never loads mermaid
  const theme = mermaidThemeFor(settings.theme);

  const renderOne = async (pre: HTMLElement, front: boolean) => {
    try {
      const codeEl = pre.querySelector('code.language-mermaid');
      const code = (codeEl?.textContent || pre.textContent || '').trim();
      const result = await renderMermaidCached(theme, code, { front });
      // The HTML may have been rebuilt while this job waited in the queue; a
      // detached <pre> belongs to the old DOM and must not be touched.
      if (!pre.isConnected) return;
      if (result.svg) {
        const wrap = document.createElement('div');
        wrap.className = 'mermaid-block';
        // #902 — Preserve data-source-line across <pre> -> .mermaid-block replacement
        // so semantic search & TOC jumps scroll straight to the rendered diagram.
        if (pre.dataset.sourceLine) {
          wrap.dataset.sourceLine = pre.dataset.sourceLine;
        }
        // Keep the source so a theme switch can re-render this diagram.
        wrap.dataset.mermaidSource = code;
        wrap.innerHTML = result.svg;
        bindMermaidInteractions(wrap, result.bindFunctions);
        pre.replaceWith(wrap);
        // Idempotent via dataset.overlayBound, like every other attach pass.
        attachImageOverlayHandlers();
      } else {
        const err = document.createElement('pre');
        err.className = 'mermaid-error';
        if (pre.dataset.sourceLine) {
          err.dataset.sourceLine = pre.dataset.sourceLine;
        }
        // 保存原始源码，切换 Mermaid 渲染风格/引擎后可自动重试恢复
        err.dataset.mermaidSource = code;
        err.textContent = `Mermaid error: ${result.error ?? 'unknown error'}`;
        pre.replaceWith(err);
      }
    } finally {
      // Each finished diagram changes the document height. Refresh the
      // settle window; the last one triggers the final scroll restore.
      scheduleMermaidScrollRestore();
    }
  };

  // Claim the blocks; the claim also makes re-entrant processMermaid calls
  // (theme switch, PlantUML toggle) skip work already queued for this DOM.
  const targets: HTMLElement[] = [];
  for (const block of Array.from(blocks)) {
    const pre = block.parentElement as HTMLElement | null;
    if (!pre || pre.dataset.rendered === '1') continue;
    pre.dataset.rendered = '1';
    targets.push(pre);
  }
  if (!targets.length) {
    // Nothing new to render: still let a previous burst's pending flag clear.
    scheduleMermaidScrollRestore();
    return;
  }
  // From here until the render queue settles the document is still growing;
  // never let a restore against the placeholder DOM overwrite the memory.
  mermaidRenderPending = true;

  // A new render pass invalidates whatever the previous one was watching.
  mermaidViewportObserver?.disconnect();

  // One render per DOM node, even when both the viewport observer and the
  // background pass claim it. Whichever fires first sets the priority.
  const queueRender = (pre: HTMLElement, front: boolean) => {
    if (pre.dataset.mermaidQueued === '1') return;
    pre.dataset.mermaidQueued = '1';
    void renderOne(pre, front);
  };

  // Old WebViews without IntersectionObserver simply take the background
  // path for every block — still serialised, still interruptible.
  if (typeof IntersectionObserver === 'undefined') {
    mermaidViewportObserver = null;
    for (const pre of targets) queueRender(pre, false);
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      // A newer render pass (theme switch, source edit) already disconnected
      // this observer; any records still queued belong to the old DOM.
      if (mermaidViewportObserver !== observer) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const pre = entry.target as HTMLElement;
        observer.unobserve(pre);
        queueRender(pre, true);
      }
    },
    // root: null (the window) is deliberate: it keeps working when the
    // scrolling container is the pane, the window, or anything else, because
    // scrolling the pane moves the blocks relative to the window too.
    { root: null, rootMargin: '500px 0px' },
  );
  mermaidViewportObserver = observer;
  for (const pre of targets) observer.observe(pre);

  // Low-priority fill of everything the viewport hasn't claimed. The short
  // delay lets the observer deliver its initial entries first (so visible
  // diagrams own the front of the queue); cached hits resolve immediately,
  // so re-renders on each keystroke cost no mermaid work at all. A hidden or
  // never-visible pane still gets all of its diagrams this way.
  setTimeout(() => {
    if (mermaidViewportObserver !== observer) return; // a newer pass took over
    for (const pre of targets) queueRender(pre, false);
  }, 150);
}

function processExcalidrawBlocks() {
  if (!host.value || !props.tabId) return;
  const blocks = host.value.querySelectorAll<HTMLElement>('.excalidraw-block');
  if (blocks.length === 0) return;
  void import('../lib/excalidraw').then(({ findExcalidrawFences }) => {
    const fences = findExcalidrawFences(props.source || '');
    const isZh = (settings.language || '').toLowerCase().startsWith('zh');
    const editLabel = isZh ? '✎ 编辑画板' : '✎ Edit Excalidraw';
    Array.from(blocks).forEach((wrap, idx) => {
      if (wrap.dataset.interactiveBound === '1') return;
      wrap.dataset.interactiveBound = '1';
      const fence = fences[idx];
      wrap.classList.add('excalidraw-block--clickable');
      wrap.setAttribute('role', 'button');
      wrap.setAttribute('tabindex', '0');
      wrap.title = isZh ? '点击打开 Excalidraw 交互式画板' : 'Click to edit in Excalidraw';
      const openFull = (ev: Event) => {
        ev.preventDefault();
        ev.stopPropagation();
        window.dispatchEvent(
          new CustomEvent('solomd:excalidraw-open', {
            detail: {
              tabId: props.tabId,
              fenceIndex: fence?.index ?? idx,
              boardId: fence?.boardId ?? '',
              sceneJson: fence?.body ?? '{}',
            },
          }),
        );
      };
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'excalidraw-block__edit-btn';
      editBtn.textContent = editLabel;
      editBtn.addEventListener('click', openFull);
      wrap.appendChild(editBtn);
      wrap.addEventListener('click', openFull);
      wrap.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          openFull(ev);
        }
      });
      // #898 — Right-click context menu on Excalidraw in Preview & Reading modes.
      wrap.addEventListener('contextmenu', (ev) => {
        const svg = wrap.querySelector('svg');
        openChartContextMenu(ev, {
          zh: isZh,
          hasSvg: !!svg,
          onZoom: () => {
            if (svg) openImageOverlay({ source: svg, strings: overlayStrings() });
          },
          onCopy: () => {
            if (svg) void copyDiagramSvgToClipboard(svg, isZh);
          },
          onEdit: () => openFull(ev),
        });
      });
    });
  });
}

// v4.6 F7 — render ```tldraw fences as static board thumbnails in the preview.
// The fence body is a TLStoreSnapshot; we ask the runtime adapter (dynamic
// import) to export it to a printable SVG so non-editing surfaces stay light.
// The board class survives markdown-it as `code.language-tldraw`.
async function processWhiteboards() {
  processExcalidrawBlocks();
  if (!host.value) return;
  const blocks = host.value.querySelectorAll('pre > code.language-tldraw');
  if (blocks.length === 0) return;
  const { boardToSvg } = await import('../lib/tldraw-runtime');
  // Parse the source fences once so each preview block can recover its stable
  // boardId/snapshot for the click-to-fullscreen affordance. markdown-it drops
  // the fence attributes (id/height), so we match preview blocks to source
  // fences positionally (same document order).
  const { findTldrawFences } = await import('../lib/tldraw-board');
  const fences = findTldrawFences(props.source || '');
  const theme = {
    colorScheme: (themeFamily(settings.theme) === 'dark' ? 'dark' : 'light') as 'dark' | 'light',
    locale: settings.language || 'en',
  };
  const isZh = (settings.language || '').toLowerCase().startsWith('zh');
  const list = Array.from(blocks);
  for (let idx = 0; idx < list.length; idx++) {
    const block = list[idx];
    const pre = block.parentElement as HTMLElement | null;
    if (!pre || pre.dataset.rendered === '1') continue;
    pre.dataset.rendered = '1';
    const snapshot = (block.textContent || '').trim();
    const fence = fences[idx];
    const wrap = document.createElement('div');
    wrap.className = 'whiteboard-block';
    if (pre.dataset.sourceLine) {
      wrap.dataset.sourceLine = pre.dataset.sourceLine;
    }
    const attachEditButton = () => {
      const openFull = () => {
        if (!fence || !props.tabId) return;
        window.dispatchEvent(
          new CustomEvent('solomd:whiteboard-open', {
            detail: { boardId: fence.boardId, tabId: props.tabId, snapshot: fence.snapshot },
          }),
        );
      };
      // #898 — Right-click context menu on Whiteboard in Preview & Reading modes.
      wrap.addEventListener('contextmenu', (ev) => {
        const svg = wrap.querySelector('svg');
        openChartContextMenu(ev, {
          zh: isZh,
          hasSvg: !!svg,
          onZoom: () => {
            if (svg) openImageOverlay({ source: svg, strings: overlayStrings() });
          },
          onCopy: () => {
            if (svg) void copyDiagramSvgToClipboard(svg, isZh);
          },
          ...(fence && props.tabId ? { onEdit: openFull } : {}),
        });
      });
      if (!fence || !props.tabId) return;
      wrap.classList.add('whiteboard-block--clickable');
      wrap.setAttribute('role', 'button');
      wrap.setAttribute('tabindex', '0');
      wrap.title = t('whiteboard.openFull');
      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'whiteboard-block__edit-btn';
      editBtn.textContent = isZh ? '✎ 编辑绘图' : '✎ Edit Drawing';
      editBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openFull();
      });
      wrap.appendChild(editBtn);
      wrap.addEventListener('click', openFull);
      wrap.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openFull();
        }
      });
    };
    try {
      const svg = await boardToSvg(snapshot, theme);
      if (svg) {
        wrap.innerHTML = svg;
      } else {
        wrap.classList.add('whiteboard-block--empty');
        wrap.textContent = t('whiteboard.empty');
      }
      attachEditButton();
      pre.replaceWith(wrap);
    } catch {
      wrap.classList.add('whiteboard-block--empty');
      wrap.textContent = t('whiteboard.loadFailed');
      attachEditButton();
      pre.replaceWith(wrap);
    }
  }
}

// The theme is applied by processMermaid on each render pass. Diagrams already
// on screen were drawn for the old theme and processMermaid skips them, so put
// their source back as a fence first and let it render them again (#354).
// A note with no diagrams still never loads the renderer.
watch(() => [settings.theme, settings.mermaidStyle], () => {
  if (host.value) {
    for (const wrap of Array.from(
      host.value.querySelectorAll<HTMLElement>(
        '.mermaid-block[data-mermaid-source], .mermaid-error[data-mermaid-source]',
      ),
    )) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.className = 'language-mermaid';
      code.textContent = wrap.dataset.mermaidSource ?? '';
      pre.appendChild(code);
      wrap.replaceWith(pre);
    }
  }
  void processMermaid();
});

function overlayStrings(): OverlayStrings {
  return {
    close: t('overlay.close'),
    zoomIn: t('overlay.zoomIn'),
    zoomOut: t('overlay.zoomOut'),
    resetZoom: t('overlay.resetZoom'),
    image: t('overlay.image'),
    diagram: t('overlay.diagram'),
  };
}

// #887 — markmap blocks get a hover edit button, double-click and right-click
// entry that open the graphical mindmap editor.
function attachMarkmapOverlayHandlers() {
  if (!host.value) return;
  const isZh = (settings.language || '').toLowerCase().startsWith('zh');
  const blocks = Array.from(host.value.querySelectorAll<HTMLElement>('.markmap-block'));
  blocks.forEach((block, fenceIndex) => {
    if (block.dataset.mmBound === '1') return;
    block.dataset.mmBound = '1';
    let source = block.dataset.markmapSource || '';
    try {
      source = decodeURIComponent(source);
    } catch {
      /* keep raw */
    }
    const openEditor = (e?: Event) => {
      e?.preventDefault();
      e?.stopPropagation();
      window.dispatchEvent(
        new CustomEvent('solomd:mindmap-open', {
          detail: { tabId: props.tabId, fenceIndex, source },
        }),
      );
    };
    const openZoom = () => {
      const svg = block.querySelector('svg');
      if (!svg) return;
      openImageOverlay({
        source: svg,
        strings: overlayStrings(),
        actions: [
          { label: t('overlay.exportPng'), onClick: () => exportDiagramPng(svg) },
          { label: t('overlay.copyImage'), onClick: () => copyDiagramPng(svg) },
        ],
      });
    };
    block.classList.add('markmap-block--editable');
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'markmap-block__edit-btn';
    editBtn.textContent = isZh ? '✎ 编辑思维导图' : '✎ Edit Mindmap';
    editBtn.title = isZh ? '在图形化思维导图编辑器中打开' : 'Open in the graphical mindmap editor';
    editBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    editBtn.addEventListener('click', openEditor);
    block.appendChild(editBtn);
    block.addEventListener('dblclick', (e) => {
      if ((e.target as Element | null)?.closest?.('a, button')) return;
      openEditor(e);
    });
    block.addEventListener('click', (e) => {
      if ((e.target as Element | null)?.closest?.('a, button')) return;
      if (!settings.chartClickToZoom) return;
      e.stopPropagation();
      e.preventDefault();
      openZoom();
    });
    block.addEventListener('contextmenu', (e) => {
      if ((e.target as Element | null)?.closest?.('a')) return;
      const svg = block.querySelector('svg');
      openChartContextMenu(e as MouseEvent, {
        zh: isZh,
        hasSvg: !!svg,
        onZoom: openZoom,
        onCopy: () => {
          if (svg) void copyDiagramSvgToClipboard(svg, isZh);
        },
        onEditMindmap: openEditor,
        onEdit: source
          ? () => {
              openDiagramSourceDialog({
                source,
                zh: isZh,
                language: 'markmap',
                onSave: (next) => {
                  const tab = tabs.tabs.find((x) => x.id === props.tabId);
                  if (!tab || !props.tabId) return;
                  const updated = replaceDiagramSource(tab.content || '', source, next);
                  if (updated !== null && updated !== tab.content) {
                    tabs.setContent(props.tabId, updated);
                  }
                },
              });
            }
          : undefined,
      });
    });
  });
}

function attachImageOverlayHandlers() {
  if (!host.value) return;

  installSvgImageFallbacks(host.value);
  attachMarkmapOverlayHandlers();

  const images = host.value.querySelectorAll('img');
  for (const img of Array.from(images)) {
    // #864 — Re-anchor the preview scroll position as async local / MDZip / web
    // images decode and expand layout height above the target line, preventing
    // large downward viewport drift after switching from Edit/LiveEdit to Preview.
    if (!img.complete && (img as HTMLElement).dataset.scrollSettleBound !== '1') {
      (img as HTMLElement).dataset.scrollSettleBound = '1';
      pendingImageLoads += 1;
      let settled = false;
      const onImgSettled = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safetyTimer);
        pendingImageLoads = Math.max(0, pendingImageLoads - 1);
        scheduleMermaidScrollRestore();
      };
      const safetyTimer = setTimeout(onImgSettled, 2500);
      img.addEventListener('load', onImgSettled, { once: true });
      img.addEventListener('error', onImgSettled, { once: true });
    }
    if ((img as HTMLElement).dataset.overlayBound === '1') continue;
    (img as HTMLElement).dataset.overlayBound = '1';
    img.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      openImageOverlay({
        source: img,
        title: img.alt || img.getAttribute('src') || undefined,
        strings: overlayStrings(),
      });
    });
  }

  const blocks = host.value.querySelectorAll('.mermaid-block');
  for (const block of Array.from(blocks)) {
    if ((block as HTMLElement).dataset.overlayBound === '1') continue;
    (block as HTMLElement).dataset.overlayBound = '1';
    const openMermaidOverlay = (el: Element) => {
      const svg = el.querySelector('svg');
      if (!svg) return;
      openImageOverlay({
        source: svg,
        strings: overlayStrings(),
        // #162 — Mermaid renders as inline SVG, so the WebView's own
        // "save image as" only offers HTML; give diagrams real PNG actions.
        actions: [
          { label: t('overlay.exportPng'), onClick: () => exportDiagramPng(svg) },
          { label: t('overlay.copyImage'), onClick: () => copyDiagramPng(svg) },
        ],
      });
    };
    block.addEventListener('click', ((e: MouseEvent) => {
      // #462 — Let clicks on embedded links inside a Mermaid diagram pass
      // through to `handleLinkClick` instead of opening the zoom overlay.
      if ((e.target as Element | null)?.closest?.('a')) return;
      // #889 — Click-to-zoom is opt-in (default off): accidental clicks on a
      // chart must not interrupt reading. Zoom stays available via the chart
      // context menu (图片放大(&Z)) or the setting toggle.
      if (!settings.chartClickToZoom) return;
      e.stopPropagation();
      e.preventDefault();
      openMermaidOverlay(block);
    }) as EventListener);
    block.addEventListener('contextmenu', ((e: Event) => {
      const me = e as MouseEvent;
      const el = block as HTMLElement;
      const isZh = (settings.language || '').toLowerCase().startsWith('zh');
      const svg = el.querySelector('svg');
      const source = el.dataset.mermaidSource || '';
      openChartContextMenu(me, {
        zh: isZh,
        hasSvg: !!svg,
        onZoom: () => openMermaidOverlay(el),
        onCopy: () => {
          if (svg) void copyDiagramSvgToClipboard(svg, isZh);
        },
        onEdit: source
          ? () => {
              openDiagramSourceDialog({
                source,
                zh: isZh,
                language: 'mermaid',
                onSave: (next) => {
                  const tab = tabs.tabs.find((x) => x.id === props.tabId);
                  if (!tab || !props.tabId) return;
                  const updated = replaceDiagramSource(tab.content || '', source, next);
                  if (updated !== null && updated !== tab.content) {
                    tabs.setContent(props.tabId, updated);
                  }
                },
              });
            }
          : undefined,
      });
    }) as EventListener);
  }
}

// #195 — fenced code blocks get a stable, one-click copy affordance. The
// implementation lives in lib/code-copy.ts so the live-edit editor and the
// Windows plain-block editor render the exact same button (v4.11.18).
function attachCodeCopyButtons() {
  if (!host.value) return;
  attachSharedCodeCopyButtons(host.value, {
    label: t('toolbar.copy'),
    onError: (err) => useToastsStore().error(`Copy failed: ${err}`),
    foldable: settings.foldingEnabled,
    foldLabel: t('menubar.foldToggle'),
    unfoldLabel: t('menubar.unfoldAll'),
    run: {
      enabled: settings.codeBlockRunEnabled,
      label: t('codeRun.run'),
      runningLabel: t('codeRun.running'),
      copyOutputLabel: t('toolbar.copy'),
      clearLabel: t('codeRun.clear'),
      workspace: workspace.currentFolder,
      timeoutSec: settings.codeBlockRunTimeoutSec,
      maxLines: settings.codeBlockRunMaxLines,
    },
  });
  attachHeadingFolds();
}

const HEADING_TAG_RE = /^H([1-6])$/;

function syncPreviewHeadingVisibility(article: HTMLElement) {
  const children = Array.from(article.children) as HTMLElement[];
  const foldStack: number[] = [];
  for (const el of children) {
    const m = HEADING_TAG_RE.exec(el.tagName);
    if (m) {
      const level = Number(m[1]);
      while (foldStack.length > 0 && foldStack[foldStack.length - 1] >= level) {
        foldStack.pop();
      }
      const hidden = foldStack.length > 0;
      el.classList.toggle('preview-fold-hidden', hidden);
      if (!hidden && el.classList.contains('preview-heading--folded')) {
        foldStack.push(level);
      }
    } else {
      el.classList.toggle('preview-fold-hidden', foldStack.length > 0);
    }
  }
}

function attachHeadingFolds() {
  const article = host.value;
  if (!article) return;
  const children = Array.from(article.children) as HTMLElement[];
  if (!settings.foldingEnabled || !settings.showPreviewHeadingFold) {
    for (const el of children) {
      el.classList.remove('preview-heading--foldable', 'preview-heading--folded', 'preview-fold-hidden');
      el.querySelector(':scope > .preview-fold-btn')?.remove();
      el.querySelector(':scope > .preview-fold-badge')?.remove();
    }
    return;
  }
  for (let i = 0; i < children.length; i += 1) {
    const el = children[i];
    const m = HEADING_TAG_RE.exec(el.tagName);
    if (!m) continue;
    const level = Number(m[1]);
    let sectionCount = 0;
    for (let j = i + 1; j < children.length; j += 1) {
      const hm = HEADING_TAG_RE.exec(children[j].tagName);
      if (hm && Number(hm[1]) <= level) break;
      sectionCount += 1;
    }
    if (sectionCount === 0) {
      el.classList.remove('preview-heading--foldable', 'preview-heading--folded');
      el.querySelector(':scope > .preview-fold-btn')?.remove();
      el.querySelector(':scope > .preview-fold-badge')?.remove();
      continue;
    }
    el.classList.add('preview-heading--foldable');
    const toggle = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      const folded = el.classList.toggle('preview-heading--folded');
      const btn = el.querySelector<HTMLButtonElement>(':scope > .preview-fold-btn');
      if (btn) {
        btn.textContent = folded ? '›' : '⌄';
        btn.setAttribute('aria-expanded', String(!folded));
      }
      syncPreviewHeadingVisibility(article);
    };
    let btn = el.querySelector<HTMLButtonElement>(':scope > .preview-fold-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preview-fold-btn';
      btn.textContent = el.classList.contains('preview-heading--folded') ? '›' : '⌄';
      btn.setAttribute('aria-expanded', String(!el.classList.contains('preview-heading--folded')));
      btn.addEventListener('click', toggle);
      el.insertBefore(btn, el.firstChild);
    }
    let badge = el.querySelector<HTMLSpanElement>(':scope > .preview-fold-badge');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'preview-fold-badge';
      badge.addEventListener('click', toggle);
      el.appendChild(badge);
    }
    badge.textContent = `⋯ ${sectionCount}`;
  }
  syncPreviewHeadingVisibility(article);
}

function applyFold(
  action: 'toggle' | 'all' | 'none' | 'level' | 'codeBlocks' | 'unfoldCodeBlocks',
  level = 2,
) {
  const article = host.value;
  if (!article || !settings.foldingEnabled) return;
  if (action === 'codeBlocks') {
    setAllCodeBlocksFolded(article, true);
    return;
  }
  if (action === 'unfoldCodeBlocks') {
    setAllCodeBlocksFolded(article, false);
    return;
  }
  if (!settings.showPreviewHeadingFold) {
    if (action === 'none') setAllCodeBlocksFolded(article, false);
    return;
  }
  const headings = Array.from(article.querySelectorAll<HTMLElement>('.preview-heading--foldable'));
  const setHeadingFolded = (h: HTMLElement, folded: boolean) => {
    h.classList.toggle('preview-heading--folded', folded);
    const btn = h.querySelector<HTMLButtonElement>(':scope > .preview-fold-btn');
    if (btn) {
      btn.textContent = folded ? '›' : '⌄';
      btn.setAttribute('aria-expanded', String(!folded));
    }
  };
  if (action === 'none') {
    for (const h of headings) setHeadingFolded(h, false);
    setAllCodeBlocksFolded(article, false);
    syncPreviewHeadingVisibility(article);
    return;
  }
  if (action === 'all') {
    for (const h of headings) setHeadingFolded(h, true);
    syncPreviewHeadingVisibility(article);
    return;
  }
  if (action === 'level') {
    for (const h of headings) {
      const m = HEADING_TAG_RE.exec(h.tagName);
      const lv = m ? Number(m[1]) : 6;
      setHeadingFolded(h, lv >= level);
    }
    syncPreviewHeadingVisibility(article);
    return;
  }
  // action === 'toggle': toggle the heading nearest the top of the viewport.
  const container = article.parentElement as HTMLElement | null;
  const topEdge = container ? container.getBoundingClientRect().top + 16 : 0;
  let target: HTMLElement | null = null;
  for (const h of headings) {
    if (h.classList.contains('preview-fold-hidden')) continue;
    if (h.getBoundingClientRect().top <= topEdge) target = h;
    else break;
  }
  target = target ?? headings[0] ?? null;
  if (target) {
    setHeadingFolded(target, !target.classList.contains('preview-heading--folded'));
    syncPreviewHeadingVisibility(article);
  }
}

watch(
  () => [
    settings.foldingEnabled,
    settings.showPreviewHeadingFold,
    settings.codeBlockRunEnabled,
    settings.codeBlockRunTimeoutSec,
    settings.codeBlockRunMaxLines,
  ],
  () => attachCodeCopyButtons(),
);

// ── #162: single-diagram PNG export / copy ──────────────────────────

function diagramExportName(): string {
  const base = props.filePath?.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '');
  return base ? `${base}-diagram.png` : 'diagram.png';
}

async function exportDiagramPng(svg: SVGElement) {
  const toasts = useToastsStore();
  try {
    const blob = await svgToPngBlob(svg, { scale: 2, background: diagramBackground() });
    const filename = diagramExportName();
    const path = isIOS()
      ? await join(await documentDir(), filename)
      : isAndroid()
        ? await pickAndroidSaveUri(filename, [{ name: 'PNG Image', extensions: ['png'] }])
        : await saveDialog({
            defaultPath: filename,
            filters: [{ name: 'PNG Image', extensions: ['png'] }],
          });
    if (!path) return;
    const buffer = new Uint8Array(await blob.arrayBuffer());
    await invoke('write_binary_file', { path, data: Array.from(buffer) });
    toasts.success(
      isIOS() ? t('toast.savedToIos', { name: filename }) : `Saved ${path.split(/[\\/]/).pop()}`,
    );
  } catch (err) {
    toasts.error(`Export failed: ${err}`);
  }
}

async function copyDiagramPng(svg: SVGElement) {
  const toasts = useToastsStore();
  try {
    const blob = await svgToPngBlob(svg, { scale: 2, background: diagramBackground() });
    // Shared with the editor's "Copy image" (#362): Tauri plugin first, then
    // the browser Clipboard API.
    await writePngToClipboard(blob);
    toasts.success(t('overlay.copyImage') + ' ✓');
  } catch (err) {
    toasts.error(`Copy failed: ${err}`);
  }
}

// #456 / #406 — Remember per-tab reading scroll offset in Preview / Reading
// mode via shared `previewScrollMemory` & `tabTopLineMemory` so switching tabs
// or view modes restores each document's reading position. The flags live
// with the mermaid render state above because the render pass needs them.

function unfoldPreviewTarget(article: HTMLElement, target: HTMLElement) {
  // Expand any collapsed code-block shell containing or matched by target.
  const codeShell = target.closest<HTMLElement>('.code-block-shell--collapsed');
  if (codeShell) {
    codeShell.classList.remove('code-block-shell--collapsed');
    const foldBtn = codeShell.querySelector<HTMLButtonElement>('.code-fold-button');
    if (foldBtn) {
      foldBtn.setAttribute('aria-expanded', 'true');
      foldBtn.textContent = '⌄';
    }
  }
  // Walk up to the direct child of `article` and unfold any enclosing folded ancestor heading.
  let topChild: HTMLElement | null = target;
  while (topChild && topChild.parentElement !== article) {
    topChild = topChild.parentElement;
  }
  if (!topChild) return;
  const children = Array.from(article.children) as HTMLElement[];
  const idx = children.indexOf(topChild);
  if (idx < 0) return;
  const targetHeadingMatch = HEADING_TAG_RE.exec(topChild.tagName);
  let ceilingLevel = targetHeadingMatch ? Number(targetHeadingMatch[1]) : 7;
  let changed = false;
  for (let i = idx - 1; i >= 0; i -= 1) {
    const el = children[i];
    const hm = HEADING_TAG_RE.exec(el.tagName);
    if (!hm) continue;
    const lv = Number(hm[1]);
    if (lv < ceilingLevel) {
      ceilingLevel = lv;
      if (el.classList.contains('preview-heading--folded')) {
        el.classList.remove('preview-heading--folded');
        const btn = el.querySelector<HTMLButtonElement>(':scope > .preview-fold-btn');
        if (btn) {
          btn.textContent = '⌄';
          btn.setAttribute('aria-expanded', 'true');
        }
        changed = true;
      }
      if (ceilingLevel <= 1) break;
    }
  }
  if (changed) syncPreviewHeadingVisibility(article);
}

function isPreviewNodeHidden(el: HTMLElement): boolean {
  if (el.classList.contains('preview-fold-hidden')) return true;
  if (el.closest('.preview-fold-hidden')) return true;
  if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return true;
  return false;
}

function scrollToSourceLineQuiet(line: number, offsetTop?: number): boolean {
  const article = host.value;
  const container = article?.parentElement as HTMLElement | null;
  if (!article || !container || line < 1) return false;
  const nodes = Array.from(article.querySelectorAll<HTMLElement>('[data-source-line]'));
  if (!nodes.length) return false;
  let lo = 0;
  let hi = nodes.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const n = Number(nodes[mid].getAttribute('data-source-line') || 0);
    if (n <= line) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const target = nodes[best];
  unfoldPreviewTarget(article, target);
  const nodeLine = Number(target.getAttribute('data-source-line') || 1);
  const targetRect = target.getBoundingClientRect();
  let inBlockOffset = 0;
  if (line > nodeLine) {
    const nextNode = best + 1 < nodes.length ? nodes[best + 1] : null;
    const nextLine = nextNode ? Number(nextNode.getAttribute('data-source-line') || 0) : 0;
    if (nextNode && nextLine > nodeLine) {
      const frac = Math.max(0, Math.min(1, (line - nodeLine) / (nextLine - nodeLine)));
      const spanPx = Math.max(0, nextNode.getBoundingClientRect().top - targetRect.top);
      inBlockOffset = frac * spanPx;
    } else {
      const totalLines = Math.max(line, (props.source || '').split('\n').length);
      const frac = Math.max(0, Math.min(1, (line - nodeLine) / Math.max(1, totalLines - nodeLine + 1)));
      inBlockOffset = frac * targetRect.height;
    }
  }
  const desiredOffset = typeof offsetTop === 'number' ? Math.max(0, offsetTop) : TOP_GAP;
  const delta = targetRect.top + inBlockOffset - container.getBoundingClientRect().top;
  container.scrollTop = Math.max(0, container.scrollTop + delta - desiredOffset);
  if (canPersistScrollMemory()) {
    previewScrollMemory.set(props.tabId || '', container.scrollTop);
  }
  return true;
}

function restoreTabScroll(tabId?: string) {
  const container = host.value?.parentElement as HTMLElement | null;
  if (!container) return;
  restoringTabScroll = true;
  const anchor = tabId ? tabViewportAnchorMemory.get(tabId) : undefined;
  const savedLine = anchor?.line ?? (tabId ? tabTopLineMemory.get(tabId) : undefined);
  const hasSavedPx = tabId ? previewScrollMemory.has(tabId) : false;
  if (savedLine && savedLine >= 1 && (!hasSavedPx || props.skin === 'reading')) {
    scrollToSourceLineQuiet(savedLine, anchor?.offsetTop);
  } else {
    const saved = tabId ? (previewScrollMemory.get(tabId) ?? 0) : 0;
    container.scrollTop = saved;
  }
  requestAnimationFrame(() => {
    restoringTabScroll = false;
    onHostScroll();
  });
}

watch(
  () => props.tabId,
  async (newId, oldId) => {
    if (newId === oldId) return;
    // A tab switch is an explicit navigation: the user has not touched the
    // new viewport yet, so the post-render restore is allowed again. Clearing
    // the outline-jump flag too matters — it otherwise stays true for the
    // whole component lifetime and would suppress the settle restore for
    // every tab opened afterwards.
    userScrolledDuringRender = false;
    mermaidRenderPending = false;
    pendingImageLoads = 0;
    explicitLineJumped = false;
    pendingSourceReloadAnchor = null;
    await nextTick();
    restoreTabScroll(newId);
  },
);

// #820 — Capture the user's current reading anchor in Reading/Preview mode
// right before `v-html` swaps on an external/AI file reload, then restore to
// the nearest matching block instead of letting the scroll container jump to 0.
let pendingSourceReloadAnchor: {
  tabId: string | undefined;
  scrollTop: number;
  line: number;
  text: string;
  offsetTop: number;
} | null = null;

function capturePreviewReadingAnchor() {
  const article = host.value;
  const container = article?.parentElement as HTMLElement | null;
  if (!article || !container || container.scrollTop <= 2) return null;
  const cTop = container.getBoundingClientRect().top;
  const nodes = article.querySelectorAll<HTMLElement>('[data-source-line]');
  let best: HTMLElement | null = null;
  let bestTop = -Infinity;
  for (const el of nodes) {
    if (isPreviewNodeHidden(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom <= cTop) continue;
    if (r.top <= cTop + 12) {
      if (r.top > bestTop) {
        best = el;
        bestTop = r.top;
      }
    } else if (!best) {
      best = el;
      bestTop = r.top;
      break;
    }
  }
  const line = best ? Number(best.getAttribute('data-source-line') || 1) : 1;
  let text = '';
  if (best) {
    const clone = best.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.preview-fold-btn, .preview-fold-badge').forEach((n) => n.remove());
    text = (clone.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  const offsetTop = best ? Math.max(0, best.getBoundingClientRect().top - cTop) : TOP_GAP;
  return {
    tabId: props.tabId,
    scrollTop: container.scrollTop,
    line: Number.isFinite(line) && line > 0 ? line : 1,
    text,
    offsetTop,
  };
}

function restorePreviewReadingAnchor(
  anchor: NonNullable<typeof pendingSourceReloadAnchor>,
) {
  const container = host.value?.parentElement as HTMLElement | null;
  if (!container || props.tabId !== anchor.tabId) return;
  const lines = (props.source || '').replace(/\r\n?/g, '\n').split('\n');
  const targetLine = findNearestAnchorLine(lines, anchor.line, anchor.text);
  if (!scrollToSourceLineQuiet(targetLine, anchor.offsetTop)) {
    container.scrollTop = anchor.scrollTop;
  }
}

watch(
  () => [props.source, props.tabId] as const,
  ([next, nextTabId], [prev, prevTabId]) => {
    if (next === prev) return;
    if (!isSameTabReload(prevTabId, nextTabId)) {
      // #1017 — Tab switch: the DOM still shows the outgoing tab's article, so
      // never remember its reading position under the incoming tab's id.
      pendingSourceReloadAnchor = null;
      return;
    }
    if (restoringTabScroll) return;
    pendingSourceReloadAnchor = capturePreviewReadingAnchor();
  },
  { flush: 'pre' },
);

watch(html, async () => {
  // A re-render (incl. our own math write-back) invalidates popup geometry.
  mathEdit.value = null;
  const activeTabId = props.tabId;
  const reloadAnchor = pendingSourceReloadAnchor;
  pendingSourceReloadAnchor = null;
  await nextTick();
  if (activeTabId && restoringTabScroll) {
    restoreTabScroll(activeTabId);
  } else if (reloadAnchor && reloadAnchor.tabId === activeTabId) {
    restorePreviewReadingAnchor(reloadAnchor);
  }
  await processNoteEmbeds();
  processPlantuml();
  await processMermaid();
  if (reloadAnchor && reloadAnchor.tabId === activeTabId && props.tabId === activeTabId && !userScrolledDuringRender) {
    restorePreviewReadingAnchor(reloadAnchor);
  }
  await processWhiteboards();
  attachImageOverlayHandlers();
  attachCodeCopyButtons();
  enableTaskCheckboxes();
});

// Toggling PlantUML (or changing the server) must re-render: the markdown
// HTML string itself is unchanged (PlantUML swaps happen post-render), so
// v-html would not reset the DOM on its own. Rebuild from html and re-run
// the processors.
watch(
  () => [settings.plantumlEnabled, settings.plantumlServer],
  async () => {
    if (!host.value) return;
    host.value.innerHTML = html.value;
    await nextTick();
    await processNoteEmbeds();
    processPlantuml();
    await processMermaid();
    await processWhiteboards();
    attachImageOverlayHandlers();
    attachCodeCopyButtons();
    enableTaskCheckboxes();
  },
);

// #837 — If a workspace note embed rendered as missing before the workspace
// index finished scanning at startup, re-hydrate once the index becomes ready.
watch(
  () => workspaceIndex.ready,
  async (ready) => {
    if (!ready || !host.value) return;
    if (!host.value.querySelector('.md-note-embed-card--missing')) return;
    host.value.innerHTML = html.value;
    await nextTick();
    await processNoteEmbeds();
    processPlantuml();
    await processMermaid();
    await processWhiteboards();
    attachImageOverlayHandlers();
    attachCodeCopyButtons();
    enableTaskCheckboxes();
  },
);

/**
 * Intercept all link clicks inside the preview pane and open them in the
 * system browser instead of navigating the Tauri webview (which would
 * replace the SoloMD UI with the target page). Shared with the Windows
 * live-edit blocks — see lib/link-open.
 */
function handleLinkClick(e: MouseEvent) {
  const anchor = (e.target as HTMLElement).closest('a');
  if (!anchor) return;
  openRenderedLink(anchor, e, props.filePath);
}

// #377 — Bidirectional hover block highlight in Split View mode.
let hoveredPreviewBlock: HTMLElement | null = null;
function setHoveredPreviewBlock(el: HTMLElement | null) {
  if (hoveredPreviewBlock === el) return;
  hoveredPreviewBlock?.classList.remove('preview-split-hover');
  hoveredPreviewBlock = el;
  hoveredPreviewBlock?.classList.add('preview-split-hover');
}

function onPreviewMouseOver(e: MouseEvent) {
  if (settings.viewMode !== 'split') {
    setHoveredPreviewBlock(null);
    return;
  }
  const block = (e.target as HTMLElement | null)?.closest?.(
    '[data-source-line]',
  ) as HTMLElement | null;
  setHoveredPreviewBlock(block);
  const line = block ? Number(block.getAttribute('data-source-line') || 0) : 0;
  window.dispatchEvent(
    new CustomEvent('solomd:split-hover-line', {
      detail: { tabId: props.tabId, line, source: 'preview' },
    }),
  );
}

function onPreviewMouseLeave() {
  if (!hoveredPreviewBlock) return;
  setHoveredPreviewBlock(null);
  window.dispatchEvent(
    new CustomEvent('solomd:split-hover-line', {
      detail: { tabId: props.tabId, line: 0, source: 'preview' },
    }),
  );
}

function onSplitHoverEvent(e: Event) {
  const detail = (
    e as CustomEvent<{ tabId?: string; line: number; source: 'editor' | 'preview' }>
  ).detail;
  if (!detail || detail.source === 'preview') return;
  if (detail.tabId && props.tabId && detail.tabId !== props.tabId) return;
  if (settings.viewMode !== 'split' || !detail.line || !host.value) {
    setHoveredPreviewBlock(null);
    return;
  }
  const nodes = Array.from(
    host.value.querySelectorAll<HTMLElement>('[data-source-line]'),
  );
  if (!nodes.length) {
    setHoveredPreviewBlock(null);
    return;
  }
  let best = nodes[0];
  for (const node of nodes) {
    const ln = Number(node.getAttribute('data-source-line') || 0);
    if (ln <= detail.line) best = node;
    else break;
  }
  setHoveredPreviewBlock(best);
}

onMounted(async () => {
  await nextTick();
  const scrollHost = host.value?.parentElement as HTMLElement | null;
  for (const ev of ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const) {
    scrollHost?.addEventListener(ev, markMermaidUserIntent, { passive: true });
  }
  if (props.tabId && (previewScrollMemory.has(props.tabId) || tabTopLineMemory.has(props.tabId))) {
    restoreTabScroll(props.tabId);
  }
  await processNoteEmbeds();
  processPlantuml();
  await processMermaid();
  await processWhiteboards();
  attachImageOverlayHandlers();
  attachCodeCopyButtons();
  enableTaskCheckboxes();
  // #522 — deliberately no restore here. processMermaid() only queued the
  // renders, so the DOM is still short placeholders at this point. The saved
  // anchor is re-applied by scheduleMermaidScrollRestore() once the SVGs have
  // landed and the document has its final height.
  host.value?.addEventListener('click', handleLinkClick);
  host.value?.addEventListener('click', onTaskCheckboxClick);
  host.value?.addEventListener('dblclick', onPreviewDblClick);
  host.value?.addEventListener('mouseover', onPreviewMouseOver);
  host.value?.addEventListener('mouseleave', onPreviewMouseLeave);
  window.addEventListener('solomd:split-hover-line', onSplitHoverEvent);
  focusIfReadingOrPreview();
});

function focusIfReadingOrPreview() {
  if (props.skin !== 'reading' && settings.viewMode !== 'preview') return;
  nextTick(() => {
    const active = document.activeElement as HTMLElement | null;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' ||
        active.isContentEditable)
    ) {
      return;
    }
    scrollHostRef.value?.focus({ preventScroll: true });
  });
}

watch(
  () => [props.skin, settings.viewMode, props.tabId] as const,
  () => {
    focusIfReadingOrPreview();
  },
);

// #437 — full keyboard scrolling in Reading & Preview modes (PageUp/PageDown,
// Space/Shift+Space, Up/Down arrows, Home/End, and macOS Cmd+Up/Cmd+Down).
function onHostKeydown(e: KeyboardEvent) {
  if (e.defaultPrevented || e.altKey) return;
  const target = e.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  const el = scrollHostRef.value ?? (host.value?.parentElement as HTMLElement | null);
  if (!el) return;

  // #437 — classic pager scroll: advance a full viewport minus exactly one
  // rendered text line so the reader keeps their place without several lines
  // of overlap. Derive the line height from the actual prose instead of a
  // fixed 0.88 ratio.
  const pageStep = () => {
    let lineHeight = 0;
    const probe = host.value?.querySelector<HTMLElement>('p, li, blockquote, td, h1, h2, h3, h4, h5, h6');
    if (probe) {
      const cs = getComputedStyle(probe);
      const lh = parseFloat(cs.lineHeight);
      const fs = parseFloat(cs.fontSize);
      if (Number.isFinite(lh) && lh > 0) lineHeight = lh;
      else if (Number.isFinite(fs) && fs > 0) lineHeight = fs * 1.6;
    }
    if (!lineHeight) {
      const fs = parseFloat(getComputedStyle(el).fontSize) || 16;
      lineHeight = fs * 1.6;
    }
    return Math.max(lineHeight, el.clientHeight - Math.ceil(lineHeight));
  };

  if (e.key === 'PageDown' && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    e.preventDefault();
    el.scrollBy({ top: Math.round(pageStep()), behavior: 'smooth' });
  } else if (e.key === 'PageUp' && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    e.preventDefault();
    el.scrollBy({ top: -Math.round(pageStep()), behavior: 'smooth' });
  } else if (e.key === ' ' && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    const dir = e.shiftKey ? -1 : 1;
    el.scrollBy({ top: dir * Math.round(el.clientHeight * 0.85), behavior: 'smooth' });
  } else if (e.key === 'ArrowDown') {
    if (e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      el.scrollBy({ top: 56 });
    }
  } else if (e.key === 'ArrowUp') {
    if (e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      el.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      el.scrollBy({ top: -56 });
    }
  } else if (e.key === 'Home' && !e.shiftKey) {
    e.preventDefault();
    el.scrollTo({ top: 0, behavior: 'smooth' });
  } else if (e.key === 'End' && !e.shiftKey) {
    e.preventDefault();
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }
}

onBeforeUnmount(() => {
  host.value?.removeEventListener('click', handleLinkClick);
  host.value?.removeEventListener('click', onTaskCheckboxClick);
  host.value?.removeEventListener('dblclick', onPreviewDblClick);
  host.value?.removeEventListener('mouseover', onPreviewMouseOver);
  host.value?.removeEventListener('mouseleave', onPreviewMouseLeave);
  window.removeEventListener('solomd:split-hover-line', onSplitHoverEvent);
  const scrollHost = host.value?.parentElement as HTMLElement | null;
  for (const ev of ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const) {
    scrollHost?.removeEventListener(ev, markMermaidUserIntent);
  }
  if (mermaidSettleTimer) {
    clearTimeout(mermaidSettleTimer);
    mermaidSettleTimer = null;
  }
  mermaidRenderPending = false;
  // #522 — stop watching diagram fences nobody will scroll to any more.
  mermaidViewportObserver?.disconnect();
  mermaidViewportObserver = null;
});

function openSearch() {
  if (searchOpen.value) {
    searchOpen.value = false;
    return;
  }
  clearSearchMarksIn(host.value);
  searchOpen.value = true;
  nextTick(() => searchRef.value?.focusInput());
}

function stepSearch(dir: 1 | -1) {
  if (!searchOpen.value) {
    clearSearchMarksIn(host.value);
    searchOpen.value = true;
    nextTick(() => searchRef.value?.focusInput());
    return;
  }
  searchRef.value?.step?.(dir);
}

/**
 * Scroll the preview pane so the element tagged with `data-source-line="N"`
 * (where N is the nearest line ≤ the requested line) is brought to the top.
 * Used by the outline and Global Search when viewMode === 'preview' / 'reading' / 'split'.
 */
function scrollToLine(
  line: number,
  highlightQuery?: string,
  highlightOpts?: { regex?: boolean; caseSensitive?: boolean },
) {
  explicitLineJumped = true;
  const article = host.value;
  if (!article) return;
  const container = article.parentElement as HTMLElement | null;
  if (!container) return;

  const nodes = Array.from(
    article.querySelectorAll<HTMLElement>('[data-source-line]'),
  );
  if (nodes.length === 0) return;

  // Find the last element whose source-line is ≤ target (binary search).
  let lo = 0;
  let hi = nodes.length - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const n = Number(nodes[mid].getAttribute('data-source-line') || 0);
    if (n <= line) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const target = nodes[best];
  unfoldPreviewTarget(article, target);

  let scrollAnchor: HTMLElement = target;
  if (!searchOpen.value) {
    const q = (highlightQuery || '').trim();
    if (q) {
      // #879 — regex + case flags ride along with the highlight query.
      const marks = applySearchMarksIn(article, q, {
        regex: highlightOpts?.regex === true,
        caseSensitive: highlightOpts?.caseSensitive === true,
      });
      if (marks.length > 0) {
        const insideTarget = marks.find((m) => target.contains(m));
        const currentMark =
          insideTarget ??
          marks.find((m) => (target.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) ??
          marks[0];
        currentMark.classList.add('ps-mark--current');
        scrollAnchor = currentMark;
      }
    } else {
      clearSearchMarksIn(article);
    }
  }

  // #350 — measure against the scroll container itself. `offsetTop` is
  // relative to the offsetParent, and .preview-host is not positioned, so it
  // also counted the pane chrome above the preview: every jump overshot by
  // that much and the heading ended up hidden above the top edge.
  const delta = scrollAnchor.getBoundingClientRect().top - container.getBoundingClientRect().top;
  const desiredOffset = scrollAnchor === target ? TOP_GAP : Math.max(TOP_GAP, container.clientHeight * 0.35);
  container.scrollTo({ top: Math.max(0, container.scrollTop + delta - desiredOffset), behavior: 'smooth' });
  flashTarget(target);
  emit('topline', Number(target.getAttribute('data-source-line') || line));
}

/** Breathing room kept above a jumped-to block. */
const TOP_GAP = 8;

/** Briefly mark the block an outline jump landed on (#350). */
function flashTarget(el: HTMLElement) {
  el.classList.remove('preview-flash');
  // Force a reflow so re-triggering on the same element restarts the animation.
  void el.offsetWidth;
  el.classList.add('preview-flash');
  window.setTimeout(() => el.classList.remove('preview-flash'), 1300);
}

// #350 — in preview mode the outline highlights the heading at the top of the
// preview, not the editor cursor (which does not move while reading). Emits
// the source line of the last block whose top is at/above the viewport top
// (plus the jump gap), at most once per frame.
let toplineRaf = 0;
function onHostScroll() {
  if (props.tabId && canPersistScrollMemory()) {
    const container = host.value?.parentElement as HTMLElement | null;
    if (container) {
      previewScrollMemory.set(props.tabId, container.scrollTop);
    }
  }
  if (toplineRaf) return;
  toplineRaf = requestAnimationFrame(() => {
    toplineRaf = 0;
    const article = host.value;
    const container = article?.parentElement as HTMLElement | null;
    if (!article || !container) return;
    const limit = container.getBoundingClientRect().top + TOP_GAP + 2;
    let line = 0;
    for (const el of Array.from(article.querySelectorAll<HTMLElement>('[data-source-line]'))) {
      if (isPreviewNodeHidden(el)) continue;
      if (el.getBoundingClientRect().top > limit) break;
      line = Number(el.getAttribute('data-source-line') || 0) || line;
    }
    const topLine = line || 1;
    if (props.tabId && canPersistScrollMemory()) {
      tabTopLineMemory.set(props.tabId, topLine);
    }
    emit('topline', topLine);
  });
}

// #189 / #739 — copying rendered content into WeChat MP / mail clients / rich
// editors dropped table borders AND (previously) stripped computed typography
// styles from headings/paragraphs surrounding the table. Inline both computed
// styles and crisp table borders whenever the selection includes a <table>.
function onPreviewCopy(e: ClipboardEvent) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !e.clipboardData) return;
  const range = sel.getRangeAt(0);
  const html = serializePreviewRangeWithTable(range, host.value);
  if (!html) return;
  e.clipboardData.setData('text/html', html);
  e.clipboardData.setData('text/plain', sel.toString());
  e.preventDefault();
}

defineExpose({ scrollToLine, openSearch, stepSearch, applyFold });
</script>

<template>
  <div
    ref="scrollHostRef"
    class="preview-host"
    :class="{ 'preview-host--reading': skin === 'reading' }"
    tabindex="0"
    @copy="onPreviewCopy"
    @keydown="onHostKeydown"
    @scroll.passive="onHostScroll"
  >
    <PreviewSearch
      v-if="searchOpen && host"
      ref="searchRef"
      :container="host"
      @close="searchOpen = false"
    />
    <article
      ref="host"
      class="preview-content"
      :class="{
        'preview-content--fit': settings.previewFitWidth,
        'preview-content--chart-click-zoom': settings.chartClickToZoom,
        'preview-content--reading': skin === 'reading',
        'preview-content--github': settings.renderStyle === 'github',
        'cb-numbered-on': settings.codeBlockLineNumbers,
        'cb-wrap-on': settings.codeBlockWrap,
      }"
      :style="{ '--preview-max-width': `${settings.previewMaxWidth || 680}px` }"
      v-html="html"
    ></article>

    <!-- v4.6 — editable display math: inline LaTeX editor opened by
         double-clicking a rendered $$…$$ formula. -->
    <template v-if="mathEdit">
      <div class="math-edit-backdrop" @mousedown="cancelMathEdit"></div>
      <div
        class="math-edit-popover"
        :style="{ top: `${mathEdit.top}px`, left: `${mathEdit.left}px`, width: `${mathEdit.width}px` }"
        @mousedown.stop
      >
        <div class="math-edit-head"><span>LaTeX</span></div>
        <textarea
          ref="mathTextarea"
          v-model="mathDraft"
          class="math-edit-area"
          spellcheck="false"
          rows="3"
          @keydown="onMathKeydown"
        ></textarea>
        <div class="math-edit-actions">
          <button class="math-edit-btn" @mousedown.prevent="cancelMathEdit">{{ t('unsaved.cancel') }}</button>
          <button class="math-edit-btn math-edit-btn--primary" @mousedown.prevent="saveMathEdit">{{ t('unsaved.save') }} <span class="math-edit-kbd">⌘↵</span></button>
        </div>
      </div>
    </template>
  </div>
</template>

<!--
  Intentionally NOT scoped: the markdown HTML is injected via v-html, so
  Vue's scoped-style attribute wouldn't make it onto those child nodes
  anyway. Manually prefixing every rule with `.preview-content` keeps
  styles contained to the preview pane while still letting user-provided
  custom CSS (injected via custom-theme.ts at the end of <head>) override
  on equal-or-higher specificity.
-->
<style>
.preview-content .preview-flash {
  animation: preview-flash 1.2s ease-out;
  border-radius: 4px;
}
@keyframes preview-flash {
  0%, 25% { background: color-mix(in srgb, var(--accent) 22%, transparent); }
  100% { background: transparent; }
}
.preview-host {
  height: 100%;
  overflow: auto;
  background: var(--bg);
  outline: none;
}
:where(.preview-content) {
  /* v4.10 #165 — column width is user-tunable (previewMaxWidth setting sets
     the var on the article); 760px was the old hardcoded value. */
  max-width: var(--preview-max-width, 680px);
  margin: 0 auto;
  /* 5.0 §5 — same column and top margin as the editor (content-box: the max
     width is the text measure). */
  padding: 20px 32px 30vh;
  color: var(--text);
  /* #133 — honor the editor `fontFamily` setting (set as `--content-font-family`
     in App.vue) so the rendered pane matches the editor in split view. Falls
     back to the UI font when unset. */
  font-family: var(--content-font-family, var(--font-ui));
  /* v4.3.0 PR #74 — preview-only font size; driven by settings.previewFontSize
     via the `--content-font-size` CSS custom property set in App.vue. */
  font-size: var(--content-font-size, 16px);
  line-height: var(--editor-line-height, 1.8);
  letter-spacing: var(--editor-letter-spacing, 0.02em);
  /* #293 — prose must never push past the column. Text pasted out of Word, a
     web page or a chat transcript often joins its words with NO-BREAK SPACE
     (U+00A0) instead of U+0020; the reporter's file had 119 of them against 23
     real spaces. A run glued together that way is one unbreakable "word" to the
     layout engine, so without this the paragraph simply overflows to the right
     and is clipped (on paper) or needs horizontal scrolling (on screen). Live
     edit looked fine throughout because CodeMirror's line-wrapping already
     carries its own overflow-wrap. `break-word` only splits runs that cannot
     fit on a line of their own, so ordinary text still breaks at its spaces. */
  overflow-wrap: break-word;
}
.preview-content--fit {
  max-width: none;
  padding: 20px 32px 30vh;
}
/* 5.0 §2 type scale — H1 30/650/1.25 −0.015em, H2 20/620, H3 17/600 at the
   16px default; in em so the font-size setting scales them. Same values as
   the live editor (lib/cm-live-render.ts) and the Windows block editor. */
:where(.preview-content) h1,
:where(.preview-content) h2,
:where(.preview-content) h3,
:where(.preview-content) h4,
:where(.preview-content) h5,
:where(.preview-content) h6 {
  font-weight: 600;
  line-height: 1.3;
  margin: 1.6em 0 0.5em;
}
:where(.preview-content) h1 {
  font-size: 1.85em;
  font-weight: 700;
  line-height: 1.25;
  letter-spacing: -0.015em;
  margin: 1.2em 0 0.6em;
  color: var(--md-h1);
}
:where(.preview-content) h2 {
  font-size: 1.52em;
  font-weight: 650;
  color: var(--md-h2);
}
:where(.preview-content) h3 { font-size: 1.30em; font-weight: 620; color: var(--md-h3); }
:where(.preview-content) h4 { font-size: 1.15em; font-weight: 600; color: var(--md-h4); }
:where(.preview-content) h5 { font-size: 1.04em; font-weight: 600; color: var(--md-h5); }
:where(.preview-content) h6 { font-size: 0.95em; font-weight: 600; color: var(--md-h6); }
:where(.preview-content) > :first-child { margin-top: 0; }
:where(.preview-content) p { margin: var(--paragraph-spacing, 0.9em) 0; }
:where(.preview-content) strong { color: var(--md-strong, var(--text)); }
:where(.preview-content) em { color: var(--md-em, var(--text)); }
:where(.preview-content) a {
  color: var(--md-link, var(--accent-text));
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, var(--md-link, var(--accent-text)) 35%, transparent);
  text-underline-offset: 3px;
}
/* #897 — bare URLs / autolinks carry the `md-url` class from markdown-it. */
:where(.preview-content) a.md-url {
  color: var(--md-url, var(--accent-text));
  text-decoration-color: color-mix(in srgb, var(--md-url, var(--accent-text)) 35%, transparent);
}
:where(.preview-content) a:hover { text-decoration-color: currentColor; }
:where(.preview-content) code {
  font-family: var(--font-mono);
  font-size: 0.875em;
  color: var(--md-code, var(--text));
  background: var(--fill-1);
  padding: 0.12em 0.35em;
  border-radius: var(--r-xs);
}
:where(.preview-content) pre {
  font-family: var(--font-mono);
  font-size: 0.8125em;
  line-height: 1.6;
  background: var(--md-code-bg, var(--bg-elev));
  padding: 14px 16px;
  border-radius: var(--r-lg);
  overflow-x: auto;
}
/* #195 / v4.11.18 — the copy-button chrome now lives in styles/main.css so
 * the preview pane, the Windows plain-block live editor and the CodeMirror
 * live-edit mode all render the identical affordance. */
:where(.preview-content) pre code {
  font-family: var(--font-mono);
  font-size: inherit;
  background: transparent;
  padding: 0;
}
/* #178: opt-in soft wrap for long code lines (no horizontal scrollbar).
 * break-word keeps normal tokens intact and only splits ones wider than
 * the block (long URLs, hashes). */
.preview-content.cb-wrap-on pre {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
  overflow-x: visible;
}
/* v4.3.0 issue #65: optional line numbers for fenced code blocks. The
 * `.cb-line` wrappers are always emitted by markdown.ts; numbering is
 * activated only when `.preview-content` has `cb-numbered-on`, set by the
 * `codeBlockLineNumbers` setting. Counter increments per line; the gutter
 * uses ::before so it doesn't pollute copy/paste of the code itself. */
.preview-content.cb-numbered-on pre.cb-numbered {
  counter-reset: cb-line;
  padding-left: 0;
}
.preview-content.cb-numbered-on pre.cb-numbered code {
  display: block;
  /* #164 — the markup keeps a literal '\n' between the block-level .cb-line
   * spans (needed for the inline, non-numbered flow). Under `pre` whitespace
   * each of those newlines renders an EMPTY line box, doubling the apparent
   * line spacing. Collapse them here; each .cb-line restores `pre` for its
   * own content so indentation survives. */
  white-space: normal;
}
.preview-content.cb-numbered-on pre.cb-numbered code .cb-line {
  counter-increment: cb-line;
  display: block;
  padding-left: 3.4em;
  position: relative;
  white-space: pre;
}
/* #211 — code-block-wrap wins over line numbers: long numbered lines soft-wrap
 * (hanging under the gutter) instead of overflowing. Without this, `.cb-line`'s
 * `white-space: pre` above shadows `.cb-wrap-on pre` whenever both toggles are
 * on. Same override mirrored in Editor.vue for the live-edit blocks. */
.preview-content.cb-wrap-on.cb-numbered-on pre.cb-numbered code .cb-line {
  white-space: pre-wrap;
  overflow-wrap: break-word;
  word-break: break-word;
}
.preview-content.cb-numbered-on pre.cb-numbered code .cb-line::before {
  content: counter(cb-line);
  position: absolute;
  left: 0;
  width: 2.6em;
  padding-right: 0.6em;
  text-align: right;
  color: var(--text-faint);
  border-right: 1px solid var(--border);
  user-select: none;
  -webkit-user-select: none;
}
:where(.preview-content) blockquote {
  margin: 1em 0;
  padding: 12px 16px;
  background: var(--md-quote-bg, var(--bg-elev));
  border-left: 3px solid var(--md-quote-border, var(--accent));
  border-radius: 4px var(--r-lg) var(--r-lg) 4px;
  color: var(--md-quote, var(--text-2));
}
:where(.preview-content) blockquote > :first-child { margin-top: 0; }
:where(.preview-content) blockquote > :last-child { margin-bottom: 0; }
/* #678 — Align list markers inside blockquotes with plain blockquote text. */
:where(.preview-content) blockquote ul,
:where(.preview-content) blockquote ol {
  padding-left: 1.3em;
  margin: 0.35em 0;
}
:where(.preview-content) blockquote ul.contains-task-list {
  padding-left: 0;
}
/* #712 — When a blockquote list mixes regular bullets and task items, keep left
   padding so regular `- ` bullet markers render visibly inside the blockquote. */
:where(.preview-content) blockquote ul.contains-task-list:has(> li:not(.task-list-item)) {
  padding-left: 1.3em;
}
:where(.preview-content) ul,
:where(.preview-content) ol {
  padding-left: 1.8em;
  margin: var(--paragraph-spacing, 0.9em) 0;
}
:where(.preview-content) li > ul,
:where(.preview-content) li > ol {
  margin: 0.2em 0;
}
:where(.preview-content) li > p {
  margin: 0.25em 0;
}
:where(.preview-content) ol > li {
  padding-left: 0.2em;
}
:where(.preview-content) li::marker {
  color: var(--md-list, var(--text-3));
  font-variant-numeric: tabular-nums;
}
:where(.preview-content) dl {
  margin: 0.9em 0;
}
:where(.preview-content) dt {
  font-weight: 600;
  color: var(--text);
  margin-top: 0.7em;
}
:where(.preview-content) dt:first-child {
  margin-top: 0;
}
:where(.preview-content) dd {
  margin: 0.25em 0 0.55em 1.5em;
  padding-left: 0.65em;
  border-left: 2px solid var(--border);
  color: var(--text-2);
}
:where(.preview-content) table {
  border-collapse: collapse;
  margin: 1em 0;
  width: 100%;
  max-width: 100%;
}
:where(.preview-content) th,
:where(.preview-content) td {
  border: 1px solid var(--border);
  padding: 6px 12px;
  overflow-wrap: break-word;
  vertical-align: middle;
}
:where(.preview-content) th::after,
:where(.preview-content) td::after {
  content: '\200b';
}
:where(.preview-content) hr {
  border: none;
  border-top: 1px solid var(--md-hr, var(--hairline));
  margin: 2em 0;
}
:where(.preview-content) p:has(> img:only-child),
:where(.preview-content) p:has(> a:only-child > img:only-child) {
  text-align: var(--media-align, left);
}
:where(.preview-content) > img,
:where(.preview-content) > div[data-source-line] > img,
:where(.preview-content) > a:only-child > img,
:where(.preview-content) > div[data-source-line] > a:only-child > img,
:where(.preview-content) > figure > img,
:where(.preview-content) > div[data-source-line] > figure > img,
:where(.preview-content) p > br + img,
:where(.preview-content) p > br + a:has(> img:only-child) > img,
:where(.preview-content) li > br + img,
:where(.preview-content) li > br + a:has(> img:only-child) > img {
  display: block;
  margin-left: var(--media-margin-left, 0);
  margin-right: var(--media-margin-right, auto);
}
:where(.preview-content) img {
  max-width: 100%;
  border-radius: 4px;
  cursor: zoom-in;
  transition: opacity 0.15s;
}
:where(.preview-content) img:hover {
  opacity: 0.85;
}
:where(.preview-content) .mermaid-block {
  display: flex;
  justify-content: var(--media-justify, flex-start);
  margin: 1.5em 0;
  transition: opacity 0.15s;
}
/* #889 — only show the zoom-in cursor when click-to-zoom is enabled. */
:where(.preview-content.preview-content--chart-click-zoom) .mermaid-block {
  cursor: zoom-in;
}
/* v4.10 #163 — PlantUML server-rendered diagrams. */
:where(.preview-content) .plantuml-block {
  display: flex;
  justify-content: var(--media-justify, flex-start);
  margin: 1.5em 0;
}
:where(.preview-content) .katex-display,
:where(.preview-content) .katex-display > .katex {
  text-align: var(--media-align, left);
}
:where(.preview-content) .plantuml-block img {
  max-width: 100%;
  height: auto;
}
:where(.preview-content) .plantuml-error {
  color: var(--text-muted);
  border-left: 3px solid var(--accent);
  white-space: pre-wrap;
}
:where(.preview-content) .mermaid-block:hover {
  opacity: 0.85;
}
:where(.preview-content) .mermaid-block svg {
  max-width: 100%;
  height: auto;
}
:where(.preview-content) .mermaid-error {
  color: var(--danger);
  background: rgba(214, 69, 69, 0.08);
  border-left: 3px solid var(--danger);
}
/* F7 — static whiteboard thumbnail in preview/reading/export. */
:where(.preview-content) .whiteboard-block {
  display: flex;
  justify-content: center;
  margin: 1.5em 0;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
}
:where(.preview-content) .whiteboard-block svg {
  max-width: 100%;
  height: auto;
}
:where(.preview-content) .whiteboard-block--clickable {
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
:where(.preview-content) .whiteboard-block--clickable:hover {
  border-color: var(--accent, #ff9f40);
  box-shadow: 0 0 0 1px var(--accent, #ff9f40);
}
:where(.preview-content) .whiteboard-block--clickable:focus-visible {
  outline: 2px solid var(--accent, #ff9f40);
  outline-offset: 2px;
}
:where(.preview-content) .whiteboard-block--empty {
  color: var(--text-faint);
  font-style: italic;
}
:where(.preview-content) .whiteboard-block {
  position: relative;
}
:where(.preview-content) .markmap-block {
  position: relative;
  display: flex;
  justify-content: center;
  margin: 1.5em 0;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
}
:where(.preview-content) .markmap-block svg {
  max-width: 100%;
  height: auto;
}
:where(.preview-content) .whiteboard-block__edit-btn,
:where(.preview-content) .excalidraw-block__edit-btn,
:where(.preview-content) .markmap-block__edit-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 3;
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.3;
  cursor: pointer;
  opacity: 0.88;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}
:where(.preview-content) .whiteboard-block__edit-btn:hover,
:where(.preview-content) .excalidraw-block__edit-btn:hover,
:where(.preview-content) .markmap-block__edit-btn:hover {
  opacity: 1;
  border-color: var(--accent, #ff9f40);
  color: var(--accent, #ff9f40);
}
:where(.preview-content) .excalidraw-block {
  position: relative;
  display: flex;
  justify-content: center;
  margin: 1.5em 0;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
}
:where(.preview-content) .excalidraw-block--clickable {
  cursor: pointer;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
:where(.preview-content) .excalidraw-block--clickable:hover {
  border-color: var(--accent, #ff9f40);
  box-shadow: 0 0 0 1px var(--accent, #ff9f40);
}
:where(.preview-content) .excalidraw-block--clickable:focus-visible {
  outline: 2px solid var(--accent, #ff9f40);
  outline-offset: 2px;
}
@media print {
  .whiteboard-block__edit-btn,
  .excalidraw-block__edit-btn,
  .markmap-block__edit-btn {
    display: none !important;
  }
  :where(.preview-content) .excalidraw-block {
    margin: 0.8em 0 !important;
    padding: 0 !important;
    border: none !important;
    background: transparent !important;
  }
  :where(.preview-content) .excalidraw-block svg.solomd-excalidraw {
    --excalidraw-render-max-w: min(100%, var(--excalidraw-pdf-w, 100%));
    width: min(100%, var(--excalidraw-pdf-w, 100%)) !important;
    max-width: 100% !important;
    height: auto !important;
    margin: 0 auto !important;
  }
}
:where(.preview-content) .katex-display {
  /* KaTeX draws tall delimiters, limits and \dfrac a few px past the formula
     box; overflow-x:auto forces overflow-y to clip, which cut their bottoms
     off. Padding gives them room inside the box (margin reduced to match). */
  overflow-x: auto;
  overflow-y: hidden;
  padding: 0.5em 0;
  margin: 0.5em 0;
}
/* #573 — prevent consecutive inline \dfrac / \frac items from stacking/colliding */
:where(.preview-content) .katex:not(.katex-display .katex):has(.mfrac) {
  display: inline-block;
  margin: 0.2em 0;
}
/* Wikilinks (F1, v2.0) */
.preview-content .md-wikilink {
  color: var(--accent-text);
  background: color-mix(in srgb, var(--accent, #ff9f40) 10%, transparent);
  padding: 1px 5px;
  border-radius: 4px;
  text-decoration: none;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.12s;
}
.preview-content .md-wikilink:hover {
  background: color-mix(in srgb, var(--accent, #ff9f40) 22%, transparent);
  text-decoration: underline;
}
/* Preview search highlights */
.preview-content .ps-mark {
  background: var(--search-match-bg, rgba(255, 208, 0, 0.48));
  color: inherit;
  padding: 1px 0;
  border-radius: 2px;
  box-shadow: inset 0 0 0 1px var(--search-match-border, rgba(208, 140, 0, 0.5));
}
.preview-content .ps-mark--current {
  background: var(--search-match-current-bg, #ff8c00);
  color: var(--search-match-current-fg, #ffffff);
  box-shadow: 0 0 0 1px var(--search-match-current-bg, #ff8c00);
}

/* ----- v2.4 Reading mode skin -----
 *
 * "Public reading mode" — full-bleed, single-doc preview without any
 * editor chrome. We override a handful of `.preview-content` rules
 * (max-width up, padding up, serif body, looser line-height) and lean
 * on `--font-reading` so the user can override via the existing custom-
 * font setting if they prefer a different serif.
 *
 * macOS ships Charter and Iowan Old Style; Windows has Cambria; Linux
 * usually has DejaVu Serif via fontconfig. The whole stack collapses to
 * a generic `serif` if none of those exist.
 */
.preview-host--reading {
  /* Ditch the editor-pane border — reading mode is full-bleed. */
  border-left: 0;
  background: var(--bg);
}
.preview-content--reading {
  /* Gitee IK9BBG — a face the user chose wins over the built-in serif stack.
     It has to be var()'s fallback argument, not a comma-separated sibling:
     an undefined `var(--x)` makes the whole declaration invalid, which would
     drop reading mode's serif for everyone who hasn't set a font. */
  --font-reading: var(
    --content-font-user,
    Charter,
    "Iowan Old Style",
    "Source Serif Pro",
    "Source Serif",
    "PT Serif",
    Cambria,
    "Liberation Serif",
    "Noto Serif",
    Georgia,
    serif
  );
  /* v4.10 #165 — reading column follows the same width setting as the
     preview pane (720px was the old hardcoded serif column). */
  max-width: var(--preview-max-width, 680px);
  margin: 0 auto;
  padding: 88px 32px 30vh;
  /* 5.0 §5 — reading view sets the text exactly as the editor and preview
     do (face, size, scale, blocks); only the page margin is roomier. A face
     the user picked still wins via --content-font-family. */
  font-family: var(--content-font-family, var(--font-ui));
  font-size: var(--content-font-size, 16px);
  line-height: var(--editor-line-height, 1.8);
  letter-spacing: var(--editor-letter-spacing, 0.02em);
  color: var(--text);
}
:where(.preview-content) code,
:where(.preview-content) pre,
:where(.preview-content) .katex {
  letter-spacing: 0;
}
/* #117 — let the Fit-Width toggle widen reading mode too (full-bleed reading
   column instead of the fixed 720px). Needs higher specificity than the plain
   `.preview-content--reading` rule above, which appears later in source. */
.preview-content--reading.preview-content--fit {
  max-width: none;
}
/* Tighten max-width on phones; on iPad keep the comfy reading column. */
@media (max-width: 540px) {
  .preview-content--reading {
    padding: 32px 18px 64px;
  }
}

/* ── Editable display math (v4.6) ───────────────────────────────────── */
/* The formula container lives inside v-html, so scope it to .preview-content. */
:where(.preview-content) .md-math-block {
  cursor: pointer;
  border-radius: 6px;
  transition: background 0.12s ease;
}
:where(.preview-content) .md-math-block:hover {
  background: color-mix(in srgb, var(--accent, #ff9f40) 12%, transparent);
}
/* Popover + backdrop are Preview's own nodes (not v-html). */
.math-edit-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
}
.math-edit-popover {
  position: fixed;
  z-index: 41;
  max-width: 90vw;
  background: var(--bg, #fff);
  border: 1px solid var(--border, #ddd);
  border-radius: 10px;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.math-edit-head {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-muted, #888);
  padding: 0 2px;
}
.math-edit-area {
  width: 100%;
  box-sizing: border-box;
  min-height: 64px;
  resize: vertical;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 13px;
  line-height: 1.5;
  color: var(--text, #222);
  background: var(--bg-elevated, var(--bg, #fff));
  border: 1px solid var(--border, #ddd);
  border-radius: 6px;
  padding: 8px;
  outline: none;
}
.math-edit-area:focus {
  border-color: var(--accent, #ff9f40);
}
.math-edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.math-edit-btn {
  font-size: 13px;
  padding: 5px 12px;
  border-radius: 6px;
  border: 1px solid var(--border, #ddd);
  background: transparent;
  color: var(--text, #222);
  cursor: pointer;
}
.math-edit-btn:hover {
  background: color-mix(in srgb, var(--text, #000) 6%, transparent);
}
.math-edit-btn--primary {
  background: var(--accent, #ff9f40);
  border-color: var(--accent, #ff9f40);
  color: #000;
}
.math-edit-btn--primary:hover {
  filter: brightness(0.96);
}
.math-edit-kbd {
  opacity: 0.6;
  font-size: 11px;
  margin-left: 2px;
}
:where(.preview-content) .preview-split-hover {
  background: color-mix(in srgb, var(--accent-soft) 32%, transparent);
  border-radius: 4px;
  transition: background 0.12s ease;
}
</style>
