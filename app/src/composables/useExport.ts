import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { renderPlantumlForExport } from '../lib/plantuml';
import { renderTldrawBlocksInContainer } from '../lib/diagram-export';
import { EditorView } from '@codemirror/view';
import { invoke } from '@tauri-apps/api/core';
import { writeText, writeHtml, writeImage } from '@tauri-apps/plugin-clipboard-manager';
import { Image } from '@tauri-apps/api/image';
import { documentDir, join } from '@tauri-apps/api/path';
import { isAndroid, isIOS, isMobile, isWindowsDesktop, revealLabelKey } from '../lib/platform';
import { pickAndroidSaveUri } from '../lib/android-save';
import { revealInFileManager, openDirectoryInFileManager, parentDirOf } from '../lib/reveal-in-file-manager';
// Loaded per export rather than at startup. Between them these three pull in
// `docx`, jsPDF + html2canvas and the mermaid renderer — megabytes that a user
// who only opens a note to read it should never have to compile.
const markdownToDocxBlob: typeof import('../lib/docx-export')['markdownToDocxBlob'] =
  async (...args) => (await import('../lib/docx-export')).markdownToDocxBlob(...args);
const markdownToPdfBlob: typeof import('../lib/pdf-export')['markdownToPdfBlob'] =
  async (...args) => (await import('../lib/pdf-export')).markdownToPdfBlob(...args);
const markdownToImageBlob: typeof import('../lib/image-export')['markdownToImageBlob'] =
  async (...args) => (await import('../lib/image-export')).markdownToImageBlob(...args);
import { renderMarkdown, extractImageRoot } from '../lib/markdown';
import { loadRenderDeps } from '../lib/render-deps';
// Tiny shim: the mermaid bundle itself stays behind a dynamic import inside
// it, so touching this module costs nothing at startup.
import { renderMermaidCached } from '../lib/mermaid-lazy';
import { waitForPrintFonts } from '../lib/print-fonts';
// Lazy like the three above: it carries KaTeX's stylesheet as a string and
// is only needed when a note is actually exported to HTML.
const buildStandaloneHtml: typeof import('../lib/html-export')['buildStandaloneHtml'] =
  async (...args) => (await import('../lib/html-export')).buildStandaloneHtml(...args);
import { exportDefaultPath } from '../lib/export-paths';
import { useI18n } from '../i18n';
import { mountPrintOverlay } from '../lib/print-overlay';
import {
  collectPrintOutline,
  decoratePrintToc,
  fillTocPageNumbers,
  printableBox,
  withPrintPagination,
} from '../lib/print-pages';
import {
  inlineLocalImages,
  resolveImageFallbackPaths,
  resolveImagePath,
  rewriteLinkUrls,
  rewriteImageUrls,
} from '../lib/image-resolve';
import { preparePdfAttachmentLinks, resolveAttachmentAllowedRoot, type PdfAttachmentSpec } from '../lib/export-attachments';
const desktopAllowedRoot = (filePath?: string) => {
  const r = resolveAttachmentAllowedRoot(filePath);
  return r && !r.startsWith('saf:') ? r : null;
};
import { buildGithubMarkdownCss } from '../lib/github-markdown-style';
import { useTabsStore } from '../stores/tabs';
import { useSettingsStore, themeFamily } from '../stores/settings';
import { useToastsStore } from '../stores/toasts';
import { useWorkspaceIndexStore } from '../stores/workspaceIndex';
import { expandNoteEmbedsInMarkdown, type EmbedIndexEntry } from '../lib/note-embed';
import { track } from '../lib/telemetry';
import {
  resolvePdfOptions,
  userTouchedPdfDefaults,
  buildPrintStyle,
  buildWindowsPrintFrameStyle,
  withPdfToc,
} from '../lib/pdf-options';

import { stripMarkdownFormatting } from '../lib/clean-ai';
import { getPlainSelection } from '../lib/plain-selection';
import { resolvePdfDocumentTitle } from '../lib/pdf-title';

/** Strip Markdown syntax (and unescape `\#`, `\*`, etc.) to produce plain prose. */
function stripMarkdown(src: string): string {
  return stripMarkdownFormatting(src).trim();
}

/**
 * Read the selected Markdown source from a CodeMirror editor.
 *
 * Used by all four Copy-as-* paths. We do NOT require `.cm-editor.cm-focused`:
 * the toolbar's direct Copy button uses `@click`, which fires AFTER the
 * editor loses focus on mousedown — by the time we run, the focused-class is
 * already gone and the selection would silently fall through to whole-doc.
 *
 * Instead: read the current window selection, then walk up to confirm it
 * lives inside *some* `.cm-editor`. That stays correct whether the trigger
 * was a keyboard shortcut (focus preserved), a dropdown menu item using
 * `@mousedown.prevent` (focus preserved), or a plain `@click` button (focus
 * lost — but the selection range survives).
 */
/**
 * Read the active editor selection straight from CodeMirror's `EditorView`
 * state — the source of truth. This is required for **rectangular / column
 * selections** (#90): those are *multiple* selection ranges, which Chromium /
 * WebView2's single-range `window.getSelection()` can't represent, so the old
 * DOM-based reader saw a collapsed/empty selection and callers fell back to
 * the *whole document* ("select a block, copy → got everything"). Reading the
 * ranges from CM state also survives the editor losing DOM focus when a
 * toolbar Copy button is clicked (CM keeps the selection in state).
 *
 * Ranges are joined with the document's own line break, matching CodeMirror's
 * native multi-selection copy.
 */
function cmSelectionText(): string | null {
  const editors = Array.from(document.querySelectorAll<HTMLElement>('.cm-editor'));
  if (!editors.length) {
    const plain = getPlainSelection()?.selection ?? '';
    return plain.trim() ? plain : null;
  }
  // Prefer the focused editor; fall back to any editor that holds a non-empty
  // selection (covers blur-on-toolbar-click and split panes / tiles).
  const focused = document.querySelector<HTMLElement>('.cm-editor.cm-focused');
  const ordered = focused ? [focused, ...editors.filter((e) => e !== focused)] : editors;
  for (const el of ordered) {
    const view = EditorView.findFromDOM(el);
    if (!view) continue;
    const parts: string[] = [];
    for (const r of view.state.selection.ranges) {
      if (r.empty) continue;
      parts.push(view.state.sliceDoc(r.from, r.to));
    }
    if (parts.length) {
      const text = parts.join(view.state.lineBreak);
      return text.trim() ? text : null;
    }
  }
  const plain = getPlainSelection()?.selection ?? '';
  return plain.trim() ? plain : null;
}

/** Nearest ancestor element carrying a source-line annotation, walking up. */
function elementWithSourceLine(node: Node | null): HTMLElement | null {
  let n: Node | null = node;
  while (n && n.nodeType === Node.TEXT_NODE) n = n.parentNode;
  let el = n as HTMLElement | null;
  while (el && el.nodeType === Node.ELEMENT_NODE) {
    if (el.hasAttribute?.('data-source-line') || el.hasAttribute?.('data-line')) return el;
    el = el.parentElement;
  }
  return null;
}

function sourceLineOf(el: HTMLElement): number {
  return Number(el.getAttribute('data-source-line') || el.getAttribute('data-line') || 0);
}

