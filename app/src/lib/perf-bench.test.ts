import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractOutline, renderMarkdown } from './markdown';
import { computePdfPageBreaks } from './pdf-page-breaks';
import { cjkWordCount } from './chinese';
import {
  collectDescendantPids,
  computeIdleCpuPercent,
  computeTreeDeltaCpuSec,
  evaluatePerfBudgets,
  parseCliArgs,
} from '../../../scripts/perf-smoke-probe.mjs';

/**
 * Quantitative frontend performance benchmarks (Layer 2 Perf Gate).
 *
 * Thresholds are intentionally generous for shared CI runners while remaining
 * tight enough to immediately catch O(N^2) blowups, unbounded highlightAuto()
 * stalls, or broken memoization.
 */
function buildLargeRealisticMarkdown(): string {
  const sections: string[] = [
    '---\ntitle: Performance Benchmark Document\ntags: [perf, benchmark]\n---\n',
  ];
  const bigUntaggedLog = Array.from(
    { length: 70 },
    (_, i) => `2026-12-27T12:00:${String(i % 60).padStart(2, '0')}Z [INFO] worker-${i % 8} processed batch=${i} status=ok`,
  ).join('\n');

  for (let s = 1; s <= 40; s++) {
    sections.push(`# 第 ${s} 章 性能基准测试与长文档架构\n`);
    sections.push(
      `这是用于验证 SoloMD 长文档解析与渲染延迟的混合中英文段落。Performance regression testing catches O(N^2) regressions, unbounded highlightAuto scans, and missing caches before release. 包含 **加粗**、*斜体*、\`inline_code_${s}\` 与 [链接](https://solomd.app/section-${s})。\n`,
    );
    sections.push(`## ${s}.1 数据对比表\n`);
    sections.push(
      `| 指标 | 优化前 | 优化后 | 说明 |\n| --- | --- | --- | --- |\n| 启动包体积 | 7.2 MB | 2.8 MB | 34 语言按需分包 |\n| 索引复杂度 | O(N^2) | O(N) | 规范化键哈希 |\n`,
    );
    sections.push(`- [x] 已完成第 ${s} 节检查项\n- [ ] 待验证第 ${s} 节回归项\n`);
    if (s % 2 === 0) {
      // > 2 KB untagged code block — catches any regression that runs hljs.highlightAuto() unconditionally
      sections.push(`\`\`\`\n${bigUntaggedLog}\n\`\`\`\n`);
    } else {
      sections.push(
        `\`\`\`ts\nexport function step${s}(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0);\n}\n\`\`\`\n`,
      );
    }
  }
  return sections.join('\n');
}

