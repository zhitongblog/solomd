/**
 * excalidraw-runtime.ts — Single dynamic-import adapter for `@excalidraw/excalidraw`.
 *
 * Keeps all React + Excalidraw imports isolated behind lazy `import()` so
 * SoloMD's main startup bundle pays 0 bytes until the user actually opens an
 * Excalidraw diagram or `.excalidraw` file.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import { compactExcalidrawSceneJson, excalidrawLangCodeFor } from './excalidraw';

export interface ExcalidrawThemeTokens {
  colorScheme: 'light' | 'dark';
  locale: string;
}

export interface MountExcalidrawOptions {
  /** Initial Excalidraw JSON string ('{}' or '' = empty canvas). */
  sceneJson: string;
  /** Theme & locale derived from SoloMD settings (`themeFamily` + `settings.language`). */
  theme: ExcalidrawThemeTokens;
  /** Read-only view mode. */
  readOnly?: boolean;
  /** Debounced callback fired whenever actual drawing content changes. */
  onSceneChange?: (nextSceneJson: string) => void;
  /** Debounce window in ms (default 280). */
  debounceMs?: number;
}

export interface ExcalidrawHandle {
  /** Replace canvas contents from an external JSON string without echoing `onSceneChange`. */
  loadScene(sceneJson: string): void;
  /** Current compacted Excalidraw JSON string. */
  getSceneString(): string;
  /** Flush any pending debounced edit immediately (call right before unmount/close). */
  flush(): void;
  /** Update theme / language on a live canvas. */
  setTheme(theme: ExcalidrawThemeTokens): void;
  /** Unmount React root and clean up observers/timers. */
  destroy(): void;
}

let modsPromise: Promise<{
  ExcalidrawMod: any;
  React: any;
  ReactDOMClient: any;
}> | null = null;

async function loadMods() {
  if (!modsPromise) {
    modsPromise = (async () => {
      const [ExcalidrawMod, React, ReactDOMClient] = await Promise.all([
        import('@excalidraw/excalidraw'),
        import('react'),
        import('react-dom/client'),
      ]);
      try {
        await import('@excalidraw/excalidraw/index.css');
      } catch {
        /* best-effort CSS side-effect import */
      }
      return { ExcalidrawMod, React, ReactDOMClient };
    })();
  }
  return modsPromise;
}

function effectiveRootZoom(): number {
  try {
    const z = getComputedStyle(document.documentElement).zoom;
    const n = z ? parseFloat(z) : 1;
    return Number.isFinite(n) && n > 0 ? n : 1;
  } catch {
    return 1;
  }
}

function sceneContentSignature(
  elements: readonly any[] | undefined,
  appState: Record<string, any> | undefined,
  files: Record<string, any> | undefined,
): string {
  const active = Array.isArray(elements) ? elements.filter((el) => el && !el.isDeleted) : [];
  const elParts = active.map(
    (el) =>
      `${el.id ?? ''}:${el.type ?? ''}:${el.version ?? 0}:${el.versionNonce ?? 0}:${Math.round(el.x ?? 0)},${Math.round(el.y ?? 0)},${Math.round(el.width ?? 0)},${Math.round(el.height ?? 0)}:${el.strokeColor ?? ''}:${el.backgroundColor ?? ''}:${el.text ?? ''}`,
  );
  const bg = typeof appState?.viewBackgroundColor === 'string' ? appState.viewBackgroundColor : '#ffffff';
  const grid = appState?.gridModeEnabled ? '1' : '0';
  const fileCount = files && typeof files === 'object' ? Object.keys(files).length : 0;
  return `${active.length}|${bg}|${grid}|${fileCount}|${elParts.join(';')}`;
}

