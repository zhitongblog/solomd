import type { EditorView } from '@codemirror/view';

export interface StableTextMetrics {
  lineHeight: number;
  charWidth: number;
  textHeight: number;
}

const PROBE_TEXT = 'abc def ghi jkl mno pqr stu';

interface InternalDocView {
  measureTextSize?: () => StableTextMetrics;
  tile?: { dom?: HTMLElement };
  dom?: HTMLElement;
  view?: {
    observer?: {
      ignore: (fn: () => void) => void;
    };
  };
}

/**
 * #915 — CodeMirror 6's `DocView.measureTextSize()` samples the first mounted
 * `.cm-line` in the current viewport whose children are pure ASCII text
 * (`length <= 20`). In SoloMD's Live Edit mode, proportional fonts, conditional
 * `.cm-line` bottom paragraph padding, and smaller fenced-code fonts cause
 * different viewports to report `charWidth` differing by >0.1px or `lineHeight`
 * differing by >0.3px. Every time that happens, `HeightOracle.refresh()` returns
 * `changed = true`, clears `heightSamples`, and wipes the entire document's
 * `HeightMap`, causing scroll position bounce-back (`A1 -> A2 -> A1 -> A2`) on
 * Linux and Windows.
 *
 * Measuring a canonical off-screen `.cm-line` probe inside `.cm-content` makes
 * `measureTextSize()` invariant to which lines happen to be in the viewport,
 * while still reflecting real font-size, font-family, line-height, and zoom
 * changes immediately.
 */
export function measureCanonicalLineMetrics(contentDom: HTMLElement): StableTextMetrics {
  const doc = contentDom.ownerDocument;
  const probe = doc.createElement('div');
  probe.className = 'cm-line cm-measure-probe';
  probe.style.width = '99999px';
  probe.style.position = 'absolute';
  probe.style.top = '0';
  probe.style.left = '0';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  probe.style.whiteSpace = 'pre';
  probe.style.paddingBottom = '0';
  probe.textContent = PROBE_TEXT;

  contentDom.appendChild(probe);
  try {
    const rawHeight = probe.getBoundingClientRect().height;
    // When the editor is hidden (`display: none`), return 0 so CodeMirror's
    // `lineHeight > 0 && oracle.refresh(...)` check skips refreshing instead
    // of wiping HeightMap with synthetic fallback metrics.
    if (!Number.isFinite(rawHeight) || rawHeight <= 0) {
      return { lineHeight: 0, charWidth: 7, textHeight: 0 };
    }
    let rect: DOMRect | undefined;
    if (probe.firstChild) {
      const range = doc.createRange();
      range.selectNodeContents(probe.firstChild);
      rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
    }
    const charWidth = rect && rect.width > 0 ? rect.width / PROBE_TEXT.length : 7;
    const textHeight = rect && rect.height > 0 ? rect.height : rawHeight;
    return { lineHeight: rawHeight, charWidth, textHeight };
  } finally {
    probe.remove();
  }
}

export function installStableTextMetrics(view: EditorView): boolean {
  const docView = (view as unknown as { docView?: InternalDocView }).docView;
  if (!docView || typeof docView.measureTextSize !== 'function') return false;

  const fallback = docView.measureTextSize.bind(docView);
  docView.measureTextSize = function stableMeasureTextSize(): StableTextMetrics {
    const contentDom = this.tile?.dom ?? this.dom ?? view.contentDOM;
    if (!contentDom || !contentDom.isConnected) return fallback();
    let result: StableTextMetrics | null = null;
    const run = () => {
      result = measureCanonicalLineMetrics(contentDom);
    };
    if (this.view?.observer?.ignore) {
      this.view.observer.ignore(run);
    } else {
      run();
    }
    return result ?? fallback();
  };
  return true;
}
