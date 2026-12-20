/**
 * #739 / #189 — Rich HTML clipboard serializer for Preview selections that
 * include tables.
 *
 * When a Preview selection has NO table, Chromium's built-in copy preserves
 * computed inline styles on headings, paragraphs, blockquotes, lists, etc.
 * Previously, `onPreviewCopy` intercepted selections containing `<table>` and
 * wrote raw `range.cloneContents()` with ONLY `table`/`th`/`td` styled — which
 * stripped all computed styles from headings and paragraphs around the table
 * when pasting into WeChat Official Account (微信公众号) and other rich editors.
 *
 * This helper captures computed typography & block styles from the live Preview
 * elements BEFORE cloning and applies them inline onto every cloned element
 * alongside clean table borders.
 */

const CID_ATTR = 'data-solomd-copy-id';

const INLINE_TEXT_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'P', 'BLOCKQUOTE', 'UL', 'OL', 'LI',
  'PRE', 'CODE', 'STRONG', 'B', 'EM', 'I', 'DEL', 'S', 'MARK', 'A', 'SPAN', 'HR',
]);

const BLOCK_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'P', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'PRE', 'HR', 'DIV', 'SECTION',
]);

function isTransparentColor(c: string): boolean {
  const s = (c || '').trim().toLowerCase();
  return !s || s === 'transparent' || s === 'rgba(0, 0, 0, 0)';
}

function isLightRgb(c: string): boolean {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c || '');
  if (!m) return false;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  // Relative luminance check (> 0.65 means light ink meant for a dark canvas)
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.65;
}

function isDarkBackground(rootEl: HTMLElement | null): boolean {
  if (!rootEl || typeof getComputedStyle !== 'function') return false;
  let el: HTMLElement | null = rootEl;
  while (el) {
    const bg = getComputedStyle(el).backgroundColor;
    if (!isTransparentColor(bg)) {
      return !isLightRgb(bg);
    }
    el = el.parentElement;
  }
  return false;
}

export function buildComputedStyleString(
  tagName: string,
  cs: Pick<
    CSSStyleDeclaration,
    | 'fontFamily'
    | 'fontSize'
    | 'fontWeight'
    | 'fontStyle'
    | 'lineHeight'
    | 'color'
    | 'backgroundColor'
    | 'marginTop'
    | 'marginRight'
    | 'marginBottom'
    | 'marginLeft'
    | 'paddingTop'
    | 'paddingRight'
    | 'paddingBottom'
    | 'paddingLeft'
    | 'textAlign'
    | 'textDecorationLine'
    | 'letterSpacing'
    | 'borderLeftWidth'
    | 'borderLeftStyle'
    | 'borderLeftColor'
    | 'borderBottomWidth'
    | 'borderBottomStyle'
    | 'borderBottomColor'
    | 'borderRadius'
    | 'whiteSpace'
  >,
  darkSurface: boolean,
): string {
  const parts: string[] = [];
  if (cs.fontFamily) parts.push(`font-family:${cs.fontFamily}`);
  if (cs.fontSize) parts.push(`font-size:${cs.fontSize}`);
  if (cs.fontWeight && cs.fontWeight !== '400' && cs.fontWeight !== 'normal') {
    parts.push(`font-weight:${cs.fontWeight}`);
  }
  if (cs.fontStyle && cs.fontStyle !== 'normal') {
    parts.push(`font-style:${cs.fontStyle}`);
  }
  if (cs.lineHeight && cs.lineHeight !== 'normal') {
    parts.push(`line-height:${cs.lineHeight}`);
  }
  if (cs.color) {
    // Rich editors (WeChat MP, Word, Gmail) use white canvases: map dark-theme
    // pale text to crisp neutral ink so pasted text is always readable.
    const color = darkSurface && isLightRgb(cs.color)
      ? (tagName === 'BLOCKQUOTE' ? '#5e5b55' : '#1f1d1a')
      : cs.color;
    parts.push(`color:${color}`);
  }
  if (cs.letterSpacing && cs.letterSpacing !== 'normal' && cs.letterSpacing !== '0px') {
    parts.push(`letter-spacing:${cs.letterSpacing}`);
  }
  if (cs.textAlign && cs.textAlign !== 'start' && cs.textAlign !== 'left') {
    parts.push(`text-align:${cs.textAlign}`);
  }
  if (cs.textDecorationLine && cs.textDecorationLine !== 'none') {
    parts.push(`text-decoration:${cs.textDecorationLine}`);
  }

  if (BLOCK_TAGS.has(tagName)) {
    const m = `${cs.marginTop || '0px'} ${cs.marginRight || '0px'} ${cs.marginBottom || '0px'} ${cs.marginLeft || '0px'}`;
    if (m !== '0px 0px 0px 0px') parts.push(`margin:${m}`);
    const p = `${cs.paddingTop || '0px'} ${cs.paddingRight || '0px'} ${cs.paddingBottom || '0px'} ${cs.paddingLeft || '0px'}`;
    if (p !== '0px 0px 0px 0px') parts.push(`padding:${p}`);
  } else if (tagName === 'CODE' || tagName === 'MARK') {
    const p = `${cs.paddingTop || '0px'} ${cs.paddingRight || '0px'} ${cs.paddingBottom || '0px'} ${cs.paddingLeft || '0px'}`;
    if (p !== '0px 0px 0px 0px') parts.push(`padding:${p}`);
  }

  if (!isTransparentColor(cs.backgroundColor)) {
    const bg = darkSurface && !isLightRgb(cs.backgroundColor)
      ? (tagName === 'PRE' || tagName === 'CODE' ? '#f5f5f5' : '')
      : cs.backgroundColor;
    if (bg) parts.push(`background-color:${bg}`);
  }

  if (cs.borderLeftWidth && cs.borderLeftWidth !== '0px' && cs.borderLeftStyle && cs.borderLeftStyle !== 'none') {
    parts.push(`border-left:${cs.borderLeftWidth} ${cs.borderLeftStyle} ${cs.borderLeftColor || '#d0d7de'}`);
  }
  if (cs.borderBottomWidth && cs.borderBottomWidth !== '0px' && cs.borderBottomStyle && cs.borderBottomStyle !== 'none') {
    parts.push(`border-bottom:${cs.borderBottomWidth} ${cs.borderBottomStyle} ${cs.borderBottomColor || '#e5e7eb'}`);
  }
  if (cs.borderRadius && cs.borderRadius !== '0px') {
    parts.push(`border-radius:${cs.borderRadius}`);
  }
  if (tagName === 'PRE' && cs.whiteSpace) {
    parts.push(`white-space:${cs.whiteSpace}`);
  }

  return parts.length ? parts.join(';') + ';' : '';
}

