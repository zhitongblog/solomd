import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModeSystemPrompt,
  buildQuickModelOptions,
  detectAtMentionQuery,
  extractApplicableMarkdown,
  filterMentionCandidates,
  formatAssistantDisplayMarkdown,
  stripReasoningBlocks,
} from './ai-assistant.ts';
import { renderMarkdown } from './markdown.ts';

describe('ai-assistant (#849)', () => {
  it('strips <think> and <thinking> reasoning blocks before applying to note', () => {
    const raw = '<think>\nLet me analyze the tone first...\n</think>\n\n# 润色后的标题\n\n正文内容。';
    assert.equal(stripReasoningBlocks(raw), '# 润色后的标题\n\n正文内容。');
    assert.equal(stripReasoningBlocks('<think>still thinking...'), '');
  });

  it('formats <think> blocks as collapsible <details class="agent-think"> cards', () => {
    const streaming = '<think>\n正在构思大纲...';
    const liveHtmlMd = formatAssistantDisplayMarkdown(streaming, true);
    assert.ok(liveHtmlMd.includes('<details class="agent-think" open>'));
    assert.ok(liveHtmlMd.includes('💭 正在思考…'));

    const finished = '<think>\n先梳理结构\n</think>\n\n## 最终方案';
    const doneHtmlMd = formatAssistantDisplayMarkdown(finished, true);
    assert.ok(doneHtmlMd.includes('<details class="agent-think">'));
    assert.ok(!doneHtmlMd.includes('open>'));
    assert.ok(doneHtmlMd.includes('## 最终方案'));
  });

  it('unwraps a single outer markdown fence in Edit mode without breaking internal code blocks', () => {
    const wrapped = '```markdown\n## 章节一\n\n更新后的段落。\n```';
    assert.equal(
      extractApplicableMarkdown(wrapped, true),
      '## 章节一\n\n更新后的段落。',
    );

    // Two separate fenced blocks must NOT be unwrapped
    const twoBlocks = '```markdown\nA\n```\n\n中间说明\n\n```markdown\nB\n```';
    assert.equal(extractApplicableMarkdown(twoBlocks, true), twoBlocks);
  });

  it('builds quick model options combining saved profiles and configured providers', () => {
    const opts = buildQuickModelOptions({
      savedProfiles: [
        {
          id: 'p1',
          name: 'Claude 润色',
          provider: 'anthropic',
          apiFormat: 'anthropic',
          model: 'claude-sonnet-4-6',
        },
        {
          id: 'p2',
          name: '内网 DeepSeek',
          provider: 'openai-compat',
          apiFormat: 'openai',
          model: 'deepseek-r1',
          baseUrl: 'http://10.0.0.8:8000/v1',
          keySlot: 'compat-lan',
        },
      ],
      activeProvider: 'openai',
      activeModel: 'gpt-5.4-mini',
      activeBaseUrl: '',
      activeProfileId: '',
      aiModels: { openai: 'gpt-5.4-mini', deepseek: 'deepseek-v3.2' },
      aiBaseUrls: {},
      hasKeyByProvider: { openai: true, deepseek: true, gemini: false },
      ollamaAvailable: true,
    });

    const keys = opts.map((o) => o.key);
    assert.ok(keys.includes('profile:p1'));
    assert.ok(keys.includes('profile:p2'));
    assert.ok(keys.includes('provider:openai'));
    assert.ok(keys.includes('provider:deepseek'));
    assert.ok(keys.includes('provider:ollama'));
    assert.ok(!keys.includes('provider:gemini'));
  });

  it('detects @note mention queries without triggering on email addresses', () => {
    assert.deepEqual(detectAtMentionQuery('请总结 @架构设计', 9), {
      start: 4,
      end: 9,
      query: '架构设计',
    });
    assert.deepEqual(detectAtMentionQuery('@', 1), {
      start: 0,
      end: 1,
      query: '',
    });
    assert.equal(detectAtMentionQuery('联系 foo@example.com 确认', 18), null);
  });

  it('filters and ranks workspace mention candidates', () => {
    const entries = [
      { path: '/vault/daily/2026-12-13.md', name: '2026-12-13.md', stem: '2026-12-13', title: '日报' },
      { path: '/vault/arch.md', name: 'arch.md', stem: '架构设计', title: '系统架构设计' },
      { path: '/vault/arch-old.md', name: 'arch-old.md', stem: '旧版架构归档', title: null },
    ];
    const hits = filterMentionCandidates(entries, '架构', new Set(['/vault/daily/2026-12-13.md']));
    assert.equal(hits.length, 2);
    assert.equal(hits[0].stem, '架构设计');
  });

  it('generates distinct system prompt instructions for ask / edit / agent modes', () => {
    assert.match(buildModeSystemPrompt('edit', true), /EDIT SELECTION/);
    assert.match(buildModeSystemPrompt('ask', false), /ASK \(Q&A\)/);
    assert.match(buildModeSystemPrompt('agent', false), /AGENT/);
  });
});

describe('markdown data-source-line accuracy across inline HTML blocks (#864)', () => {
  it('keeps data-source-line aligned with original source lines after multiple HTML blocks', () => {
    const doc = [
      '# 标题',                       // line 0
      '',                             // line 1
      '<div class="card">卡片一</div>', // line 2
      '',                             // line 3
      '## 第二节',                     // line 4
      '',                             // line 5
      '<div class="box">',            // line 6
      '  <p>内嵌段落</p>',             // line 7
      '</div>',                       // line 8
      '',                             // line 9
      '末尾正文段落',                   // line 10
    ].join('\n');

    const html = renderMarkdown(doc);
    assert.match(html, /<h1[^>]*data-source-line="1"/);
    assert.match(html, /<div data-source-line="3">/);
    assert.match(html, /<h2[^>]*data-source-line="5"/);
    assert.match(html, /<div data-source-line="7">/);
    assert.match(html, /<p data-source-line="8">内嵌段落<\/p>/);
    assert.match(html, /<p[^>]*data-source-line="11"[^>]*>末尾正文段落<\/p>/);
  });
});
