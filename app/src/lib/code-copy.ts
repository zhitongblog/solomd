/**
 * code-copy.ts — the shared "copy this code block" affordance.
 *
 * v4.3 issue #195 gave the preview pane a one-click copy button on every
 * fenced code block. The two *editing* surfaces that also render code
 * blocks never got one:
 *
 *   - the CodeMirror live-edit (WYSIWYG) mode, and
 *   - the Windows plain-block live editor (Editor.vue's `plain-block`
 *     renderer — see reference: Windows ships a second editor).
 *
 * In those modes the only way to copy code was to drag-select it, which
 * hands you the *source* text: the ``` fence lines and, for a block nested
 * in a list, the container's leading indentation. Users pasting into a
 * terminal or an IDE then have to strip that by hand. This module holds
 * the pieces every surface shares so the three of them behave identically:
 *
 *   - `copyPlainText`  — clipboard write with a browser fallback.
 *   - `dedentFenced`   — CommonMark's "strip up to the opening fence's own
 *                        indentation" rule, for the CM live-edit path.
 *   - `dedentIndented` — common-prefix strip for 4-space indented blocks.
 *   - `attachCodeCopyButtons` — the DOM-side button for HTML-rendered code
 *                        (preview pane + plain-block live editor). The
 *                        markdown renderer has already removed the fence
 *                        and the container indent there, so this path
 *                        copies `textContent` verbatim — dedenting it
 *                        would corrupt blocks whose every line is
 *                        legitimately indented (YAML fragments etc.).
 */

import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { isWindowsDesktop } from './platform';

/**
 * Normalize line endings for clipboard plain text (#486).
 * Traditional Windows desktop apps (e.g. 通达信 formula editor, classic Win32
 * edit controls) require CRLF (`\r\n`) in `CF_UNICODETEXT` / `text/plain` and
 * collapse bare LF (`\n`) into a single line.
 */
export function formatClipboardCodeText(text: string, windows = isWindowsDesktop()): string {
  if (!windows) return text;
  return text.replace(/\r?\n/g, '\r\n');
}

/**
 * Write `text` to the system clipboard. Prefers the Tauri clipboard plugin
 * (works on every platform we ship, including the WebView2 build where
 * `navigator.clipboard` is gated on a secure context) and falls back to the
 * web API so the same code path is drivable from a plain browser during
 * self-tests.
 */
export async function copyPlainText(text: string): Promise<void> {
  const payload = formatClipboardCodeText(text);
  try {
    await writeText(payload);
  } catch (err) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(payload);
      return;
    }
    throw err;
  }
}

/** Leading run of spaces/tabs on `line`. */
function leadingWhitespace(line: string): string {
  return /^[ \t]*/.exec(line)?.[0] ?? '';
}

/**
 * Strip at most `indent` (the opening fence's own indentation) from the
 * start of every line — exactly what a CommonMark renderer does to the
 * body of an indented fence. Lines that are indented *further* keep the
 * extra indentation, because that's real code structure.
 */
export function dedentFenced(text: string, indent: string): string {
  if (!indent) return text;
  return text
    .split('\n')
    .map((line) => {
      let i = 0;
      while (i < indent.length && i < line.length && line[i] === indent[i]) i += 1;
      return line.slice(i);
    })
    .join('\n');
}

/**
 * Strip the longest whitespace prefix common to every non-blank line. Used
 * for 4-space indented code blocks, where the indentation IS the fence and
 * carries no meaning of its own.
 */
export function dedentIndented(text: string): string {
  let prefix: string | null = null;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const ws = leadingWhitespace(line);
    if (prefix === null) {
      prefix = ws;
    } else {
      let i = 0;
      while (i < prefix.length && i < ws.length && prefix[i] === ws[i]) i += 1;
      prefix = prefix.slice(0, i);
    }
    if (prefix === '') return text;
  }
  if (!prefix) return text;
  const cut = prefix.length;
  return text
    .split('\n')
    .map((line) => (line.trim() ? line.slice(cut) : line.replace(/^[ \t]+/, '')))
    .join('\n');
}

