<script setup lang="ts">
import { useViewport } from '../composables/useViewport';
const { isNarrow } = useViewport();
/**
 * Global workspace search — persistent right-sidebar pane (#868, #869).
 *
 * Unified search panel supporting:
 * - Semantic Search (`语义搜索`), Regular Expression (`正则表达式`),
 *   Case Sensitive (`大小写敏感`), Whole Word (`全字匹配`), Title Only (`仅标题`)
 * - Search Scope (`整个笔记库` / `当前文件夹` [FileTree selection] / `当前笔记`)
 * - Collapsible per-file result groups with filename-only headers, full-path
 *   hover tooltips, clear visual indentation hierarchy, result statistics,
 *   and persistent selected-item highlighting.
 * - Never closes on `Escape` when docked in the right sidebar (#869).
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { invoke } from '@tauri-apps/api/core';
import { useGlobalSearch, type SearchHit } from '../composables/useGlobalSearch';
import { useFiles } from '../composables/useFiles';
import { useTabsStore } from '../stores/tabs';
import { useTilesStore } from '../stores/tiles';
import { useWorkspaceStore } from '../stores/workspace';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { useSettingsStore } from '../stores/settings';
import { useRagStore } from '../stores/rag';
import { useI18n } from '../i18n';
import { sourceFolderFor, treeSelection, type TreeSelection } from '../lib/new-file-target';
import { samePath } from '../lib/path-key';
import { searchTextLines } from '../lib/saf-search';
import { charOffsetToLine, semanticSearchText } from '../lib/semantic-search';
import Icons from './Icons.vue';

export type SearchScope = 'vault' | 'folder' | 'note';

const props = defineProps<{ prefill?: string }>();
const emit = defineEmits<{ (e: 'close'): void }>();

const search = useGlobalSearch();
const files = useFiles();
const tabs = useTabsStore();
const tiles = useTilesStore();
const workspace = useWorkspaceStore();
const wsIndex = useWorkspaceIndexStore();
const settings = useSettingsStore();
const rag = useRagStore();
const { t } = useI18n();

const query = ref('');
const titleOnly = ref(false);
const semanticMode = ref(false);
const useRegex = ref(false);
const caseSensitive = ref(false);
const wholeWord = ref(false);
const scope = ref<SearchScope>('vault');
const expandedModal = ref(false);
const hits = ref<SearchHit[]>([]);
const loading = ref(false);
const selectedIdx = ref(-1);
const collapsedFiles = ref<Set<string>>(new Set());
const resultsRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const currentTreeSel = ref<TreeSelection | null>(treeSelection());

const isZh = computed(() => Boolean(settings.language?.startsWith('zh')));
const activeFilePath = computed(() => tabs.activeTab?.filePath ?? '');

const ui = computed(() =>
  isZh.value
    ? {
        titleOnly: '仅标题',
        titleOnlyTip: '仅搜索笔记文件名与标题',
        semantic: '语义搜索',
        semanticTip: '按语义相似度检索段落与笔记',
        regex: '正则表达式',
        regexTip: '使用正则表达式匹配',
        caseSensitive: '大小写敏感',
        caseSensitiveTip: '区分大小写字母',
        wholeWord: '全字匹配',
        wholeWordTip: '仅匹配完整单词',
        scopeLabel: '搜索范围：',
        scopeVault: '整个笔记库',
        scopeFolder: '当前文件夹',
        scopeNote: '当前笔记',
        noActiveNote: '当前没有打开的笔记',
        statsSummary: (docs: number, items: number) => `找到: ${docs} 篇笔记, ${items} 项`,
        fileItems: (n: number) => `条目: ${n}`,
        collapseAll: '全部折叠',
        expandAll: '全部展开',
      }
    : {
        titleOnly: 'Title',
        titleOnlyTip: 'Search note titles and filenames only',
        semantic: 'Semantic',
        semanticTip: 'Rank notes and paragraphs by semantic similarity',
        regex: 'Regex',
        regexTip: 'Use regular expression matching',
        caseSensitive: 'Match case',
        caseSensitiveTip: 'Case-sensitive search',
        wholeWord: 'Whole word',
        wholeWordTip: 'Match whole words only',
        scopeLabel: 'Scope:',
        scopeVault: 'Entire Vault',
        scopeFolder: 'Current Folder',
        scopeNote: 'Current Note',
        noActiveNote: 'No active note open',
        statsSummary: (docs: number, items: number) => `Found: ${docs} notes, ${items} matches`,
        fileItems: (n: number) => `Items: ${n}`,
        collapseAll: 'Collapse all',
        expandAll: 'Expand all',
      },
);

/**
 * #868 — "当前文件夹" refers to the folder selected in the FileTree (or the
 * parent folder of the note selected in the FileTree), NOT the active tab's folder.
 */
