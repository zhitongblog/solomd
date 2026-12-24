<script setup lang="ts">
/**
 * #947 — Compact categorized Emoji icon picker panel for Mindmap nodes.
 *
 * Clicking an emoji prepends/replaces the leading icon on the currently
 * selected node. Includes a "Remove Icon" button that strips only a leading
 * icon while preserving emojis elsewhere in the text.
 */
import { computed, ref } from 'vue';
import { MINDMAP_EMOJI_CATEGORIES } from '../lib/mindmap-emoji';

defineProps<{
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

const activeCatId = ref(MINDMAP_EMOJI_CATEGORIES[0].id);

const activeCategory = computed(
  () => MINDMAP_EMOJI_CATEGORIES.find((c) => c.id === activeCatId.value) ?? MINDMAP_EMOJI_CATEGORIES[0],
);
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

    <div class="mm-emoji__tabs" role="tablist">
      <button
        v-for="cat in MINDMAP_EMOJI_CATEGORIES"
        :key="cat.id"
        type="button"
        role="tab"
        class="mm-emoji__tab"
        :class="{ 'is-active': cat.id === activeCategory.id }"
        :aria-selected="cat.id === activeCategory.id"
        :title="isZh ? cat.labelZh : cat.labelEn"
        @click="activeCatId = cat.id"
      >
        <span class="mm-emoji__tab-ico">{{ cat.icon }}</span>
        <span>{{ isZh ? cat.labelZh : cat.labelEn }}</span>
      </button>
    </div>

    <div class="mm-emoji__grid">
      <button
        v-for="ico in activeCategory.items"
        :key="ico"
        type="button"
        class="mm-emoji__cell"
        :title="ico"
        @click="emit('pick', ico)"
      >
        {{ ico }}
      </button>
    </div>

    <div v-if="selectedLabel" class="mm-emoji__foot" :title="selectedLabel">
      {{ isZh ? '当前节点：' : 'Selected: ' }}{{ selectedLabel }}
    </div>
  </aside>
</template>

<style scoped>
.mm-emoji {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 30;
  width: 276px;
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
.mm-emoji__tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
}
.mm-emoji__tab {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-muted, var(--text-3, #6b7280));
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 11px;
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
.mm-emoji__grid {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 8px;
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 3px;
}
.mm-emoji__cell {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  border-radius: 6px;
  height: 32px;
  font-size: 17px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 0.1s ease, transform 0.1s ease;
}
.mm-emoji__cell:hover {
  background: var(--fill-1, rgba(127, 127, 127, 0.14));
  border-color: var(--border);
  transform: scale(1.1);
}
.mm-emoji__foot {
  padding: 5px 10px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-muted, var(--text-3, #6b7280));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
