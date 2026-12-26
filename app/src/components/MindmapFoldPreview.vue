<script setup lang="ts">
/**
 * #954 — Floating hover preview popover for collapsed mindmap nodes.
 *
 * Displayed when hovering over a collapsed node's "+N" badge. Stays open while
 * the pointer moves into the popover, supports both vertical scroll and
 * Shift+wheel horizontal scroll without panning the underlying mindmap canvas.
 */
import { computed, ref } from 'vue';

export interface MindmapFoldPreviewItem {
  id: string;
  label: string;
  childCount: number;
  done?: boolean | null;
  color?: string;
}

const props = defineProps<{
  open: boolean;
  anchorX: number;
  anchorY: number;
  title: string;
  totalHidden: number;
  items: readonly MindmapFoldPreviewItem[];
  isZh: boolean;
}>();

const emit = defineEmits<{
  (e: 'mouseenter'): void;
  (e: 'mouseleave'): void;
  (e: 'expand'): void;
  (e: 'select-item', item: MindmapFoldPreviewItem): void;
}>();

const bodyRef = ref<HTMLElement | null>(null);

const popoverStyle = computed<Record<string, string>>(() => {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
  const estW = 320;
  const estH = Math.min(310, 56 + props.items.length * 30);
  let left = props.anchorX + 12;
  if (left + estW > vw - 14) {
    left = Math.max(14, props.anchorX - estW - 12);
  }
  let top = props.anchorY - 18;
  if (top + estH > vh - 14) {
    top = Math.max(14, vh - estH - 14);
  }
  if (top < 14) top = 14;
  return {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
  };
});

function onBodyWheel(e: WheelEvent): void {
  e.stopPropagation();
  const el = bodyRef.value;
  if (!el) return;
  if (e.shiftKey && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    el.scrollLeft += e.deltaY;
    e.preventDefault();
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open && items.length > 0"
      class="mm-fold-pop"
      :style="popoverStyle"
      role="tooltip"
      @mouseenter="emit('mouseenter')"
      @mouseleave="emit('mouseleave')"
      @mousedown.stop
      @wheel.stop
    >
      <div class="mm-fold-pop__head">
        <span class="mm-fold-pop__title" :title="title">{{ title }}</span>
        <span class="mm-fold-pop__count">
          {{ isZh ? `共 ${totalHidden} 项` : `${totalHidden} hidden` }}
        </span>
        <button
          type="button"
          class="mm-fold-pop__expand"
          @click.stop="emit('expand')"
        >
          {{ isZh ? '展开' : 'Expand' }}
        </button>
      </div>
      <div ref="bodyRef" class="mm-fold-pop__body" @wheel="onBodyWheel">
        <div
          v-for="item in items"
          :key="item.id"
          class="mm-fold-pop__row"
          :class="{ 'is-done': item.done === true }"
          @click.stop="emit('select-item', item)"
        >
          <span
            v-if="item.done !== undefined && item.done !== null"
            class="mm-fold-pop__check"
          >{{ item.done ? '☑' : '☐' }}</span>
          <span
            v-else
            class="mm-fold-pop__dot"
            :style="item.color ? { background: item.color } : undefined"
          />
          <span class="mm-fold-pop__label">{{ item.label }}</span>
          <span v-if="item.childCount > 0" class="mm-fold-pop__sub">
            +{{ item.childCount }}
          </span>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.mm-fold-pop {
  position: fixed;
  z-index: 9500;
  min-width: 210px;
  max-width: 340px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-elev, var(--bg));
  color: var(--text);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
  overflow: hidden;
  user-select: text;
}
.mm-fold-pop__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-soft, var(--fill-1, rgba(127, 127, 127, 0.06)));
}
.mm-fold-pop__title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mm-fold-pop__count {
  flex: 0 0 auto;
  font-size: 11px;
  color: var(--text-muted, var(--text-3, #6b7280));
  white-space: nowrap;
}
.mm-fold-pop__expand {
  flex: 0 0 auto;
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--accent, #2563eb);
  border-radius: 5px;
  padding: 2px 7px;
  font-size: 11px;
  line-height: 1.3;
  cursor: pointer;
}
.mm-fold-pop__expand:hover {
  border-color: var(--accent, #2563eb);
  background: color-mix(in srgb, var(--accent, #2563eb) 10%, var(--bg));
}
.mm-fold-pop__body {
  max-height: 248px;
  overflow: auto;
  padding: 6px 4px;
}
.mm-fold-pop__row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
  cursor: pointer;
}
.mm-fold-pop__row:hover {
  background: var(--fill-1, rgba(127, 127, 127, 0.1));
}
.mm-fold-pop__row.is-done .mm-fold-pop__label {
  text-decoration: line-through;
  opacity: 0.65;
}
.mm-fold-pop__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent, #2563eb);
  flex: 0 0 auto;
}
.mm-fold-pop__check {
  font-size: 12px;
  line-height: 1;
  flex: 0 0 auto;
}
.mm-fold-pop__label {
  flex: 1 0 auto;
}
.mm-fold-pop__sub {
  flex: 0 0 auto;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--fill-1, rgba(127, 127, 127, 0.14));
  color: var(--text-muted, var(--text-3, #6b7280));
  font-size: 10.5px;
  font-weight: 600;
}
</style>
