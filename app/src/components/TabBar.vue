<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore } from '../stores/settings';
import { useFiles } from '../composables/useFiles';
import { useI18n } from '../i18n';
import { revealLabelKey } from '../lib/platform';
import { displayTabTitle, displayTabTooltip } from '../lib/tab-title';
import { clampContextMenuPosition } from '../lib/context-menu-position';

const tabs = useTabsStore();
const settings = useSettingsStore();
const files = useFiles();
const { t } = useI18n();

const tabsRef = ref<HTMLElement | null>(null);

function isDirty(id: string) {
  return tabs.isDirty(id);
}

// --- Right-click context menu ---------------------------------------------
interface MenuState { tabId: string; x: number; y: number }
const menu = ref<MenuState | null>(null);
const menuEl = ref<HTMLElement | null>(null);

function openMenu(e: MouseEvent, tabId: string) {
  e.preventDefault();
  const rawX = e.clientX;
  const rawY = e.clientY;
  const est = clampContextMenuPosition(rawX, rawY, 200, 280, window.innerWidth, window.innerHeight);
  menu.value = { tabId, x: est.x, y: est.y };
  void nextTick(() => {
    const el = menuEl.value;
    if (!el || !menu.value) return;
    const r = el.getBoundingClientRect();
    const clamped = clampContextMenuPosition(rawX, rawY, r.width, r.height, window.innerWidth, window.innerHeight);
    menu.value = { ...menu.value, x: clamped.x, y: clamped.y };
  });
}
function closeMenu() {
  menu.value = null;
}
function onDocMouseDown(e: MouseEvent) {
  if (!menu.value) return;
  const el = e.target as HTMLElement | null;
  if (el && el.closest('.tab-menu')) return;
  closeMenu();
}
onMounted(() => document.addEventListener('mousedown', onDocMouseDown, true));
onBeforeUnmount(() => document.removeEventListener('mousedown', onDocMouseDown, true));

// Menu availability flags.
const menuFlags = computed(() => {
  if (!menu.value) return null;
  const list = tabs.tabs;
  const idx = list.findIndex((t) => t.id === menu.value!.tabId);
  if (idx < 0) return null;
  const target = list[idx];
  return {
    hasLeft: idx > 0,
    hasRight: idx < list.length - 1,
    hasOthers: list.length > 1,
    hasSaved: list.some((t) => t.id !== menu.value!.tabId && t.content === t.savedContent),
    hasAll: list.length > 0,
    // Issue #64 — "Reveal in Finder" disabled when the tab is unsaved
    // (no on-disk path yet).
    hasFilePath: !!target?.filePath,
  };
});

async function closeMany(ids: string[]) {
  // closeTabSafe shows unsaved dialog when needed; close sequentially so
  // prompts don't stack up. User can cancel at any step to stop the batch.
  for (const id of ids) {
    if (!tabs.tabs.find((t) => t.id === id)) continue;
    await files.closeTabSafe(id);
  }
}

async function onMenu(action: 'close' | 'closeLeft' | 'closeRight' | 'closeOthers' | 'closeSaved' | 'closeAll' | 'revealInFolder' | 'openInNewWindow') {
  const m = menu.value;
  closeMenu();
  if (!m) return;
  const list = tabs.tabs;
  const idx = list.findIndex((t) => t.id === m.tabId);
  if (idx < 0) return;
  if (action === 'openInNewWindow') {
    const path = list[idx]?.textpackPath || list[idx]?.filePath;
    if (!path) return;
    files.spawnAuxWindow(path);
    return;
  }
  if (action === 'revealInFolder') {
    const path = list[idx]?.textpackPath || list[idx]?.filePath;
    if (!path) return;
    try { await revealItemInDir(path); } catch (e) { console.warn('reveal failed', e); }
    return;
  }
  const ids = (() => {
    switch (action) {
      case 'close':       return [m.tabId];
      case 'closeLeft':   return list.slice(0, idx).map((t) => t.id);
      case 'closeRight':  return list.slice(idx + 1).map((t) => t.id);
      case 'closeOthers': return list.filter((t) => t.id !== m.tabId).map((t) => t.id);
      case 'closeSaved':  return list.filter((t) => t.content === t.savedContent).map((t) => t.id);
      case 'closeAll':    return list.map((t) => t.id);
    }
    return [];
  })();
  await closeMany(ids);
}

// When the active tab changes (e.g., opening a new file that creates a tab
// off-screen), scroll it into view so the user actually sees the switch.
watch(
  () => tabs.activeId,
  async (id) => {
    if (!id) return;
    await nextTick();
    const el = tabsRef.value?.querySelector<HTMLElement>(`[data-tab-id="${id}"]`);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  },
);

// #106 — the tab strip is `overflow-x: auto` with the scrollbar hidden, so
// when more tabs are open than fit, off-screen tabs were unreachable: a
// vertical mouse wheel did nothing and there's no visible scrollbar. Map
// wheel delta (whichever axis is larger) to horizontal scroll, same as
// PaneTabBar.vue. (Middle-click already closes tabs here, so we don't add
// middle-drag panning — wheel scroll is the fix.)
function onTabsWheel(e: WheelEvent) {
  const el = tabsRef.value;
  if (!el) return;
  const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (delta === 0) return;
  el.scrollLeft += delta;
  e.preventDefault();
}
</script>

