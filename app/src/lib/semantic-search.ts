/**
 * Deterministic on-device semantic search scorer for in-note (`Ctrl+F` /
 * `PreviewSearch`) and single-note Search Panel queries (#868).
 *
 * Mirrors the hashed char-bigram/trigram + word/stem random-projection cosine
 * similarity embedder in `src-tauri/src/rag.rs` (`EMBED_DIM = 256`, FNV-1a 64),
 * augmented with CJK/Latin character-bigram overlap so short 2-char Chinese
 * queries (e.g. "发布", "部署") rank semantically and morphologically related
 * paragraphs immediately in memory with zero I/O or indexing delay.
 */

const EMBED_DIM = 256;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

const encoder = new TextEncoder();

function fnv1a64(text: string): bigint {
  const bytes = encoder.encode(text);
  let h = FNV_OFFSET;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i]);
    h = (h * FNV_PRIME) & MASK_64;
  }
  return h;
}

function accumulateHash(v: Float32Array, token: string, weight: number): void {
  const h = fnv1a64(token);
  const idx = Number(h & 0xffn); // % 256
  const sign = ((h >> 32n) & 1n) === 0n ? 1 : -1;
  v[idx] += weight * sign;
}

function addCharNgrams(chars: string[], n: number, weight: number, v: Float32Array): void {
  if (chars.length === 0) return;
  if (chars.length < n) {
    accumulateHash(v, chars.join(''), weight);
    return;
  }
  for (let i = 0; i <= chars.length - n; i++) {
    accumulateHash(v, chars.slice(i, i + n).join(''), weight);
  }
}

/**
 * Lightweight bilingual synonym expansion clusters for common PKM / tech /
 * writing concepts so in-note & single-note semantic search bridges pure
 * vocabulary gaps (e.g. "发布" <-> "部署 / 上线 / release / publish") even
 * without an external cloud embedding API.
 */
const SYNONYM_CLUSTERS: readonly (readonly string[])[] = [
  ['发布', '上线', '部署', '发版', '分发', '打包', 'release', 'deploy', 'deployment', 'publish', 'ship'],
  ['搜索', '查找', '检索', '查询', '过滤', 'search', 'find', 'query', 'filter', 'rag'],
  ['同步', '备份', '云端', '网盘', '拉取', '推送', 'sync', 'backup', 'cloud', 'pull', 'push'],
  ['配置', '设置', '选项', '偏好', '参数', 'config', 'configuration', 'settings', 'preferences', 'options'],
  ['错误', '异常', '故障', '崩溃', '报错', '修复', 'bug', 'error', 'crash', 'exception', 'fix'],
  ['性能', '速度', '卡顿', '优化', '延迟', '内存', 'performance', 'latency', 'optimize', 'speed', 'memory'],
  ['快捷键', '热键', '按键', '绑定', 'shortcut', 'hotkey', 'keybinding', 'keymap'],
  ['导出', '打印', '转换', '保存', 'export', 'print', 'convert', 'pdf', 'docx', 'html'],
  ['目录', '文件夹', '路径', '归档', '笔记库', 'folder', 'directory', 'workspace', 'vault', 'path'],
  ['安全', '加密', '密码', '令牌', '权限', 'security', 'encrypt', 'encryption', 'password', 'token', 'auth'],
  ['人工智能', '模型', '大模型', '提示词', '助手', '语义', 'ai', 'llm', 'model', 'prompt', 'semantic', 'agent'],
  ['图片', '图像', '截图', '图床', '白板', '流程图', 'image', 'screenshot', 'diagram', 'mermaid', 'tldraw', 'excalidraw'],
];

function expandQueryTerms(normalizedQuery: string): string[] {
  const extras: string[] = [];
  for (const cluster of SYNONYM_CLUSTERS) {
    if (cluster.some((term) => normalizedQuery.includes(term))) {
      for (const term of cluster) {
        if (!normalizedQuery.includes(term)) extras.push(term);
      }
    }
  }
  return extras;
}

/**
 * #878 — True when the line shares actual text with the query (substring,
 * Latin word / 5-char prefix, or CJK bigram). Hash-projection cosine alone
 * produces false positives on short queries (e.g. "开发" vs "其中") due to
 * 256-bucket collisions; requiring lexical overlap (or a synonym hit) keeps
 * semantic ranking focused on plausible matches.
 */
function hasLexicalOverlap(queryLower: string, lineLower: string): boolean {
  if (!queryLower) return false;
  if (lineLower.includes(queryLower)) return true;
  const words = queryLower.match(/[a-z0-9_]{2,}/g) ?? [];
  for (const w of words) {
    if (lineLower.includes(w)) return true;
    const prefix = w.slice(0, Math.min(5, w.length));
    if (prefix.length >= 4 && lineLower.includes(prefix)) return true;
  }
  const cjkRuns = queryLower.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) ?? [];
  for (const run of cjkRuns) {
    const chars = [...run];
    if (chars.length === 1) {
      if (lineLower.includes(run)) return true;
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) {
      if (lineLower.includes(chars[i] + chars[i + 1])) return true;
    }
  }
  return false;
}

