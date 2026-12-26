/**
 * #889 / #886 — Shared chart interactions: a lightweight DOM context menu
 * (zoom / copy as image / edit source), a source editing dialog that works in
 * every view mode, and pure helpers to locate + replace a fenced diagram's
 * body in Markdown.
 */
import { svgToPngBlob, diagramBackground } from './mermaid-export';
import { writePngToClipboard } from './image-clipboard';

const STYLE_ID = 'solomd-diagram-actions-style';

function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.solomd-chart-menu {
  position: fixed;
  z-index: 100000;
  min-width: 170px;
  padding: 4px;
  background: var(--bg-pop, #ffffff);
  color: var(--text, #222222);
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  font: 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif;
}
.solomd-chart-menu__item {
  display: block;
  width: 100%;
  padding: 6px 10px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: default;
  white-space: nowrap;
}
.solomd-chart-menu__item:hover:not(:disabled),
.solomd-chart-menu__item:focus-visible {
  background: var(--fill-1, rgba(0, 0, 0, 0.07));
  outline: none;
}
.solomd-chart-menu__item:disabled {
  opacity: 0.45;
}
.solomd-diagram-dialog {
  position: fixed;
  inset: 0;
  z-index: 100001;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.35);
}
.solomd-diagram-dialog__panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(680px, 92vw);
  padding: 14px;
  background: var(--bg-pop, #ffffff);
  color: var(--text, #222222);
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  border-radius: 10px;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.28);
  font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
}
.solomd-diagram-dialog__title {
  font-weight: 600;
  font-size: 14px;
}
.solomd-diagram-dialog__textarea {
  width: 100%;
  min-height: 280px;
  box-sizing: border-box;
  resize: vertical;
  padding: 10px;
  background: var(--bg-input, #f7f7f7);
  color: inherit;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.16));
  border-radius: 6px;
  font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  tab-size: 2;
}
.solomd-diagram-dialog__footer {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
}
.solomd-diagram-dialog__hint {
  flex: 1;
  opacity: 0.65;
  font-size: 12px;
}
.solomd-diagram-dialog__btn {
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.16));
  background: var(--fill-1, #f2f2f2);
  color: inherit;
  font: inherit;
  cursor: default;
}
.solomd-diagram-dialog__btn--primary {
  background: var(--accent, #2563eb);
  border-color: var(--accent, #2563eb);
  color: #ffffff;
}
`;
  document.head.appendChild(style);
}

export interface ChartMenuOptions {
  zh: boolean;
  hasSvg: boolean;
  onZoom: () => void;
  onCopy: () => void;
  onEdit?: () => void;
  /** #887 — graphical mindmap editor for ```markmap blocks. */
  onEditMindmap?: () => void;
}

let activeMenu: { el: HTMLElement; dispose: () => void } | null = null;

export function closeChartContextMenu(): void {
  activeMenu?.dispose();
  activeMenu = null;
}

/**
 * Show the chart context menu at the pointer: 图片放大(&Z) / 复制为图片(&G) /
 * 编辑图表(&E) (English labels when `zh` is false). Returns true when shown.
 */
export function openChartContextMenu(event: MouseEvent, opts: ChartMenuOptions): boolean {
  if (typeof document === 'undefined') return false;
  event.preventDefault();
  event.stopPropagation();
  closeChartContextMenu();
  ensureStyles();

  const items: Array<{ key: string; label: string; run?: () => void; disabled?: boolean }> = [
    {
      key: 'z',
      label: opts.zh ? '图片放大(&Z)' : 'Zoom image (&Z)',
      run: () => opts.onZoom(),
      disabled: !opts.hasSvg,
    },
    {
      key: 'g',
      label: opts.zh ? '复制为图片(&G)' : 'Copy as image (&G)',
      run: () => opts.onCopy(),
      disabled: !opts.hasSvg,
    },
  ];
  if (opts.onEditMindmap) {
    items.push({
      key: 'm',
      label: opts.zh ? '思维导图编辑(&M)' : 'Mindmap editor (&M)',
      run: () => opts.onEditMindmap!(),
    });
  }
  if (opts.onEdit) {
    items.push({
      key: 'e',
      label: opts.zh ? '编辑图表(&E)' : 'Edit diagram (&E)',
      run: () => opts.onEdit!(),
    });
  }

  const menu = document.createElement('div');
  menu.className = 'solomd-chart-menu';
  menu.setAttribute('role', 'menu');
  const buttons: HTMLButtonElement[] = [];
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'solomd-chart-menu__item';
    btn.setAttribute('role', 'menuitem');
    // #898 — Render Win32 mnemonic syntax `(&G)` as underlined `(G)` without
    // showing a raw `&` character in HTML context menu buttons.
    const mnemonicMatch = /^(.*)\(&([A-Za-z0-9])\)(.*)$/.exec(item.label);
    if (mnemonicMatch) {
      btn.append(document.createTextNode(`${mnemonicMatch[1]}(`));
      const u = document.createElement('u');
      u.textContent = mnemonicMatch[2];
      btn.append(u);
      btn.append(document.createTextNode(`)${mnemonicMatch[3]}`));
    } else {
      btn.textContent = item.label;
    }
    btn.disabled = !!item.disabled;
    btn.addEventListener('mousedown', (ev) => ev.preventDefault());
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (btn.disabled) return;
      closeChartContextMenu();
      item.run?.();
    });
    menu.appendChild(btn);
    buttons.push(btn);
  }
  document.body.appendChild(menu);

  const x = Math.max(4, Math.min(event.clientX, window.innerWidth - menu.offsetWidth - 4));
  const y = Math.max(4, Math.min(event.clientY, window.innerHeight - menu.offsetHeight - 4));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;

  const onPointerDown = (ev: Event) => {
    if (ev.target instanceof Node && menu.contains(ev.target)) return;
    closeChartContextMenu();
  };
  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeChartContextMenu();
      return;
    }
    const lower = ev.key.toLowerCase();
    const hit = items.find((i) => i.key === lower && !i.disabled && i.run);
    if (hit) {
      ev.preventDefault();
      ev.stopPropagation();
      closeChartContextMenu();
      hit.run?.();
    }
  };
  const onScroll = () => closeChartContextMenu();
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('blur', onScroll);
  const dispose = () => {
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('blur', onScroll);
    menu.remove();
  };
  activeMenu = { el: menu, dispose };
  buttons.find((b) => !b.disabled)?.focus({ preventScroll: true });
  return true;
}