/**
 * Serialize a live DOM `Range` containing a `<table>` into self-contained HTML
 * with both table borders AND computed typography/layout styles inlined on
 * surrounding headings, paragraphs, lists, blockquotes, and inline elements.
 */
export function serializePreviewRangeWithTable(range: Range, rootEl: HTMLElement | null): string | null {
  const ancestor = range.commonAncestorContainer;
  const searchRoot =
    ancestor.nodeType === Node.ELEMENT_NODE
      ? (ancestor as Element)
      : ancestor.parentElement;
  if (!searchRoot) return null;

  const liveMap = new Map<string, Element>();
  let nextId = 1;
  const candidates = [searchRoot, ...Array.from(searchRoot.querySelectorAll('*'))];
  for (const el of candidates) {
    try {
      if (range.intersectsNode(el)) {
        const id = String(nextId++);
        el.setAttribute(CID_ATTR, id);
        liveMap.set(id, el);
      }
    } catch {
      /* ignore detached nodes */
    }
  }

  let frag: DocumentFragment;
  try {
    frag = range.cloneContents();
  } finally {
    for (const el of liveMap.values()) {
      el.removeAttribute(CID_ATTR);
    }
  }

  if (!frag.querySelector('table')) return null;

  const wrap = document.createElement('div');
  wrap.appendChild(frag);

  // Strip UI chrome buttons & fold badges so they never pollute pasted content.
  for (const ui of Array.from(wrap.querySelectorAll('.code-copy-btn, .code-copy-button, .code-fold-button, .code-fold-summary, .code-block__header button, .diagram-zoom-btn, .preview-fold-btn, .preview-fold-badge'))) {
    ui.remove();
  }

  // #754 — Restore original remote http(s) URLs on cached blob images so pasting
  // into external editors (WeChat MP, Word, Gmail) never copies transient blob: URLs.
  for (const img of Array.from(wrap.querySelectorAll<HTMLImageElement>('img[data-solomd-remote-src]'))) {
    const orig = img.getAttribute('data-solomd-remote-src');
    if (orig) img.setAttribute('src', orig);
    img.removeAttribute('data-solomd-remote-src');
  }

  const darkSurface = isDarkBackground(rootEl);

  for (const el of Array.from(wrap.querySelectorAll('*'))) {
    const cid = el.getAttribute(CID_ATTR);
    if (cid) el.removeAttribute(CID_ATTR);
    const tag = el.tagName.toUpperCase();

    if (tag === 'TABLE') {
      el.setAttribute(
        'style',
        'border-collapse:collapse;border-spacing:0;width:100%;margin:12px 0;' +
          (el.getAttribute('style') || ''),
      );
      continue;
    }
    if (tag === 'TH' || tag === 'TD') {
      const isHeader = tag === 'TH';
      const src = cid ? liveMap.get(cid) : undefined;
      const cs = src ? getComputedStyle(src) : null;
      const fontBits = cs
        ? `font-family:${cs.fontFamily};font-size:${cs.fontSize};line-height:${cs.lineHeight};color:${darkSurface && isLightRgb(cs.color) ? '#1f1d1a' : cs.color};`
        : '';
      el.setAttribute(
        'style',
        `border:1px solid #c9c9c9;padding:6px 12px;${isHeader ? 'background:#f2f2f2;font-weight:600;' : ''}${fontBits}` +
          (el.getAttribute('style') || ''),
      );
      continue;
    }

    if (cid && INLINE_TEXT_TAGS.has(tag)) {
      const src = liveMap.get(cid);
      if (src) {
        const inlineCss = buildComputedStyleString(tag, getComputedStyle(src), darkSurface);
        if (inlineCss) {
          const existing = el.getAttribute('style') || '';
          el.setAttribute('style', inlineCss + existing);
        }
      }
    }
  }

  return wrap.innerHTML;
}