describe('Quantitative performance benchmarks', () => {
  const bigDoc = buildLargeRealisticMarkdown();

  it('renders a ~100 KB rich Markdown document with large untagged code blocks within latency budget', () => {
    assert.ok(bigDoc.length > 80_000, `Expected synthetic benchmark doc > 80 KB, got ${bigDoc.length}`);
    // Warm up JIT + DOMPurify singleton once
    const warmup = renderMarkdown('# Warmup\n\nHello **world**.');
    assert.ok(warmup.includes('Warmup'));

    const t0 = performance.now();
    const html = renderMarkdown(bigDoc);
    const elapsedMs = performance.now() - t0;

    assert.ok(html.length > 50_000, 'rendered HTML should contain full document');
    assert.ok(
      elapsedMs < 1_200,
      `renderMarkdown(~${Math.round(bigDoc.length / 1024)} KB) took ${elapsedMs.toFixed(1)} ms (budget < 1200 ms)`,
    );
  });

  it('extracts outline from a 5,000-line Markdown document quickly', () => {
    const lines: string[] = [];
    for (let i = 0; i < 200; i++) {
      lines.push(`## Heading ${i}`);
      lines.push('```');
      lines.push('# Not a heading inside fence');
      lines.push('```');
      for (let j = 0; j < 21; j++) {
        lines.push(`Body line ${i}-${j} with mixed 中文内容 and English words.`);
      }
    }
    const hugeDoc = lines.join('\n');
    assert.ok(lines.length >= 5_000);

    const t0 = performance.now();
    const outline = extractOutline(hugeDoc);
    const elapsedMs = performance.now() - t0;

    assert.equal(outline.length, 200);
    assert.ok(
      elapsedMs < 200,
      `extractOutline(${lines.length} lines) took ${elapsedMs.toFixed(1)} ms (budget < 200 ms)`,
    );
  });

  it('memoizes computePdfPageBreaks and computes ~100 KB pagination within budget', () => {
    const t0 = performance.now();
    const first = computePdfPageBreaks(bigDoc);
    const coldMs = performance.now() - t0;

    const t1 = performance.now();
    const second = computePdfPageBreaks(bigDoc);
    const warmMs = performance.now() - t1;

    assert.ok(first.totalPages > 1);
    assert.strictEqual(second, first, 'identical (doc, defaults) call must hit LRU memo cache');
    assert.ok(coldMs < 500, `cold computePdfPageBreaks took ${coldMs.toFixed(1)} ms (budget < 500 ms)`);
    assert.ok(warmMs < 50, `cached computePdfPageBreaks took ${warmMs.toFixed(2)} ms (budget < 50 ms)`);
  });

  it('counts CJK + Latin words on a ~100 KB document within budget', () => {
    const t0 = performance.now();
    const res = cjkWordCount(bigDoc);
    const elapsedMs = performance.now() - t0;

    assert.ok(res.total > 5_000);
    assert.ok(
      elapsedMs < 250,
      `cjkWordCount(~${Math.round(bigDoc.length / 1024)} KB) took ${elapsedMs.toFixed(1)} ms (budget < 250 ms)`,
    );
  });

  it('runtime perf smoke probe helpers traverse process trees and enforce CPU/RAM budgets cleanly', () => {
    const pids = collectDescendantPids([100], [
      { pid: 101, ppid: 100 },
      { pid: 102, ppid: 101 },
      { pid: 999, ppid: 1 }, // unrelated WebView2 process must be excluded
      { pid: 100, ppid: 102 }, // cycle safety
    ]);
    assert.deepEqual(pids.sort((a: number, b: number) => a - b), [100, 101, 102]);

    assert.equal(computeIdleCpuPercent(0.16, 10, 16), 0.1);
    assert.equal(computeIdleCpuPercent(19.52, 10, 16), 12.2);

    // Per-PID delta ignores exited child processes instead of subtracting them from survivors
    assert.equal(
      computeTreeDeltaCpuSec({ '100': 10.0, '101': 8.0 }, { '100': 12.5, '102': 0.5 }),
      3.0,
    );

    const pass = evaluatePerfBudgets(
      { processCount: 5, idleCpuPct: 0.4, workingSetMb: 210 },
      { maxIdleCpuPct: 2.0, maxRamMb: 360 },
    );
    assert.equal(pass.ok, true);

    const fail = evaluatePerfBudgets(
      { processCount: 6, idleCpuPct: 12.2, workingSetMb: 417 },
      { maxIdleCpuPct: 2.0, maxRamMb: 360 },
    );
    assert.equal(fail.ok, false);
    assert.equal(fail.violations.length, 2);

    // Invalid NaN / negative budgets must fail loudly instead of silently passing
    assert.equal(
      evaluatePerfBudgets(
        { processCount: 5, idleCpuPct: 0.4, workingSetMb: 210 },
        { maxIdleCpuPct: Number.NaN, maxRamMb: 360 },
      ).ok,
      false,
    );
    assert.throws(() => parseCliArgs(['--max-idle-cpu', 'abc']));
    assert.throws(() => parseCliArgs(['--sample-sec', 'Infinity']));
    assert.throws(() => parseCliArgs(['--win-host', '-oProxyCommand=evil']));
    assert.throws(() => parseCliArgs(['--unknown-flag']));
  });
});
