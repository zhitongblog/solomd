<script setup lang="ts">
/**
 * #945 / #946 / #953 — Unified Mindmap Toolbar shared across all 3 mindmap
 * surfaces (NoteMindmapView, GlobalTasksMindmapModal, MindmapEditorOverlay).
 *
 * Guarantees identical button naming (#946: 节点 instead of 主题, checkbox Grid),
 * identical level-picker fold dropdown (#953: levels 1–5 + Expand All),
 * layout/theme selectors, zoom controls, and image/SVG/PNG export buttons.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Icon from './Icons.vue';
import {
  MARKMAP_THEMES,
  type MarkmapLayoutMode,
  type MarkmapThemeId,
} from '../lib/markmap-render';
import {
  MINDMAP_FOLD_LEVELS,
  formatFoldLevelLabel,
  type MindmapFoldLevel,
} from '../lib/mindmap-toolbar';

const props = withDefaults(
  defineProps<{
    isZh: boolean;
    title?: string;
    dragRegion?: boolean;
    editable?: boolean;
    canMove?: boolean;
    showRelevel?: boolean;
    canDelete?: boolean;
    selectedCount?: number;
    canUndo?: boolean;
    canRedo?: boolean;
    foldLevel: MindmapFoldLevel;
    layoutMode: MarkmapLayoutMode;
    themeId: MarkmapThemeId;
    zoom: number;
    zoomResetTitle?: string;
    showGrid: boolean;
    showEmojiPanel?: boolean;
  }>(),
  {
    title: '',
    dragRegion: false,
    editable: false,
    canMove: false,
    showRelevel: false,
    canDelete: false,
    selectedCount: 1,
    canUndo: false,
    canRedo: false,
    zoomResetTitle: '',
    showEmojiPanel: false,
  },
);

const emit = defineEmits<{
  (e: 'add-child'): void;
  (e: 'add-sibling'): void;
  (e: 'edit-node'): void;
  (e: 'move-up'): void;
  (e: 'move-down'): void;
  (e: 'promote'): void;
  (e: 'demote'): void;
  (e: 'delete'): void;
  (e: 'undo'): void;
  (e: 'redo'): void;
  (e: 'fold-level', level: MindmapFoldLevel): void;
  (e: 'update:layoutMode', mode: MarkmapLayoutMode): void;
  (e: 'update:themeId', theme: MarkmapThemeId): void;
  (e: 'zoom-out'): void;
  (e: 'zoom-reset'): void;
  (e: 'zoom-in'): void;
  (e: 'fit'): void;
  (e: 'update:showGrid', show: boolean): void;
  (e: 'update:showEmojiPanel', show: boolean): void;
  (e: 'copy-image'): void;
  (e: 'export-svg'): void;
  (e: 'export-png'): void;
  (e: 'header-dblclick', event: MouseEvent): void;
}>();

const foldOpen = ref(false);
const foldWrapRef = ref<HTMLElement | null>(null);
const exportOpen = ref(false);
const exportWrapRef = ref<HTMLElement | null>(null);
const exportAlignLeft = ref(false);

const foldButtonLabel = computed(() => formatFoldLevelLabel(props.foldLevel, props.isZh));

function toggleFoldMenu() {
  exportOpen.value = false;
  foldOpen.value = !foldOpen.value;
}

function chooseFoldLevel(level: MindmapFoldLevel) {
  foldOpen.value = false;
  emit('fold-level', level);
}

function toggleExportMenu() {
  foldOpen.value = false;
  const next = !exportOpen.value;
  if (next && exportWrapRef.value) {
    const rect = exportWrapRef.value.getBoundingClientRect();
    const boundary = exportWrapRef.value.closest('.mm-tb')?.getBoundingClientRect();
    const originLeft = boundary?.left ?? 0;
    // If right-aligning a 128px menu would clip past the toolbar's left edge on a wrapped row, align left instead.
    exportAlignLeft.value = rect.right - 136 < originLeft;
  }
  exportOpen.value = next;
}

function chooseExportAction(action: 'copy-image' | 'export-svg' | 'export-png') {
  exportOpen.value = false;
  if (action === 'copy-image') emit('copy-image');
  else if (action === 'export-svg') emit('export-svg');
  else emit('export-png');
}

function onDocPointerDown(ev: PointerEvent) {
  const target = ev.target as Node | null;
  if (foldOpen.value && !(foldWrapRef.value && target && foldWrapRef.value.contains(target))) {
    foldOpen.value = false;
  }
  if (exportOpen.value && !(exportWrapRef.value && target && exportWrapRef.value.contains(target))) {
    exportOpen.value = false;
  }
}

function onDocKeydown(ev: KeyboardEvent) {
  if (!foldOpen.value && !exportOpen.value) return;
  if (ev.isComposing || ev.keyCode === 229) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    foldOpen.value = false;
    exportOpen.value = false;
  }
}

onMounted(() => {
  window.addEventListener('pointerdown', onDocPointerDown, true);
  window.addEventListener('keydown', onDocKeydown, true);
});
onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onDocPointerDown, true);
  window.removeEventListener('keydown', onDocKeydown, true);
});

const labels = computed(() =>
  props.isZh
    ? {
        addChild: '添加子节点',
        addChildTip: '添加子节点 (Tab)',
        addSibling: '添加同级节点',
        addSiblingTip: '添加同级节点 (Enter)',
        editNode: '编辑节点',
        editNodeTip: '编辑节点 (F2)',
        moveUp: '上移 (Alt+↑)',
        moveDown: '下移 (Alt+↓)',
        promote: '升级 (Shift+Tab)',
        demote: '降级',
        delNode: '删除节点',
        delNodeTip: '删除节点 (Delete)',
        undo: '撤销 (Ctrl+Z)',
        redo: '重做 (Ctrl+Y)',
        foldTip: '按层级折叠或展开思维导图',
        expandAll: '全部展开',
        layoutTip: '切换导图布局',
        layoutRight: '向右',
        layoutBalanced: '左右均衡',
        layoutOrg: '组织架构',
        themeTip: '切换导图主题色',
        zoomOut: '缩小',
        zoomIn: '放大',
        zoomReset: props.zoomResetTitle || '重置为 100%',
        fit: '适应窗口',
        grid: '网格',
        gridTip: '显示/隐藏画布网格',
        emojiPanel: '图标面板',
        emojiPanelTip: '显示/隐藏图标面板',
        exportMenuTip: '复制或导出导图',
        copyImage: '复制图片',
        copyImageTip: '复制导图图片到剪贴板',
        exportSvg: '导出 SVG',
        exportPng: '导出 PNG',
      }
    : {
        addChild: 'Add Child',
        addChildTip: 'Add Child Node (Tab)',
        addSibling: 'Add Sibling',
        addSiblingTip: 'Add Sibling Node (Enter)',
        editNode: 'Edit Node',
        editNodeTip: 'Edit Node (F2)',
        moveUp: 'Move Up (Alt+↑)',
        moveDown: 'Move Down (Alt+↓)',
        promote: 'Promote (Shift+Tab)',
        demote: 'Demote',
        delNode: 'Delete Node',
        delNodeTip: 'Delete Node (Delete)',
        undo: 'Undo (Ctrl+Z)',
        redo: 'Redo (Ctrl+Y)',
        foldTip: 'Fold or expand mindmap by level',
        expandAll: 'Expand All',
        layoutTip: 'Switch mindmap layout',
        layoutRight: 'Right',
        layoutBalanced: 'Balanced',
        layoutOrg: 'Org Chart',
        themeTip: 'Switch mindmap theme',
        zoomOut: 'Zoom Out',
        zoomIn: 'Zoom In',
        zoomReset: props.zoomResetTitle || 'Reset zoom to 100%',
        fit: 'Fit to View',
        grid: 'Grid',
        gridTip: 'Toggle canvas grid',
        emojiPanel: 'Icon Panel',
        emojiPanelTip: 'Show/Hide Icon Panel',
        exportMenuTip: 'Copy or export mindmap',
        copyImage: 'Copy Image',
        copyImageTip: 'Copy mindmap image to clipboard',
        exportSvg: 'Export SVG',
        exportPng: 'Export PNG',
      },
);
</script>

<template>
  <header
    class="mm-tb"
    :data-tauri-drag-region="dragRegion ? '' : undefined"
    @dblclick="emit('header-dblclick', $event)"
  >
    <div v-if="title" class="mm-tb__title-wrap">
      <strong class="mm-tb__title">{{ title }}</strong>
    </div>

    <div class="mm-tb__controls">
      <!-- Editable node operations (NoteMindmapView & MindmapEditorOverlay) -->
      <template v-if="editable">
        <button
          type="button"
          class="mm-tb__btn"
          data-mm-action="add-child"
          :title="labels.addChildTip"
          @click="emit('add-child')"
        >
          ＋ {{ labels.addChild }}
        </button>
        <button
          type="button"
          class="mm-tb__btn"
          data-mm-action="add-sibling"
          :title="labels.addSiblingTip"
          @click="emit('add-sibling')"
        >
          ＋ {{ labels.addSibling }}
        </button>
        <button
          type="button"
          class="mm-tb__btn"
          data-mm-action="rename"
          :title="labels.editNodeTip"
          @click="emit('edit-node')"
        >
          {{ labels.editNode }}
        </button>
        <span class="mm-tb__sep" />
        <button
          type="button"
          class="mm-tb__btn"
          :disabled="!canMove"
          :title="labels.moveUp"
          @click="emit('move-up')"
        >
          ↑
        </button>
        <button
          type="button"
          class="mm-tb__btn"
          :disabled="!canMove"
          :title="labels.moveDown"
          @click="emit('move-down')"
        >
          ↓
        </button>
        <template v-if="showRelevel">
          <button
            type="button"
            class="mm-tb__btn"
            :disabled="!canMove"
            :title="labels.promote"
            @click="emit('promote')"
          >
            ←
          </button>
          <button
            type="button"
            class="mm-tb__btn"
            :disabled="!canMove"
            :title="labels.demote"
            @click="emit('demote')"
          >
            →
          </button>
        </template>
        <button
          type="button"
          class="mm-tb__btn mm-tb__btn--danger"
          data-mm-action="delete"
          :disabled="!canDelete"
          :title="labels.delNodeTip"
          @click="emit('delete')"
        >
          {{ labels.delNode }}{{ selectedCount > 1 ? ` (${selectedCount})` : '' }}
        </button>
        <span class="mm-tb__sep" />
        <button
          type="button"
          class="mm-tb__btn"
          :disabled="!canUndo"
          :title="labels.undo"
          @click="emit('undo')"
        >
          ↶
        </button>
        <button
          type="button"
          class="mm-tb__btn"
          :disabled="!canRedo"
          :title="labels.redo"
          @click="emit('redo')"
        >
          ↷
        </button>
        <span class="mm-tb__sep" />
      </template>

      <!-- #953 Fold level dropdown menu (shared by all 3 mindmap surfaces) -->
      <div ref="foldWrapRef" class="mm-tb__fold-wrap">
        <button
          type="button"
          class="mm-tb__btn mm-tb__fold-trigger"
          data-mm-action="fold-menu"
          :aria-expanded="foldOpen"
          aria-haspopup="menu"
          :title="labels.foldTip"
          @click="toggleFoldMenu"
        >
          <span>{{ foldButtonLabel }}</span>
          <span class="mm-tb__caret">▾</span>
        </button>
        <div v-if="foldOpen" class="mm-tb__fold-menu" role="menu">
          <button
            v-for="lvl in MINDMAP_FOLD_LEVELS"
            :key="lvl"
            type="button"
            class="mm-tb__fold-item"
            :class="{ 'is-active': foldLevel === lvl }"
            role="menuitem"
            @click="chooseFoldLevel(lvl)"
          >
            <span>{{ isZh ? `折叠到 ${lvl} 级` : `Fold to Level ${lvl}` }}</span>
            <span v-if="foldLevel === lvl" class="mm-tb__check-mark">✓</span>
          </button>
          <div class="mm-tb__fold-sep" />
          <button
            type="button"
            class="mm-tb__fold-item"
            :class="{ 'is-active': foldLevel === null }"
            role="menuitem"
            @click="chooseFoldLevel(null)"
          >
            <span>{{ labels.expandAll }}</span>
            <span v-if="foldLevel === null" class="mm-tb__check-mark">✓</span>
          </button>
        </div>
      </div>

      <span class="mm-tb__sep" />

      <!-- Layout & Theme selectors -->
      <select
        :value="layoutMode"
        class="mm-tb__select"
        :title="labels.layoutTip"
        @change="emit('update:layoutMode', ($event.target as HTMLSelectElement).value as MarkmapLayoutMode)"
      >
        <option value="right">{{ labels.layoutRight }}</option>
        <option value="balanced">{{ labels.layoutBalanced }}</option>
        <option value="org">{{ labels.layoutOrg }}</option>
      </select>
      <select
        :value="themeId"
        class="mm-tb__select"
        :title="labels.themeTip"
        @change="emit('update:themeId', ($event.target as HTMLSelectElement).value as MarkmapThemeId)"
      >
        <option v-for="th in MARKMAP_THEMES" :key="th.id" :value="th.id">
          {{ isZh ? th.labelZh : th.labelEn }}
        </option>
      </select>

      <span class="mm-tb__sep" />

      <!-- Zoom controls -->
      <button type="button" class="mm-tb__btn" :title="labels.zoomOut" @click="emit('zoom-out')">−</button>
      <button
        type="button"
        class="mm-tb__btn mm-tb__zoom"
        :title="labels.zoomReset"
        @click="emit('zoom-reset')"
      >
        {{ Math.round(zoom * 100) }}%
      </button>
      <button type="button" class="mm-tb__btn" :title="labels.zoomIn" @click="emit('zoom-in')">+</button>
      <button type="button" class="mm-tb__btn" @click="emit('fit')">{{ labels.fit }}</button>

      <!-- #946 Grid toggle as intuitive checkbox -->
      <label class="mm-tb__check" :title="labels.gridTip">
        <input
          type="checkbox"
          :checked="showGrid"
          @change="emit('update:showGrid', ($event.target as HTMLInputElement).checked)"
        />
        <span>{{ labels.grid }}</span>
      </label>

      <!-- #985 Compact emoji icon panel toggle (remove-icon lives inside MindmapEmojiPanel) -->
      <button
        v-if="editable"
        type="button"
        class="mm-tb__btn mm-tb__icon-btn"
        :class="{ 'is-active': showEmojiPanel }"
        data-mm-action="emoji-panel"
        :aria-pressed="showEmojiPanel"
        :aria-label="labels.emojiPanelTip"
        :title="labels.emojiPanelTip"
        @click="emit('update:showEmojiPanel', !showEmojiPanel)"
      >
        <span aria-hidden="true">😄</span>
      </button>

      <span class="mm-tb__sep" />

      <!-- #985 Export dropdown menu (copy image / export SVG / export PNG) -->
      <div ref="exportWrapRef" class="mm-tb__fold-wrap">
        <button
          type="button"
          class="mm-tb__btn mm-tb__icon-btn mm-tb__export-trigger"
          data-mm-action="export-menu"
          :aria-expanded="exportOpen"
          aria-haspopup="menu"
          :aria-label="labels.exportMenuTip"
          :title="labels.exportMenuTip"
          @click="toggleExportMenu"
        >
          <Icon name="share" :size="15" aria-hidden="true" />
          <span class="mm-tb__caret">▾</span>
        </button>
        <div
          v-if="exportOpen"
          class="mm-tb__fold-menu mm-tb__export-menu"
          :class="{ 'is-align-left': exportAlignLeft }"
          role="menu"
        >
          <button
            type="button"
            class="mm-tb__fold-item"
            role="menuitem"
            data-mm-action="copy-image"
            :title="labels.copyImageTip"
            @click="chooseExportAction('copy-image')"
          >
            <span>{{ labels.copyImage }}</span>
          </button>
          <button
            type="button"
            class="mm-tb__fold-item"
            role="menuitem"
            data-mm-action="export-svg"
            @click="chooseExportAction('export-svg')"
          >
            <span>{{ labels.exportSvg }}</span>
          </button>
          <button
            type="button"
            class="mm-tb__fold-item"
            role="menuitem"
            data-mm-action="export-png"
            @click="chooseExportAction('export-png')"
          >
            <span>{{ labels.exportPng }}</span>
          </button>
        </div>
      </div>

      <slot name="extra-actions" />
    </div>

    <div v-if="$slots['window-actions']" class="mm-tb__window-actions">
      <slot name="window-actions" />
    </div>
  </header>
</template>

<style scoped>
.mm-tb {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
  flex-wrap: wrap;
}
.mm-tb__title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.mm-tb__title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
}
.mm-tb__controls {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  flex: 1 1 auto;
}
.mm-tb__window-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
  margin-left: auto;
}
.mm-tb__sep {
  width: 1px;
  height: 16px;
  background: var(--border);
  margin: 0 2px;
}
.mm-tb__btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
}
.mm-tb__btn:hover:not(:disabled) {
  border-color: var(--accent, #2563eb);
  color: var(--accent, #2563eb);
}
.mm-tb__btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.mm-tb__btn--danger:hover:not(:disabled) {
  border-color: #ef4444;
  color: #ef4444;
}
.mm-tb__icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  padding: 4px 7px;
  line-height: 1.2;
}
.mm-tb__icon-btn.is-active {
  border-color: var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 14%, var(--bg));
  color: var(--accent, #2563eb);
}
.mm-tb__export-menu {
  left: auto;
  right: 0;
}
.mm-tb__export-menu.is-align-left {
  left: 0;
  right: auto;
}
.mm-tb__zoom {
  min-width: 48px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.mm-tb__select {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
}
.mm-tb__check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  line-height: 1.3;
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}
.mm-tb__check input {
  margin: 0;
  accent-color: var(--accent, #2563eb);
  cursor: pointer;
}
.mm-tb__fold-wrap {
  position: relative;
  display: inline-flex;
}
.mm-tb__fold-trigger {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.mm-tb__caret {
  font-size: 10px;
  opacity: 0.75;
}
.mm-tb__fold-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  min-width: 128px;
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
  z-index: 40;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.mm-tb__fold-item {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text);
  border-radius: 5px;
  padding: 5px 8px;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  white-space: nowrap;
}
.mm-tb__fold-item:hover {
  background: var(--fill-1, rgba(127, 127, 127, 0.12));
}
.mm-tb__fold-item.is-active {
  color: var(--accent, #2563eb);
  font-weight: 600;
}
.mm-tb__check-mark {
  font-size: 11px;
}
.mm-tb__fold-sep {
  height: 1px;
  background: var(--border);
  margin: 3px 4px;
}
</style>