const selectedTreeFolder = computed(() => {
  return sourceFolderFor(currentTreeSel.value) || workspace.currentFolder || '';
});

const selectedTreeFolderLabel = computed(() => {
  const folder = selectedTreeFolder.value;
  if (!folder) return '';
  const root = workspace.currentFolder;
  if (root && normalizePathKey(folder) === normalizePathKey(root)) {
    return baseName(root);
  }
  return shortPath(folder);
});

let debounceTimer: number | null = null;

function onTreeSelectionChanged(e: Event) {
  currentTreeSel.value = ((e as CustomEvent).detail as TreeSelection | null) ?? treeSelection();
  if (scope.value === 'folder' && query.value.trim()) {
    scheduleSearch(80);
  }
}

function onFocusGlobalSearch() {
  void nextTick(() => {
    inputRef.value?.focus();
    inputRef.value?.select();
  });
}

onMounted(async () => {
  currentTreeSel.value = treeSelection();
  window.addEventListener('solomd:tree-selection-changed', onTreeSelectionChanged);
  window.addEventListener('solomd:focus-global-search', onFocusGlobalSearch);
  if (props.prefill) {
    query.value = props.prefill;
  }
  await nextTick();
  inputRef.value?.focus();
  if (query.value) void doSearch();
});

watch(
  () => props.prefill,
  async (v) => {
    if (v && v !== query.value) {
      query.value = v;
      await nextTick();
      inputRef.value?.focus();
    }
  },
);

function scheduleSearch(ms = 200) {
  if (debounceTimer != null) {
    window.clearTimeout(debounceTimer);
  }
  debounceTimer = window.setTimeout(() => {
    debounceTimer = null;
    void doSearch();
  }, ms);
}

watch([query, titleOnly, semanticMode, useRegex, caseSensitive, wholeWord, scope], () => {
  scheduleSearch(200);
});

watch(
  () => tabs.activeId,
  () => {
    if (scope.value === 'note' && query.value.trim()) {
      scheduleSearch(100);
    }
  },
);

