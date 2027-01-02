import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPO_ROOT = path.resolve(APP_ROOT, '..');
const read = (rel: string) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

describe('#1009 — Restore session & per-workspace tabs visible under documented wording', () => {
  it('groups both toggles in one Advanced card titled with the documented phrase', () => {
    const panel = read('app/src/components/SettingsPanel.vue');
    assert.ok(panel.includes('恢复会话与按工作区记住标签页'), 'zh group title must match docs wording');
    assert.ok(panel.includes('Restore session & per-workspace tabs'), 'en group title must match docs wording');

    const section = panel.match(
      /<section data-cat="advanced">\s*<h3 class="settings__group-title">[\s\S]*?:checked="settings\.restoreSession"[\s\S]*?:checked="settings\.perWorkspaceTabs"[\s\S]*?<\/section>/,
    );
    assert.ok(section, 'restoreSession and perWorkspaceTabs must share one Advanced section with the group heading');
    assert.equal((panel.match(/:checked="settings\.restoreSession"/g) ?? []).length, 1);
    assert.equal((panel.match(/:checked="settings\.perWorkspaceTabs"/g) ?? []).length, 1);
  });

  it('Advanced category visibility CSS shows the section when Advanced is active', () => {
    const panel = read('app/src/components/SettingsPanel.vue');
    assert.match(panel, /\.settings__body\[data-active-cat="advanced"\] > \[data-cat="advanced"\]/);
    assert.match(panel, /\.settings__body\[data-active-cat="advanced"\] > section\[data-cat="advanced"\]/);
  });

  it('zh/en docs point to Settings → Advanced', () => {
    assert.ok(read('web/src/docs-content/zh/settings.astro').includes('恢复会话与按工作区记住标签页</strong>（设置 → 高级）'));
    assert.ok(read('web/src/docs-content/en/settings.astro').includes('Restore session &amp; per-workspace tabs</strong> (Settings → Advanced)'));
  });
});
