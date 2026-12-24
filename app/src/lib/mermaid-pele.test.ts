import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildNativeMermaidConfig,
  hasMermaidJsClickCallback,
  renderWithPele,
} from './mermaid-pele.ts';
import {
  clearMermaidSvgCache,
  peekMermaidSvg,
  renderMermaidCached,
  setMermaidRenderStyle,
} from './mermaid-lazy.ts';

test('renderWithPele outputs offline-safe, scoped Soft Modern SVGs with zero color-mix()', async () => {
  const code = `flowchart TB
    subgraph Outer["Outer"]
      subgraph Inner["Inner"]
        A["Markdown Document"] --> B{"Supported?"}
      end
    end
    B -->|Yes| C["Soft Modern"]
    B -->|No| D["Unified Theme"]
  `;
  const lightSvg = await renderWithPele('default', code, 'soft');
  assert.match(lightSvg, /^<svg data-pele-scope="pele-soft-default"/);
  assert.match(lightSvg, /rx="12" ry="12"/);
  assert.match(lightSvg, /stroke-dasharray: 4 3/);
  // Open chevron arrowheads (`fill="none"`) and pill edge labels (`stroke="#C6DCFA"`).
  assert.match(lightSvg, /<path class="pele-marker"[^>]*fill="none"/);
  assert.match(lightSvg, /stroke="#C6DCFA"/);
  assert.doesNotMatch(lightSvg, /color-mix\(/);
  assert.doesNotMatch(lightSvg, /fonts\.googleapis\.com/);

  // Dark mode uses an isolated scope so mixed themes on the same page do not leak.
  const darkSvg = await renderWithPele('dark', code, 'soft');
  assert.match(darkSvg, /^<svg data-pele-scope="pele-soft-dark"/);
  assert.match(darkSvg, /svg\[data-pele-scope="pele-soft-dark"\]/);
  assert.doesNotMatch(darkSvg, /color-mix\(/);

  // Stripping `<svg style="...">` (as DOCX/EPUB export does) preserves variables, 16px font size, and rx/ry.
  const sharpSvg = await renderWithPele('default', code, 'sharp');
  assert.match(sharpSvg, /^<svg data-pele-scope="pele-sharp-default"/);
  assert.doesNotMatch(sharpSvg, /color-mix\(/);
  const stripped = sharpSvg.replace(/<svg([^>]*)\s+style="[^"]*"/, '<svg$1');
  assert.match(stripped, /--_bg:\s*#FFFFFF;/);
  assert.match(stripped, /--_fg:\s*#1F2328;/);
  assert.match(stripped, /font-size:\s*16px;/);
  assert.match(stripped, /rx="4" ry="4"/);
});

test('user-styled nodes strip inline rx:var(--_r) and receive explicit SVG rx/ry attributes', async () => {
  const styledCode = `flowchart TB
    A["Primary"] --> B["Highlighted"]
    style B fill:#E3F5EB,stroke:#7BC69B,color:#166534
  `;
  const svg = await renderWithPele('default', styledCode, 'soft');
  assert.doesNotMatch(svg, /rx\s*:\s*var\(--_r\)/);
  assert.match(svg, /<rect[^>]*rx="12" ry="12"[^>]*fill:#E3F5EB/);
});

test('hasMermaidJsClickCallback distinguishes URL links from JS click callbacks', () => {
  assert.equal(hasMermaidJsClickCallback('flowchart TD\n  A --> B\n  click A "https://example.com" "tip"'), false);
  assert.equal(hasMermaidJsClickCallback('flowchart TD\n  A --> B\n  click A href "https://example.com"'), false);
  assert.equal(hasMermaidJsClickCallback('flowchart TD\n  A --> B\n  click A myCallback "tip"'), true);
  assert.equal(hasMermaidJsClickCallback('flowchart TD\n  A --> B\n  click A call onNodeClick()'), true);
});

test('renderWithPele natively renders diverse diagram families including generics and multi-table ER', async () => {
  const diagrams = [
    'sequenceDiagram\n  autonumber\n  Alice->>Bob: Request\n  Bob-->>Alice: Response',
    'classDiagram\n  class Cache {\n    -Map~string, string~ entries\n    +get(k) string\n  }',
    'erDiagram\n  A ||--o{ B : contains\n  B }o--|| C : hits',
    'mindmap\n  root((SoloMD))\n    Pele\n      Fast',
    'pie title Distribution\n  "A" : 60\n  "B" : 40',
    'gantt\n  title Schedule\n  dateFormat YYYY-MM-DD\n  section S\n  Task :a1, 2026-12-01, 2d',
    'stateDiagram-v2\n  [*] --> Active\n  Active --> [*]',
    'timeline\n  title Milestones\n  2026 : Pele engine',
    'gitGraph\n  commit\n  branch dev\n  commit\n  checkout main\n  merge dev',
    'xychart-beta\n  x-axis [Q1, Q2]\n  bar [10, 20]',
  ];

  for (const code of diagrams) {
    const svg = await renderWithPele('default', code, 'soft');
    assert.match(svg, /^<svg data-pele-scope="pele-soft-default"/);
    assert.doesNotMatch(svg, /color-mix\(/);
  }

  const clsSvg = await renderWithPele('default', diagrams[1]!, 'soft');
  assert.ok(clsSvg.includes('Map&lt;string, string&gt;'));
  const erSvg = await renderWithPele('default', diagrams[2]!, 'soft');
  assert.ok(erSvg.includes('contains') && erSvg.includes('hits'));
});

test('renderMermaidCached isolates SVG cache by style and preserves #600/#276 preprocessing', async () => {
  clearMermaidSvgCache();
  const code = 'flowchart TD\n  Start[**Begin** (v1)] --> End[Done]';

  setMermaidRenderStyle('soft');
  const softRes = await renderMermaidCached('default', code);
  assert.equal(softRes.error, null);
  assert.ok(softRes.svg?.includes('data-pele-scope="pele-soft-default"'));
  assert.ok(softRes.svg?.includes('rx="12" ry="12"'));
  assert.ok(peekMermaidSvg('default', code, 'soft')?.svg);
  assert.equal(peekMermaidSvg('default', code, 'sharp'), undefined);

  setMermaidRenderStyle('sharp');
  const sharpRes = await renderMermaidCached('default', code);
  assert.equal(sharpRes.error, null);
  assert.ok(sharpRes.svg?.includes('data-pele-scope="pele-sharp-default"'));
  assert.ok(sharpRes.svg?.includes('rx="4" ry="4"'));

  setMermaidRenderStyle('native');
});

test('buildNativeMermaidConfig applies soft theme variables only in soft mode', () => {
  const softLight = buildNativeMermaidConfig('default', 'soft');
  assert.equal(softLight.theme, 'base');
  assert.ok(softLight.themeVariables);

  const nativeLight = buildNativeMermaidConfig('default', 'native');
  assert.equal(nativeLight.theme, 'default');
  assert.equal(nativeLight.themeVariables, undefined);
});