<template>
  <div class="tabbar">
    <div class="tabs" ref="tabsRef" @wheel="onTabsWheel">
      <div
        v-for="tab in tabs.tabs"
        :key="tab.id"
        :data-tab-id="tab.id"
        class="tab"
        :class="{ 'tab--active': tab.id === tabs.activeId }"
        @click="tabs.activate(tab.id)"
        @mousedown.middle.prevent="files.closeTabSafe(tab.id)"
        @contextmenu="openMenu($event, tab.id)"
        :title="displayTabTooltip(tab, settings.tabTitleFromFirstLine)"
      >
        <span class="tab__name">{{ displayTabTitle(tab, settings.tabTitleFromFirstLine) }}</span>
        <button
          v-if="tab.language === 'markdown'"
          class="tab__outline"
          :class="{ 'tab__outline--active': tab.showOutline }"
          :title="t(tab.showOutline ? 'tabMenu.hideOutline' : 'tabMenu.showOutline')"
          @click.stop="tabs.toggleOutline(tab.id)"
        >≡</button>
        <span class="tab__dot" v-if="isDirty(tab.id)">●</span>
        <button
          class="tab__close"
          @click.stop="files.closeTabSafe(tab.id)"
          :aria-label="t('tabMenu.close')"
        >×</button>
      </div>
    </div>
    <button class="tabbar__new" @click="files.newFile" :title="t('tabMenu.newTab')">+</button>

    <!-- Context menu portal -->
    <ul
      v-if="menu"
      ref="menuEl"
      class="tab-menu"
      :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
      @click.stop
    >
      <li><button @mousedown.prevent="onMenu('close')">{{ t('tabMenu.close') }}</button></li>
      <li class="tab-menu__sep"></li>
      <li><button :disabled="!menuFlags?.hasLeft"   @mousedown.prevent="onMenu('closeLeft')">{{ t('tabMenu.closeLeft') }}</button></li>
      <li><button :disabled="!menuFlags?.hasRight"  @mousedown.prevent="onMenu('closeRight')">{{ t('tabMenu.closeRight') }}</button></li>
      <li><button :disabled="!menuFlags?.hasOthers" @mousedown.prevent="onMenu('closeOthers')">{{ t('tabMenu.closeOthers') }}</button></li>
      <li class="tab-menu__sep"></li>
      <li><button :disabled="!menuFlags?.hasSaved" @mousedown.prevent="onMenu('closeSaved')">{{ t('tabMenu.closeSaved') }}</button></li>
      <li><button :disabled="!menuFlags?.hasAll"   @mousedown.prevent="onMenu('closeAll')">{{ t('tabMenu.closeAll') }}</button></li>
      <li class="tab-menu__sep"></li>
      <li><button :disabled="!menuFlags?.hasFilePath" @mousedown.prevent="onMenu('openInNewWindow')">{{ t('tabMenu.openInNewWindow') }}</button></li>
      <li><button :disabled="!menuFlags?.hasFilePath" @mousedown.prevent="onMenu('revealInFolder')">{{ t(revealLabelKey('tabMenu.revealInFolder')) }}</button></li>
    </ul>
  </div>
</template>

<style scoped>
.tabbar {
  display: flex;
  align-items: stretch;
  height: var(--tabbar-h);
  background: var(--bg-elev);
  border-bottom: 1px solid var(--border);
  user-select: none;
  overflow: hidden;
  position: relative;
}
.tabs {
  display: flex;
  flex: 1;
  overflow-x: auto;
  scrollbar-width: none;
}
.tabs::-webkit-scrollbar { display: none; }

.tab {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 200px;
  padding: 0 10px 0 14px;
  border-right: 1px solid var(--border);
  cursor: pointer;
  font-size: 12px;
  color: var(--text-muted);
  white-space: nowrap;
  position: relative;
}
.tab:hover {
  background: var(--bg-hover);
}
.tab--active {
  background: var(--bg);
  color: var(--text);
}
.tab--active::before {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 2px;
  background: var(--accent);
}
.tab__name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.tab__dot {
  color: var(--accent);
  font-size: 10px;
}
.tab__outline {
  font-size: 14px;
  font-weight: 700;
  color: var(--text-faint);
  padding: 1px 4px;
  line-height: 1;
  border-radius: 3px;
  opacity: 0;
  transition: opacity 0.12s, color 0.12s, background 0.12s;
}
.tab:hover .tab__outline,
.tab--active .tab__outline {
  opacity: 1;
}
.tab__outline--active {
  opacity: 1 !important;
  color: var(--accent);
  background: var(--bg-active);
}
.tab__outline:hover {
  color: var(--accent);
  background: var(--bg-hover);
}
.tab__close {
  padding: 0 4px;
  font-size: 14px;
  line-height: 1;
  color: var(--text-faint);
  opacity: 0;
  transition: opacity 0.12s;
}
.tab:hover .tab__close,
.tab--active .tab__close {
  opacity: 1;
}
.tab__close:hover {
  color: var(--text);
  background: var(--bg-active);
}
.tabbar__new {
  width: 32px;
  padding: 0;
  font-size: 16px;
  color: var(--text-muted);
}

/* Right-click menu */
.tab-menu {
  position: fixed;
  list-style: none;
  margin: 0;
  padding: 4px 0;
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  box-shadow: var(--sh-pop);
  z-index: var(--z-pop);
  min-width: 180px;
}
.tab-menu li { padding: 0; }
.tab-menu button {
  display: block;
  width: 100%;
  text-align: left;
  padding: 6px 14px;
  border: 0;
  background: none;
  font-size: 13px;
  color: var(--text);
  cursor: pointer;
}
.tab-menu button:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--accent);
}
.tab-menu button:disabled {
  color: var(--text-faint);
  cursor: default;
}
.tab-menu__sep {
  height: 1px;
  background: var(--border);
  margin: 4px 0;
}
</style>