function parseInitialScene(ExcalidrawMod: any, rawJson: string, colorScheme: 'light' | 'dark') {
  const { restoreElements } = ExcalidrawMod;
  let rawElements: any[] = [];
  let rawAppState: Record<string, any> = {};
  let rawFiles: Record<string, any> = {};

  const trimmed = (rawJson || '').trim();
  if (trimmed && trimmed !== '{}') {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.elements)) rawElements = parsed.elements;
        if (parsed.appState && typeof parsed.appState === 'object') rawAppState = parsed.appState;
        if (parsed.files && typeof parsed.files === 'object') rawFiles = parsed.files;
      }
    } catch {
      /* corrupt / hand-edited JSON -> fall back to empty canvas */
    }
  }

  let elements: any[] = [];
  try {
    elements =
      typeof restoreElements === 'function'
        ? restoreElements(rawElements, null, { refreshDimensions: true, repairBindings: true })
        : rawElements;
  } catch {
    elements = rawElements;
  }

  const appState: Record<string, any> = {
    theme: colorScheme,
    viewBackgroundColor:
      typeof rawAppState.viewBackgroundColor === 'string' ? rawAppState.viewBackgroundColor : '#ffffff',
  };
  if (typeof rawAppState.gridSize === 'number') appState.gridSize = rawAppState.gridSize;
  if (typeof rawAppState.gridModeEnabled === 'boolean') {
    appState.gridModeEnabled = rawAppState.gridModeEnabled;
  }

  return {
    elements,
    appState,
    files: rawFiles,
    scrollToContent: elements.some((el) => el && !el.isDeleted),
  };
}

