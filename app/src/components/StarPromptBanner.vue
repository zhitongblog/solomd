<script setup lang="ts">
import { computed } from 'vue';
import { useSettingsStore } from '../stores/settings';
import { useI18n } from '../i18n';
import { IS_APP_STORE_BUILD } from '../lib/app-build';
import { shouldShowStarBanner } from '../lib/star-prompt';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  (e: 'star'): void;
  (e: 'dismiss'): void;
}>();

const settings = useSettingsStore();
const { t } = useI18n();

const visible = computed(() =>
  shouldShowStarBanner({
    open: props.open,
    isAppStoreBuild: IS_APP_STORE_BUILD,
    telemetryNoticeAck: settings.telemetryNoticeAck,
  }),
);
</script>

<template>
  <!-- Quiet one-line banner shown once to returning non-App-Store users after
       TelemetryBanner has been acknowledged. Never auto-dismisses unseen;
       permanently dismissed on either click. -->
  <div v-if="visible" class="star-banner" role="region" :aria-label="t('starPrompt.action')">
    <div class="star-banner__text">{{ t('starPrompt.message') }}</div>
    <div class="star-banner__actions">
      <button type="button" class="star-banner__btn" @click="emit('dismiss')">
        {{ t('starPrompt.dismiss') }}
      </button>
      <button
        type="button"
        class="star-banner__btn star-banner__btn--primary"
        @click="emit('star')"
      >
        {{ t('starPrompt.action') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.star-banner {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 36px;
  box-sizing: border-box;
  padding: 4px 8px 4px 16px;
  background: var(--bg-sidebar);
  border-bottom: var(--bd-hair);
  font-size: 12px;
  color: var(--text-2);
}
.star-banner__text {
  flex: 1;
  min-width: 0;
  line-height: 1.4;
}
.star-banner__actions {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}
.star-banner__btn {
  height: 28px;
  padding: 0 10px;
  font: inherit;
  font-size: 12px;
  font-weight: 560;
  border: 0;
  background: transparent;
  color: var(--text-2);
  border-radius: var(--r-sm);
  cursor: default;
}
.star-banner__btn:hover {
  background: var(--fill-1);
  color: var(--text);
}
.star-banner__btn:focus-visible {
  outline: none;
  box-shadow: var(--ring);
}
.star-banner__btn--primary,
.star-banner__btn--primary:hover {
  background: var(--accent-strong);
  color: var(--accent-strong-fg);
}
.star-banner__btn--primary:hover {
  filter: brightness(1.06);
}
@media (max-width: 640px) {
  .star-banner {
    flex-wrap: wrap;
    gap: 6px 10px;
    padding: 6px 10px 6px 14px;
  }
  .star-banner__text {
    flex-basis: 100%;
  }
  .star-banner__actions {
    margin-left: auto;
  }
  .star-banner__btn {
    height: 36px;
    padding: 0 12px;
  }
}
@media (pointer: coarse) {
  .star-banner__btn {
    min-height: 44px;
    padding: 0 14px;
  }
}
</style>
