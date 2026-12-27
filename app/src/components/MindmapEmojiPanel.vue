<script setup lang="ts">
/**
 * #947 / #964 / #965 — Compact categorized Emoji icon picker panel for Mindmap
 * nodes with zero horizontal overflow (#964) and a custom "Manage Icons" dialog
 * (#965) supporting add/delete/reorder icons and add/delete custom categories.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  MINDMAP_EMOJI_UPDATED_EVENT,
  addEmojiCategory,
  addIconsToCategory,
  clampIconSelection,
  loadMindmapEmojiCategories,
  moveIconWithSelection,
  removeEmojiCategory,
  removeIconFromCategory,
  resetMindmapEmojiCategories,
  saveMindmapEmojiCategories,
  type MindmapEmojiCategory,
} from '../lib/mindmap-emoji';

const props = defineProps<{
  open: boolean;
  isZh: boolean;
  canRemoveIcon: boolean;
  selectedLabel?: string;
}>();

const emit = defineEmits<{
  (e: 'pick', emoji: string): void;
  (e: 'remove-icon'): void;
  (e: 'close'): void;
}>();

const categories = ref<MindmapEmojiCategory[]>(loadMindmapEmojiCategories());
const activeCatId = ref(categories.value[0]?.id ?? 'status');

// #988 — Single-row horizontally scrollable category bar with left/right arrows & wheel scroll.
const tabsTrackRef = ref<HTMLElement | null>(null);
const canScrollTabsLeft = ref(false);
const canScrollTabsRight = ref(false);
let tabsResizeObserver: ResizeObserver | null = null;
let tabsScrollTimer: number | null = null;

function clearTabsScrollTimer(): void {
  if (tabsScrollTimer !== null) {
    window.clearTimeout(tabsScrollTimer);
    tabsScrollTimer = null;
  }
}

function updateTabsScrollState(): void {
  const el = tabsTrackRef.value;
  if (!el) {
    canScrollTabsLeft.value = false;
    canScrollTabsRight.value = false;
    return;
  }
  const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
  canScrollTabsLeft.value = el.scrollLeft > 1;
  canScrollTabsRight.value = maxScroll - el.scrollLeft > 1;
}

function scrollTabsBy(delta: number): void {
  const el = tabsTrackRef.value;
  if (!el) return;
  el.scrollBy({ left: delta, behavior: 'smooth' });
  clearTabsScrollTimer();
  tabsScrollTimer = window.setTimeout(() => {
    tabsScrollTimer = null;
    updateTabsScrollState();
  }, 180);
}

function onTabsWheel(e: WheelEvent): void {
  const el = tabsTrackRef.value;
  if (!el) return;
  const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (delta === 0) return;
  el.scrollLeft += delta;
  updateTabsScrollState();
}

function attachTabsObserver(): void {
  tabsResizeObserver?.disconnect();
  tabsResizeObserver = null;
  const el = tabsTrackRef.value;
  if (!el) return;
  updateTabsScrollState();
  if (typeof ResizeObserver !== 'undefined') {
    tabsResizeObserver = new ResizeObserver(() => updateTabsScrollState());
    tabsResizeObserver.observe(el);
  }
}

const managerOpen = ref(false);
const managerDialogRef = ref<HTMLElement | null>(null);
const resetDefaultsBtnRef = ref<HTMLButtonElement | null>(null);
const deleteCategoryBtnRef = ref<HTMLButtonElement | null>(null);
const deleteIconBtnRef = ref<HTMLButtonElement | null>(null);
const confirmDialogRef = ref<HTMLElement | null>(null);
const cancelConfirmBtnRef = ref<HTMLButtonElement | null>(null);
const confirmDeleteBtnRef = ref<HTMLButtonElement | null>(null);
let prevFocusedBeforeManager: HTMLElement | null = null;
const newIconInput = ref('');
const newCatName = ref('');
const newCatIcon = ref('');
const selectedIconIdx = ref<number | null>(null);

type ConfirmAction =
  | { kind: 'delete-icon'; catId: string; icon: string }
  | { kind: 'delete-category'; catId: string; label: string; count: number }
  | { kind: 'reset-defaults' };

const confirmAction = ref<ConfirmAction | null>(null);
const confirmDeleteOpen = computed(() => confirmAction.value !== null);

const confirmAriaLabel = computed(() => {
  const action = confirmAction.value;
  if (!action) return '';
  if (action.kind === 'reset-defaults') {
    return props.isZh ? '确认恢复默认图标' : 'Confirm reset defaults';
  }
  if (action.kind === 'delete-category') {
    return props.isZh ? '确认删除分类' : 'Confirm category deletion';
  }
  return props.isZh ? '确认删除图标' : 'Confirm icon deletion';
});

const confirmTitle = computed(() => {
  const action = confirmAction.value;
  if (!action) return '';
  if (action.kind === 'reset-defaults') {
    return props.isZh ? '确认恢复默认分类与图标？' : 'Reset all categories and icons to defaults?';
  }
  if (action.kind === 'delete-category') {
    return props.isZh
      ? `确认删除分类「${action.label}」？`
      : `Delete category "${action.label}"?`;
  }
  return props.isZh ? '确认删除该图标？' : 'Delete this icon?';
});

const confirmDetailText = computed(() => {
  const action = confirmAction.value;
  if (!action) return '';
  if (action.kind === 'reset-defaults') {
    return props.isZh
      ? '将覆盖所有自定义分类、图标及排序，恢复为内置默认配置。'
      : 'All custom categories, icons, and ordering will be replaced with built-in defaults.';
  }
  if (action.kind === 'delete-category') {
    return props.isZh
      ? `该分类内的 ${action.count} 个图标将一并移除。`
      : `All ${action.count} icon(s) inside this category will be removed.`;
  }
  return '';
});

const confirmOkLabel = computed(() => {
  const action = confirmAction.value;
  if (action?.kind === 'reset-defaults') {
    return props.isZh ? '确认恢复' : 'Reset';
  }
  return props.isZh ? '确认删除' : 'Delete';
});

const activeCategory = computed(
  () => categories.value.find((c) => c.id === activeCatId.value) ?? categories.value[0],
);

const selectedIconValue = computed(() => {
  const items = activeCategory.value?.items ?? [];
  const idx = selectedIconIdx.value;
  if (idx === null || idx < 0 || idx >= items.length) return null;
  return items[idx];
});

function syncSelectionToActiveCategory(): void {
  const len = activeCategory.value?.items.length ?? 0;
  selectedIconIdx.value = clampIconSelection(len, selectedIconIdx.value);
  if (confirmAction.value?.kind === 'delete-icon' && selectedIconIdx.value === null) {
    confirmAction.value = null;
  }
}

function syncFromStorage(): void {
  const prevIcon = selectedIconValue.value;
  const loaded = loadMindmapEmojiCategories();
  categories.value = loaded;
  if (!loaded.some((c) => c.id === activeCatId.value)) {
    activeCatId.value = loaded[0]?.id ?? 'status';
  }
  syncSelectionToActiveCategory();
  // #971 / #977 — Never keep an open confirmation aimed at a shifted/replaced icon or category.
  const pending = confirmAction.value;
  if (pending?.kind === 'delete-icon') {
    if (selectedIconValue.value !== prevIcon || selectedIconValue.value !== pending.icon || activeCatId.value !== pending.catId) {
      confirmAction.value = null;
    }
  } else if (pending?.kind === 'delete-category') {
    const target = loaded.find((c) => c.id === pending.catId);
    const labelChanged =
      target !== undefined && target.labelZh !== pending.label && target.labelEn !== pending.label;
    if (!target || loaded.length <= 1 || target.items.length !== pending.count || labelChanged) {
      confirmAction.value = null;
    }
  }
}

function commitCategories(next: MindmapEmojiCategory[]): void {
  categories.value = next;
  if (!next.some((c) => c.id === activeCatId.value)) {
    activeCatId.value = next[0]?.id ?? 'status';
  }
  saveMindmapEmojiCategories(next);
  syncSelectionToActiveCategory();
}

function handleAddIcons(): void {
  if (!activeCategory.value) return;
  const raw = newIconInput.value.trim();
  if (!raw) return;
  commitCategories(addIconsToCategory(categories.value, activeCategory.value.id, raw));
  newIconInput.value = '';
}

function handleMoveSelectedIcon(delta: -1 | 1): void {
  const cat = activeCategory.value;
  const idx = selectedIconIdx.value;
  if (!cat || idx === null) return;
  const res = moveIconWithSelection(categories.value, cat.id, idx, delta);
  selectedIconIdx.value = res.nextIndex;
  commitCategories(res.categories);
}

function focusReturnTargetForAction(action: ConfirmAction | null): void {
  const preferred =
    action?.kind === 'reset-defaults'
      ? resetDefaultsBtnRef.value
      : action?.kind === 'delete-category'
        ? deleteCategoryBtnRef.value
        : deleteIconBtnRef.value;
  if (preferred && preferred.isConnected && !preferred.disabled) {
    preferred.focus({ preventScroll: true });
  } else {
    managerDialogRef.value?.focus({ preventScroll: true });
  }
}

function openConfirm(action: ConfirmAction): void {
  confirmAction.value = action;
  void nextTick(() => {
    confirmDeleteBtnRef.value?.focus({ preventScroll: true });
  });
}

function requestDeleteSelectedIcon(): void {
  if (!activeCategory.value || selectedIconValue.value === null) return;
  openConfirm({
    kind: 'delete-icon',
    catId: activeCategory.value.id,
    icon: selectedIconValue.value,
  });
}

function requestDeleteActiveCategory(): void {
  const cat = activeCategory.value;
  if (!cat || categories.value.length <= 1) return;
  openConfirm({
    kind: 'delete-category',
    catId: cat.id,
    label: props.isZh ? cat.labelZh : cat.labelEn,
    count: cat.items.length,
  });
}

function requestResetDefaults(): void {
  openConfirm({ kind: 'reset-defaults' });
}

function cancelDeleteSelectedIcon(): void {
  const prev = confirmAction.value;
  confirmAction.value = null;
  void nextTick(() => {
    focusReturnTargetForAction(prev);
  });
}

function confirmDeleteSelectedIcon(): void {
  const action = confirmAction.value;
  confirmAction.value = null;
  if (!action) return;

  if (action.kind === 'delete-icon') {
    const cat = activeCategory.value;
    const idx = selectedIconIdx.value;
    if (cat && cat.id === action.catId && idx !== null && idx >= 0 && idx < cat.items.length && cat.items[idx] === action.icon) {
      commitCategories(removeIconFromCategory(categories.value, cat.id, idx));
    }
  } else if (action.kind === 'delete-category') {
    if (categories.value.length > 1 && categories.value.some((c) => c.id === action.catId)) {
      selectedIconIdx.value = null;
      commitCategories(removeEmojiCategory(categories.value, action.catId));
    }
  } else if (action.kind === 'reset-defaults') {
    selectedIconIdx.value = null;
    const defaults = resetMindmapEmojiCategories();
    categories.value = defaults;
    activeCatId.value = defaults[0]?.id ?? 'status';
  }

  void nextTick(() => {
    focusReturnTargetForAction(action);
  });
}

function handleAddCategory(): void {
  const label = newCatName.value.trim();
  if (!label) return;
  const res = addEmojiCategory(categories.value, label, newCatIcon.value.trim() || '✨');
  if (res.createdId) {
    activeCatId.value = res.createdId;
    commitCategories(res.categories);
    newCatName.value = '';
    newCatIcon.value = '';
  }
}

function handleDeleteActiveCategory(): void {
  requestDeleteActiveCategory();
}

function handleResetDefaults(): void {
  requestResetDefaults();
}

function onCatNameEnter(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  handleAddCategory();
}

function onNewIconEnter(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  handleAddIcons();
}

function onManagerKeydown(e: KeyboardEvent): void {
  if (!managerOpen.value) return;
  if (e.isComposing || e.keyCode === 229 || e.repeat) return;
  if (confirmDeleteOpen.value) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelDeleteSelectedIcon();
      return;
    }
    if (e.key === 'Tab') {
      const cancelEl = cancelConfirmBtnRef.value;
      const okEl = confirmDeleteBtnRef.value;
      if (cancelEl && okEl) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (document.activeElement === cancelEl) okEl.focus({ preventScroll: true });
        else cancelEl.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space' || e.code === 'NumpadEnter') {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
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
      if (
        target &&
        target !== document.body &&
        target !== managerDialogRef.value &&
        (!confirmDialogRef.value || !confirmDialogRef.value.contains(target))
      ) {
        return;
      }
      // Respect explicit focus on the Cancel button when pressing Enter/Space
      if (target && target.dataset.emgrConfirm === 'cancel') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancelDeleteSelectedIcon();
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      confirmDeleteSelectedIcon();
      return;
    }
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopImmediatePropagation();
    managerOpen.value = false;
  }
}

watch(activeCatId, () => {
  confirmAction.value = null;
  selectedIconIdx.value = (activeCategory.value?.items.length ?? 0) > 0 ? 0 : null;
  void nextTick(() => {
    const activeBtn = tabsTrackRef.value?.querySelector<HTMLElement>('.mm-emoji__tab.is-active');
    activeBtn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateTabsScrollState();
  });
});

watch(categories, () => {
  void nextTick(updateTabsScrollState);
});

watch(managerOpen, (isOpen) => {
  if (isOpen) {
    confirmAction.value = null;
    selectedIconIdx.value = (activeCategory.value?.items.length ?? 0) > 0 ? 0 : null;
    prevFocusedBeforeManager = document.activeElement as HTMLElement | null;
    void nextTick(() => {
      managerDialogRef.value?.focus({ preventScroll: true });
    });
  } else {
    confirmAction.value = null;
    if (prevFocusedBeforeManager) {
      const el = prevFocusedBeforeManager;
      prevFocusedBeforeManager = null;
      if (el.isConnected) el.focus({ preventScroll: true });
    }
  }
});

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      managerOpen.value = false;
      clearTabsScrollTimer();
      tabsResizeObserver?.disconnect();
      tabsResizeObserver = null;
    } else {
      syncFromStorage();
      void nextTick(attachTabsObserver);
    }
  },
);

onMounted(() => {
  window.addEventListener(MINDMAP_EMOJI_UPDATED_EVENT, syncFromStorage);
  window.addEventListener('keydown', onManagerKeydown, true);
  if (props.open) void nextTick(attachTabsObserver);
});
onBeforeUnmount(() => {
  clearTabsScrollTimer();
  tabsResizeObserver?.disconnect();
  tabsResizeObserver = null;
  window.removeEventListener(MINDMAP_EMOJI_UPDATED_EVENT, syncFromStorage);
  window.removeEventListener('keydown', onManagerKeydown, true);
});
</script>

<template>
  <aside
    v-if="open"
    class="mm-emoji"
    role="region"
    :aria-label="isZh ? '图标面板' : 'Icon Panel'"
    @mousedown.stop
    @wheel.stop
  >
    <div class="mm-emoji__head">
      <strong class="mm-emoji__title">{{ isZh ? '图标面板' : 'Icons' }}</strong>
      <button
        type="button"
        class="mm-emoji__remove"
        :disabled="!canRemoveIcon"
        :title="isZh ? '仅删除当前节点开头的图标' : 'Remove leading icon only'"
        @click="emit('remove-icon')"
      >
        {{ isZh ? '删除图标' : 'Remove Icon' }}
      </button>
      <button
        type="button"
        class="mm-emoji__close"
        :aria-label="isZh ? '关闭图标面板' : 'Close icon panel'"
        @click="emit('close')"
      >
        ×
      </button>
    </div>

    <!-- #988 — Single-row scrollable category strip with left/right arrows & mouse wheel scroll -->
    <div class="mm-emoji__tabs-bar" @wheel.prevent="onTabsWheel">
      <button
        type="button"
        class="mm-emoji__tabs-nav"
        data-mm-tab-scroll="left"
        :disabled="!canScrollTabsLeft"
        :title="isZh ? '向左滚动分类' : 'Scroll categories left'"
        :aria-label="isZh ? '向左滚动分类' : 'Scroll categories left'"
        @click="scrollTabsBy(-140)"
      >
        «
      </button>
      <div
        ref="tabsTrackRef"
        class="mm-emoji__tabs"
        role="tablist"
        @scroll="updateTabsScrollState"
      >
        <button
          v-for="cat in categories"
          :key="cat.id"
          type="button"
          role="tab"
          class="mm-emoji__tab"
          :class="{ 'is-active': cat.id === activeCategory?.id }"
          :aria-selected="cat.id === activeCategory?.id"
          :title="isZh ? cat.labelZh : cat.labelEn"
          @click="activeCatId = cat.id"
        >
          <span class="mm-emoji__tab-ico">{{ cat.icon }}</span>
          <span>{{ isZh ? cat.labelZh : cat.labelEn }}</span>
        </button>
      </div>
      <button
        type="button"
        class="mm-emoji__tabs-nav"
        data-mm-tab-scroll="right"
        :disabled="!canScrollTabsRight"
        :title="isZh ? '向右滚动分类' : 'Scroll categories right'"
        :aria-label="isZh ? '向右滚动分类' : 'Scroll categories right'"
        @click="scrollTabsBy(140)"
      >
        »
      </button>
    </div>

    <div class="mm-emoji__grid">
      <button
        v-for="(ico, idx) in (activeCategory?.items ?? [])"
        :key="`${activeCategory?.id}-${idx}-${ico}`"
        type="button"
        class="mm-emoji__cell"
        :title="ico"
        @click="emit('pick', ico)"
      >
        {{ ico }}
      </button>
      <div v-if="!activeCategory?.items.length" class="mm-emoji__empty">
        {{ isZh ? '当前分类暂无图标，点击右下角「管理图标」添加' : 'No icons yet — click Manage Icons below' }}
      </div>
    </div>

    <div class="mm-emoji__foot">
      <span class="mm-emoji__sel" :title="selectedLabel || ''">
        {{ selectedLabel ? `${isZh ? '当前：' : 'Node: '}${selectedLabel}` : (isZh ? '点击图标插入到节点开头' : 'Click an icon to prepend') }}
      </span>
      <button
        type="button"
        class="mm-emoji__manage-btn"
        data-mm-action="manage-icons"
        @click="managerOpen = true"
      >
        {{ isZh ? '管理图标' : 'Manage Icons' }}
      </button>
    </div>

    <!-- #965 Custom Icon & Category Manager Modal -->
    <Teleport to="body">
      <div
        v-if="managerOpen"
        class="mm-emgr__mask"
        data-mindmap-modal="true"
        role="dialog"
        aria-modal="true"
        :aria-label="isZh ? '图标管理' : 'Manage Icons'"
        @mousedown.stop
        @wheel.stop
      >
        <div ref="managerDialogRef" class="mm-emgr" tabindex="-1">
          <header class="mm-emgr__head">
            <strong>{{ isZh ? '图标管理（自定义分类与图标）' : 'Manage Custom Emoji Icons & Categories' }}</strong>
            <div class="mm-emgr__head-actions">
              <button
                ref="resetDefaultsBtnRef"
                type="button"
                class="mm-emgr__btn"
                data-emgr-action="reset-defaults"
                :title="isZh ? '恢复为内置默认分类与图标' : 'Reset to default categories and icons'"
                @click="handleResetDefaults"
              >
                {{ isZh ? '恢复默认' : 'Reset Defaults' }}
              </button>
              <button
                type="button"
                class="mm-emgr__close"
                :aria-label="isZh ? '关闭' : 'Close'"
                @click="managerOpen = false"
              >
                ×
              </button>
            </div>
          </header>

          <div class="mm-emgr__body">
            <!-- Categories bar + Add/Delete category -->
            <div class="mm-emgr__sec">
              <div class="mm-emgr__sec-head">
                <span class="mm-emgr__label">{{ isZh ? '图标分类' : 'Categories' }}</span>
                <button
                  ref="deleteCategoryBtnRef"
                  type="button"
                  class="mm-emgr__btn mm-emgr__btn--danger"
                  data-emgr-action="delete-category"
                  :disabled="categories.length <= 1"
                  @click="handleDeleteActiveCategory"
                >
                  {{ isZh ? '删除当前分类' : 'Delete Selected Category' }}
                </button>
              </div>
              <div class="mm-emgr__cat-tabs">
                <button
                  v-for="cat in categories"
                  :key="cat.id"
                  type="button"
                  class="mm-emoji__tab"
                  :class="{ 'is-active': cat.id === activeCategory?.id }"
                  @click="activeCatId = cat.id"
                >
                  <span>{{ cat.icon }}</span>
                  <span>{{ isZh ? cat.labelZh : cat.labelEn }}</span>
                  <span class="mm-emgr__cnt">({{ cat.items.length }})</span>
                </button>
              </div>
              <div class="mm-emgr__row">
                <input
                  v-model="newCatIcon"
                  type="text"
                  class="mm-emgr__input mm-emgr__input--ico"
                  maxlength="24"
                  :placeholder="isZh ? '图标' : 'Icon'"
                />
                <input
                  v-model="newCatName"
                  type="text"
                  class="mm-emgr__input"
                  maxlength="24"
                  :placeholder="isZh ? '新分类名称，例如：项目 / 优先级' : 'New category name (e.g. Projects)'"
                  @keydown.enter="onCatNameEnter"
                />
                <button
                  type="button"
                  class="mm-emgr__btn mm-emgr__btn--primary"
                  :disabled="!newCatName.trim()"
                  @click="handleAddCategory"
                >
                  {{ isZh ? '新增分类' : 'Add Category' }}
                </button>
              </div>
            </div>

            <!-- Active category icons: Add + Shared Reorder/Delete Toolbar -->
            <div v-if="activeCategory" class="mm-emgr__sec mm-emgr__sec--grow">
              <div class="mm-emgr__sec-head">
                <span class="mm-emgr__label">
                  {{ isZh ? `「${activeCategory.labelZh}」中的图标（先选中图标，再使用操作按钮）` : `Icons in "${activeCategory.labelEn}" (select an icon to reorder or delete)` }}
                </span>
              </div>
              <div class="mm-emgr__row">
                <input
                  v-model="newIconInput"
                  type="text"
                  class="mm-emgr__input"
                  :placeholder="isZh ? '输入或粘贴一个或多个 Emoji 图标，如 🎯 🚀 💡' : 'Type or paste one or more emojis, e.g. 🎯 🚀 💡'"
                  @keydown.enter="onNewIconEnter"
                />
                <button
                  type="button"
                  class="mm-emgr__btn mm-emgr__btn--primary"
                  :disabled="!newIconInput.trim()"
                  @click="handleAddIcons"
                >
                  {{ isZh ? '添加图标' : 'Add Icons' }}
                </button>
              </div>

              <div class="mm-emgr__ops-bar" role="toolbar" :aria-label="isZh ? '选中图标操作' : 'Selected icon actions'">
                <span class="mm-emgr__ops-status">
                  <template v-if="selectedIconValue !== null && selectedIconIdx !== null">
                    {{ isZh ? '已选：' : 'Selected: ' }}
                    <span class="mm-emgr__ops-ico">{{ selectedIconValue }}</span>
                    <span class="mm-emgr__cnt">#{{ selectedIconIdx + 1 }} / {{ activeCategory.items.length }}</span>
                  </template>
                  <template v-else>
                    {{ isZh ? '点击下方任意图标以选中' : 'Click an icon below to select' }}
                  </template>
                </span>
                <div class="mm-emgr__ops-btns">
                  <button
                    type="button"
                    class="mm-emgr__btn"
                    data-emgr-action="move-left"
                    :disabled="selectedIconIdx === null || selectedIconIdx <= 0"
                    :title="isZh ? '前移选中图标' : 'Move selected icon left'"
                    @click="handleMoveSelectedIcon(-1)"
                  >
                    {{ isZh ? '← 前移' : '← Move Left' }}
                  </button>
                  <button
                    type="button"
                    class="mm-emgr__btn"
                    data-emgr-action="move-right"
                    :disabled="selectedIconIdx === null || selectedIconIdx >= activeCategory.items.length - 1"
                    :title="isZh ? '后移选中图标' : 'Move selected icon right'"
                    @click="handleMoveSelectedIcon(1)"
                  >
                    {{ isZh ? '后移 →' : 'Move Right →' }}
                  </button>
                  <button
                    ref="deleteIconBtnRef"
                    type="button"
                    class="mm-emgr__btn mm-emgr__btn--danger"
                    data-emgr-action="delete"
                    :disabled="selectedIconIdx === null"
                    :title="isZh ? '删除选中图标' : 'Delete selected icon'"
                    @click="requestDeleteSelectedIcon"
                  >
                    {{ isZh ? '删除' : 'Delete' }}
                  </button>
                </div>
              </div>

              <div class="mm-emgr__icons" role="listbox" :aria-label="isZh ? '图标列表' : 'Icon list'">
                <button
                  v-for="(ico, idx) in activeCategory.items"
                  :key="`${activeCategory.id}-m-${idx}-${ico}`"
                  type="button"
                  role="option"
                  class="mm-emgr__chip"
                  :class="{ 'is-selected': idx === selectedIconIdx }"
                  :aria-selected="idx === selectedIconIdx"
                  :title="`${ico} (#${idx + 1})`"
                  @click="selectedIconIdx = idx"
                >
                  <span class="mm-emgr__chip-ico">{{ ico }}</span>
                </button>
                <div v-if="activeCategory.items.length === 0" class="mm-emoji__empty">
                  {{ isZh ? '该分类目前没有图标，请在上方输入框粘贴或输入 Emoji 后点击「添加图标」。' : 'No icons in this category yet. Enter or paste emojis above to add.' }}
                </div>
              </div>
            </div>
          </div>

          <footer class="mm-emgr__foot">
            <button type="button" class="mm-emgr__btn mm-emgr__btn--primary" @click="managerOpen = false">
              {{ isZh ? '完成' : 'Done' }}
            </button>
          </footer>

          <!-- #971 / #977 Secondary confirmation modal (Enter/Space confirms, Escape cancels) -->
          <div
            v-if="confirmDeleteOpen && confirmAction"
            class="mm-emgr__confirm-mask"
            role="alertdialog"
            aria-modal="true"
            :aria-label="confirmAriaLabel"
            @mousedown.stop
          >
            <div ref="confirmDialogRef" class="mm-emgr__confirm">
              <div class="mm-emgr__confirm-title">
                {{ confirmTitle }}
              </div>
              <div class="mm-emgr__confirm-body">
                <span v-if="confirmAction.kind === 'delete-icon'" class="mm-emgr__confirm-ico">{{ confirmAction.icon }}</span>
                <span v-else-if="confirmDetailText" class="mm-emgr__confirm-detail">{{ confirmDetailText }}</span>
                <span class="mm-emgr__confirm-hint">
                  {{ isZh ? '按 Enter 或 空格 确认，按 Esc 取消' : 'Press Enter or Space to confirm, Esc to cancel' }}
                </span>
              </div>
              <div class="mm-emgr__confirm-actions">
                <button
                  ref="cancelConfirmBtnRef"
                  type="button"
                  class="mm-emgr__btn"
                  data-emgr-confirm="cancel"
                  @click="cancelDeleteSelectedIcon"
                >
                  {{ isZh ? '取消' : 'Cancel' }}
                </button>
                <button
                  ref="confirmDeleteBtnRef"
                  type="button"
                  class="mm-emgr__btn mm-emgr__btn--danger-solid"
                  data-emgr-confirm="ok"
                  @click="confirmDeleteSelectedIcon"
                >
                  {{ confirmOkLabel }}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </aside>
</template>

<style scoped>
.mm-emoji {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 30;
  width: 300px;
  /* #983 — Fixed panel height so switching categories never resizes the picker */
  height: min(360px, calc(100% - 20px));
  max-height: calc(100% - 20px);
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.24);
  overflow: hidden;
  user-select: none;
  box-sizing: border-box;
}
.mm-emoji__head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-soft, var(--fill-1, rgba(127, 127, 127, 0.06)));
}
.mm-emoji__title {
  font-size: 12.5px;
  font-weight: 600;
  flex: 1 1 auto;
}
.mm-emoji__remove {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 5px;
  padding: 2px 7px;
  font-size: 11px;
  line-height: 1.3;
  cursor: pointer;
}
.mm-emoji__remove:hover:not(:disabled) {
  border-color: #ef4444;
  color: #ef4444;
}
.mm-emoji__remove:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.mm-emoji__close {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text-muted, var(--text-3, #6b7280));
  font-size: 17px;
  line-height: 1;
  padding: 0 4px;
  cursor: pointer;
}
.mm-emoji__close:hover {
  color: var(--text);
}
.mm-emoji__tabs-bar {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 5px 4px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  /* Keep physical left/right scroll math consistent under RTL locales */
  direction: ltr;
}
.mm-emoji__tabs-nav {
  flex: 0 0 auto;
  width: 22px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background-color 0.12s ease, opacity 0.12s ease, color 0.12s ease;
}
.mm-emoji__tabs-nav:hover:not(:disabled) {
  background: var(--fill-1, rgba(127, 127, 127, 0.14));
  color: var(--accent, #2563eb);
}
.mm-emoji__tabs-nav:disabled {
  color: var(--text-muted, var(--text-3, #6b7280));
  opacity: 0.28;
  cursor: default;
}
.mm-emoji__tabs {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 3px;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.mm-emoji__tabs::-webkit-scrollbar {
  display: none;
}
.mm-emoji__tab {
  flex: 0 0 auto;
  white-space: nowrap;
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-muted, var(--text-3, #6b7280));
  border-radius: 5px;
  padding: 3px 7px;
  font-size: 11.5px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  cursor: pointer;
}
.mm-emoji__tab:hover {
  background: var(--fill-1, rgba(127, 127, 127, 0.1));
  color: var(--text);
}
.mm-emoji__tab.is-active {
  border-color: var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 12%, transparent);
  color: var(--accent, #2563eb);
  font-weight: 600;
}
.mm-emoji__tab-ico {
  font-size: 12px;
  line-height: 1;
}
/* #964 — Strictly prevent horizontal scrollbar even with Windows 17px vertical scrollbar */
.mm-emoji__grid {
  flex: 1 1 auto;
  min-height: 0;
  align-content: start;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 8px;
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 4px;
  box-sizing: border-box;
  width: 100%;
}
.mm-emoji__cell {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 6px;
  width: 100%;
  min-width: 0;
  height: 32px;
  padding: 0;
  font-size: 17px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-sizing: border-box;
  transition: background 0.1s ease, transform 0.1s ease;
}
.mm-emoji__cell:hover {
  background: var(--fill-1, rgba(127, 127, 127, 0.14));
  border-color: var(--border);
  transform: scale(1.08);
}
.mm-emoji__empty {
  grid-column: 1 / -1;
  padding: 16px 8px;
  text-align: center;
  font-size: 11.5px;
  color: var(--text-muted, var(--text-3, #6b7280));
}
.mm-emoji__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-muted, var(--text-3, #6b7280));
}
.mm-emoji__sel {
  flex: 1 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mm-emoji__manage-btn {
  flex: 0 0 auto;
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 5px;
  padding: 2px 8px;
  font-size: 11px;
  line-height: 1.4;
  cursor: pointer;
  white-space: nowrap;
}
.mm-emoji__manage-btn:hover {
  border-color: var(--accent, #2563eb);
  color: var(--accent, #2563eb);
}

/* #965 Icon Manager Modal */
.mm-emgr__mask {
  position: fixed;
  inset: 0;
  z-index: 9600;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.mm-emgr {
  position: relative;
  /* #983 — Fixed modal dimensions so switching categories keeps action anchors stable */
  width: min(560px, 94vw);
  height: min(620px, 88vh);
  max-height: 88vh;
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  border: 1px solid color-mix(in srgb, var(--text) 16%, var(--border));
  border-radius: 12px;
  box-shadow: 0 20px 54px rgba(0, 0, 0, 0.4);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  outline: none;
  box-sizing: border-box;
}
.mm-emgr__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  font-size: 13.5px;
}
.mm-emgr__head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.mm-emgr__close {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text-muted, var(--text-3, #6b7280));
  font-size: 20px;
  line-height: 1;
  padding: 0 4px;
  cursor: pointer;
}
.mm-emgr__close:hover {
  color: var(--text);
}
.mm-emgr__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.mm-emgr__sec {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.mm-emgr__sec--grow {
  flex: 1 1 auto;
  min-height: 0;
}
.mm-emgr__sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.mm-emgr__label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
}
.mm-emgr__cat-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.mm-emgr__cnt {
  opacity: 0.65;
  font-size: 10.5px;
}
.mm-emgr__row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.mm-emgr__input {
  flex: 1 1 auto;
  min-width: 0;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
  box-sizing: border-box;
}
.mm-emgr__input--ico {
  flex: 0 0 60px;
  text-align: center;
}
.mm-emgr__btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 4px 10px;
  height: 30px;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.mm-emgr__btn:hover:not(:disabled) {
  border-color: var(--accent, #2563eb);
  color: var(--accent, #2563eb);
}
.mm-emgr__btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.mm-emgr__btn--primary {
  background: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  color: var(--accent-fg, #fff);
  font-weight: 600;
}
.mm-emgr__btn--primary:hover:not(:disabled) {
  color: var(--accent-fg, #fff);
  opacity: 0.92;
}
.mm-emgr__btn--danger:hover:not(:disabled) {
  border-color: #ef4444;
  color: #ef4444;
}
.mm-emgr__btn--danger-solid {
  background: #ef4444;
  border-color: #ef4444;
  color: #fff;
  font-weight: 600;
}
.mm-emgr__btn--danger-solid:hover:not(:disabled) {
  color: #fff;
  opacity: 0.92;
}
.mm-emgr__ops-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg-soft, var(--fill-1, rgba(127, 127, 127, 0.06)));
}
.mm-emgr__ops-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--text-muted, var(--text-3, #6b7280));
}
.mm-emgr__ops-ico {
  font-size: 18px;
  line-height: 1;
}
.mm-emgr__ops-btns {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.mm-emgr__icons {
  flex: 1 1 auto;
  min-height: 120px;
  align-content: start;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(46px, 1fr));
  gap: 6px;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 2px;
  box-sizing: border-box;
}
.mm-emgr__chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 42px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bg);
  color: var(--text);
  cursor: pointer;
  box-sizing: border-box;
  transition: border-color 0.1s ease, background 0.1s ease;
}
.mm-emgr__chip:hover {
  background: var(--fill-1, rgba(127, 127, 127, 0.12));
  border-color: color-mix(in srgb, var(--accent, #2563eb) 45%, var(--border));
}
.mm-emgr__chip.is-selected {
  border: 2px solid var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 14%, var(--bg));
}
.mm-emgr__chip-ico {
  font-size: 20px;
  line-height: 1;
}
.mm-emgr__confirm-mask {
  position: absolute;
  inset: 0;
  z-index: 10;
  background: rgba(0, 0, 0, 0.42);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.mm-emgr__confirm {
  width: min(320px, 92%);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  border: 1px solid color-mix(in srgb, var(--text) 18%, var(--border));
  border-radius: 10px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.35);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mm-emgr__confirm-title {
  font-size: 13.5px;
  font-weight: 600;
}
.mm-emgr__confirm-body {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.mm-emgr__confirm-detail {
  width: 100%;
  font-size: 13px;
  color: var(--text);
  line-height: 1.45;
}
.mm-emgr__confirm-ico {
  font-size: 28px;
  line-height: 1;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg);
}
.mm-emgr__confirm-hint {
  font-size: 12px;
  color: var(--text-muted, var(--text-3, #6b7280));
  line-height: 1.4;
}
.mm-emgr__confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.mm-emgr__foot {
  display: flex;
  justify-content: flex-end;
  padding: 9px 14px;
  border-top: 1px solid var(--border);
}
</style>