export function embedSemantic(text: string, expandSynonyms = false): Float32Array {
  const v = new Float32Array(EMBED_DIM);
  const trimmed = text.trim();
  if (!trimmed) return v;

  const normalized = trimmed.toLowerCase();
  const compact = [...normalized].filter((c) => !/\s/.test(c));
  addCharNgrams(compact, 1, 0.2, v);
  addCharNgrams(compact, 2, 0.65, v);
  addCharNgrams(compact, 3, 1.0, v);

  const words = normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const word of words) {
    accumulateHash(v, word, 2.0);
    const chars = [...word];
    const prefixLen = Math.min(chars.length, 5);
    if (prefixLen >= 3) {
      accumulateHash(v, chars.slice(0, prefixLen).join(''), 1.0);
    }
  }

  if (expandSynonyms) {
    for (const syn of expandQueryTerms(normalized)) {
      const synChars = [...syn];
      addCharNgrams(synChars, 2, 0.35, v);
      accumulateHash(v, syn, 0.9);
    }
  }

  let sumSq = 0;
  for (let i = 0; i < EMBED_DIM; i++) sumSq += v[i] * v[i];
  const mag = Math.sqrt(sumSq);
  if (mag > 0) {
    for (let i = 0; i < EMBED_DIM; i++) v[i] /= mag;
  }
  return v;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

export interface SemanticSpanHit {
  /** UTF-16 start offset in the full document string (CodeMirror / JS compatible). */
  from: number;
  /** UTF-16 end offset in the full document string. */
  to: number;
  /** 1-based line number in the document. */
  line: number;
  /** Similarity score in [0, 1]. */
  score: number;
  /** Display snippet (~200 chars). */
  snippet: string;
}

export interface SemanticSearchTextOptions {
  minScore?: number;
  maxResults?: number;
  /** `'score'` ranks highest relevance first; `'position'` orders top hits by document position. */
  orderBy?: 'score' | 'position';
}

/**
 * Convert a 0-based Unicode scalar (`char`) offset (as returned by Rust
 * `RagHit.char_start`) into a 1-based line number inside `content`.
 */
export function charOffsetToLine(content: string, charStart: number): number {
  if (!content || charStart <= 0) return 1;
  let line = 1;
  let seen = 0;
  for (const ch of content) {
    if (seen >= charStart) break;
    if (ch === '\n') line++;
    seen++;
  }
  return line;
}

/**
 * Find semantically matching lines / blocks inside `content`.
 */
export function semanticSearchText(
  content: string,
  query: string,
  opts: SemanticSearchTextOptions = {},
): SemanticSpanHit[] {
  const q = query.trim();
  if (!q || !content) return [];

  const minScore = opts.minScore ?? 0.16;
  const maxResults = opts.maxResults ?? 25;
  const orderBy = opts.orderBy ?? 'position';

  const qVec = embedSemantic(q, true);
  const qLower = q.toLowerCase();
  const synTerms = expandQueryTerms(qLower);

  const lines = content.split('\n');
  let utf16Offset = 0;
  let inFrontmatter = false;
  let inCodeFence = false;
  const candidates: SemanticSpanHit[] = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineNo = i + 1;
    const lineStart = utf16Offset;
    const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const lineEnd = lineStart + cleanLine.length;
    utf16Offset += rawLine.length + 1;

    const trimmed = cleanLine.trim();
    if (i === 0 && trimmed === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === '---' || trimmed === '...') inFrontmatter = false;
      continue;
    }
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (!trimmed || /^[-*_=]{3,}$/.test(trimmed)) continue;
    // Skip giant encoded lines (e.g. inline base64 or tldraw JSON inside code fences)
    if (inCodeFence && trimmed.length > 260 && !trimmed.includes(' ')) continue;

    const stripped = trimmed
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+(?:\[[ xX-]\]\s+)?/, '')
      .replace(/^\d+\.\s+/, '')
      .trim();
    if (!stripped) continue;

    const lineVec = embedSemantic(stripped, false);
    let score = cosineSimilarity(qVec, lineVec);
    const lowerLine = stripped.toLowerCase();
    if (hasLexicalOverlap(qLower, lowerLine)) {
      score = Math.min(1, Math.max(score, 0.55) + 0.25);
    } else if (synTerms.some((t) => lowerLine.includes(t))) {
      score = Math.min(0.95, Math.max(score, 0.32) + 0.14);
    } else if (score < 0.4) {
      // #878 — No lexical/synonym signal and weak cosine: hash-collision noise.
      continue;
    }

    if (score >= minScore) {
      // Narrow highlight range to exact query or synonym substring if present on the line,
      // otherwise select the meaningful text span of the line.
      let spanFrom = lineStart + cleanLine.indexOf(stripped);
      if (spanFrom < lineStart) spanFrom = lineStart;
      let spanTo = lineEnd;

      const directIdx = cleanLine.toLowerCase().indexOf(qLower);
      if (directIdx >= 0) {
        spanFrom = lineStart + directIdx;
        spanTo = spanFrom + q.length;
      } else {
        for (const syn of synTerms) {
          const synIdx = cleanLine.toLowerCase().indexOf(syn);
          if (synIdx >= 0) {
            spanFrom = lineStart + synIdx;
            spanTo = spanFrom + syn.length;
            break;
          }
        }
      }

      candidates.push({
        from: spanFrom,
        to: Math.max(spanFrom + 1, Math.min(lineEnd, spanTo)),
        line: lineNo,
        score,
        snippet: [...cleanLine].slice(0, 200).join(''),
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.line - b.line);
  const top = candidates.slice(0, maxResults);
  if (orderBy === 'position') {
    top.sort((a, b) => a.from - b.from);
  }
  return top;
}
