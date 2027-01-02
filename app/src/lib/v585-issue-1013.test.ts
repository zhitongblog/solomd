/**
 * Regression tests for #1013 — auto-generate a publish summary with AI when
 * the note has no frontmatter summary, plus the manual "AI summary" button.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  extractNotePublishMeta,
  extractSummarySource,
  normalizeAiSummary,
  SUMMARY_INPUT_LIMIT,
} from './publish-pipeline.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = path.resolve(__dirname, '..');

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(APP_SRC, rel), 'utf8');
}

describe('#1013 — AI-generated publish summary', () => {
  it('flags frontmatter summaries as explicit and body truncation as fallback', () => {
    const withFm = extractNotePublishMeta('---\ntitle: T\nsummary: Hand written\n---\nBody text');
    assert.equal(withFm.hasExplicitSummary, true);
    assert.equal(withFm.summary, 'Hand written');

    const withoutFm = extractNotePublishMeta('# Heading\n\n' + 'long body '.repeat(40));
    assert.equal(withoutFm.hasExplicitSummary, false);
    assert.ok(withoutFm.summary.length > 0 && withoutFm.summary.length <= 140);
  });

  it('extracts plain summary source stripped of markdown/frontmatter and capped', () => {
    const md = '---\ntitle: T\n---\n# Heading\n\nSome **bold** text and `code`.\n\n```js\nconst x = 1;\n```\n';
    const src = extractSummarySource(md);
    assert.ok(src.startsWith('Heading Some bold text and code.'));
    assert.ok(!src.includes('---'));
    assert.ok(!src.includes('**'));
    assert.ok(extractSummarySource('a'.repeat(SUMMARY_INPUT_LIMIT + 500)).length === SUMMARY_INPUT_LIMIT);
    assert.equal(extractSummarySource('   \n '), '');
  });

  it('normalizes noisy model output into a single summary line', () => {
    assert.equal(normalizeAiSummary('<think>plan</think>\n"Summary: A short take."'), 'A short take.');
    assert.equal(normalizeAiSummary('```text\n摘要： 中文总结\n```'), '中文总结');
    assert.equal(normalizeAiSummary('  “Quoted take”  '), 'Quoted take');
    assert.equal(normalizeAiSummary('line one\n  line two'), 'line one line two');
  });

  it('wires auto-generation and the manual button in PublishModal', () => {
    const modal = readSrc('components/PublishModal.vue');
    assert.match(modal, /hasExplicitSummary/);
    assert.match(modal, /generateSummaryFromAi/);
    assert.match(modal, /aiSummaryAvailable/);
    assert.match(modal, /t\('publish\.summaryField'\)/);
    assert.match(modal, /AI 生成摘要|AI summary/);
    assert.match(modal, /solomd:\/\/ai-done/);
    assert.match(modal, /ai_rewrite/);
    assert.ok(!modal.includes('settings.theme === \'dark\''));
  });
});