export const RUNNABLE_CODE_LANGUAGES = new Set([
  'python',
  'py',
  'python3',
  'javascript',
  'js',
  'mjs',
  'node',
  'typescript',
  'ts',
  'bash',
  'sh',
  'shell',
  'zsh',
  'powershell',
  'ps1',
  'pwsh',
  'cmd',
  'bat',
  'ruby',
  'rb',
  'go',
  'golang',
  'php',
  'lua',
]);

export function detectCodeBlockLanguage(codeEl: HTMLElement): string | null {
  for (const cls of Array.from(codeEl.classList)) {
    const m = /^language-([a-z0-9_-]+)$/i.exec(cls);
    if (m) {
      const lang = m[1].toLowerCase();
      if (RUNNABLE_CODE_LANGUAGES.has(lang)) return lang;
    }
  }
  return null;
}

export interface CodeRunOptions {
  enabled: boolean;
  label: string;
  runningLabel?: string;
  copyOutputLabel?: string;
  clearLabel?: string;
  workspace?: string | null;
  timeoutSec?: number;
  maxLines?: number;
}

export interface CodeCopyOptions {
  /** Button label, e.g. `t('toolbar.copy')`. */
  label: string;
  /** Reported when the clipboard write throws. */
  onError?: (err: unknown) => void;
  /** #751 — Optional opt-in local code block runner configuration. */
  run?: CodeRunOptions;
  /** Content folding — allow collapsing/expanding rendered `<pre><code>` blocks. */
  foldable?: boolean;
  foldLabel?: string;
  unfoldLabel?: string;
}

export interface CodeRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  runtime: string;
}

/** #751 — Parse a Markdown opening fence line (e.g. `` ```python ``, `~~~bash`,
 *  indented `  ```js`) and return the lowercase runnable language if supported. */
