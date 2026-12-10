import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  expandNoteEmbedsInMarkdown,
  extractBlockSlice,
  extractEmbeddedMarkdown,
  extractHeadingSection,
  isNoteEmbedTarget,
  loadNoteEmbed,
  parseNoteEmbed,
  resolveEmbedCandidatePaths,
  stripYamlFrontmatter,
  type EmbedIndexEntry,
  type NoteFileReader,
} from './note-embed.ts';
import { renderMarkdown } from './markdown.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_SRC = path.resolve(__dirname, '..');

describe('#837 Obsidian note & block embed parsing and extraction', () => {
  it('classifies note/block embeds vs image attachment embeds accurately', () => {
    assert.equal(isNoteEmbedTarget('B'), true);
    assert.equal(isNoteEmbedTarget('B#^id123'), true);
    assert.equal(isNoteEmbedTarget('B#第一章'), true);
    assert.equal(isNoteEmbedTarget('E:/docs/B.md'), true);
    assert.equal(isNoteEmbedTarget('E:/docs/B.md#^blk1'), true);
    assert.equal(isNoteEmbedTarget('#本地标题'), true);
    assert.equal(isNoteEmbedTarget('#^local-id'), true);
    assert.equal(isNoteEmbedTarget('folder/B|自定义标题'), true);

    // Image embeds must stay handled by image_extended / ImageWidget
    assert.equal(isNoteEmbedTarget('photo.png'), false);
    assert.equal(isNoteEmbedTarget('assets/cover.JPG|400'), false);
    assert.equal(isNoteEmbedTarget('diagram.webp'), false);
    assert.equal(isNoteEmbedTarget('icon.svg'), false);
    assert.equal(isNoteEmbedTarget(''), false);
  });

  it('parses target, heading, blockId, alias, and display label', () => {
    const whole = parseNoteEmbed('folder/SubNote.md');
    assert.ok(whole);
    assert.equal(whole.target, 'folder/SubNote.md');
    assert.equal(whole.display, 'SubNote');

    const block = parseNoteEmbed('B#^block-01');
    assert.ok(block);
    assert.equal(block.target, 'B');
    assert.equal(block.heading, '^block-01');
    assert.equal(block.blockId, 'block-01');
    assert.equal(block.display, 'B › ^block-01');

    const aliased = parseNoteEmbed('E:/vault/B.md#核心结论|摘要');
    assert.ok(aliased);
    assert.equal(aliased.isAbsolutePath, true);
    assert.equal(aliased.heading, '核心结论');
    assert.equal(aliased.alias, '摘要');
    assert.equal(aliased.display, '摘要');
  });

  it('strips leading YAML frontmatter when embedding a whole note', () => {
    const md = '---\ntitle: B\ntags: [demo]\n---\n\n# 标题\n\n正文段落';
    assert.equal(stripYamlFrontmatter(md).trim(), '# 标题\n\n正文段落');
    assert.equal(extractEmbeddedMarkdown(md, {}), '# 标题\n\n正文段落');
  });

  it('extracts a heading section up to the next equal-or-higher heading (ignoring code fences)', () => {
    const md = [
      '# 顶层',
      '导语',
      '## 核心设计',
      '第一段',
      '```md',
      '## 代码块里的伪标题',
      '```',
      '### 子节',
      '子节内容',
      '## 下一章',
      '不应包含',
    ].join('\n');

    const sec = extractHeadingSection(md, '核心设计');
    assert.ok(sec);
    assert.match(sec, /## 核心设计/);
    assert.match(sec, /代码块里的伪标题/);
    assert.match(sec, /### 子节/);
    assert.doesNotMatch(sec, /下一章/);
    assert.doesNotMatch(sec, /不应包含/);
  });

  it('extracts paragraph, list item, heading, and standalone ^blockid blocks without leaking the ^id suffix', () => {
    const md = [
      '# 文档',
      '',
      '这是第一行',
      '这是带锚点的段落 ^para-1',
      '',
      '- 父列表项 ^list-1',
      '  - 子列表项',
      '- 兄弟列表项',
      '',
      '```ts',
      'const x = 42;',
      '```',
      '^code-1',
    ].join('\n');

    const p = extractBlockSlice(md, 'para-1');
    assert.equal(p, '这是第一行\n这是带锚点的段落');

    const li = extractBlockSlice(md, 'list-1');
    assert.equal(li, '- 父列表项\n  - 子列表项');

    const code = extractBlockSlice(md, 'code-1');
    assert.equal(code, '```ts\nconst x = 42;\n```');
  });

  it('resolves workspace index entries, relative paths, absolute paths, and file:// URIs', () => {
    const entries: EmbedIndexEntry[] = [
      { path: 'E:/vault/notes/B.md', stem: 'B', title: '笔记B', frontmatter: { aliases: ['别名B'] } },
      { path: 'E:/vault/sub/C.md', stem: 'C', title: 'Chapter C' },
    ];

    assert.deepEqual(
      resolveEmbedCandidatePaths('B', 'E:/vault/A.md', entries).slice(0, 1),
      ['E:/vault/notes/B.md'],
    );
    assert.deepEqual(
      resolveEmbedCandidatePaths('别名B', 'E:/vault/A.md', entries).slice(0, 1),
      ['E:/vault/notes/B.md'],
    );
    assert.deepEqual(
      resolveEmbedCandidatePaths('E:/external/Doc.md', 'E:/vault/A.md', entries),
      ['E:/external/Doc.md'],
    );
    assert.deepEqual(
      resolveEmbedCandidatePaths('file:///E:/external/Doc.md', 'E:/vault/A.md', entries),
      ['E:/external/Doc.md'],
    );
  });

  it('expands nested embeds, enforces cycle guard, handles missing notes, and skips code spans/fences', async () => {
    const files: Record<string, string> = {
      'E:/vault/A.md': [
        '# 主文档',
        '',
        '![[B]]',
        '',
        '引用块：![[C#^key-point]]',
        '',
        '代码内不展开：`![[B]]`',
        '',
        '```md',
        '![[B]]',
        '```',
        '',
        '缺失测试：![[NotFound]]',
      ].join('\n'),
      'E:/vault/B.md': [
        '---',
        'title: B',
        '---',
        '来自 B 的正文',
        '',
        '循环回指：![[A]]',
      ].join('\n'),
      'E:/vault/C.md': [
        '普通段落',
        '',
        '核心观点内容 ^key-point',
      ].join('\n'),
    };
    const entries: EmbedIndexEntry[] = [
      { path: 'E:/vault/A.md', stem: 'A' },
      { path: 'E:/vault/B.md', stem: 'B' },
      { path: 'E:/vault/C.md', stem: 'C' },
    ];
    const readFile: NoteFileReader = async (p) => files[p.replace(/\\/g, '/')] ?? null;

    const expanded = await expandNoteEmbedsInMarkdown(files['E:/vault/A.md'], {
      currentFilePath: 'E:/vault/A.md',
      entries,
      readFile,
    });

    assert.match(expanded, /来自 B 的正文/);
    assert.doesNotMatch(expanded, /title: B/);
    assert.match(expanded, /核心观点内容/);
    assert.doesNotMatch(expanded, /\^key-point/);
    assert.match(expanded, /检测到循环嵌入/);
    assert.match(expanded, /未找到嵌入笔记/);
    // Inline code and fenced code blocks must stay untouched
    assert.match(expanded, /`!\[\[B\]\]`/);
    assert.match(expanded, /```md\n!\[\[B\]\]\n```/);

    // Same-file block embed works directly via currentContent
    const selfRes = await loadNoteEmbed('#^key-point', {
      currentFilePath: 'E:/vault/C.md',
      currentContent: files['E:/vault/C.md'],
    });
    assert.equal(selfRes.status, 'ok');
    assert.equal(selfRes.markdown, '核心观点内容');
  });
});

describe('#837 markdown-it rendering and #836/#837 wiring', () => {
  it('renders ![[B]] and ![[B#^id]] as .md-note-embed without leaking a naked "!" prefix', () => {
    const html = renderMarkdown('![[B]]\n\n![[B#^abc]]');
    assert.match(html, /class="md-note-embed"/);
    assert.match(html, /data-embed-target="B"/);
    assert.match(html, /data-embed-block-id="abc"/);
    assert.doesNotMatch(html, /!<a /);
    assert.doesNotMatch(html, /!<span /);
  });

  it('keeps image embeds ![[pic.png]] on the image pipeline instead of .md-note-embed', () => {
    const html = renderMarkdown('![[pic.png]]');
    assert.match(html, /<img\b[^>]*src="pic\.png"/);
    assert.doesNotMatch(html, /class="md-note-embed"/);
  });

  it('wires TocBlockWidget (#836), NoteEmbedWidget (#837), Preview hydration, cm-wikilink guard, and Export expansion', () => {
    const liveBlocks = fs.readFileSync(path.join(APP_SRC, 'lib', 'cm-live-blocks.ts'), 'utf8');
    assert.match(liveBlocks, /class TocBlockWidget extends WidgetType/);
    assert.match(liveBlocks, /\\\[toc\\\]/);
    assert.match(liveBlocks, /new TocBlockWidget\(lazyDocOutline\)/);
    assert.match(liveBlocks, /class NoteEmbedWidget extends WidgetType/);
    assert.match(liveBlocks, /new NoteEmbedWidget\(noteEmbedMatch\[1\]/);

    const wikilink = fs.readFileSync(path.join(APP_SRC, 'lib', 'cm-wikilink.ts'), 'utf8');
    assert.match(wikilink, /sliceDoc\(pos - 1, pos\) === '!'/);

    const preview = fs.readFileSync(path.join(APP_SRC, 'components', 'Preview.vue'), 'utf8');
    assert.match(preview, /async function processNoteEmbeds\(\)/);
    assert.match(preview, /await processNoteEmbeds\(\);/);

    const exportComposable = fs.readFileSync(path.join(APP_SRC, 'composables', 'useExport.ts'), 'utf8');
    assert.match(exportComposable, /expandNoteEmbedsInMarkdown/);
    assert.match(exportComposable, /async function expandEmbeds\(/);
  });
});
