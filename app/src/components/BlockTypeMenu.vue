<script setup lang="ts">
/**
 * #851 — Floating block-type switcher popover anchored next to the left-margin
 * paragraph / heading badge (`H1`–`H6`, `¶`, …).
 */

import { computed, onMounted, onBeforeUnmount, ref, watch, nextTick } from 'vue';
import { useSettingsStore } from '../stores/settings';
import type { BlockConvertTarget, DetectedBlockKind } from '../lib/block-switcher';

const props = defineProps<{
  open: boolean;
  x: number;
  y: number;
  currentKind: DetectedBlockKind;
}>();

const emit = defineEmits<{
  (e: 'select', target: BlockConvertTarget): void;
  (e: 'close'): void;
}>();

const settings = useSettingsStore();
const menuEl = ref<HTMLDivElement | null>(null);
const adjustedPos = ref<{ left: number; top: number }>({ left: 0, top: 0 });

const isZh = computed(() => (settings.language || '').toLowerCase().startsWith('zh'));

const headingPills = computed<Array<{ id: BlockConvertTarget; label: string; title: string }>>(() => [
  { id: 'paragraph', label: isZh.value ? '正文' : 'Text', title: 'Mod+Alt+0' },
  { id: 'h1', label: 'H1', title: 'Mod+1' },
  { id: 'h2', label: 'H2', title: 'Mod+2' },
  { id: 'h3', label: 'H3', title: 'Mod+3' },
  { id: 'h4', label: 'H4', title: 'Mod+4' },
  { id: 'h5', label: 'H5', title: 'Mod+5' },
  { id: 'h6', label: 'H6', title: 'Mod+6' },
]);

const listAndBlockItems = computed<
  Array<{ id: BlockConvertTarget; icon: string; label: string; group?: string }>
>(() => [
  {
    id: 'bullet',
    icon: '•',
    label: isZh.value ? '无序列表' : 'Bullet List',
    group: isZh.value ? '列表与结构' : 'Lists & Blocks',
  },
  { id: 'numbered', icon: '1.', label: isZh.value ? '有序列表' : 'Numbered List' },
  { id: 'todo', icon: '☐', label: isZh.value ? '待办任务' : 'Task List' },
  { id: 'quote', icon: '❝', label: isZh.value ? '引用块' : 'Quote' },
  {
    id: 'callout_tip',
    icon: '💡',
    label: isZh.value ? '提示框 (Tip)' : 'Callout: Tip',
    group: isZh.value ? '提示与组件' : 'Callouts & Code',
  },
  { id: 'callout_note', icon: 'ℹ', label: isZh.value ? '说明框 (Note)' : 'Callout: Note' },
  { id: 'callout_warning', icon: '⚠', label: isZh.value ? '警告框 (Warning)' : 'Callout: Warning' },
  { id: 'code', icon: '</>', label: isZh.value ? '代码块' : 'Code Block' },
  { id: 'divider', icon: '—', label: isZh.value ? '分割线' : 'Divider' },
]);

function clampPosition() {
  const w = menuEl.value?.offsetWidth || 228;
  const h = menuEl.value?.offsetHeight || 290;
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  const left = Math.max(8, Math.min(props.x, vw - w - 12));
  const top = Math.max(8, Math.min(props.y, vh - h - 12));
  adjustedPos.value = { left, top };
}

watch(
  () => [props.open, props.x, props.y] as const,
  async ([isOpen]) => {
    if (!isOpen) return;
    adjustedPos.value = { left: props.x, top: props.y };
    await nextTick();
    clampPosition();
  },
  { immediate: true },
);

function onWindowPointerDown(e: MouseEvent) {
  if (!props.open) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('.block-type-menu, .editor-block-badge')) return;
  emit('close');
}

function onWindowKeydown(e: KeyboardEvent) {
  if (props.open && e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    emit('close');
  }
}

onMounted(() => {
  window.addEventListener('mousedown', onWindowPointerDown, true);
  window.addEventListener('keydown', onWindowKeydown, true);
});

onBeforeUnmount(() => {
  window.removeEventListener('mousedown', onWindowPointerDown, true);
  window.removeEventListener('keydown', onWindowKeydown, true);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      ref="menuEl"
      class="block-type-menu"
      role="menu"
      :style="{ left: `${adjustedPos.left}px`, top: `${adjustedPos.top}px` }"
      @mousedown.prevent.stop
    >
      <div class="block-type-menu__section-label">
        {{ isZh ? '层级切换' : 'Turn into' }}
      </div>
      <div class="block-type-menu__pills">
        <button
          v-for="pill in headingPills"
          :key="pill.id"
          type="button"
          class="block-type-menu__pill"
          :class="{ 'block-type-menu__pill--active': currentKind === pill.id }"
          :title="pill.title"
          @click="emit('select', pill.id)"
        >
          {{ pill.label }}
        </button>
      </div>
      <template v-for="item in listAndBlockItems" :key="item.id">
        <div v-if="item.group" class="block-type-menu__group">{{ item.group }}</div>
        <button
          type="button"
          class="block-type-menu__item"
          :class="{ 'block-type-menu__item--active': currentKind === item.id }"
          role="menuitem"
          @click="emit('select', item.id)"
        >
          <span class="block-type-menu__icon">{{ item.icon }}</span>
          <span class="block-type-menu__label">{{ item.label }}</span>
          <span v-if="currentKind === item.id" class="block-type-menu__check">✓</span>
        </button>
      </template>
    </div>
  </Teleport>
</template>

<style scoped>
.block-type-menu {
  position: fixed;
  z-index: 9200;
  width: 232px;
  padding: 6px;
  border-radius: 8px;
  background: var(--bg-pop, var(--bg-elevated, var(--bg, #ffffff)));
  border: 1px solid var(--border, rgba(0, 0, 0, 0.12));
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.18);
  color: var(--text);
  font-size: 12.5px;
  user-select: none;
  -webkit-user-select: none;
}
.block-type-menu__section-label,
.block-type-menu__group {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-3, var(--text-faint, #888));
  padding: 4px 6px 3px;
}
.block-type-menu__group {
  margin-top: 4px;
  border-top: 1px solid var(--hairline, rgba(128, 128, 128, 0.14));
  padding-top: 6px;
}
.block-type-menu__pills {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 3px;
  padding: 2px 2px 4px;
}
.block-type-menu__pill {
  appearance: none;
  border: 1px solid var(--hairline, rgba(128, 128, 128, 0.2));
  background: var(--fill-1, rgba(128, 128, 128, 0.06));
  color: var(--text);
  border-radius: 5px;
  padding: 4px 0;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  text-align: center;
  transition: background 0.12s, border-color 0.12s, color 0.12s;
}
.block-type-menu__pill:hover {
  border-color: var(--accent, #3b82f6);
  color: var(--accent, #3b82f6);
}
.block-type-menu__pill--active {
  background: color-mix(in srgb, var(--accent, #3b82f6) 16%, transparent);
  border-color: var(--accent, #3b82f6);
  color: var(--accent, #3b82f6);
}
.block-type-menu__item {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 7px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--text);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.block-type-menu__item:hover,
.block-type-menu__item--active {
  background: var(--fill-1, rgba(128, 128, 128, 0.1));
}
.block-type-menu__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 4px;
  background: var(--fill-1, rgba(128, 128, 128, 0.08));
  font-size: 11px;
  font-weight: 600;
  color: var(--text-2, var(--text));
  flex: 0 0 auto;
}
.block-type-menu__label {
  flex: 1 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.block-type-menu__check {
  color: var(--accent, #3b82f6);
  font-weight: 700;
  font-size: 12px;
}
</style>
