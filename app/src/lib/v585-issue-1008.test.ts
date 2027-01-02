import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const APP_SRC = path.resolve(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(APP_SRC, rel), 'utf8');

test('#1008: FormatBar format button does not reuse the AI rewrite sparkle icon', () => {
  const fbar = read('components/FormatBar.vue');
  const sparkle = fbar.indexOf('name="sparkle"');
  assert.equal(sparkle, -1, 'FormatBar must not render the sparkle icon used by AI rewrite');

  const formatMarkdownBtn = fbar.slice(fbar.indexOf("command('format.markdown')"));
  const icon = /<Icon name="([^"]+)"/.exec(formatMarkdownBtn.slice(0, 200));
  assert.ok(icon, 'format.markdown button must render an icon');
  assert.equal(icon[1], 'ruler', 'format button should use the ruler icon');

  const icons = read('components/Icons.vue');
  assert.match(icons, /name === 'ruler'/, 'Icons.vue must define the ruler icon');

  // AI rewrite keeps its sparkle icon in the selection bubble.
  const bubble = read('components/SelectionBubble.vue');
  assert.match(bubble, /data-kind="ai"[\s\S]*?<Icon name="sparkle"/);
});

test('#1008: Format Markdown toasts are localized in Chinese', () => {
  const cmds = read('composables/useCommands.ts');
  const block = cmds.slice(cmds.indexOf("id: 'format.markdown'"));
  const end = block.indexOf('\n    },');
  const src = block.slice(0, end);

  assert.match(src, /settings\.language === 'zh'/);
  for (const en of [
    'Format works on Markdown files only',
    'The document changed while formatting — run Format again',
    'Already formatted',
    'Formatted',
    'Format failed — check syntax',
  ]) {
    const idx = src.indexOf(`'${en}'`);
    assert.ok(idx > 0, `missing toast "${en}"`);
    assert.match(
      src.slice(Math.max(0, idx - 120), idx),
      /zh\s*\?\s*'/,
      `toast "${en}" must have a Chinese translation`,
    );
  }
});