export async function copyDiagramSvgToClipboard(svg: SVGElement, zh: boolean): Promise<boolean> {
  try {
    const blob = await svgToPngBlob(svg, { scale: 2, background: diagramBackground() });
    await writePngToClipboard(blob);
    return true;
  } catch (err) {
    console.warn(`[diagram] ${zh ? '复制为图片失败' : 'copy as image failed'}:`, err);
    return false;
  }
}

export interface DiagramSourceDialogOptions {
  source: string;
  zh: boolean;
  language?: string;
  onSave: (nextSource: string) => void;
}

let activeDialog: HTMLElement | null = null;

/** Open a modal source editor for a fenced diagram; saves back via `onSave`. */
export function openDiagramSourceDialog(opts: DiagramSourceDialogOptions): void {
  if (typeof document === 'undefined') return;
  activeDialog?.remove();
  ensureStyles();

  const overlay = document.createElement('div');
  overlay.className = 'solomd-diagram-dialog';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');

  const panel = document.createElement('div');
  panel.className = 'solomd-diagram-dialog__panel';

  const title = document.createElement('div');
  title.className = 'solomd-diagram-dialog__title';
  title.textContent = opts.zh ? '编辑图表' : 'Edit diagram';

  const textarea = document.createElement('textarea');
  textarea.className = 'solomd-diagram-dialog__textarea';
  textarea.spellcheck = false;
  textarea.value = opts.source;

  const footer = document.createElement('div');
  footer.className = 'solomd-diagram-dialog__footer';
  const hint = document.createElement('span');
  hint.className = 'solomd-diagram-dialog__hint';
  hint.textContent = opts.zh ? 'Esc 取消 · Ctrl+Enter 保存' : 'Esc to cancel · Ctrl+Enter to save';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'solomd-diagram-dialog__btn';
  cancelBtn.textContent = opts.zh ? '取消' : 'Cancel';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'solomd-diagram-dialog__btn solomd-diagram-dialog__btn--primary';
  saveBtn.textContent = opts.zh ? '保存' : 'Save';
  footer.append(hint, cancelBtn, saveBtn);
  panel.append(title, textarea, footer);
  overlay.appendChild(panel);

  const close = () => {
    overlay.remove();
    if (activeDialog === overlay) activeDialog = null;
  };
  const save = () => {
    const next = textarea.value;
    close();
    if (next.replace(/\r\n/g, '\n').trim() !== opts.source.replace(/\r\n/g, '\n').trim()) {
      opts.onSave(next.replace(/\r\n/g, '\n').replace(/\n+$/, ''));
    }
  };
  cancelBtn.addEventListener('click', close);
  saveBtn.addEventListener('click', save);
  overlay.addEventListener('mousedown', (ev) => {
    if (ev.target === overlay) close();
  });
  textarea.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      close();
    } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      ev.stopPropagation();
      save();
    }
  });
  document.body.appendChild(overlay);
  activeDialog = overlay;
  textarea.focus();
}

export interface DiagramFenceRange {
  bodyFrom: number;
  bodyTo: number;
  language: string;
}

/**
 * Locate the fenced code block whose body matches `source` in `doc` and
 * return the document offsets of its body, for replacing with edited source.
 */
export function findDiagramFenceRange(doc: string, source: string): DiagramFenceRange | null {
  const target = String(source ?? '').replace(/\r\n/g, '\n').trim();
  const lines = doc.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)\s*$/.exec(lines[i]);
    if (!open || !open[3]) continue;
    const fenceChar = open[2][0] === '`' ? '`' : '~';
    const fenceLen = open[2].length;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j].replace(/\r$/, '');
      if (new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(line)) break;
    }
    if (j >= lines.length) continue;
    const bodyLines = lines.slice(i + 1, j);
    const body = bodyLines.join('\n').replace(/\r$/, '');
    if (body.trim() === target) {
      let bodyFrom = 0;
      for (let k = 0; k < i + 1; k++) bodyFrom += lines[k].length + 1;
      return {
        bodyFrom,
        bodyTo: bodyFrom + bodyLines.join('\n').length,
        language: open[3].toLowerCase(),
      };
    }
    i = j;
  }
  return null;
}

/** Replace the matched diagram body in `doc`; returns null when not found. */
export function replaceDiagramSource(doc: string, oldSource: string, newSource: string): string | null {
  const range = findDiagramFenceRange(doc, oldSource);
  if (!range) return null;
  return (
    doc.slice(0, range.bodyFrom) +
    String(newSource).replace(/\r\n/g, '\n').replace(/\n+$/, '') +
    doc.slice(range.bodyTo)
  );
}
