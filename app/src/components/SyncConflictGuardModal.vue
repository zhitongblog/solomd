<template>
  <DsModal
    v-if="current"
    :model-value="true"
    width="660px"
    @update:model-value="onBackdropOrEsc"
  >
    <template #header>
      <div class="scg__header">
        <span class="scg__warn-icon" aria-hidden="true">⚠</span>
        <span class="scg__title">{{ current.title }}</span>
      </div>
    </template>

    <div class="scg__body">
      <div class="scg__banner scg__banner--error">
        {{ parsed.headline }}
      </div>
      <div class="scg__banner scg__banner--advice">
        {{ parsed.advice }}
      </div>

      <div v-if="parsed.items.length > 0" class="scg__table-wrap">
        <table class="scg__table">
          <thead>
            <tr>
              <th class="scg__col-reason">{{ current.isZh ? '冲突原因' : 'Reason' }}</th>
              <th class="scg__col-path">{{ current.isZh ? '文件(夹)路径' : 'File / Folder Path' }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(item, idx) in parsed.items" :key="idx">
              <td class="scg__col-reason">
                <span class="scg__reason-pill">{{ item.reason }}</span>
              </td>
              <td class="scg__col-path">
                <span class="scg__path-text">{{ item.path }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="parsed.footerNote" class="scg__note">{{ parsed.footerNote }}</p>
      <p class="scg__question">{{ current.question }}</p>
    </div>

    <template #footer>
      <div class="scg__footer">
        <button type="button" class="scg__btn scg__btn--primary" @click="finish(true)">
          {{ current.okLabel }}
        </button>
        <button type="button" class="scg__btn" @click="finish(false)">
          {{ current.cancelLabel }}
        </button>
      </div>
    </template>
  </DsModal>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { DsModal } from '../ui';
import {
  parseConflictWarningMessage,
  registerSyncConflictGuardHost,
  type SyncConflictGuardRequest,
} from '../lib/conflict-warning';

interface PendingGuard {
  req: SyncConflictGuardRequest;
  resolve: (accepted: boolean) => void;
}

const pending = ref<PendingGuard | null>(null);
const current = computed(() => pending.value?.req ?? null);
const parsed = computed(() =>
  current.value
    ? parseConflictWarningMessage(
        current.value.rawMessage,
        current.value.isZh,
        current.value.targetPath,
      )
    : { headline: '', advice: '', items: [], footerNote: '' },
);

function finish(accepted: boolean) {
  const cur = pending.value;
  if (!cur) return;
  pending.value = null;
  cur.resolve(accepted);
}

function onBackdropOrEsc(open: boolean) {
  if (!open) finish(false);
}

onMounted(() => {
  registerSyncConflictGuardHost((req) => {
    if (pending.value) {
      pending.value.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      pending.value = { req, resolve };
    });
  });
});

onBeforeUnmount(() => {
  registerSyncConflictGuardHost(null);
  if (pending.value) {
    pending.value.resolve(false);
    pending.value = null;
  }
});
</script>

<style scoped>
.scg__header {
  display: flex;
  align-items: center;
  gap: 8px;
}
.scg__warn-icon {
  color: #d97706;
  font-size: 16px;
  line-height: 1;
}
.scg__title {
  font-size: 14px;
  font-weight: 700;
  color: var(--text);
}
.scg__body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.scg__banner {
  padding: 9px 12px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
}
.scg__banner--error {
  background: color-mix(in srgb, #dc2626 14%, var(--bg));
  color: #dc2626;
  border: 1px solid color-mix(in srgb, #dc2626 28%, transparent);
}
.scg__banner--advice {
  background: color-mix(in srgb, #d97706 11%, var(--bg-soft, var(--bg)));
  color: #c2410c;
  border: 1px solid color-mix(in srgb, #d97706 24%, transparent);
}
:global([data-theme='dark']) .scg__banner--error {
  color: #fca5a5;
}
:global([data-theme='dark']) .scg__banner--advice {
  color: #fdba74;
}
.scg__table-wrap {
  max-height: 240px;
  overflow-y: auto;
  overflow-x: hidden;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
}
.scg__table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  text-align: left;
}
.scg__table thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--bg-soft, var(--bg-elevated, var(--bg)));
  color: var(--text);
  font-weight: 600;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
}
.scg__table tbody td {
  padding: 8px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
  vertical-align: top;
}
.scg__table tbody tr:last-child td {
  border-bottom: none;
}
.scg__col-reason {
  width: 165px;
  white-space: nowrap;
}
.scg__reason-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  background: color-mix(in srgb, #dc2626 12%, transparent);
  color: #dc2626;
}
:global([data-theme='dark']) .scg__reason-pill {
  color: #fca5a5;
}
.scg__path-text {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text);
  word-break: break-all;
  user-select: text;
}
.scg__note {
  margin: 0;
  font-size: 12px;
  color: var(--text-2);
}
.scg__question {
  margin: 2px 0 0;
  font-size: 13px;
  font-weight: 700;
  color: #15803d;
}
:global([data-theme='dark']) .scg__question {
  color: #4ade80;
}
.scg__footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
.scg__btn {
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
.scg__btn:hover {
  border-color: var(--accent);
}
.scg__btn--primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.scg__btn--primary:hover {
  filter: brightness(1.06);
}
</style>
