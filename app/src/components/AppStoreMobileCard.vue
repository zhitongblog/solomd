<script setup lang="ts">
import { computed, ref } from 'vue';
import { openUrl } from '@tauri-apps/plugin-opener';
import { isMobile } from '../lib/platform';
import { useSettingsStore } from '../stores/settings';

const DISMISS_KEY = 'solomd.dismissed.appstore-sync-card';
const APP_STORE_SYNC_URL = 'https://apps.apple.com/app/id6762498874?ct=solomd-desktop-sync&mt=8';

const settings = useSettingsStore();
const isZh = computed(() => settings.language === 'zh');

function readDismissed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

const dismissed = ref(readDismissed());
const visible = computed(() => !isMobile() && !dismissed.value);

function dismissCard() {
  dismissed.value = true;
  try {
    localStorage.setItem(DISMISS_KEY, '1');
  } catch {
    /* ignore */
  }
}

async function openAppStore() {
  try {
    await openUrl(APP_STORE_SYNC_URL);
  } catch {
    if (typeof window !== 'undefined') {
      window.open(APP_STORE_SYNC_URL, '_blank', 'noopener');
    }
  }
}
</script>

<template>
  <div v-if="visible" class="appstore-card">
    <div class="appstore-card__qr" :title="APP_STORE_SYNC_URL">
      <!-- Offline ISO/IEC 18004 QR SVG for https://apps.apple.com/app/id6762498874?ct=solomd-desktop-sync&mt=8 -->
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 41 41" width="84" height="84" shape-rendering="crispEdges" role="img" :aria-label="isZh ? 'App Store 下载二维码' : 'App Store QR code'">
        <path fill="#ffffff" d="M0 0h41v41H0z" />
        <path stroke="#000000" d="M2 2.5h7m2 0h1m2 0h1m2 0h2m1 0h1m1 0h3m1 0h1m3 0h1m1 0h7M2 3.5h1m5 0h1m4 0h2m4 0h1m1 0h1m1 0h1m8 0h1m5 0h1M2 4.5h1m1 0h3m1 0h1m1 0h1m1 0h1m2 0h1m1 0h2m2 0h3m2 0h1m3 0h1m1 0h1m1 0h3m1 0h1M2 5.5h1m1 0h3m1 0h1m1 0h1m1 0h1m2 0h2m1 0h2m1 0h2m1 0h1m2 0h4m1 0h1m1 0h3m1 0h1M2 6.5h1m1 0h3m1 0h1m1 0h3m3 0h2m3 0h2m1 0h2m4 0h1m1 0h1m1 0h3m1 0h1M2 7.5h1m5 0h1m1 0h1m1 0h1m3 0h3m1 0h1m3 0h1m2 0h3m2 0h1m5 0h1M2 8.5h7m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h1m1 0h7M10 9.5h2m2 0h1m1 0h2m3 0h2m3 0h1m2 0h1M2 10.5h1m1 0h5m2 0h1m8 0h5m1 0h2m1 0h2m1 0h5M2 11.5h1m2 0h1m3 0h1m1 0h3m1 0h4m4 0h1m3 0h3m1 0h1m2 0h1m2 0h1M2 12.5h2m2 0h1m1 0h3m3 0h3m5 0h2m1 0h2m1 0h1m1 0h1m1 0h1m1 0h5M2 13.5h1m4 0h1m2 0h2m3 0h2m1 0h1m1 0h1m2 0h1m1 0h1m4 0h4m2 0h1m1 0h1M2 14.5h1m3 0h3m3 0h2m1 0h1m2 0h1m3 0h1m2 0h8m1 0h1m2 0h2M2 15.5h1m1 0h1m2 0h1m1 0h2m2 0h3m3 0h3m1 0h1m1 0h1m4 0h2m1 0h1m3 0h1M2 16.5h1m1 0h1m1 0h1m1 0h1m1 0h2m4 0h4m3 0h1m3 0h1m1 0h7m1 0h1M2 17.5h1m1 0h1m4 0h1m1 0h1m1 0h1m4 0h3m1 0h4m3 0h1m1 0h1m1 0h2M3 18.5h6m1 0h1m2 0h6m4 0h1m1 0h10m1 0h3M2 19.5h2m1 0h3m1 0h3m1 0h5m2 0h1m1 0h1m1 0h1m1 0h1m5 0h1m4 0h1M2 20.5h4m2 0h1m1 0h1m4 0h1m1 0h2m1 0h2m2 0h1m1 0h1m1 0h3m1 0h7M4 21.5h2m1 0h1m3 0h1m5 0h1m1 0h1m1 0h4m1 0h1m1 0h1m1 0h1m1 0h2m4 0h1M3 22.5h1m2 0h3m1 0h1m3 0h1m2 0h2m2 0h1m2 0h1m1 0h2m1 0h1m1 0h2m1 0h2M6 23.5h2m1 0h1m2 0h2m3 0h2m1 0h2m3 0h2m3 0h2m3 0h1m2 0h1M2 24.5h7m1 0h3m2 0h1m2 0h1m1 0h2m2 0h1m2 0h3m1 0h5m1 0h1M4 25.5h3m3 0h4m2 0h1m4 0h1m5 0h1m2 0h1m2 0h2M2 26.5h4m2 0h1m3 0h1m1 0h4m2 0h7m1 0h1m1 0h2m1 0h1m2 0h3M2 27.5h1m1 0h2m3 0h4m4 0h2m7 0h6m1 0h1m1 0h1M2 28.5h1m1 0h1m1 0h1m1 0h1m2 0h1m2 0h2m3 0h2m1 0h2m1 0h1m1 0h2m3 0h1m1 0h5M2 29.5h1m1 0h1m4 0h1m3 0h2m3 0h2m3 0h4m5 0h2m2 0h3M2 30.5h1m2 0h2m1 0h3m2 0h1m2 0h1m2 0h1m4 0h1m1 0h9m2 0h1M10 31.5h1m1 0h3m1 0h4m1 0h1m1 0h1m1 0h1m3 0h2m3 0h2m1 0h1M2 32.5h7m8 0h3m3 0h1m3 0h2m1 0h1m1 0h1m1 0h1m1 0h2M2 33.5h1m5 0h1m1 0h3m2 0h1m2 0h3m2 0h3m2 0h3m3 0h2M2 34.5h1m1 0h3m1 0h1m1 0h1m2 0h1m3 0h2m4 0h1m1 0h1m2 0h7m1 0h3M2 35.5h1m1 0h3m1 0h1m1 0h1m1 0h1m3 0h2m2 0h1m1 0h3m5 0h3m1 0h1m2 0h2M2 36.5h1m1 0h3m1 0h1m1 0h1m2 0h3m1 0h3m1 0h1m1 0h3m1 0h1m1 0h1m1 0h1m3 0h2m1 0h1M2 37.5h1m5 0h1m3 0h1m4 0h1m2 0h4m1 0h2m1 0h2m1 0h2m1 0h1m3 0h1M2 38.5h7m1 0h3m1 0h2m1 0h7m2 0h4m1 0h1m2 0h2m1 0h2" />
      </svg>
    </div>
    <div class="appstore-card__body">
      <div class="appstore-card__head">
        <span class="appstore-card__title">
          {{ isZh ? '📱 在 iPhone / iPad 上同步阅读和编辑' : '📱 Sync & Edit on iPhone / iPad' }}
        </span>
        <button
          type="button"
          class="appstore-card__close"
          :title="isZh ? '不再显示' : 'Dismiss'"
          :aria-label="isZh ? '不再显示' : 'Dismiss'"
          @click="dismissCard"
        >
          ×
        </button>
      </div>
      <p class="appstore-card__desc">
        {{
          isZh
            ? '微信或相机扫码前往 App Store 免费安装 SoloMD，登录同一网盘 / WebDAV 即可与电脑无缝同步。'
            : 'Scan with your iPhone or iPad to install SoloMD free from the App Store and sync the same vault seamlessly.'
        }}
      </p>
      <div class="appstore-card__actions">
        <button type="button" class="appstore-card__btn" @click="openAppStore">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true">
            <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.33c.64-.78 1.08-1.86.96-2.94-.93.04-2.06.62-2.72 1.4-.58.68-1.1 1.79-.96 2.84 1.04.08 2.09-.52 2.72-1.3Z" />
          </svg>
          {{ isZh ? '打开 App Store' : 'Open App Store' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.appstore-card {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-top: 16px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: color-mix(in srgb, var(--bg-elev, var(--bg-soft)) 75%, transparent);
}
.appstore-card__qr {
  flex-shrink: 0;
  width: 88px;
  height: 88px;
  padding: 2px;
  border-radius: 8px;
  background: #ffffff;
  border: 1px solid rgba(0, 0, 0, 0.08);
  display: flex;
  align-items: center;
  justify-content: center;
}
.appstore-card__body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.appstore-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.appstore-card__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fg);
}
.appstore-card__close {
  border: none;
  background: transparent;
  color: var(--text-faint, var(--text-muted));
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 5px;
  border-radius: 4px;
}
.appstore-card__close:hover {
  color: var(--fg);
  background: var(--bg-hover, rgba(128, 128, 128, 0.12));
}
.appstore-card__desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
}
.appstore-card__actions {
  margin-top: 2px;
}
.appstore-card__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}
.appstore-card__btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}
</style>
