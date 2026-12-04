import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preprocessMarkdown, renderMarkdown } from './markdown.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appSrc = resolve(__dirname, '..');

describe('#793 — GFM tables render reliably in Split/Preview after lists and headings', () => {
  const userTable = [
    '| 阶段 | 日期 | 交付物 | 验收点 |',
    '| --- | --- | --- | --- |',
    '| **A 底座与契约** | 2026-12-07 ~ 12-10 | E10 接口授权清单 + 字段映射表；**抄送节点配置 + 4 项抄送验证**；`AiPreAuditGateway` + `OcrGateway` | **抄送待办能取到 requestId、且「需批注」不阻塞归档** |',
    '| **B 旁路编排** | 2026-12-11 ~ 12-18 | 三个领域包 + 三张表；**双熔断器**；单元测试 | 用 Mock 跑通旁路；**停掉 Mock 服务，E10 流程仍全程正常** |',
  ].join('\n');

  it('renders a top-level table after a two-digit ordered list (10.) + blank line + heading as <table>, not an indented code block', () => {
    const md = `10. 前期准备事项\n\n## 排期计划\n\n${userTable}`;
    const pre = preprocessMarkdown(md);
    const headerLine = pre.split('\n').find((l) => l.includes('交付物'));
    assert.equal(headerLine?.startsWith('| '), true, `top-level table must not be indented: ${JSON.stringify(headerLine)}`);

    const html = renderMarkdown(md);
    assert.match(html, /<table\b/);
    assert.doesNotMatch(html, /<pre[^>]*><code[^>]*>\|\s*阶段/);
  });

  it('renders a column-0 table placed immediately below bullet or ordered list items without a blank line', () => {
    for (const prefix of ['- 列表条目', '1. 第一条', '10. 第十条']) {
      const html = renderMarkdown(`${prefix}\n${userTable}`);
      assert.match(html, /<table\b/, `failed for prefix: ${prefix}`);
      assert.match(html, /<th>交付物<\/th>|<th[^>]*>交付物<\/th>/);
    }
  });

  it('keeps genuinely indented tables nested inside a list item', () => {
    const md = [
      '10. 列表内嵌表格',
      '  | 阶段 | 日期 |',
      '  | --- | --- |',
      '  | A | 12-07 |',
    ].join('\n');
    const html = renderMarkdown(md);
    assert.match(html, /<ol[^>]*>[\s\S]*<li[^>]*>[\s\S]*<table\b/);
  });
});

describe('#791 — Active-line highlight height consistency & table cell vertical centering', () => {
  it('activeLineExtension paints highlight excluding --cm-line-para-pad so blank-line neighbors share identical bar height', () => {
    const themesTs = readFileSync(resolve(appSrc, 'lib/themes.ts'), 'utf8');
    const editorVue = readFileSync(resolve(appSrc, 'components/Editor.vue'), 'utf8');
    assert.match(themesTs, /backgroundSize:\s*'100% calc\(100% - var\(--cm-line-para-pad, 0px\)\)'/);
    assert.match(editorVue, /'--cm-line-para-pad':\s*`\$\{paraPadEm\}em`/);
    assert.match(editorVue, /--cm-line-para-pad:\s*calc\(var\(--paragraph-spacing,\s*0\.9em\)\s*\*\s*0\.45\)/);
  });

  it('table cell empty-row struts avoid inline-block + overflow:hidden baseline shift and vertically center cells', () => {
    const targets = [
      'lib/cm-live-blocks.ts',
      'components/Editor.vue',
      'components/Preview.vue',
      'lib/html-export.ts',
      'lib/image-export.ts',
      'lib/pdf-export.ts',
    ];
    for (const rel of targets) {
      const src = readFileSync(resolve(appSrc, rel), 'utf8');
      // No `th::after`/`td::after` rule should use `display: inline-block` + `overflow: hidden`
      assert.doesNotMatch(
        src,
        /td::after[\s\S]{0,160}display:\s*'?inline-block'?[\s\S]{0,120}overflow:\s*'?hidden'?/,
        `${rel} still uses inline-block + overflow:hidden on td::after`,
      );
      assert.match(
        src,
        /vertical-?align['"]?:\s*'?middle'?/i,
        `${rel} should set vertical-align: middle on table cells`,
      );
    }
  });
});