/**
 * Map a selection inside the rendered **preview pane** back to the Markdown
 * source. The preview blocks are annotated with `data-source-line` (1-indexed)
 * by `renderMarkdown`, so we slice `content` from the first selected block to
 * the end of the last selected block (block-granular — selecting part of a
 * paragraph copies the whole paragraph's source, which is the sensible
 * "Copy as Markdown" behaviour). Returns null when the selection isn't in the
 * preview, so callers fall through to other strategies.
 *
 * Fixes: in preview/reading mode, "select a region, copy" used to copy the
 * **whole document** — the old DOM fallback required the selection to be inside
 * a `.cm-editor` and bailed for the preview pane.
 */
function previewSelectionToSource(content: string): string | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  let anc: Node | null = range.commonAncestorContainer;
  while (anc && anc.nodeType === Node.TEXT_NODE) anc = anc.parentNode;
  const previewRoot = (anc as Element | null)?.closest?.('.preview-content');
  if (!previewRoot) return null;
  const startEl = elementWithSourceLine(range.startContainer);
  if (!startEl) return null;
  const endEl = elementWithSourceLine(range.endContainer) ?? startEl;
  const startLine = sourceLineOf(startEl);
  if (!startLine) return null;
  const endLineAttr = sourceLineOf(endEl) || startLine;
  // Bound the last block: slice up to just before the next annotated block.
  const nextLines = Array.from(
    previewRoot.querySelectorAll<HTMLElement>('[data-source-line],[data-line]'),
  )
    .map(sourceLineOf)
    .filter((n) => n > endLineAttr)
    .sort((a, b) => a - b);
  const lines = content.split(/\r?\n/);
  const endLine = nextLines.length ? nextLines[0] - 1 : lines.length;
  const slice = lines.slice(startLine - 1, Math.max(startLine, endLine)).join('\n');
  return slice.trim() ? slice : null;
}

/**
 * Markdown source for the active selection, or null. Tries, in order:
 *  1. CodeMirror state — editor selections (normal + rectangular).
 *  2. Preview pane — map the rendered selection to source lines (needs the
 *     document `content`, passed by callers).
 *  3. Raw DOM selection text inside a `.cm-editor` (last-resort).
 */
function getEditorSelectionMd(content?: string): string | null {
  if (typeof document === 'undefined') return null;
  const cmText = cmSelectionText();
  if (cmText) return cmText;
  const plainSel = getPlainSelection()?.selection?.trim();
  if (plainSel) return plainSel;
  if (content != null) {
    const previewText = previewSelectionToSource(content);
    if (previewText) return previewText;
  }
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  let node: Node | null = range.commonAncestorContainer;
  while (node && node.nodeType === Node.TEXT_NODE) node = node.parentNode;
  const inEditor = (node as Element | null)?.closest?.('.cm-editor, .plain-host');
  if (!inEditor) return null;
  const text = sel.toString();
  return text.trim() ? text : null;
}