export function extractRunnableFenceLanguage(openLine: string): string | null {
  const m = /^\s*(?:>\s*)*(?:`{3,}|~{3,})\s*([^\s{]+)/.exec(openLine);
  if (!m) return null;
  const lang = m[1].toLowerCase().replace(/^language-/, '');
  return RUNNABLE_CODE_LANGUAGES.has(lang) ? lang : null;
}

/** #751 — Execute a fenced code block via the Rust `run_code_block` command. */
export async function runCodeBlock(
  lang: string,
  code: string,
  opts: CodeRunOptions,
): Promise<CodeRunResult | { error: string }> {
  try {
    return await invoke<CodeRunResult>('run_code_block', {
      language: lang,
      code,
      workspace: opts.workspace || null,
      timeoutSec: opts.timeoutSec ?? 10,
      maxLines: opts.maxLines ?? 200,
    });
  } catch (err) {
    return { error: String(err) };
  }
}

export function renderRunOutput(
  shell: HTMLElement,
  res: CodeRunResult | { error: string },
  opts: CodeRunOptions,
  onClear?: () => void,
): void {
  let panel = shell.querySelector<HTMLElement>(':scope > .code-run-output');
  if (!panel) {
    panel = document.createElement('div');
    panel.className = 'code-run-output';
    panel.addEventListener('mousedown', (ev) => ev.stopPropagation());
    panel.addEventListener('click', (ev) => ev.stopPropagation());
    shell.appendChild(panel);
  }
  panel.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'code-run-output__header';

  const statusSpan = document.createElement('span');
  statusSpan.className = 'code-run-output__status';

  const body = document.createElement('div');
  body.className = 'code-run-output__body';

  let copyPayload = '';
  if ('error' in res) {
    statusSpan.textContent = 'Error';
    statusSpan.classList.add('is-error');
    const errPre = document.createElement('pre');
    errPre.className = 'code-run-output__stderr';
    errPre.textContent = res.error;
    body.appendChild(errPre);
    copyPayload = res.error;
  } else {
    const ok = !res.timedOut && res.exitCode === 0;
    const tag = res.timedOut
      ? 'Timeout'
      : `exit ${res.exitCode ?? '?'}`;
    statusSpan.textContent = `${res.runtime} · ${tag} · ${res.durationMs}ms${res.truncated ? ' (truncated)' : ''}`;
    statusSpan.classList.add(ok ? 'is-ok' : 'is-error');
    if (res.stdout) {
      const outPre = document.createElement('pre');
      outPre.className = 'code-run-output__stdout';
      outPre.textContent = res.stdout;
      body.appendChild(outPre);
    }
    if (res.stderr) {
      const errPre = document.createElement('pre');
      errPre.className = 'code-run-output__stderr';
      errPre.textContent = res.stderr;
      body.appendChild(errPre);
    }
    if (!res.stdout && !res.stderr) {
      const empty = document.createElement('div');
      empty.className = 'code-run-output__empty';
      empty.textContent = '(no output)';
      body.appendChild(empty);
    }
    copyPayload = [res.stdout, res.stderr].filter(Boolean).join('\n');
  }

  const actions = document.createElement('div');
  actions.className = 'code-run-output__actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'code-run-output__btn';
  copyBtn.textContent = opts.copyOutputLabel || 'Copy';
  copyBtn.addEventListener('click', async () => {
    try {
      await copyPlainText(copyPayload);
      copyBtn.textContent = '✓';
      window.setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = opts.copyOutputLabel || 'Copy';
      }, 1200);
    } catch {}
  });

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'code-run-output__btn';
  toggleBtn.textContent = '▾';
  toggleBtn.addEventListener('click', () => {
    const collapsed = body.classList.toggle('is-collapsed');
    toggleBtn.textContent = collapsed ? '▸' : '▾';
  });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'code-run-output__btn';
  clearBtn.textContent = opts.clearLabel || '×';
  clearBtn.addEventListener('click', () => {
    panel?.remove();
    onClear?.();
  });

  actions.append(copyBtn, toggleBtn, clearBtn);
  header.append(statusSpan, actions);
  panel.append(header, body);
}

function codeBlockDisplayLanguage(codeEl: HTMLElement): string {
  for (const cls of Array.from(codeEl.classList)) {
    const m = /^language-([a-z0-9_+#.-]+)$/i.exec(cls);
    if (m) return m[1];
  }
  return 'code';
}

function codeBlockLineCount(codeEl: HTMLElement): number {
  const raw = (codeEl.textContent || '').replace(/\n$/, '');
  if (!raw) return 0;
  return raw.split('\n').length;
}

/** Collapse or expand every `.code-block-shell` inside `host`. */
export function setAllCodeBlocksFolded(host: HTMLElement, folded: boolean): void {
  const shells = host.querySelectorAll<HTMLElement>('.code-block-shell--foldable');
  for (const shell of Array.from(shells)) {
    shell.classList.toggle('code-block-shell--collapsed', folded);
    const foldBtn = shell.querySelector<HTMLButtonElement>(':scope > .code-fold-button');
    if (foldBtn) {
      foldBtn.textContent = folded ? '▸' : '▾';
      foldBtn.setAttribute('aria-expanded', String(!folded));
    }
  }
}

/**
 * Give every `<pre><code>` inside `host` a copy button (and optional fold +
 * ▶ Run buttons). Idempotent: safe to call after every re-render or toggle.
 */
export function attachCodeCopyButtons(
  host: HTMLElement,
  { label, onError, run, foldable = false, foldLabel = 'Fold', unfoldLabel = 'Expand' }: CodeCopyOptions,
): void {
  const blocks = host.querySelectorAll<HTMLElement>('pre > code');
  for (const code of Array.from(blocks)) {
    const pre = code.parentElement as HTMLElement | null;
    if (!pre) continue;

    let shell: HTMLElement;
    if (pre.parentElement?.classList.contains('code-block-shell')) {
      shell = pre.parentElement;
    } else {
      shell = document.createElement('div');
      shell.className = 'code-block-shell';
      pre.replaceWith(shell);
      shell.appendChild(pre);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'code-copy-button';
      button.textContent = label;
      button.title = label;
      button.setAttribute('aria-label', label);
      button.addEventListener('mousedown', (ev) => ev.stopPropagation());
      button.addEventListener('click', async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        try {
          await copyPlainText(code.textContent || '');
          button.textContent = '✓';
          window.setTimeout(() => {
            if (button.isConnected) button.textContent = label;
          }, 1200);
        } catch (err) {
          onError?.(err);
        }
      });
      shell.appendChild(button);
    }

    // Content folding — inline collapse/expand button + summary pill for code blocks.
    const existingFoldBtn = shell.querySelector<HTMLButtonElement>(':scope > .code-fold-button');
    const existingSummary = shell.querySelector<HTMLButtonElement>(':scope > .code-fold-summary');
    if (foldable) {
      shell.classList.add('code-block-shell--foldable');
      const langTag = codeBlockDisplayLanguage(code);
      const lines = codeBlockLineCount(code);
      const toggleCollapse = (ev: Event) => {
        ev.preventDefault();
        ev.stopPropagation();
        const collapsed = shell.classList.toggle('code-block-shell--collapsed');
        const btn = shell.querySelector<HTMLButtonElement>(':scope > .code-fold-button');
        if (btn) {
          btn.textContent = collapsed ? '▸' : '▾';
          btn.title = collapsed ? unfoldLabel : foldLabel;
          btn.setAttribute('aria-expanded', String(!collapsed));
        }
      };
      if (!existingFoldBtn) {
        const foldBtn = document.createElement('button');
        foldBtn.type = 'button';
        foldBtn.className = 'code-fold-button';
        foldBtn.textContent = shell.classList.contains('code-block-shell--collapsed') ? '▸' : '▾';
        foldBtn.title = shell.classList.contains('code-block-shell--collapsed') ? unfoldLabel : foldLabel;
        foldBtn.setAttribute('aria-label', foldLabel);
        foldBtn.setAttribute('aria-expanded', String(!shell.classList.contains('code-block-shell--collapsed')));
        foldBtn.addEventListener('mousedown', (ev) => ev.stopPropagation());
        foldBtn.addEventListener('click', toggleCollapse);
        shell.appendChild(foldBtn);
      }
      if (!existingSummary) {
        const summary = document.createElement('button');
        summary.type = 'button';
        summary.className = 'code-fold-summary';
        summary.textContent = `▸ ${langTag} · ${lines} lines`;
        summary.title = unfoldLabel;
        summary.addEventListener('mousedown', (ev) => ev.stopPropagation());
        summary.addEventListener('click', toggleCollapse);
        shell.insertBefore(summary, pre);
      } else {
        existingSummary.textContent = `▸ ${langTag} · ${lines} lines`;
      }
    } else {
      existingFoldBtn?.remove();
      existingSummary?.remove();
      shell.classList.remove('code-block-shell--foldable', 'code-block-shell--collapsed');
    }

    // #751 — Sync opt-in ▶ Run button based on current setting & detected language
    const lang = run?.enabled ? detectCodeBlockLanguage(code) : null;
    const existingRunBtn = shell.querySelector<HTMLButtonElement>(':scope > .code-run-button');
    if (lang && run?.enabled) {
      if (!existingRunBtn) {
        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'code-run-button';
        runBtn.textContent = `▶ ${run.label}`;
        runBtn.title = `${run.label} (${lang})`;
        runBtn.setAttribute('aria-label', run.label);
        runBtn.addEventListener('mousedown', (ev) => ev.stopPropagation());
        runBtn.addEventListener('click', async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (runBtn.disabled) return;
          runBtn.disabled = true;
          runBtn.textContent = run.runningLabel || '…';
          try {
            const res = await invoke<CodeRunResult>('run_code_block', {
              language: lang,
              code: code.textContent || '',
              workspace: run.workspace || null,
              timeoutSec: run.timeoutSec ?? 10,
              maxLines: run.maxLines ?? 200,
            });
            renderRunOutput(shell, res, run);
          } catch (err) {
            renderRunOutput(shell, { error: String(err) }, run);
          } finally {
            if (runBtn.isConnected) {
              runBtn.disabled = false;
              runBtn.textContent = `▶ ${run.label}`;
            }
          }
        });
        shell.appendChild(runBtn);
      }
      shell.classList.add('code-block-shell--runnable');
    } else {
      existingRunBtn?.remove();
      shell.classList.remove('code-block-shell--runnable');
    }
  }
}
