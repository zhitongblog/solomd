/**
 * #888 — DOM host that backs script snippet APIs: message boxes / prompts,
 * toasts, log window + file log mirror, progress bar, and the custom HTML
 * window with sandboxed two-way messaging.
 */
import {
  buildSnippetWindowSrcdoc,
  formatScriptLogLine,
  snippetWindowResultFromMessage,
  type SnippetMsgBoxOptions,
  type SnippetMsgBoxResult,
  type SnippetNotifyOptions,
  type SnippetProgressController,
  type SnippetPromptOptions,
  type SnippetScriptHost,
  type SnippetWindowBaseHandle,
  type SnippetWindowOptions,
  type SnippetWindowResult,
} from './snippet-script';

const STYLE_ID = 'solomd-snippet-host-style';
const LOG_MAX_ENTRIES = 400;

function ensureStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.solomd-sd-mask {
  position: fixed; inset: 0; z-index: 120000;
  display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.38);
  font: 13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
}
.solomd-sd-panel {
  width: min(440px, 92vw); max-height: 86vh; display: flex; flex-direction: column;
  background: var(--bg-pop, var(--bg, #ffffff)); color: var(--fg, var(--text, #1f2328));
  border: 1px solid var(--border, rgba(0,0,0,0.16)); border-radius: 10px;
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.28); overflow: hidden;
}
.solomd-sd-panel__head {
  padding: 11px 16px; font-weight: 600; font-size: 13px;
  border-bottom: 1px solid var(--border, rgba(0,0,0,0.1));
}
.solomd-sd-panel__body { padding: 16px; display: flex; gap: 12px; align-items: flex-start; overflow-y: auto; }
.solomd-sd-panel__icon {
  flex: 0 0 auto; width: 24px; height: 24px; border-radius: 50%;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 14px; font-weight: 700; color: #fff; background: #2563eb;
}
.solomd-sd-panel__icon--success { background: #16a34a; }
.solomd-sd-panel__icon--warning { background: #d97706; }
.solomd-sd-panel__icon--error { background: #dc2626; }
.solomd-sd-panel__icon--question { background: #7c3aed; }
.solomd-sd-panel__message { white-space: pre-wrap; word-break: break-word; flex: 1; min-width: 0; }
.solomd-sd-panel__input {
  width: 100%; box-sizing: border-box; margin-top: 4px; padding: 7px 9px;
  border: 1px solid var(--border, rgba(0,0,0,0.18)); border-radius: 6px;
  background: var(--bg-input, var(--bg-soft, #f7f7f7)); color: inherit;
  font: inherit; outline: none;
}
.solomd-sd-panel__input:focus { border-color: var(--accent, #2563eb); }
.solomd-sd-panel__foot {
  padding: 10px 16px; display: flex; justify-content: flex-end; gap: 8px;
  border-top: 1px solid var(--border, rgba(0,0,0,0.1));
}
.solomd-sd-btn {
  padding: 6px 14px; border-radius: 6px; font: inherit; cursor: pointer;
  border: 1px solid var(--border, rgba(0,0,0,0.16));
  background: var(--fill-1, #f2f2f2); color: inherit;
}
.solomd-sd-btn--primary { background: #2563eb; border-color: #2563eb; color: #fff; }
.solomd-sd-btn:focus-visible { outline: 2px solid var(--accent, #2563eb); outline-offset: 1px; }
.solomd-sd-log {
  position: fixed; right: 14px; bottom: 14px; z-index: 115000;
  width: min(380px, calc(100vw - 28px)); max-height: 280px;
  display: flex; flex-direction: column;
  background: var(--bg-pop, var(--bg, #ffffff)); color: var(--fg, var(--text, #1f2328));
  border: 1px solid var(--border, rgba(0,0,0,0.16)); border-radius: 9px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25); overflow: hidden;
  font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.solomd-sd-log__head {
  display: flex; align-items: center; gap: 6px; padding: 6px 10px;
  border-bottom: 1px solid var(--border, rgba(0,0,0,0.1));
  font: 600 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
}
.solomd-sd-log__title { flex: 1; }
.solomd-sd-log__btn {
  border: 0; background: transparent; color: var(--fg-muted, #666); cursor: pointer;
  font: inherit; padding: 1px 5px; border-radius: 4px;
}
.solomd-sd-log__btn:hover { background: var(--fill-1, rgba(0,0,0,0.07)); color: inherit; }
.solomd-sd-log__body { overflow-y: auto; padding: 6px 10px; white-space: pre-wrap; word-break: break-word; }
.solomd-sd-log__line { padding: 1px 0; }
.solomd-sd-log__line--warn { color: #b45309; }
.solomd-sd-log__line--error { color: #dc2626; }
.solomd-sd-log__line--debug { opacity: 0.7; }
.solomd-sd-progress {
  position: fixed; top: 18px; left: 50%; transform: translateX(-50%); z-index: 125000;
  width: min(360px, calc(100vw - 32px)); padding: 10px 14px;
  background: var(--bg-pop, var(--bg, #ffffff)); color: var(--fg, var(--text, #1f2328));
  border: 1px solid var(--border, rgba(0,0,0,0.16)); border-radius: 9px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25);
  font: 12px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
}
.solomd-sd-progress__head { display: flex; justify-content: space-between; gap: 10px; margin-bottom: 6px; }
.solomd-sd-progress__title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.solomd-sd-progress__msg { opacity: 0.75; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.solomd-sd-progress__track { height: 6px; border-radius: 99px; background: var(--fill-1, rgba(0,0,0,0.1)); overflow: hidden; }
.solomd-sd-progress__fill { height: 100%; width: 0%; border-radius: 99px; background: var(--accent, #2563eb); transition: width 0.12s ease; }
.solomd-sd-win-mask { position: fixed; inset: 0; z-index: 130000; background: rgba(0, 0, 0, 0.25); }
.solomd-sd-win {
  position: fixed; overflow: hidden; border-radius: 8px;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.4);
  background: var(--bg, #ffffff);
}
.solomd-sd-win__iframe { width: 100%; height: 100%; border: 0; display: block; background: transparent; }
`;
  document.head.appendChild(style);
}

function div(className: string, text?: string): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    onClick();
  });
  return btn;
}

const ICONS: Record<string, { glyph: string; cls: string }> = {
  info: { glyph: 'i', cls: '' },
  success: { glyph: '✓', cls: 'solomd-sd-panel__icon--success' },
  warning: { glyph: '!', cls: 'solomd-sd-panel__icon--warning' },
  error: { glyph: '✕', cls: 'solomd-sd-panel__icon--error' },
  question: { glyph: '?', cls: 'solomd-sd-panel__icon--question' },
};

export interface SnippetHostUiOptions {
  zh: boolean;
  notify?: (message: string, type: 'info' | 'success' | 'warning' | 'error', duration?: number) => void;
}

export function createDomSnippetHost(ui: SnippetHostUiOptions): SnippetScriptHost {
  const zh = !!ui.zh;
  ensureStyles();

  const msgBox = (opts: SnippetMsgBoxOptions): Promise<SnippetMsgBoxResult> => {
    return new Promise((resolve) => {
      const buttons = opts.buttons && opts.buttons.length ? opts.buttons.slice() : [zh ? '确定' : 'OK'];
      const icon = ICONS[opts.type || 'info'] || ICONS.info;
      const overlay = div('solomd-sd-mask');
      const panel = div('solomd-sd-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      if (opts.title) panel.appendChild(div('solomd-sd-panel__head', opts.title));
      const body = div('solomd-sd-panel__body');
      body.appendChild(div(`solomd-sd-panel__icon ${icon.cls}`, icon.glyph));
      body.appendChild(div('solomd-sd-panel__message', String(opts.message ?? '')));
      panel.appendChild(body);
      const foot = div('solomd-sd-panel__foot');
      let closed = false;
      const btnNodes: HTMLButtonElement[] = [];
      const finish = (res: SnippetMsgBoxResult) => {
        if (closed) return;
        closed = true;
        window.removeEventListener('keydown', onKey, true);
        overlay.remove();
        resolve(res);
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        const idx = buttons.length - 1;
        finish({ ok: false, buttonIndex: idx, button: buttons[idx], cancelled: true });
      };
      buttons.forEach((label, i) => {
        const btn = button(label, `solomd-sd-btn${i === 0 ? ' solomd-sd-btn--primary' : ''}`, () =>
          finish({ ok: i === 0, buttonIndex: i, button: label, cancelled: false }),
        );
        btnNodes.push(btn);
        foot.appendChild(btn);
      });
      panel.appendChild(foot);
      overlay.appendChild(panel);
      document.body.appendChild(overlay);
      window.addEventListener('keydown', onKey, true);
      btnNodes[Math.max(0, Math.min(buttons.length - 1, opts.defaultId ?? 0))]?.focus();
    });
  };

  const confirm = async (
    message: string,
    opts?: Omit<SnippetMsgBoxOptions, 'message'>,
  ): Promise<boolean> => {
    const res = await msgBox({
      ...(opts || {}),
      message,
      type: opts?.type ?? 'question',
      buttons: opts?.buttons && opts.buttons.length ? opts.buttons : [zh ? '确定' : 'OK', zh ? '取消' : 'Cancel'],
    });
    return !res.cancelled && res.buttonIndex === 0;
  };

  const prompt = (opts: SnippetPromptOptions): Promise<string | null> => {
    return new Promise((resolve) => {
      const overlay = div('solomd-sd-mask');
      const panel = div('solomd-sd-panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      panel.appendChild(div('solomd-sd-panel__head', opts.title || (zh ? '输入' : 'Input')));
      const body = div('solomd-sd-panel__body');
      const wrap = div('solomd-sd-panel__message');
      wrap.appendChild(div('', String(opts.message ?? '')));
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'solomd-sd-panel__input';
      input.value = opts.defaultValue ?? '';
      if (opts.placeholder) input.placeholder = opts.placeholder;
      wrap.appendChild(input);
      body.appendChild(wrap);
      panel.appendChild(body);
      const foot = div('solomd-sd-panel__foot');
      let closed = false;
      const finish = (value: string | null) => {
        if (closed) return;
        closed = true;
        window.removeEventListener('keydown', onKey, true);
        overlay.remove();
        resolve(value);
      };
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== 'Escape') return;
        ev.preventDefault();
        ev.stopPropagation();
        finish(null);
      };
      const okBtn = button(zh ? '确定' : 'OK', 'solomd-sd-btn solomd-sd-btn--primary', () => finish(input.value));
      const cancelBtn = button(zh ? '取消' : 'Cancel', 'solomd-sd-btn', () => finish(null));
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          ev.stopPropagation();
          finish(input.value);
        }
      });
      foot.append(cancelBtn, okBtn);
      panel.appendChild(foot);
      overlay.appendChild(panel);
      document.body.appendChild(overlay);
      window.addEventListener('keydown', onKey, true);
      input.focus();
      input.select();
    });
  };

  const notify = (message: string, opts?: SnippetNotifyOptions) => {
    const type = opts?.type || 'info';
    if (ui.notify) {
      ui.notify(message, type, opts?.duration);
      return;
    }
    if (typeof document === 'undefined') return;
    const toast = div('solomd-sd-log__line', message);
    toast.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:140000;padding:8px 12px;border-radius:8px;background:var(--bg-pop,#fff);color:var(--fg,#222);border:1px solid var(--border,rgba(0,0,0,.15));box-shadow:0 8px 24px rgba(0,0,0,.22);';
    document.body.appendChild(toast);
    window.setTimeout(() => toast.remove(), opts?.duration ?? 2600);
  };

  let logPanel: HTMLElement | null = null;
  let logBody: HTMLElement | null = null;
  const ensureLogPanel = (): HTMLElement => {
    if (logPanel && logPanel.isConnected && logBody) return logBody;
    logPanel = div('solomd-sd-log');
    const head = div('solomd-sd-log__head');
    head.appendChild(div('solomd-sd-log__title', zh ? '脚本日志' : 'Script log'));
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'solomd-sd-log__btn';
    clearBtn.textContent = zh ? '清空' : 'Clear';
    clearBtn.addEventListener('click', () => {
      if (logBody) logBody.textContent = '';
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'solomd-sd-log__btn';
    closeBtn.textContent = '×';
    closeBtn.title = zh ? '关闭' : 'Close';
    closeBtn.addEventListener('click', () => {
      logPanel?.remove();
      logPanel = null;
      logBody = null;
    });
    head.append(clearBtn, closeBtn);
    logBody = div('solomd-sd-log__body');
    logPanel.append(head, logBody);
    document.body.appendChild(logPanel);
    return logBody;
  };

  const writeFileLog = async (line: string): Promise<void> => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('append_script_log', { line });
    } catch (err) {
      console.warn('[snippet] script log file append failed', err);
    }
  };

  const log = (level: string, message: string, toFile: boolean): void | Promise<void> => {
    const line = formatScriptLogLine(level, message);
    if (typeof document !== 'undefined') {
      const body = ensureLogPanel();
      const row = div(`solomd-sd-log__line solomd-sd-log__line--${level}`, line);
      body.appendChild(row);
      while (body.childElementCount > LOG_MAX_ENTRIES) body.firstElementChild?.remove();
      body.scrollTop = body.scrollHeight;
    }
    if (toFile) return writeFileLog(line);
  };

  const progress = (title: string, max?: number): SnippetProgressController => {
    if (typeof document === 'undefined') {
      return { update() {}, done() {} };
    }
    const total = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : 100;
    const wrap = div('solomd-sd-progress');
    const head = div('solomd-sd-progress__head');
    head.appendChild(div('solomd-sd-progress__title', title || (zh ? '处理中' : 'Working')));
    const msg = div('solomd-sd-progress__msg');
    head.appendChild(msg);
    const track = div('solomd-sd-progress__track');
    const fill = div('solomd-sd-progress__fill');
    track.appendChild(fill);
    wrap.append(head, track);
    document.body.appendChild(wrap);
    let finished = false;
    const apply = (value: number, message?: string) => {
      const n = Number(value);
      const pct = Number.isFinite(n) ? Math.max(0, Math.min(100, (n / total) * 100)) : 0;
      fill.style.width = `${pct.toFixed(1)}%`;
      if (message !== undefined) msg.textContent = message;
    };
    return {
      update(value: number, message?: string) {
        if (!finished) apply(value, message);
      },
      done(message?: string) {
        if (finished) return;
        finished = true;
        apply(total, message);
        window.setTimeout(() => wrap.remove(), 220);
      },
    };
  };

  const windowStack: HTMLElement[] = [];
  const openWindow = (opts: SnippetWindowOptions): SnippetWindowBaseHandle => {
    if (typeof document === 'undefined') {
      return {
        postMessage() {},
        closed: Promise.resolve({ ok: false, data: undefined, reason: 'close' as const }),
      };
    }
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const rawW = Number(opts.width);
    const rawH = Number(opts.height);
    const width = Math.max(160, Math.min(Math.round(Number.isFinite(rawW) && rawW > 0 ? rawW : 480), Math.max(160, vw - 8)));
    const height = Math.max(120, Math.min(Math.round(Number.isFinite(rawH) && rawH > 0 ? rawH : 360), Math.max(120, vh - 8)));
    const rawX = Number(opts.x);
    const rawY = Number(opts.y);
    const left = Math.max(0, Math.min(Number.isFinite(rawX) ? Math.round(rawX) : Math.round((vw - width) / 2), vw - width));
    const top = Math.max(0, Math.min(Number.isFinite(rawY) ? Math.round(rawY) : Math.round((vh - height) / 2), vh - height));

    const mask = div('solomd-sd-win-mask');
    const frame = div('solomd-sd-win');
    frame.style.left = `${left}px`;
    frame.style.top = `${top}px`;
    frame.style.width = `${width}px`;
    frame.style.height = `${height}px`;
    if (opts.title) frame.setAttribute('aria-label', opts.title);
    const iframe = document.createElement('iframe');
    iframe.className = 'solomd-sd-win__iframe';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('title', opts.title || 'SoloMD script window');
    frame.appendChild(iframe);
    mask.appendChild(frame);
    document.body.appendChild(mask);
    windowStack.push(mask);

    let resolveClosed!: (result: SnippetWindowResult) => void;
    const closed = new Promise<SnippetWindowResult>((res) => {
      resolveClosed = res;
    });
    let done = false;
    const reply = (data: unknown) => {
      try {
        iframe.contentWindow?.postMessage({ __solomdHost: true, type: 'message', data }, '*');
      } catch {
        /* iframe not ready */
      }
    };
    function onMessage(ev: MessageEvent) {
      if (ev.source !== iframe.contentWindow) return;
      const parsed = snippetWindowResultFromMessage(ev.data);
      if (!parsed) return;
      if (parsed.kind === 'result') {
        finish(parsed.result);
        return;
      }
      try {
        opts.onMessage?.(parsed.data, reply);
      } catch (err) {
        console.warn('[snippet] window onMessage handler failed', err);
      }
    }
    function onKey(ev: KeyboardEvent) {
      if (ev.key !== 'Escape' || windowStack[windowStack.length - 1] !== mask) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish({ ok: false, data: undefined, reason: 'escape' });
    }
    function finish(result: SnippetWindowResult) {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMessage);
      window.removeEventListener('keydown', onKey, true);
      const idx = windowStack.indexOf(mask);
      if (idx >= 0) windowStack.splice(idx, 1);
      mask.remove();
      resolveClosed(result);
    }
    window.addEventListener('message', onMessage);
    window.addEventListener('keydown', onKey, true);
    iframe.addEventListener('load', () => {
      if (opts.data !== undefined) reply(opts.data);
    });
    iframe.srcdoc = buildSnippetWindowSrcdoc(opts.html);
    return { postMessage: reply, closed };
  };

  return {
    callEditor: () => Promise.reject(new Error('callEditor must be supplied by the caller')),
    runCommand: () => {},
    msgBox,
    confirm,
    prompt,
    notify,
    log,
    progress,
    openWindow,
  };
}