export function useExport() {
  const tabs = useTabsStore();
  const toasts = useToastsStore();
  const settings = useSettingsStore();
  const { t } = useI18n();

  function activeOr(): { content: string; baseName: string; filePath?: string } | null {
    const tab = tabs.activeTab;
    if (!tab) {
      toasts.error(t('toast.noActiveDoc'));
      return null;
    }
    // Tolerate stale persisted state from older versions where the
    // field was named `title` instead of `fileName`.
    const name = (tab as { fileName?: string; title?: string }).fileName
      ?? (tab as { title?: string }).title
      ?? 'Untitled';
    return {
      content: tab.content ?? '',
      baseName: name.replace(/\.[^.]+$/, ''),
      filePath: tab.filePath,
    };
  }

  /**
   * Source for "Copy as X" — the editor selection if present, else the
   * whole active document. Returns the source plus a flag callers use to
   * customize the success toast.
   */
  function copySource(): { source: string; isSelection: boolean } | null {
    const ctx = activeOr();
    if (!ctx) return null;
    const sel = getEditorSelectionMd(ctx.content);
    return sel !== null
      ? { source: sel, isSelection: true }
      : { source: ctx.content, isSelection: false };
  }

  // iOS save flow: Tauri's saveDialog returns a `file:///…` URL that
  // `write_file` can't write to (Rust's `std::fs::write` treats the URL
  // literally → ENOENT; even if we strip `file://`, security-scoped paths
  // outside our sandbox are unreachable without NSURL's
  // startAccessingSecurityScopedResource). Instead, on iOS we write to the
  // app's own Documents directory — UIFileSharingEnabled + LSSupports
  // OpeningDocumentsInPlace surface that folder under "On My iPhone › SoloMD"
  // in the Files app, so users can move/iCloud-sync from there.
  /** The PlantUML server when the user turned PlantUML on (#163), else null. */
  function plantumlServer(): string | null {
    return settings.plantumlEnabled && settings.plantumlServer ? settings.plantumlServer : null;
  }

  /** #837 — Expand Obsidian note/block embeds (`![[Note]]`, `![[Note#^id]]`) before rendering exports. */
  async function expandEmbeds(raw: string, filePath?: string): Promise<string> {
    if (!raw || !raw.includes('![[')) return raw;
    let entries: readonly EmbedIndexEntry[] = [];
    try {
      entries = useWorkspaceIndexStore().entries as readonly EmbedIndexEntry[];
    } catch {
      entries = [];
    }
    return expandNoteEmbedsInMarkdown(raw, {
      currentFilePath: filePath,
      entries,
    });
  }

  /** #553 — load the configured .docx reference template. A stale / moved
   *  path must not break the export, so failures fall back to the built-in
   *  preset instead of surfacing as an export error. */
  async function docxReferenceBytes(): Promise<Uint8Array | null> {
    const path = settings.docxReferenceDoc?.trim();
    if (!path) return null;
    try {
      const data = await invoke<number[]>('read_binary_file', { path });
      return data?.length ? new Uint8Array(data) : null;
    } catch (e) {
      console.warn('[export] custom DOCX reference template unreadable, using built-in preset', e);
      return null;
    }
  }

  async function pickWritePath(
    filename: string,
    filters: { name: string; extensions: string[] }[],
  ): Promise<string | null> {
    if (isIOS()) {
      const dir = await documentDir();
      return await join(dir, filename);
    }
    // Dev-only QA hook (like ?forcePlain): lets a self-test drive an export
    // end to end without a native save panel. Stripped from release builds.
    if (import.meta.env.DEV) {
      const override = (window as unknown as { __solomdSavePathOverride?: string }).__solomdSavePathOverride;
      if (override) return override;
    }
    if (isAndroid()) {
      return await pickAndroidSaveUri(filename, filters);
    }
    // #260 — start in the document's own folder instead of wherever the
    // last save happened. Falls back to a bare filename for unsaved
    // buffers and virtual (SAF) paths, which is the old behaviour.
    const defaultPath = exportDefaultPath(activeOr()?.filePath, filename, settings.defaultExportDir) ?? filename;
    return await saveDialog({ defaultPath, filters });
  }

  function iosSavedToast(filename: string): string {
    return t('toast.savedToIos', { name: filename });
  }

  /** #418 / #553 — Post-export toast with buttons to open the output folder
   *  and to reveal the exported file in Finder / Explorer. */
  function notifyExportSaved(path: string, message: string) {
    if (isMobile()) {
      toasts.success(message);
      return;
    }
    const folder = parentDirOf(path);
    const actions = [
      ...(folder
        ? [{
            label: settings.language === 'zh' ? '打开所在文件夹' : 'Open Folder',
            run: () => { void openDirectoryInFileManager(folder); },
          }]
        : []),
      {
        label: t(revealLabelKey('explorer.reveal')),
        run: () => { void revealInFileManager(path); },
      },
    ];
    toasts.push(message, 'success', 6000, undefined, { actions });
  }

  // Modern Clipboard API works on all desktops and on iOS 16+ WKWebView,
  // and supports rich types (HTML, PNG) — unlike Tauri's plugin-clipboard-
  // manager iOS implementation which only ships `writeText`.
  function hasNativeClipboardWrite(): boolean {
    return typeof navigator !== 'undefined'
      && typeof navigator.clipboard !== 'undefined'
      && typeof navigator.clipboard.write === 'function'
      && typeof (window as unknown as { ClipboardItem?: unknown }).ClipboardItem !== 'undefined';
  }

  function shouldUseUnifiedDialog(): boolean {
    if (isMobile()) return false;
    if (typeof window !== 'undefined' && (window as unknown as { __solomdSavePathOverride?: string }).__solomdSavePathOverride) {
      return false;
    }
    return true;
  }

  async function exportHtml() {
    if (shouldUseUnifiedDialog()) {
      openCustomExportDialog({ scope: 'current', format: 'html' });
      return;
    }
    track('file_exported', { format: 'html' });
    const ctx = activeOr();
    if (!ctx) return;
    const filename = `${ctx.baseName}.html`;
    const path = await pickWritePath(filename, [{ name: 'HTML', extensions: ['html'] }]);
    if (!path) return;
    const tid = toasts.info(t('toast.exportingFormat', { format: 'HTML' }), 0);
    try {
      const expandedContent = await expandEmbeds(ctx.content, ctx.filePath);
      const html = await buildStandaloneHtml({
        content: expandedContent,
        title: ctx.baseName,
        filePath: ctx.filePath,
        plantumlServer: plantumlServer(),
        codeBlockLineNumbers: settings.codeBlockLineNumbers,
        codeBlockWrap: settings.codeBlockWrap,
        withNav: settings.exportHtmlWithNav,
        paginated: settings.exportHtmlWithNav && settings.exportHtmlPaginated,
        topicNav: settings.exportHtmlWithNav && settings.exportHtmlPaginated && settings.exportHtmlTopicNav,
        contentWidth: settings.exportHtmlContentWidth,
        withTocPage: settings.exportIncludeTocPage,
        mediaAlign: settings.exportMediaAlign,
        renderStyle: settings.renderStyle,
        embedAttachments: settings.exportEmbedAttachments,
        lang: settings.language,
      });
      toasts.dismiss(tid);
      await invoke('write_file', { path, content: html, encoding: 'UTF-8' });
      notifyExportSaved(path, isIOS() ? iosSavedToast(filename) : t('toast.exportedTo', { format: 'HTML' }));
    } catch (e) {
      toasts.dismiss(tid);
      toasts.error(t('toast.exportFailedError', { error: String(e) }));
    }
  }

  /**
   * #735 — Stream a Blob to disk in 4 MiB raw-binary IPC chunks so large
   * exports (e.g. 289MB+ DOCX with many images) never materialize a giant
   * `Array.from(buffer)` JSON array in WebView2 memory.
   */
  const BINARY_WRITE_CHUNK_BYTES = 4 * 1024 * 1024;

  async function writeBlobToFile(path: string, blob: Blob): Promise<void> {
    if (path.startsWith('content://')) {
      const buffer = new Uint8Array(await blob.arrayBuffer());
      await invoke('write_binary_file', { path, data: Array.from(buffer) });
      return;
    }
    const total = blob.size;
    if (total === 0) {
      await invoke('write_binary_file_chunk_raw', new Uint8Array(0), {
        headers: {
          'x-solomd-path': encodeURIComponent(path),
          'x-solomd-append': '0',
        },
      });
      return;
    }
    const encodedPath = encodeURIComponent(path);
    for (let offset = 0; offset < total; offset += BINARY_WRITE_CHUNK_BYTES) {
      const end = Math.min(offset + BINARY_WRITE_CHUNK_BYTES, total);
      const chunk = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
      await invoke('write_binary_file_chunk_raw', chunk, {
        headers: {
          'x-solomd-path': encodedPath,
          'x-solomd-append': offset > 0 ? '1' : '0',
        },
      });
    }
  }

  async function writeBytesToFile(path: string, bytes: Uint8Array): Promise<void> {
    if (path.startsWith('content://')) {
      await invoke('write_binary_file', { path, data: Array.from(bytes) });
      return;
    }
    const total = bytes.byteLength;
    const encodedPath = encodeURIComponent(path);
    if (total === 0) {
      await invoke('write_binary_file_chunk_raw', new Uint8Array(0), {
        headers: {
          'x-solomd-path': encodedPath,
          'x-solomd-append': '0',
        },
      });
      return;
    }
    for (let offset = 0; offset < total; offset += BINARY_WRITE_CHUNK_BYTES) {
      const end = Math.min(offset + BINARY_WRITE_CHUNK_BYTES, total);
      const chunk = bytes.subarray(offset, end);
      await invoke('write_binary_file_chunk_raw', chunk, {
        headers: {
          'x-solomd-path': encodedPath,
          'x-solomd-append': offset > 0 ? '1' : '0',
        },
      });
    }
  }

  async function exportDocx() {
    if (shouldUseUnifiedDialog()) {
      openCustomExportDialog({ scope: 'current', format: 'docx' });
      return;
    }
    track('file_exported', { format: 'docx' });
    const ctx = activeOr();
    if (!ctx) return;
    const filename = `${ctx.baseName}.docx`;
    const path = await pickWritePath(filename, [{ name: 'Word Document', extensions: ['docx'] }]);
    if (!path) return;
    try {
      const expandedContent = await expandEmbeds(ctx.content, ctx.filePath);
      const blob = await markdownToDocxBlob(
        expandedContent,
        ctx.baseName,
        ctx.filePath,
        settings.docxPreset,
        t('docx.contents'),
        plantumlServer(),
        await docxReferenceBytes(),
        settings.exportIncludeTocPage,
        false,
        settings.exportMediaAlign,
        settings.docxFirstLineIndent,
      );
      await writeBlobToFile(path, blob);
      notifyExportSaved(path, isIOS() ? iosSavedToast(filename) : t('toast.exportedTo', { format: 'DOCX' }));
    } catch (e) {
      console.error(e);
      toasts.error(t('toast.formatExportFailed', { format: 'DOCX', error: String(e) }));
    }
  }

  /** Native-feel PDF export: build a raster .pdf file via html2pdf.js. */
  async function exportPdf() {
    if (shouldUseUnifiedDialog()) {
      openCustomExportDialog({ scope: 'current', format: 'pdf-image' });
      return;
    }
    track('file_exported', { format: 'pdf' });
    const ctx = activeOr();
    if (!ctx) return;
    const filename = `${ctx.baseName}.pdf`;
    const path = await pickWritePath(filename, [{ name: 'PDF', extensions: ['pdf'] }]);
    if (!path) return;
    const tid = toasts.info(t('toast.generatingPdf'), 0);
    try {
      const expandedContent = await expandEmbeds(ctx.content, ctx.filePath);
      const pdfOpts = resolvePdfOptions(
        settings.pdfDefaults,
        expandedContent,
        userTouchedPdfDefaults(settings.pdfDefaults),
      );
      const documentTitle = resolvePdfDocumentTitle({
        markdown: expandedContent,
        fileName: ctx.filePath || ctx.baseName,
      });
      const wantPdfAttachments = settings.exportEmbedAttachments && !path.startsWith('content://');
      let preparedAttachments: PdfAttachmentSpec[] = [];
      const blob = await markdownToPdfBlob(
        expandedContent,
        ctx.baseName,
        pdfOpts,
        ctx.filePath,
        plantumlServer(),
        settings.codeBlockLineNumbers,
        {
          includeOutline: settings.exportHtmlWithNav,
          includeTocPage: settings.exportIncludeTocPage,
          tocTitle: t('settings.pdfDefaults.tocTitle'),
          documentTitle,
          renderStyle: settings.renderStyle,
          embedAttachments: wantPdfAttachments,
          onPreparedAttachments: (list) => {
            preparedAttachments = list;
          },
        },
      );
      await writeBlobToFile(path, blob);
      if (wantPdfAttachments && preparedAttachments.length > 0) {
        await invoke('embed_pdf_attachments', { path, attachments: preparedAttachments, allowedRoot: desktopAllowedRoot(ctx.filePath) });
      }
      toasts.dismiss(tid);
      notifyExportSaved(path, isIOS() ? iosSavedToast(filename) : t('toast.exportedTo', { format: 'PDF' }));
    } catch (e) {
      console.error(e);
      toasts.dismiss(tid);
      toasts.error(t('toast.formatExportFailed', { format: 'PDF', error: String(e) }));
    }
  }

  /**
   * #301 — render ```mermaid fences inside the print overlay.
   *
   * `renderMarkdown()` leaves a mermaid fence as a plain
   * `<pre><code class="language-mermaid">` — the Preview pane and the image
   * PDF path (`markdownToPdfBlob`) each turn that into an SVG afterwards, but
   * the text PDF path never did, so "导出为 PDF（文字）" printed the diagram
   * source verbatim. Same treatment as those two, and it must finish BEFORE
   * the print dialog opens or the platform captures a half-rendered overlay.
   *
   * The `.mermaid-block` / `.mermaid-error` classes are the ones Preview's
   * global `:where(.preview-content) …` rules target, and the overlay content
   * div already carries `preview-content`, so the SVG is centered and
   * width-clamped on paper without any extra CSS.
   */
  async function renderPrintMermaid(container: HTMLElement, dark: boolean) {
    await renderTldrawBlocksInContainer(container, dark);
    const blocks = container.querySelectorAll('pre > code.language-mermaid');
    if (!blocks.length) return;   // no diagrams: never load the renderer
    // #522 — shared serial queue + theme-keyed cache. `await` still waits
    // for every diagram, so the native print sheet never sees a half-drawn
    // overlay, but the UI stays responsive while they render.
    const printThemeName = dark ? 'dark' : 'default';
    for (const block of Array.from(blocks)) {
      const pre = block.parentElement as HTMLElement | null;
      if (!pre) continue;
      const code = (block.textContent || '').trim();
      const result = await renderMermaidCached(printThemeName, code);
      if (result.svg) {
        const wrap = document.createElement('div');
        wrap.className = 'mermaid-block';
        wrap.innerHTML = result.svg;
        pre.replaceWith(wrap);
      } else {
        // A broken diagram must not abort the print — show the reason where
        // the diagram would have been, exactly like the Preview pane does.
        const err = document.createElement('pre');
        err.className = 'mermaid-error';
        err.textContent = `Mermaid error: ${result.error ?? 'unknown error'}`;
        pre.replaceWith(err);
      }
    }
  }

  /**
   * Open the system print dialog with the rendered markdown.
   * Builds a hidden iframe with the same HTML template used for export,
   * Print: mount a print-only overlay with the rendered markdown, then ask
   * Tauri (Rust side) to open the native print dialog. @media print CSS
   * hides the app shell so only our overlay prints cleanly.
   *
   * Why Rust? WKWebView's window.print() is silently no-op in Tauri 2 on
   * macOS. Tauri's Rust-side `WebviewWindow::print()` routes to the platform
   * native print (NSPrintOperation on macOS, WebView2 PrintAsync on Windows,
   * WebKitGTK print on Linux).
   */
  async function exportPdfPrint(options?: { forcePrintDialog?: boolean }) {
    if (!options?.forcePrintDialog && shouldUseUnifiedDialog()) {
      openCustomExportDialog({ scope: 'current', format: 'pdf' });
      return;
    }
    track('file_exported', { format: options?.forcePrintDialog ? 'print' : 'pdf_print' });
    const ctx = activeOr();
    if (!ctx) return;

    // macOS: save the print layout straight to a file (print_webview_to_pdf)
    // instead of opening the print sheet, which on a Mac without a printer
    // asks the user to add one first — unless the user explicitly invoked
    // `file.print` ("Print…") to open the native system print dialog.
    // Ask where to save BEFORE mounting the print overlay, so cancelling
    // leaves nothing behind.
    const directPdf = !options?.forcePrintDialog && !isMobile();
    let directPath: string | null = null;
    if (directPdf) {
      directPath = await pickWritePath(`${ctx.baseName}.pdf`, [{ name: 'PDF', extensions: ['pdf'] }]);
      if (!directPath) return;
    }

    // Strip YAML front matter before rendering — users don't want the
    // metadata block to show up in the printed output.
    const expandedContent = await expandEmbeds(ctx.content, ctx.filePath);
    const pdfDocumentTitle = resolvePdfDocumentTitle({
      markdown: expandedContent,
      fileName: ctx.filePath || ctx.baseName,
    });
    const pdfOpts = resolvePdfOptions(
      settings.pdfDefaults,
      expandedContent,
      userTouchedPdfDefaults(settings.pdfDefaults),
    );
    const stripped = expandedContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    // #347 — optional table-of-contents page (Settings → PDF, or `pdf: toc: true`).
    const source = pdfOpts.toc ? withPdfToc(stripped) : stripped;
    // v4.3.0 issue #77 — same link/image rewriting as the file-export path,
    // so the print overlay (and therefore the resulting PDF from the system
    // print dialog) doesn't show `http://tauri.localhost/...` links.
    const imageRoot = extractImageRoot(source);
    await loadRenderDeps(); // printed once — no placeholder math / plain code
    const withLocalImages = await inlineLocalImages(
      renderMarkdown(source),
      imageRoot,
      ctx.filePath,
    );
    let pdfAttachments: PdfAttachmentSpec[] = [];
    let htmlBeforeLinks = withLocalImages;
    if (directPath && settings.exportEmbedAttachments) {
      const preparedAtts = await preparePdfAttachmentLinks(withLocalImages, imageRoot, ctx.filePath);
      htmlBeforeLinks = preparedAtts.html;
      pdfAttachments = preparedAtts.attachments;
    }
    const body = rewriteLinkUrls(
      rewriteImageUrls(htmlBeforeLinks, imageRoot, ctx.filePath),
      imageRoot,
      ctx.filePath,
    );

    // Print palette, independent of the app theme (see mountPrintOverlay).
    const printTheme = settings.printTheme || 'light';

    // v2.5 F3: inject @page / @media print stylesheet derived from
    // Settings → PDF defaults + per-doc `pdf:` front matter override.
    // When the user has never touched Settings AND the doc has no
    // `pdf:` block, `buildPrintStyle` returns "" and we mirror
    // pre-v2.5 webview-default behavior.
    // #347 — on Windows, move the page margins into the overlay so Chromium's
    // print headers/footers (date, title, URL) have nowhere to draw.
    const { exportMediaAlignCss } = await import('../lib/html-export');
    const isDarkPrint = printTheme === 'dark' || (printTheme === 'follow' && themeFamily(settings.theme) === 'dark');
    const printCss = [
      buildPrintStyle(pdfOpts),
      settings.renderStyle === 'github'
        ? buildGithubMarkdownCss('.solomd-print-content', { dark: isDarkPrint })
        : '',
      exportMediaAlignCss(settings.exportMediaAlign),
      isWindowsDesktop() && !directPath ? buildWindowsPrintFrameStyle(pdfOpts) : '',
    ].filter(Boolean).join('\n');
    const { overlay: printOverlay, content: printContent, cleanup } = mountPrintOverlay(
      body,
      printTheme,
      printCss,
      undefined,
      {
        codeBlockLineNumbers: settings.codeBlockLineNumbers,
        codeBlockWrap: settings.codeBlockWrap,
      },
    );

    // #301 — swap mermaid fences for SVGs and WAIT for them. This has to
    // happen after the print-theme class is on the overlay (so the diagram
    // palette matches the paper) and before `print_webview`, because the
    // native print sheet snapshots the DOM as it finds it.
    if (printContent) {
      try {
        await renderPrintMermaid(
          printContent,
          printTheme === 'dark' || (printTheme === 'follow' && themeFamily(settings.theme) === 'dark'),
        );
      } catch (e) {
        // Only reachable if the mermaid chunk itself fails to load (per-diagram
        // failures are handled inside). Printing the document with the fences
        // still as code beats refusing to print at all — and #115 says we must
        // never leave the overlay + `body.solomd-printing` mounted.
        console.error('[print] mermaid render failed', e);
      }
      // PlantUML fences were printed as code: only the preview rendered them.
      await renderPlantumlForExport(printContent, plantumlServer());
    }
    // KaTeX faces load lazily, and while one is loading WebKit draws its text
    // invisibly — print then captured math with the ∫ (KaTeX_Size2) or every
    // italic letter (KaTeX_Math: E, m, c, x, dx) missing. Load the FontFace
    // objects themselves; see print-fonts.ts for why descriptor strings like
    // `16px KaTeX_Math` were not enough on WebKitGTK.
    await waitForPrintFonts(printContent);

    // Give KaTeX / images a tick to apply layout before print.
    await new Promise((r) => setTimeout(r, 200));

    // #347 / #515 — the TOC page gets a title and page numbers, and we also
    // collect heading page numbers for the PDF document outline (bookmarks).
    let printOutlines: Array<[number, string, number, number]> = [];
    if (printContent) {
      try {
        const nav = decoratePrintToc(
          printContent,
          pdfOpts.toc ? t('settings.pdfDefaults.tocTitle') : '',
        );
        const box = printableBox(
          pdfOpts.pageSizeMm ?? { width: 210, height: 297 },
          pdfOpts.marginMm ?? { top: 15, right: 15, bottom: 15, left: 15 },
        );
        if (box) {
          withPrintPagination(printOverlay, printContent, box, (p) => {
            if (nav) {
              fillTocPageNumbers(
                nav,
                printContent,
                pdfOpts.pageSizeMm && pdfOpts.marginMm ? p.pageOf : null,
              );
            }
            printOutlines = collectPrintOutline(printContent, p.pageOf, p.yRatioOf);
          });
        } else {
          if (nav) fillTocPageNumbers(nav, printContent, null);
          printOutlines = collectPrintOutline(printContent, null, null);
        }
      } catch (e) {
        // Numbers are a nicety; a failure here must never stop the print.
        console.error('[print] toc/outline page numbers failed', e);
      }
    }
    try {
      if (directPath) {
        const mmToPt = (mm: number) => (mm * 72) / 25.4;
        const tid = toasts.info(t('toast.generatingPdf'), 0);
        try {
          await invoke('print_webview_to_pdf', {
            path: directPath,
            paper: pdfOpts.pageSizeMm
              ? [mmToPt(pdfOpts.pageSizeMm.width), mmToPt(pdfOpts.pageSizeMm.height)]
              : null,
            // No margins chosen → the app's own "Normal" 15 mm. (The print
            // sheet path passes 0 and relies on the printer's hardware
            // margins; a direct save has none, so text touched the edge.)
            margins: pdfOpts.marginMm
              ? [
                  mmToPt(pdfOpts.marginMm.top),
                  mmToPt(pdfOpts.marginMm.right),
                  mmToPt(pdfOpts.marginMm.bottom),
                  mmToPt(pdfOpts.marginMm.left),
                ]
              : [mmToPt(15), mmToPt(15), mmToPt(15), mmToPt(15)],
            outlines: printOutlines,
            title: pdfDocumentTitle,
            attachments: pdfAttachments,
            allowedRoot: desktopAllowedRoot(ctx.filePath),
          });
        } finally {
          toasts.dismiss(tid);
        }
        cleanup();
        notifyExportSaved(directPath, t('toast.exportedTo', { format: 'PDF' }));
        return;
      }
      await invoke('print_webview');
      // The native print sheet is modal; by the time invoke resolves,
      // the user has already dismissed it. Safe to tear down shortly after.
      setTimeout(cleanup, 100);
    } catch (e) {
      console.error('[print] failed', e);
      // #115 — tear down the print DOM (the full-screen #solomd-print-overlay
      // + `body.solomd-printing`) SYNCHRONOUSLY on error. The old code only
      // scheduled cleanup via setTimeout in `finally`; if the print invoke
      // rejected, the editor was left under the print-mode body state and
      // felt unresponsive ("mouse input dead after an export error" on macOS).
      cleanup();
      if (isMobile() && !options?.forcePrintDialog) {
        await exportPdf();
        return;
      }
      toasts.error(t('toast.printFailed', { error: String(e) }));
    }
  }

  async function copyAsHtml() {
    const src = copySource();
    if (!src) return;
    await loadRenderDeps();
    const html = renderMarkdown(src.source);
    const okMsg = t(src.isSelection ? 'toast.copiedSelectionAsHtml' : 'toast.copiedAsHtml');
    // Native Clipboard API first — supports rich HTML on all desktops and on
    // iOS 16+. Tauri's `writeHtml` is unimplemented on iOS so we'd otherwise
    // fall through to plain text and lose formatting.
    if (hasNativeClipboardWrite()) {
      try {
        const item = new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([stripMarkdown(src.source)], { type: 'text/plain' }),
        });
        await navigator.clipboard.write([item]);
        toasts.success(okMsg);
        return;
      } catch {
        // fall through to Tauri plugin
      }
    }
    try {
      await writeHtml(html);
      toasts.success(okMsg);
    } catch (e) {
      // Fallback: write plain HTML string as text
      try {
        await writeText(html);
        toasts.success(t(src.isSelection ? 'toast.copiedSelectionHtmlSource' : 'toast.copiedHtmlSource'));
      } catch (e2) {
        toasts.error(t('toast.copyFailed', { error: String(e2) }));
      }
    }
  }

  /**
   * #427 — Copy rendered Markdown as Word-ready rich HTML + MathML so pasting
   * into Microsoft Word / WPS Office preserves native equations, multi-line
   * code blocks, bordered tables, and per-section ordered list numbering.
   */
  async function copyAsWord() {
    const src = copySource();
    if (!src) return;
    await loadRenderDeps();
    const { buildWordClipboardHtml } = await import('../lib/word-clipboard');
    const wordHtml = buildWordClipboardHtml(renderMarkdown(src.source));
    const plain = stripMarkdown(src.source);
    const okMsg = t(src.isSelection ? 'toast.copiedSelectionAsWord' : 'toast.copiedAsWord');
    if (hasNativeClipboardWrite()) {
      try {
        const item = new ClipboardItem({
          'text/html': new Blob([wordHtml], { type: 'text/html' }),
          'text/plain': new Blob([plain], { type: 'text/plain' }),
        });
        await navigator.clipboard.write([item]);
        toasts.success(okMsg);
        return;
      } catch {
        // fall through to Tauri plugin
      }
    }
    try {
      await writeHtml(wordHtml, plain);
      toasts.success(okMsg);
    } catch (e) {
      toasts.error(t('toast.copyFailed', { error: String(e) }));
    }
  }

  async function copyAsPlainText() {
    const src = copySource();
    if (!src) return;
    const text = stripMarkdown(src.source);
    const okMsg = t(src.isSelection ? 'toast.copiedSelectionAsPlain' : 'toast.copiedAsPlain');
    try {
      await writeText(text);
      toasts.success(okMsg);
    } catch (e) {
      toasts.error(t('toast.copyFailed', { error: String(e) }));
    }
  }

  async function copyAsMarkdown() {
    const src = copySource();
    if (!src) return;
    const okMsg = t(src.isSelection ? 'toast.copiedSelectionAsMarkdown' : 'toast.copiedAsMarkdown');
    try {
      await writeText(src.source);
      toasts.success(okMsg);
    } catch (e) {
      toasts.error(t('toast.copyFailed', { error: String(e) }));
    }
  }

  /**
   * Export as PNG image (renders preview, captures with html2canvas).
   * Honors the active editor selection — matches `copyAsImage` so "select
   * region, save as image" produces an image of *just that region* instead
   * of the whole document.
   */
  async function exportImage() {
    if (shouldUseUnifiedDialog()) {
      openCustomExportDialog({ scope: 'current', format: 'png' });
      return;
    }
    track('file_exported', { format: 'image' });
    const ctx = activeOr();
    if (!ctx) return;
    const sel = getEditorSelectionMd(ctx.content);
    const source = sel ?? ctx.content;
    const isSelection = sel !== null;
    const filename = isSelection
      ? `${ctx.baseName}-selection.png`
      : `${ctx.baseName}.png`;
    const path = await pickWritePath(filename, [{ name: 'PNG Image', extensions: ['png'] }]);
    if (!path) return;
    const tid = toasts.info(t(isSelection ? 'toast.generatingSelectionImage' : 'toast.generatingImage'), 0);
    try {
      const expandedSource = await expandEmbeds(source, ctx.filePath);
      const blob = await markdownToImageBlob(expandedSource, ctx.baseName, ctx.filePath, {
        branding: settings.imageExportBranding,
        codeBlockLineNumbers: settings.codeBlockLineNumbers,
        codeBlockWrap: settings.codeBlockWrap,
      });
      await writeBlobToFile(path, blob);
      toasts.dismiss(tid);
      const msg = isIOS()
        ? iosSavedToast(filename)
        : isSelection
          ? t('toast.exportedSelectionPng')
          : t('toast.exportedPng');
      notifyExportSaved(path, msg);
    } catch (e) {
      console.error(e);
      toasts.dismiss(tid);
      toasts.error(t('toast.imageExportFailed', { error: String(e) }));
    }
  }

  /** Copy rendered markdown as a PNG image to the clipboard. */
  async function copyAsImage() {
    const ctx = activeOr();
    if (!ctx) return;
    const sel = getEditorSelectionMd(ctx.content);
    const source = sel ?? ctx.content;
    const isSelection = sel !== null;
    const tid = toasts.info(t(isSelection ? 'toast.capturingSelection' : 'toast.capturingImage'), 0);
    // Rendering and the clipboard fail for different reasons, and only a
    // clipboard failure is worth a Save dialog. A render failure used to
    // open one anyway, render again, fail again — and on Linux the user saw
    // a Save dialog that wrote nothing.
    let blob: Blob;
    try {
      const expandedSource = await expandEmbeds(source, ctx.filePath);
      blob = await markdownToImageBlob(expandedSource, ctx.baseName, ctx.filePath, {
        branding: settings.imageExportBranding,
      });
    } catch (e) {
      console.error(e);
      toasts.dismiss(tid);
      toasts.error(t('toast.copyImageFailed', { error: String(e) }));
      return;
    }
    let clipboardError: unknown = null;
    // Native Clipboard API supports `image/png` on iOS 16+ and all
    // desktops. Tauri's `writeImage` is unimplemented on iOS so we'd
    // otherwise fall through to the save-as fallback.
    if (hasNativeClipboardWrite()) {
      try {
        const item = new ClipboardItem({ 'image/png': blob });
        await navigator.clipboard.write([item]);
        toasts.dismiss(tid);
        toasts.success(t(isSelection ? 'toast.copiedSelectionAsImage' : 'toast.copiedAsImage'));
        return;
      } catch (e) {
        clipboardError = e;
        // fall through to Tauri plugin
      }
    }
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const img = await Image.fromBytes(bytes);
      await writeImage(img);
      toasts.dismiss(tid);
      toasts.success(t(isSelection ? 'toast.copiedSelectionAsImage' : 'toast.copiedAsImage'));
      return;
    } catch (e) {
      clipboardError = e;
    }
    console.error('[copy image] clipboard unavailable', clipboardError);
    toasts.dismiss(tid);
    // Fallback: save the image we already rendered to a file instead.
    try {
      const filename = `${ctx.baseName}.png`;
      const path = await pickWritePath(filename, [{ name: 'PNG Image', extensions: ['png'] }]);
      if (!path) {
        toasts.error(t('toast.copyImageFailed', { error: String(clipboardError) }));
        return;
      }
      await writeBlobToFile(path, blob);
      toasts.success(isIOS() ? iosSavedToast(filename) : t('toast.clipboardSavedPng'));
    } catch (e2) {
      toasts.error(t('toast.copyImageFailed', { error: String(e2) }));
    }
  }

  async function printDocument() {
    await exportPdfPrint({ forcePrintDialog: true });
  }

  let vectorPdfMutex: Promise<void> = Promise.resolve();

  /**
   * #607 & #595 — Render Markdown into `#solomd-print-overlay` and invoke the
   * native WebView vector PDF engine (`print_webview_to_pdf` on macOS, Windows
   * WebView2 `PrintToPdf`, and Linux WebKitGTK `PrintOperation`) so exported
   * PDFs contain crisp, selectable vector text (~150–300 KB instead of 6 MB
   * blurry raster images) plus clickable TOC links and UTF-16BE bookmarks.
   */
  async function exportMarkdownToVectorPdfFile(opts: {
    content: string;
    baseName: string;
    filePath?: string;
    outputPath: string;
    includeBookmarks: boolean;
    includeTocPage?: boolean;
    embedAttachments?: boolean;
    isMergedBook?: boolean;
    documentTitle?: string;
  }): Promise<void> {
    const prev = vectorPdfMutex;
    let release!: () => void;
    vectorPdfMutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      const expandedContent = await expandEmbeds(opts.content, opts.filePath);
      const documentTitle =
        opts.documentTitle?.trim() ||
        resolvePdfDocumentTitle({
          rootFolderName: opts.isMergedBook ? opts.baseName : undefined,
          markdown: expandedContent,
          fileName: opts.filePath || opts.baseName,
        });
      const pdfOpts = resolvePdfOptions(
        settings.pdfDefaults,
        expandedContent,
        userTouchedPdfDefaults(settings.pdfDefaults),
      );
      const stripped = expandedContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
      const wantToc =
        typeof opts.includeTocPage === 'boolean' ? opts.includeTocPage : pdfOpts.toc;
      const prepared = wantToc
        ? withPdfToc(stripped)
        : opts.includeTocPage === false
          ? stripped.replace(/^[ \t]*\[toc\][ \t]*\r?\n+/im, '')
          : stripped;
      const imageRoot = extractImageRoot(prepared);
      await loadRenderDeps();
      const withLocalImages = await inlineLocalImages(
        renderMarkdown(prepared),
        imageRoot,
        opts.filePath,
      );
      let pdfAttachments: PdfAttachmentSpec[] = [];
      let htmlBeforeLinks = withLocalImages;
      if (opts.embedAttachments !== false) {
        const preparedAtts = await preparePdfAttachmentLinks(
          withLocalImages,
          imageRoot,
          opts.filePath,
        );
        htmlBeforeLinks = preparedAtts.html;
        pdfAttachments = preparedAtts.attachments;
      }
      let body = rewriteLinkUrls(
        rewriteImageUrls(htmlBeforeLinks, imageRoot, opts.filePath),
        imageRoot,
        opts.filePath,
      );
      if (opts.isMergedBook && opts.baseName.trim()) {
        const esc = opts.baseName
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
        body = `<div class="pdf-book-cover"><div class="pdf-book-cover__title">${esc}</div></div>\n${body}`;
      }

      const printTheme = settings.printTheme || 'light';
      const { exportMediaAlignCss } = await import('../lib/html-export');
      const isDarkPrint = printTheme === 'dark' || (printTheme === 'follow' && themeFamily(settings.theme) === 'dark');
      const printCss = [
        buildPrintStyle(pdfOpts),
        settings.renderStyle === 'github'
          ? buildGithubMarkdownCss('.solomd-print-content', { dark: isDarkPrint })
          : '',
        exportMediaAlignCss(settings.exportMediaAlign),
      ].filter(Boolean).join('\n');
      const { overlay: printOverlay, content: printContent, cleanup } = mountPrintOverlay(
        body,
        printTheme,
        printCss,
        undefined,
        {
          codeBlockLineNumbers: settings.codeBlockLineNumbers,
          codeBlockWrap: settings.codeBlockWrap,
        },
      );
      try {
        if (printContent) {
          try {
            await renderPrintMermaid(
              printContent,
              printTheme === 'dark' || (printTheme === 'follow' && themeFamily(settings.theme) === 'dark'),
            );
          } catch (e) {
            console.error('[pdf-print] mermaid render failed', e);
          }
          await renderPlantumlForExport(printContent, plantumlServer());
        }
        await waitForPrintFonts(printContent);
        await new Promise((r) => setTimeout(r, 120));

        let printOutlines: Array<[number, string, number, number]> = [];
        if (printContent) {
          try {
            const nav = decoratePrintToc(
              printContent,
              wantToc ? t('settings.pdfDefaults.tocTitle') : '',
            );
            const box = printableBox(
              pdfOpts.pageSizeMm ?? { width: 210, height: 297 },
              pdfOpts.marginMm ?? { top: 15, right: 15, bottom: 15, left: 15 },
            );
            if (box) {
              withPrintPagination(printOverlay, printContent, box, (p) => {
                if (nav) {
                  fillTocPageNumbers(
                    nav,
                    printContent,
                    pdfOpts.pageSizeMm && pdfOpts.marginMm ? p.pageOf : null,
                  );
                }
                if (opts.includeBookmarks) {
                  printOutlines = collectPrintOutline(printContent, p.pageOf, p.yRatioOf);
                }
              });
            } else {
              if (nav) fillTocPageNumbers(nav, printContent, null);
              if (opts.includeBookmarks) {
                printOutlines = collectPrintOutline(printContent, null, null);
              }
            }
          } catch (e) {
            console.error('[pdf-print] toc/outline page numbers failed', e);
          }
        }

        const mmToPt = (mm: number) => (mm * 72) / 25.4;
        await invoke('print_webview_to_pdf', {
          path: opts.outputPath,
          paper: pdfOpts.pageSizeMm
            ? [mmToPt(pdfOpts.pageSizeMm.width), mmToPt(pdfOpts.pageSizeMm.height)]
            : null,
          margins: pdfOpts.marginMm
            ? [
                mmToPt(pdfOpts.marginMm.top),
                mmToPt(pdfOpts.marginMm.right),
                mmToPt(pdfOpts.marginMm.bottom),
                mmToPt(pdfOpts.marginMm.left),
              ]
            : [mmToPt(15), mmToPt(15), mmToPt(15), mmToPt(15)],
          outlines: opts.includeBookmarks ? printOutlines : [],
          title: documentTitle,
          attachments: pdfAttachments,
          allowedRoot: desktopAllowedRoot(opts.filePath),
        });
      } finally {
        cleanup();
      }
    } finally {
      release();
    }
  }

  /**
   * #535 / #359 / #572 — Direct export of a single note to `outputPath` in the
   * chosen format without opening a per-file Save dialog. Used by CustomExportDialog
   * for both single-note custom export and batch folder export.
   */
  async function exportNoteToFile(input: {
    content: string;
    baseName: string;
    filePath?: string;
    outputPath: string;
    format: 'pdf' | 'pdf-image' | 'html' | 'docx' | 'epub' | 'odt' | 'latex' | 'rtf' | 'png' | 'textpack' | 'mdz';
    includeBookmarks?: boolean;
    includeTocPage?: boolean;
    embedAttachments?: boolean;
    htmlPaginated?: boolean;
    htmlTopicNav?: boolean;
    htmlContentWidth?: number;
    isMergedBook?: boolean;
  }): Promise<void> {
    const {
      content,
      baseName,
      filePath,
      outputPath,
      format,
      includeBookmarks = settings.exportHtmlWithNav,
      includeTocPage = settings.exportIncludeTocPage,
      embedAttachments = settings.exportEmbedAttachments,
      htmlPaginated = settings.exportHtmlPaginated,
      htmlTopicNav = settings.exportHtmlTopicNav,
      htmlContentWidth = settings.exportHtmlContentWidth,
      isMergedBook = false,
    } = input;
    const resolvedContent =
      format === 'textpack' || format === 'mdz'
        ? content
        : await expandEmbeds(content, filePath);
    const pdfDocumentTitle =
      format === 'pdf' || format === 'pdf-image'
        ? resolvePdfDocumentTitle({
            rootFolderName: isMergedBook ? baseName : undefined,
            markdown: resolvedContent,
            fileName: filePath || baseName,
          })
        : '';
    if (format === 'epub' || format === 'odt' || format === 'latex' || format === 'rtf') {
      const { preprocessMarkdown } = await import('../lib/markdown');
      const { buildPandocFromArg, prepareMarkdownForPandoc } = await import('../lib/pandoc-markdown');
      const { pandocResourcePaths } = await import('../lib/pandoc-resource-paths');
      const { useWorkspaceStore } = await import('../stores/workspace');
      const workspace = useWorkspaceStore();
      let cleanedMarkdown = prepareMarkdownForPandoc(preprocessMarkdown(resolvedContent));
      // #578 — Render Mermaid fences to high-DPI PNG data URIs before Pandoc
      // runs so EPUB / ODT / RTF exports display real diagrams instead of raw code.
      if (format === 'epub' || format === 'odt' || format === 'rtf') {
        const { renderMermaidFencesInMarkdown } = await import('../lib/diagram-export');
        cleanedMarkdown = await renderMermaidFencesInMarkdown(cleanedMarkdown);
      }
      const extraArgs: string[] = [
        buildPandocFromArg(settings.markdownHardBreaks),
        `--metadata=title:${baseName}`,
      ];
      if (includeBookmarks || includeTocPage) {
        extraArgs.push('--toc', '--toc-depth=6');
      }
      if (format === 'latex' || format === 'rtf') {
        extraArgs.push('--standalone');
      }
      let cssContent: string | null = null;
      if (format === 'epub') {
        const [{ SOLOMD_EPUB_CSS }, { exportMediaAlignCss }] = await Promise.all([
          import('../lib/epub-style'),
          import('../lib/html-export'),
        ]);
        cssContent = `${SOLOMD_EPUB_CSS}\n${exportMediaAlignCss(settings.exportMediaAlign)}`;
      }
      const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const yaml = fmMatch ? fmMatch[1] : '';
      const bibMatch = yaml.match(/^bibliography\s*:\s*(.+?)\s*$/m);
      const cslMatch = yaml.match(/^csl\s*:\s*(.+?)\s*$/m);
      const stripQ = (v?: string) => (v ? v.trim().replace(/^["']|["']$/g, '') : '');
      const sAny = settings as unknown as { workspaceBibliography?: string; workspaceCsl?: string };
      const bibliography = stripQ(bibMatch?.[1]) || (sAny.workspaceBibliography || '').trim() || null;
      const csl = stripQ(cslMatch?.[1]) || (sAny.workspaceCsl || '').trim() || null;
      await invoke('pandoc_export', {
        args: {
          input_markdown: cleanedMarkdown,
          format,
          output_path: outputPath,
          bibliography,
          csl,
          template: null,
          extra_args: extraArgs,
          resource_paths: pandocResourcePaths(filePath ?? null, workspace.currentFolder),
          css_content: cssContent,
        },
      });
      return;
    }
    if (format === 'textpack' || format === 'mdz') {
      const { rewriteMarkdownForTextBundle, createTextPackArchive } = await import('../lib/textbundle');
      const { rewrittenMarkdown, assets } = rewriteMarkdownForTextBundle(content);
      const assetPairs: Array<[string, string]> = [];
      // #768 — Resolve both standard note-relative paths AND Obsidian vault-root-relative
      // paths (via primary + fallback candidates checked against `fs_files_exist`).
      for (const ref of assets) {
        const primary = resolveImagePath(ref.rawPath, null, filePath);
        const candidates = [primary, ...resolveImageFallbackPaths(ref.rawPath, null, filePath)];
        let chosen = primary;
        if (candidates.length > 1) {
          try {
            const existsList = await invoke<boolean[]>('fs_files_exist', { paths: candidates });
            const hitIdx = existsList.findIndex(Boolean);
            if (hitIdx >= 0) chosen = candidates[hitIdx];
          } catch {
            // Fall back to primary if IPC check is unavailable
          }
        }
        assetPairs.push([ref.bundleFileName, chosen]);
      }
      // #798 — Export a fresh conforming `.mdz` archive (manifest.json + index.md + assets/).
      if (format === 'mdz') {
        await invoke('export_mdz_archive', {
          outputPath,
          markdown: rewrittenMarkdown,
          assets: assetPairs,
          title: baseName || null,
        });
        return;
      }
      // #735 — Stream `.textpack` creation natively in Rust for filesystem targets so
      // 170MB+ bundles never materialize hundreds of MB of assets in WebView2 JS memory.
      if (!outputPath.startsWith('content://')) {
        await invoke('repack_textpack', {
          outputPath,
          markdown: rewrittenMarkdown,
          assets: assetPairs,
        });
        return;
      }
      const assetBytes: Record<string, Uint8Array> = {};
      for (const [bundleFileName, absPath] of assetPairs) {
        try {
          const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('read_binary_file_raw', { path: absPath });
          const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw);
          if (bytes.length > 0) assetBytes[bundleFileName] = bytes;
        } catch {
          // Skip missing local asset
        }
      }
      const zipBuf = createTextPackArchive(rewrittenMarkdown, assetBytes);
      await writeBytesToFile(outputPath, zipBuf);
      return;
    }
    if (format === 'html') {
      const html = await buildStandaloneHtml({
        content: resolvedContent,
        title: baseName,
        filePath,
        plantumlServer: plantumlServer(),
        codeBlockLineNumbers: settings.codeBlockLineNumbers,
        codeBlockWrap: settings.codeBlockWrap,
        withNav: includeBookmarks,
        paginated: includeBookmarks && htmlPaginated,
        topicNav: includeBookmarks && htmlPaginated && htmlTopicNav,
        contentWidth: htmlContentWidth,
        withTocPage: includeTocPage,
        mediaAlign: settings.exportMediaAlign,
        renderStyle: settings.renderStyle,
        embedAttachments,
        lang: settings.language,
      });
      await invoke('write_file', { path: outputPath, content: html, encoding: 'UTF-8' });
      return;
    }
    if (format === 'docx') {
      const blob = await markdownToDocxBlob(
        resolvedContent,
        baseName,
        filePath,
        settings.docxPreset,
        t('docx.contents'),
        plantumlServer(),
        await docxReferenceBytes(),
        includeTocPage,
        isMergedBook,
        settings.exportMediaAlign,
        settings.docxFirstLineIndent,
      );
      await writeBlobToFile(outputPath, blob);
      return;
    }
    if (format === 'pdf' && !isMobile()) {
      await exportMarkdownToVectorPdfFile({
        content: resolvedContent,
        baseName,
        filePath,
        outputPath,
        includeBookmarks,
        includeTocPage,
        embedAttachments,
        isMergedBook,
        documentTitle: pdfDocumentTitle,
      });
      return;
    }
    if (format === 'pdf' || format === 'pdf-image') {
      const pdfOpts = resolvePdfOptions(
        settings.pdfDefaults,
        resolvedContent,
        userTouchedPdfDefaults(settings.pdfDefaults),
      );
      const wantPdfAttachments = embedAttachments && !outputPath.startsWith('content://');
      let preparedAttachments: PdfAttachmentSpec[] = [];
      const blob = await markdownToPdfBlob(
        resolvedContent,
        baseName,
        pdfOpts,
        filePath,
        plantumlServer(),
        settings.codeBlockLineNumbers,
        {
          includeOutline: includeBookmarks,
          includeTocPage,
          tocTitle: t('settings.pdfDefaults.tocTitle'),
          coverTitle: isMergedBook ? baseName : undefined,
          documentTitle: pdfDocumentTitle,
          renderStyle: settings.renderStyle,
          embedAttachments: wantPdfAttachments,
          onPreparedAttachments: (list) => {
            preparedAttachments = list;
          },
        },
      );
      await writeBlobToFile(outputPath, blob);
      if (wantPdfAttachments && preparedAttachments.length > 0) {
        await invoke('embed_pdf_attachments', { path: outputPath, attachments: preparedAttachments, allowedRoot: desktopAllowedRoot(filePath) });
      }
      return;
    }
    if (format === 'png') {
      const blob = await markdownToImageBlob(resolvedContent, baseName, filePath, {
        branding: settings.imageExportBranding,
        codeBlockLineNumbers: settings.codeBlockLineNumbers,
        codeBlockWrap: settings.codeBlockWrap,
      });
      await writeBlobToFile(outputPath, blob);
    }
  }

  function openCustomExportDialog(preset?: {
    scope?: 'current' | 'folder';
    format?: 'pdf' | 'pdf-image' | 'html' | 'docx' | 'epub' | 'odt' | 'latex' | 'rtf' | 'png' | 'textpack' | 'mdz';
  }) {
    window.dispatchEvent(new CustomEvent('solomd:open-custom-export', { detail: preset }));
  }

  return {
    exportHtml,
    exportDocx,
    exportPdf,
    exportPdfPrint,
    printDocument,
    exportImage,
    exportNoteToFile,
    openCustomExportDialog,
    copyAsHtml,
    copyAsWord,
    copyAsPlainText,
    copyAsMarkdown,
    copyAsImage,
  };
}