onBeforeUnmount(() => {
  window.removeEventListener('solomd:tree-selection-changed', onTreeSelectionChanged);
  window.removeEventListener('solomd:focus-global-search', onFocusGlobalSearch);
  if (debounceTimer != null) {
    window.clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  // #656 — Clear lingering editor match highlights when search panel closes.
  window.dispatchEvent(new CustomEvent('solomd:clear-search-highlight'));
});

function toggleSemanticMode() {
  semanticMode.value = !semanticMode.value;
  if (semanticMode.value) {
    titleOnly.value = false;
  }
}

function toggleRegexMode() {
  if (semanticMode.value) semanticMode.value = false;
  useRegex.value = !useRegex.value;
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isPathWithinFolder(filePath: string, folderPath: string): boolean {
  const f = normalizePathKey(filePath);
  const dir = normalizePathKey(folderPath);
  if (!dir) return true;
  return f === dir || f.startsWith(`${dir}/`);
}

const TITLE_HIT_CAP = 200;
let searchReqSeq = 0;

async function resolveRagHitsWithLines(
  ragHits: Array<{ path: string; char_start: number; char_end: number; score: number; snippet: string }>,
): Promise<SearchHit[]> {
  const contentCache = new Map<string, string>();
  for (const t of tabs.tabs) {
    if (t.filePath) contentCache.set(t.filePath, t.content);
  }
  const out: SearchHit[] = [];
  for (const rh of ragHits) {
    let content = contentCache.get(rh.path);
    if (content === undefined) {
      try {
        // #902 — Call the real `read_file` Tauri command (previously called a
        // nonexistent `fs_read_text`, causing every closed-file semantic hit to
        // fall back to line 1).
        const res = await invoke<{ content: string }>('read_file', { path: rh.path });
        content = res?.content ?? '';
      } catch {
        content = '';
      }
      contentCache.set(rh.path, content);
    }
    const line = content ? charOffsetToLine(content, rh.char_start) : 1;
    const firstNonEmpty =
      rh.snippet
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean) || rh.snippet.trim();
    out.push({
      file: rh.path,
      line,
      snippet: firstNonEmpty,
      score: rh.score,
      charStart: rh.char_start,
      charEnd: rh.char_end,
    });
  }
  return out;
}

async function doSearch() {
  const q = query.value.trim();
  const reqId = ++searchReqSeq;
  if (!q) {
    hits.value = [];
    selectedIdx.value = -1;
    loading.value = false;
    window.dispatchEvent(new CustomEvent('solomd:clear-search-highlight'));
    return;
  }

  if (scope.value !== 'note' && !workspace.currentFolder) {
    hits.value = [];
    loading.value = false;
    return;
  }

  loading.value = true;
  try {
    let nextHits: SearchHit[] = [];

    // 1. Current Note scope (searches active tab buffer directly — works even on unsaved notes!)
    if (scope.value === 'note') {
      const tab = tabs.activeTab;
      if (!tab) {
        nextHits = [];
      } else {
        const displayFile = tab.filePath || tab.fileName || 'Untitled.md';
        if (semanticMode.value) {
          const sem = semanticSearchText(tab.content || '', q, {
            orderBy: 'score',
            maxResults: 50,
          });
          nextHits = sem.map((h) => ({
            file: displayFile,
            line: h.line,
            snippet: h.snippet,
            score: h.score,
          }));
        } else if (titleOnly.value) {
          const headings = (tab.content || '')
            .split(/\r?\n/)
            .map((line, i) => ({ line: i + 1, text: line }))
            .filter((row) => /^#{1,6}\s+/.test(row.text.trim()));
          const matcherHits = searchTextLines(
            displayFile,
            headings.map((h) => h.text).join('\n'),
            q,
            {
              caseSensitive: caseSensitive.value,
              regex: useRegex.value,
              wholeWord: wholeWord.value,
            },
          );
          nextHits = matcherHits.map((mh) => ({
            file: displayFile,
            line: headings[mh.line - 1]?.line ?? 1,
            snippet: mh.snippet,
          }));
        } else {
          nextHits = searchTextLines(
            displayFile,
            tab.content || '',
            q,
            {
              caseSensitive: caseSensitive.value,
              regex: useRegex.value,
              wholeWord: wholeWord.value,
            },
            200,
          );
        }
      }
    }
    // 2. Semantic Search across Vault or Current Folder
    else if (semanticMode.value) {
      const vaultRoot = workspace.currentFolder!;
      await rag.refreshStatus(vaultRoot);
      if (!rag.status?.ready) {
        await rag.setEnabled(vaultRoot, true);
      }
      if (reqId !== searchReqSeq) return;
      const limit = scope.value === 'folder' ? 80 : 40;
      const rawRag = await rag.search(vaultRoot, q, limit);
      if (reqId !== searchReqSeq) return;
      const scopedRag =
        scope.value === 'folder' && selectedTreeFolder.value
          ? rawRag.filter((h) => isPathWithinFolder(h.path, selectedTreeFolder.value))
          : rawRag;
      nextHits = await resolveRagHitsWithLines(scopedRag);
      if (reqId !== searchReqSeq) return;
    }
    // 3. Title-only search across Vault or Current Folder
    else if (titleOnly.value) {
      const targetRoot =
        scope.value === 'folder' ? selectedTreeFolder.value : workspace.currentFolder!;
      const matched: SearchHit[] = [];
      const seenFiles = new Set<string>();
      const needle = caseSensitive.value ? q : q.toLowerCase();
      let titleRe: RegExp | null = null;
      if (useRegex.value) {
        try {
          titleRe = new RegExp(q, caseSensitive.value ? 'u' : 'iu');
        } catch {
          titleRe = null;
        }
      }
      const matchesTitle = (s: string) => {
        if (useRegex.value) return titleRe ? titleRe.test(s) : false;
        return caseSensitive.value ? s.includes(needle) : s.toLowerCase().includes(needle);
      };
      for (const entry of wsIndex.entries) {
        if (matched.length >= TITLE_HIT_CAP) break;
        if (targetRoot && !isPathWithinFolder(entry.path, targetRoot)) continue;
        const displayTitle = entry.title || entry.headings?.[0] || entry.name;
        if (matchesTitle(entry.name) || matchesTitle(entry.stem) || matchesTitle(displayTitle)) {
          seenFiles.add(entry.path);
          matched.push({
            file: entry.path,
            line: 1,
            snippet: displayTitle,
          });
        }
      }
      if (matched.length === 0 && targetRoot) {
        const rawHits = await search.search(q, targetRoot, 200, {
          caseSensitive: caseSensitive.value,
          regex: useRegex.value,
          wholeWord: wholeWord.value,
        });
        if (reqId !== searchReqSeq) return;
        for (const h of rawHits) {
          if (matched.length >= TITLE_HIT_CAP) break;
          const base = baseName(h.file);
          const isHeading = /^#{1,6}\s+/.test(h.snippet.trim());
          if (!seenFiles.has(h.file) && (matchesTitle(base) || isHeading)) {
            seenFiles.add(h.file);
            matched.push(h);
          }
        }
      }
      nextHits = matched;
    }
    // 4. Full-text / Regex / Case-sensitive / Whole-word search across Vault or Current Folder
    else {
      const targetRoot =
        scope.value === 'folder' ? selectedTreeFolder.value : workspace.currentFolder!;
      const tagMatch = !useRegex.value ? q.match(/^(?:#|tag:#?)([^\s#]+)$/i) : null;
      const wantedTag = tagMatch ? tagMatch[1] : null;
      nextHits = await search.search(wantedTag ? `#${wantedTag}` : q, targetRoot, 200, {
        caseSensitive: caseSensitive.value,
        regex: useRegex.value,
        wholeWord: wholeWord.value,
      });
      if (reqId !== searchReqSeq) return;
      // #648 — Also surface YAML frontmatter `tags:` matches for `#tag` / `tag:name`
      if (wantedTag) {
        const needle = wantedTag.toLowerCase();
        const tagTokenRe = new RegExp(
          `(^|[\\s([{\"'،、，。；：！？])#${escapeRe(wantedTag)}(?:\\/[\\p{L}\\p{N}_-]+)*(?=$|[\\s)\\]}\"'.,;:!?،、，。；：！？])`,
          'iu',
        );
        const seenTagFiles = new Set(
          nextHits.filter((h) => tagTokenRe.test(h.snippet)).map((h) => h.file),
        );
        const fmHits: SearchHit[] = [];
        for (const entry of wsIndex.entries) {
          if (targetRoot && !isPathWithinFolder(entry.path, targetRoot)) continue;
          if (seenTagFiles.has(entry.path) || !entry.tags?.length) continue;
          const matchedTags = entry.tags.filter((tg) => {
            const tl = tg.toLowerCase();
            return tl === needle || tl.startsWith(`${needle}/`);
          });
          if (matchedTags.length > 0) {
            seenTagFiles.add(entry.path);
            fmHits.push({
              file: entry.path,
              line: 1,
              snippet: `tags: ${matchedTags.map((tg) => `#${tg}`).join(' ')}`,
            });
          }
        }
        if (fmHits.length > 0) {
          nextHits = [...fmHits, ...nextHits];
        }
      }
    }

    collapsedFiles.value = new Set();
    hits.value = nextHits;
    selectedIdx.value = nextHits.length > 0 ? 0 : -1;
  } finally {
    if (reqId === searchReqSeq) {
      loading.value = false;
    }
  }
}

const grouped = computed(() => {
  const map = new Map<string, Array<{ hit: SearchHit; idx: number }>>();
  const list = hits.value;
  for (let idx = 0; idx < list.length; idx++) {
    const h = list[idx];
    let group = map.get(h.file);
    if (!group) {
      group = [];
      map.set(h.file, group);
    }
    group.push({ hit: h, idx });
  }
  return Array.from(map.entries());
});

const allCollapsed = computed(
  () => grouped.value.length > 0 && grouped.value.every(([f]) => collapsedFiles.value.has(f)),
);

function toggleFileCollapse(file: string) {
  const next = new Set(collapsedFiles.value);
  if (next.has(file)) next.delete(file);
  else next.add(file);
  collapsedFiles.value = next;
}

function toggleCollapseAll() {
  if (allCollapsed.value) {
    collapsedFiles.value = new Set();
  } else {
    collapsedFiles.value = new Set(grouped.value.map(([f]) => f));
  }
}

/** #868 — Display filename ONLY (no long folder prefix) in result headers. */
function baseName(p: string): string {
  const clean = p.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function shortPath(p: string): string {
  const folder = workspace.currentFolder;
  if (folder && p.toLowerCase().startsWith(folder.toLowerCase())) {
    const rel = p.slice(folder.length).replace(/^[\\/]/, '');
    return rel || baseName(p);
  }
  return p.split(/[\\/]/).slice(-2).join('/');
}

/** #868 — Full path tooltip shown on mouse hover over a file row. */
function fileTooltip(p: string): string {
  const rel = shortPath(p);
  return rel && rel !== p ? `${rel}\n${p}` : p;
}

async function selectAndOpenHit(hit: SearchHit, idx: number) {
  selectedIdx.value = idx;
  await openHit(hit);
}

async function openHit(hit: SearchHit) {
  try {
    const rawQ = query.value.trim();
    const tagBare = !useRegex.value ? rawQ.match(/^(?:#|tag:#?)([^\s#]+)$/i)?.[1] : undefined;
    // #879 — regex hits highlight in the target document via the regex flag.
    const regexHighlight = useRegex.value && !semanticMode.value && !titleOnly.value;
    let highlightQuery = '';
    if (regexHighlight) {
      highlightQuery = rawQ;
    } else if (semanticMode.value) {
      highlightQuery = hit.snippet.slice(0, 48).trim();
    } else if (titleOnly.value) {
      highlightQuery = '';
    } else if (hit.line === 1 && hit.snippet.startsWith('tags: ') && tagBare) {
      highlightQuery = tagBare;
    } else {
      highlightQuery = rawQ;
    }
    const highlightCaseSensitive =
      caseSensitive.value && !semanticMode.value && !titleOnly.value;
    const isActiveBufferOnly =
      scope.value === 'note' && !tabs.activeTab?.filePath;
    if (!isActiveBufferOnly) {
      // #880 — clicking a hit for a file that is already open just focuses
      // that tab: no re-read from disk, no duplicate open, no repeated toast.
      const existing = tabs.tabs.find((tab) => tab.filePath && samePath(tab.filePath, hit.file));
      if (existing) {
        tabs.activate(existing.id);
      } else {
        await files.openPath(hit.file);
      }
    }
    await nextTick();
    window.dispatchEvent(
      new CustomEvent('solomd:outline-goto', {
        detail: {
          line: hit.line,
          paneId: tiles.focusedPaneId,
          query: highlightQuery,
          regex: regexHighlight,
          caseSensitive: highlightCaseSensitive,
        },
      }),
    );
  } catch (e) {
    console.error('GlobalSearch: openPath failed', e);
  }
}

function highlight(snippet: string): string {
  const q = query.value.trim();
  if (!q) return escapeHtml(snippet);
  let re: RegExp;
  try {
    if (useRegex.value && !semanticMode.value) {
      re = new RegExp(q, caseSensitive.value ? 'gu' : 'giu');
    } else {
      const tagQ = q.match(/^tag:#?([^\s#]+)$/i)?.[1];
      const pattern = tagQ ? `#?${escapeRe(tagQ)}` : escapeRe(q);
      re = new RegExp(pattern, caseSensitive.value && !semanticMode.value ? 'gu' : 'giu');
    }
  } catch {
    return escapeHtml(snippet);
  }
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(snippet)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    out += escapeHtml(snippet.slice(last, m.index));
    out += `<mark>${escapeHtml(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  out += escapeHtml(snippet.slice(last));
  return out;
}

function escapeHtml(s: string) {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c),
  );
}
function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

watch(selectedIdx, async (idx) => {
  if (idx < 0) return;
  const hit = hits.value[idx];
  if (hit && collapsedFiles.value.has(hit.file)) {
    const next = new Set(collapsedFiles.value);
    next.delete(hit.file);
    collapsedFiles.value = next;
  }
  await nextTick();
  const activeEl = resultsRef.value?.querySelector<HTMLElement>('.sp__hit--active');
  activeEl?.scrollIntoView({ block: 'nearest' });
});

function onKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    // #869 — Never close the docked right-sidebar Search Panel on Escape!
    // Only collapse back to sidebar if expanded into floating modal view.
    e.stopPropagation();
    if (expandedModal.value) {
      e.preventDefault();
      expandedModal.value = false;
    } else {
      inputRef.value?.blur();
    }
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (hits.value.length > 0) {
      selectedIdx.value = Math.min(selectedIdx.value + 1, hits.value.length - 1);
    }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (hits.value.length > 0) {
      selectedIdx.value = Math.max(selectedIdx.value - 1, 0);
    }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const hit = hits.value[selectedIdx.value];
    if (hit) void openHit(hit);
  }
}
</script>

<template>
  <div class="sp" :class="{ 'sp--expanded': expandedModal }">
    <header class="sp__head">
      <span class="sp__title">{{ t('search.heading') }}</span>
      <div class="sp__head-actions">
        <button
          class="rs-pane-close"
          type="button"
          :title="isZh ? (expandedModal ? '收起为侧栏' : '展开为居中大窗') : (expandedModal ? 'Dock to sidebar' : 'Expand to modal view')"
          @click="expandedModal = !expandedModal"
        >{{ expandedModal ? '⤡' : '⤢' }}</button>
        <button
          class="rs-pane-close"
          type="button"
          :title="t('rightSidebar.hidePane')"
          @click="emit('close')"
        >×</button>
      </div>
    </header>

    <div class="sp__input-wrap">
      <Icons class="sp__input-icon" name="search" :size="14" aria-hidden="true" />
      <input
        ref="inputRef"
        v-model="query"
        class="sp__input"
        :placeholder="t('search.placeholder')"
        spellcheck="false"
        @keydown="onKey"
      />
      <button
        type="button"
        class="sp__mode-btn"
        :class="{ 'sp__mode-btn--active': titleOnly }"
        :title="ui.titleOnlyTip"
        :aria-pressed="titleOnly"
        :disabled="semanticMode"
        @click="titleOnly = !titleOnly"
      >{{ ui.titleOnly }}</button>
      <span v-if="loading" class="sp__loading">…</span>
    </div>

    <!-- #868 — Unified search mode & scope options panel -->
    <div class="sp__controls">
      <div class="sp__toggles">
        <label class="sp__opt" :class="{ 'sp__opt--active': semanticMode }" :title="ui.semanticTip">
          <input
            type="checkbox"
            :checked="semanticMode"
            @change="toggleSemanticMode"
          />
          <span>{{ ui.semantic }}</span>
        </label>
        <label
          class="sp__opt"
          :class="{ 'sp__opt--active': !semanticMode && useRegex, 'sp__opt--disabled': semanticMode }"
          :title="ui.regexTip"
        >
          <input
            type="checkbox"
            :checked="!semanticMode && useRegex"
            :disabled="semanticMode"
            @change="toggleRegexMode"
          />
          <span>{{ ui.regex }}</span>
        </label>
        <label
          class="sp__opt"
          :class="{ 'sp__opt--active': !semanticMode && caseSensitive, 'sp__opt--disabled': semanticMode }"
          :title="ui.caseSensitiveTip"
        >
          <input
            type="checkbox"
            v-model="caseSensitive"
            :disabled="semanticMode"
          />
          <span>{{ ui.caseSensitive }}</span>
        </label>
        <label
          class="sp__opt"
          :class="{ 'sp__opt--active': !semanticMode && wholeWord, 'sp__opt--disabled': semanticMode || titleOnly }"
          :title="ui.wholeWordTip"
        >
          <input
            type="checkbox"
            v-model="wholeWord"
            :disabled="semanticMode || titleOnly"
          />
          <span>{{ ui.wholeWord }}</span>
        </label>
      </div>

      <div class="sp__scope-row">
        <label class="sp__scope-label" for="sp-scope-select">{{ ui.scopeLabel }}</label>
        <select
          id="sp-scope-select"
          v-model="scope"
          class="sp__scope-select"
          :title="scope === 'folder' && selectedTreeFolder ? selectedTreeFolder : ''"
        >
          <option value="note">{{ ui.scopeNote }}</option>
          <option value="folder">
            {{ selectedTreeFolderLabel ? `${ui.scopeFolder} (${selectedTreeFolderLabel})` : ui.scopeFolder }}
          </option>
          <option value="vault">{{ ui.scopeVault }}</option>
        </select>
      </div>
    </div>

    <div v-if="scope !== 'note' && !workspace.currentFolder" class="sp__empty">
      {{ t('search.openFolder') }}
    </div>
    <div v-else-if="scope === 'note' && !tabs.activeTab" class="sp__empty">
      {{ ui.noActiveNote }}
    </div>
    <div v-else-if="!query.trim()" class="sp__empty">
      {{ t('search.typeToSearch') }}
    </div>
    <div v-else-if="!hits.length && !loading" class="sp__empty">
      {{ t('search.noMatches') }}
    </div>
    <template v-else>
      <div class="sp__stats">
        <span class="sp__stats-text">{{ ui.statsSummary(grouped.length, hits.length) }}</span>
        <button
          v-if="grouped.length > 1"
          type="button"
          class="sp__collapse-all"
          @click="toggleCollapseAll"
        >{{ allCollapsed ? ui.expandAll : ui.collapseAll }}</button>
      </div>
      <div ref="resultsRef" class="sp__results">
        <div
          v-for="[file, fileHits] in grouped"
          :key="file"
          class="sp__group"
          :class="{ 'sp__group--collapsed': collapsedFiles.has(file) }"
        >
          <button
            type="button"
            class="sp__file"
            :class="{ 'sp__file--active': file === activeFilePath }"
            :title="fileTooltip(file)"
            :aria-expanded="!collapsedFiles.has(file)"
            @click="toggleFileCollapse(file)"
          >
            <span class="sp__chevron" aria-hidden="true">{{ collapsedFiles.has(file) ? '▸' : '▾' }}</span>
            <Icons class="sp__file-icon" name="file" :size="13" aria-hidden="true" />
            <span class="sp__file-name">{{ baseName(file) }}</span>
            <span class="sp__file-count">{{ ui.fileItems(fileHits.length) }}</span>
          </button>
          <div v-show="!collapsedFiles.has(file)" class="sp__group-hits">
            <div
              v-for="item in fileHits"
              :key="item.idx"
              class="sp__hit"
              :class="{ 'sp__hit--active': item.idx === selectedIdx }"
              :title="`L${item.hit.line}: ${item.hit.snippet}`"
              @click="selectAndOpenHit(item.hit, item.idx)"
            >
              <span class="sp__lineno">L{{ item.hit.line }}</span>
              <span
                v-if="semanticMode && typeof item.hit.score === 'number'"
                class="sp__score"
                :title="`similarity ${item.hit.score.toFixed(3)}`"
              >{{ Math.round(Math.max(0, Math.min(1, item.hit.score)) * 100) }}%</span>
              <span class="sp__snippet" v-html="highlight(item.hit.snippet)"></span>
            </div>
          </div>
        </div>
      </div>
    </template>
    <div class="sp__footer">
      <span>{{ t('search.hitCount', { n: hits.length }) }}</span>
      <span v-if="!isNarrow" class="key-hint">{{ t('search.keyHint') }}</span>
    </div>
  </div>
</template>

<style scoped>
.sp {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg);
  overflow: hidden;
}
.sp--expanded {
  position: fixed;
  top: 8vh;
  left: 50%;
  transform: translateX(-50%);
  width: min(760px, 92vw);
  height: min(640px, 82vh);
  z-index: var(--z-modal, 200);
  border: 1px solid var(--border);
  border-radius: var(--r-lg, 12px);
  box-shadow: var(--sh-pop, 0 20px 50px rgba(0, 0, 0, 0.35));
}
.sp__head-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.sp__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-soft);
}
.sp__title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.sp__input-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  margin: 8px 10px 6px;
  padding: 0 10px;
  border-radius: var(--r-md);
  background: var(--fill-1);
  color: var(--text-3);
}
.sp__input-wrap:focus-within {
  background: var(--bg);
  box-shadow: var(--ring);
}
.sp__input-icon {
  flex: none;
}
.sp__input {
  flex: 1;
  min-width: 0;
  background: transparent;
  border: none;
  outline: none;
  padding: 0;
  font: 13px var(--font-ui);
  color: var(--text);
}
.sp__input::placeholder {
  color: var(--text-3);
}
.sp__mode-btn {
  flex: none;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-muted);
  font: 11px var(--font-ui);
  cursor: pointer;
  transition: all 0.15s;
}
.sp__mode-btn:hover:not(:disabled) {
  color: var(--text);
  border-color: var(--text-3);
}
.sp__mode-btn:disabled {
  opacity: 0.4;
  cursor: default;
}
.sp__mode-btn--active {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: var(--accent);
  font-weight: 600;
}
.sp__controls {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 10px 8px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.sp__toggles {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
}
.sp__opt {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font: 12px var(--font-ui);
  color: var(--text-2, var(--text-muted));
  cursor: pointer;
  user-select: none;
  padding: 2px 4px;
  border-radius: 4px;
}
.sp__opt input[type='checkbox'] {
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}
.sp__opt--active {
  color: var(--accent-text, var(--accent));
  font-weight: 500;
}
.sp__opt--disabled {
  opacity: 0.42;
  cursor: default;
}
.sp__opt--disabled input[type='checkbox'] {
  cursor: default;
}
.sp__scope-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.sp__scope-label {
  flex: none;
  font: 12px var(--font-ui);
  color: var(--text-muted);
}
.sp__scope-select {
  flex: 1;
  min-width: 0;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--r-sm, 6px);
  border: 1px solid var(--border);
  background: var(--fill-1);
  color: var(--text);
  font: 12px var(--font-ui);
  outline: none;
}
.sp__scope-select:focus {
  border-color: var(--accent);
}
.sp__loading {
  color: var(--accent);
  font-size: 14px;
}
.sp__empty {
  padding: 24px 16px;
  color: var(--text-faint);
  text-align: center;
  font-size: 12px;
  line-height: 1.6;
}
.sp__stats {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 12px;
  font: 11px var(--font-ui);
  color: var(--text-muted);
  background: var(--bg-soft);
  border-bottom: 1px solid var(--border);
}
.sp__collapse-all {
  border: none;
  background: transparent;
  color: var(--accent);
  font: 11px var(--font-ui);
  cursor: pointer;
  padding: 1px 4px;
  border-radius: 3px;
}
.sp__collapse-all:hover {
  background: var(--fill-1);
}
.sp__results {
  flex: 1;
  overflow-y: auto;
  padding: 4px 0 8px;
}
.sp__group {
  margin-bottom: 2px;
}
.sp__file {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  padding: 6px 10px 6px 8px;
  border: none;
  background: transparent;
  font: 600 12.5px var(--font-ui);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: background 0.12s;
}
.sp__file:hover {
  background: var(--fill-1);
}
.sp__chevron {
  flex: none;
  width: 12px;
  font-size: 11px;
  color: var(--text-muted);
  text-align: center;
}
.sp__file-icon {
  flex: none;
  color: var(--accent);
}
.sp__file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sp__file--active .sp__file-name::after {
  content: ' ●';
  color: var(--accent);
  font-size: 9px;
  vertical-align: middle;
}
.sp__file-count {
  flex: none;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--fill-1);
  color: var(--text-muted);
  font: 500 11px var(--font-ui);
  font-variant-numeric: tabular-nums;
}
.sp__group-hits {
  margin: 1px 0 6px 18px;
  padding-left: 6px;
  border-left: 2px solid var(--border);
}
.sp__hit {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px 5px 8px;
  margin: 1px 6px 1px 0;
  border-radius: 5px;
  font: 12px var(--font-ui);
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background 0.1s;
}
.sp__hit:hover {
  background: var(--fill-1);
}
.sp__hit--active,
.sp__hit--active:hover {
  background: var(--accent-soft, rgba(255, 159, 64, 0.2));
  box-shadow: inset 3px 0 0 var(--accent);
  font-weight: 500;
}
.sp__lineno {
  color: var(--text-faint);
  flex-shrink: 0;
  font: 10.5px var(--font-mono);
  min-width: 28px;
}
.sp__hit--active .sp__lineno {
  color: var(--accent-text, var(--accent));
  font-weight: 600;
}
.sp__score {
  flex: none;
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--fill-2, var(--fill-1));
  color: var(--text-muted);
  font: 10px var(--font-mono);
}
.sp__snippet {
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
}
.sp__snippet :deep(mark) {
  background: var(--accent, #ff9f40);
  color: #fff;
  padding: 0 2px;
  border-radius: 2px;
}
.sp__footer {
  display: flex;
  justify-content: space-between;
  padding: 6px 12px;
  font-size: 10px;
  color: var(--text-faint);
  border-top: 1px solid var(--border);
}
</style>
