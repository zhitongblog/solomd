import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from './markdown.ts';
import {
  isolatePrintOverlayAnchors,
  type PrintAnchorRoot,
  type PrintIdElementLike,
  type PrintLinkElementLike,
} from './print-overlay.ts';

interface MockIdNode extends PrintIdElementLike {
  tag: string;
  id: string;
  inSvg?: boolean;
}

interface MockLinkNode extends PrintLinkElementLike {
  href: string;
  inSvg?: boolean;
}

function parseMockPrintDom(html: string): {
  root: PrintAnchorRoot;
  idNodes: MockIdNode[];
  linkNodes: MockLinkNode[];
} {
  const idNodes: MockIdNode[] = [];
  const linkNodes: MockLinkNode[] = [];

  for (const m of html.matchAll(/<([a-zA-Z0-9-]+)\b([^>]*)>/g)) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const idMatch = /\bid="([^"]*)"/.exec(attrs);
    if (idMatch) {
      const inSvg = tag === 'lineargradient' || tag === 'clippath';
      idNodes.push({
        tag,
        id: idMatch[1],
        inSvg,
        closest: (sel: string) => (sel === 'svg' && inSvg ? {} : null),
      });
    }
    if (tag === 'a') {
      const hrefMatch = /\bhref="([^"]*)"/.exec(attrs);
      if (hrefMatch) {
        const node: MockLinkNode = {
          href: hrefMatch[1],
          getAttribute(name: string) {
            return name === 'href' ? this.href : null;
          },
          setAttribute(name: string, value: string) {
            if (name === 'href') this.href = value;
          },
          closest: () => null,
        };
        linkNodes.push(node);
      }
    }
  }

  const root: PrintAnchorRoot = {
    querySelectorAll(selector: '[id]' | 'a[href]'): any {
      return selector === '[id]' ? idNodes : linkNodes;
    },
  };

  return { root, idNodes, linkNodes };
}

test('#852 isolatePrintOverlayAnchors scopes CJK [TOC] targets away from #app duplicate IDs', () => {
  const sample = `# 测试

---

[TOC]

## 项目一


### 规则一

**说明**
一二三四五
`;
  const html = renderMarkdown(sample);
  const appIds = new Set(['测试', '项目一', '规则一']);
  const { root, idNodes, linkNodes } = parseMockPrintDom(html);

  assert.equal(idNodes.length, 3);
  assert.equal(linkNodes.length, 3);

  isolatePrintOverlayAnchors(root);

  // Every print heading gets a unique ASCII ID that never collides with #app's live DOM IDs.
  for (const node of idNodes) {
    assert.ok(!appIds.has(node.id), `expected print heading id "${node.id}" not to collide with #app`);
    assert.match(node.id, /^solomd-print-anchor-\d+$/);
  }
  assert.equal(new Set(idNodes.map((n) => n.id)).size, 3);

  // Every percent-encoded [TOC] link now points directly to the corresponding print heading ID.
  assert.deepEqual(
    linkNodes.map((l) => l.href),
    idNodes.map((n) => `#${n.id}`),
  );
});

test('#852 isolatePrintOverlayAnchors preserves external links, unmatched hashes, and inline SVG defs', () => {
  const html = [
    '<svg><defs><linearGradient id="grad-1"></linearGradient></defs></svg>',
    '<h2 id="section-a">Section A</h2>',
    '<a href="#section-a">Jump 1</a>',
    '<a href="#Section%20A">Jump 2</a>',
    '<a href="#missing">Unmatched</a>',
    '<a href="#">Empty hash</a>',
    '<a href="https://example.com/#section-a">External</a>',
  ].join('\n');

  const { root, idNodes, linkNodes } = parseMockPrintDom(html);
  isolatePrintOverlayAnchors(root);

  // SVG <linearGradient id="grad-1"> must stay untouched so fill="url(#grad-1)" keeps working.
  assert.equal(idNodes[0].id, 'grad-1');
  assert.equal(idNodes[1].id, 'solomd-print-anchor-1');

  assert.equal(linkNodes[0].href, '#solomd-print-anchor-1');
  assert.equal(linkNodes[1].href, '#solomd-print-anchor-1');
  assert.equal(linkNodes[2].href, '#missing');
  assert.equal(linkNodes[3].href, '#');
  assert.equal(linkNodes[4].href, 'https://example.com/#section-a');
});
