/**
 * #876 — Resolve the PDF document-properties title.
 *
 * Priority: root folder name (merged/batch book export) → first Markdown H1 →
 * file name without extension → "Untitled".
 */

export interface PdfTitleInput {
  /** Root folder / book name, set for merged folder exports. */
  rootFolderName?: string;
  /** Markdown source used to look for the first H1. */
  markdown?: string;
  /** File path or base name used as the final fallback. */
  fileName?: string;
}

function normalizeTitle(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Return the text of the first ATX level-1 heading, skipping front matter and fenced code. */
export function firstMarkdownH1(markdown: string): string {
  if (!markdown) return '';
  let body = markdown.replace(/^\uFEFF/, '');
  const front = body.match(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (front) body = body.slice(front[0].length);
  let fence: string | null = null;
  for (const rawLine of body.split(/\r?\n/)) {
    const fenceMatch = rawLine.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) {
        fence = marker[0];
      } else if (marker[0] === fence) {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    const heading = rawLine.match(/^[ \t]{0,3}#(?:[ \t]+(.*?))?[ \t]*$/);
    if (!heading) continue;
    let text = (heading[1] ?? '').replace(/[ \t]+#+[ \t]*$/, '');
    text = normalizeTitle(text);
    if (text) return text;
  }
  return '';
}

export function resolvePdfDocumentTitle(input: PdfTitleInput): string {
  const root = normalizeTitle(input.rootFolderName ?? '');
  if (root) return root;
  const h1 = firstMarkdownH1(input.markdown ?? '');
  if (h1) return h1;
  const rawFile = (input.fileName ?? '').trim().replace(/^.*[/\\]/, '');
  const stem = normalizeTitle(rawFile.replace(/\.[^./\\]+$/, ''));
  return stem || 'Untitled';
}
