import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planDailyNoteMoves } from './daily-notes.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '../..');

describe('#850 — organize flat daily notes into year/month folders', () => {
  it('maps flat YYYY-MM-DD.md notes onto the year/month layout', () => {
    const moves = planDailyNoteMoves(
      [
        { name: '2026-12-08.md', isDir: false },
        { name: '2026-01-02.md', isDir: false },
        { name: 'Meeting.md', isDir: false },
        { name: '2026-13-01.md', isDir: false },
        { name: '2026-02-30.md', isDir: false },
        { name: '2026', isDir: true },
      ],
      'YYYY/MM/YYYY-MM-DD.md',
    );
    assert.deepEqual(moves, [
      { from: '2026-12-08.md', to: '2026/12/2026-12-08.md' },
      { from: '2026-01-02.md', to: '2026/01/2026-01-02.md' },
    ]);
  });

  it('supports year-only folders and leaves a flat format alone', () => {
    const entries = [{ name: '2026-12-08.md', isDir: false }];
    assert.deepEqual(planDailyNoteMoves(entries, 'YYYY/YYYY-MM-DD.md'), [
      { from: '2026-12-08.md', to: '2026/2026-12-08.md' },
    ]);
    assert.deepEqual(planDailyNoteMoves(entries, 'YYYY-MM-DD.md'), []);
  });

  it('wires the startup tidy, Settings button, and one-time format migration', () => {
    const appVue = fs.readFileSync(path.join(APP_ROOT, 'src/App.vue'), 'utf8');
    assert.match(appVue, /organizeDailyNotes/);

    const settingsVue = fs.readFileSync(path.join(APP_ROOT, 'src/components/SettingsPanel.vue'), 'utf8');
    assert.match(settingsVue, /organizeDailyNotes/);
    assert.match(settingsVue, /dailyNotesOrganize/);

    const store = fs.readFileSync(path.join(APP_ROOT, 'src/stores/settings.ts'), 'utf8');
    assert.match(store, /dailyNotesLayoutMigrated/);
    assert.match(store, /parsed\.dailyNotesFormat \?\? ''\)\.trim\(\) === 'YYYY-MM-DD\.md'/);

    const composable = fs.readFileSync(
      path.join(APP_ROOT, 'src/composables/useDailyNotes.ts'),
      'utf8',
    );
    assert.match(composable, /fs_rename/);
    assert.match(composable, /fs_create_dir/);
    assert.match(composable, /planDailyNoteMoves/);
    assert.match(composable, /sync_mark_pending_push/);
    assert.match(composable, /solomd:workspace-mutated/);
    assert.match(appVue, /solomd:startup-sync-settled/);
  });
});