export async function mountExcalidraw(
  el: HTMLElement,
  opts: MountExcalidrawOptions,
): Promise<ExcalidrawHandle> {
  const { ExcalidrawMod, React, ReactDOMClient } = await loadMods();
  const { Excalidraw, serializeAsJSON } = ExcalidrawMod;

  // Counteract SoloMD's root `documentElement.style.zoom` so HTML5 canvas
  // getBoundingClientRect() and PointerEvent clientX/clientY align 1:1.
  const host = document.createElement('div');
  host.className = 'solomd-excalidraw-host';
  host.style.position = 'absolute';
  host.style.inset = '0';
  host.style.width = '100%';
  host.style.height = '100%';
  const syncZoom = () => {
    const z = effectiveRootZoom();
    host.style.zoom = z !== 1 ? String(1 / z) : '';
  };
  syncZoom();
  el.innerHTML = '';
  el.appendChild(host);

  let currentTheme: ExcalidrawThemeTokens = { ...opts.theme };
  const initial = parseInitialScene(ExcalidrawMod, opts.sceneJson, currentTheme.colorScheme);

  let apiRef: any = null;
  let destroyed = false;
  let suppressChanges = true;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingSerialized: string | null = null;

  let latestElements: readonly any[] = initial.elements;
  let latestAppState: Record<string, any> = initial.appState;
  let latestFiles: Record<string, any> = initial.files;

  let lastSavedSignature = sceneContentSignature(initial.elements, initial.appState, initial.files);
  let lastSavedJson = (opts.sceneJson || '{}').trim() || '{}';

  const serializeCurrent = (): string => {
    try {
      if (typeof serializeAsJSON === 'function') {
        const raw = serializeAsJSON(latestElements, latestAppState, latestFiles, 'local');
        return compactExcalidrawSceneJson(raw);
      }
    } catch {
      /* fall through */
    }
    return compactExcalidrawSceneJson(
      JSON.stringify({
        type: 'excalidraw',
        version: 2,
        elements: latestElements,
        appState: {
          viewBackgroundColor: latestAppState?.viewBackgroundColor ?? '#ffffff',
          gridModeEnabled: Boolean(latestAppState?.gridModeEnabled),
        },
        files: latestFiles,
      }),
    );
  };

  const emitNow = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (destroyed || !pendingSerialized) return;
    const out = pendingSerialized;
    pendingSerialized = null;
    if (out !== lastSavedJson) {
      lastSavedJson = out;
      opts.onSceneChange?.(out);
    }
  };

  const handleChange = (elements: readonly any[], appState: Record<string, any>, files: Record<string, any>) => {
    if (destroyed) return;
    latestElements = elements;
    latestAppState = appState;
    latestFiles = files;
    if (suppressChanges) return;

    const sig = sceneContentSignature(elements, appState, files);
    if (sig === lastSavedSignature) return;
    lastSavedSignature = sig;
    pendingSerialized = serializeCurrent();

    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(emitNow, opts.debounceMs ?? 280);
  };

  const root = ReactDOMClient.createRoot(host);

  const renderTree = () => {
    if (destroyed) return;
    root.render(
      React.createElement(Excalidraw, {
        initialData: initial,
        theme: currentTheme.colorScheme,
        langCode: excalidrawLangCodeFor(currentTheme.locale),
        viewModeEnabled: Boolean(opts.readOnly),
        autoFocus: !opts.readOnly,
        detectScroll: false,
        handleKeyboardGlobally: false,
        UIOptions: {
          canvasActions: {
            changeViewBackgroundColor: true,
            clearCanvas: true,
            loadScene: true,
            saveToActiveFile: false,
            saveAsImage: true,
            export: { saveFileToDisk: true },
            toggleTheme: true,
          },
        },
        excalidrawAPI: (api: any) => {
          apiRef = api;
          requestAnimationFrame(() => {
            if (destroyed) return;
            try {
              api?.refresh?.();
            } catch {
              /* ignore */
            }
          });
        },
        onChange: handleChange,
      }),
    );
  };

  renderTree();

  // Release initial-mount suppression on the next macrotask after Excalidraw
  // finishes hydrating its default appState / font layout pass.
  const unsuppressTimer = setTimeout(() => {
    if (destroyed) return;
    lastSavedSignature = sceneContentSignature(latestElements, latestAppState, latestFiles);
    suppressChanges = false;
  }, 120);

  const zoomObserver = new MutationObserver(() => {
    if (destroyed) return;
    syncZoom();
    requestAnimationFrame(() => {
      try {
        apiRef?.refresh?.();
      } catch {
        /* ignore */
      }
    });
  });
  try {
    zoomObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  } catch {
    /* ignore */
  }

  const resizeObserver =
    typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          if (destroyed) return;
          try {
            apiRef?.refresh?.();
          } catch {
            /* ignore */
          }
        })
      : null;
  resizeObserver?.observe(host);

  return {
    loadScene(nextJson: string) {
      if (destroyed) return;
      const trimmed = (nextJson || '').trim() || '{}';
      if (trimmed === lastSavedJson) return;
      suppressChanges = true;
      const next = parseInitialScene(ExcalidrawMod, trimmed, currentTheme.colorScheme);
      latestElements = next.elements;
      latestAppState = { ...latestAppState, ...next.appState };
      latestFiles = next.files;
      lastSavedSignature = sceneContentSignature(latestElements, latestAppState, latestFiles);
      lastSavedJson = trimmed;
      try {
        if (apiRef?.addFiles && next.files) {
          const fileList = Object.values(next.files).filter(Boolean);
          if (fileList.length > 0) apiRef.addFiles(fileList);
        }
        apiRef?.updateScene?.({
          elements: next.elements,
          appState: next.appState,
        });
      } catch {
        /* ignore */
      } finally {
        setTimeout(() => {
          suppressChanges = false;
        }, 60);
      }
    },
    getSceneString() {
      return pendingSerialized ?? serializeCurrent();
    },
    flush() {
      emitNow();
    },
    setTheme(nextTheme: ExcalidrawThemeTokens) {
      if (destroyed) return;
      currentTheme = { ...nextTheme };
      try {
        apiRef?.updateScene?.({
          appState: { theme: currentTheme.colorScheme },
        });
      } catch {
        /* ignore */
      }
      renderTree();
    },
    destroy() {
      if (destroyed) return;
      emitNow();
      destroyed = true;
      clearTimeout(unsuppressTimer);
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      zoomObserver.disconnect();
      resizeObserver?.disconnect();
      try {
        root.unmount();
      } catch {
        /* ignore */
      }
      host.remove();
    },
  };
}
