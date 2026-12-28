/**
 * #995 — Scroll an element vertically into view inside a scrollable container
 * without modifying `scrollLeft` (unlike `Element.scrollIntoView()`, which can
 * slide the file tree horizontally when focusing an inline input).
 */
export function computeEffectiveContainerBounds(
  containerTop: number,
  containerBottom: number,
  visualViewportTop?: number,
  visualViewportHeight?: number,
): { top: number; bottom: number } {
  if (
    typeof visualViewportTop === 'number' &&
    typeof visualViewportHeight === 'number' &&
    Number.isFinite(visualViewportTop) &&
    Number.isFinite(visualViewportHeight) &&
    visualViewportHeight > 0
  ) {
    return {
      top: Math.max(containerTop, visualViewportTop),
      bottom: Math.min(containerBottom, visualViewportTop + visualViewportHeight),
    };
  }
  return { top: containerTop, bottom: containerBottom };
}

export function computeVerticalScrollTop(
  elTop: number,
  elBottom: number,
  containerTop: number,
  containerBottom: number,
  currentScrollTop: number,
  margin = 12,
): number | null {
  const safeTop = containerTop + margin;
  const safeBottom = containerBottom - margin;
  if (safeBottom <= safeTop) {
    // Extremely short viewport (e.g. keyboard animating): center vertically.
    const centerDelta = (elTop + elBottom) / 2 - (containerTop + containerBottom) / 2;
    return Math.abs(centerDelta) < 0.5 ? null : Math.max(0, currentScrollTop + centerDelta);
  }
  if (elTop < safeTop) {
    return Math.max(0, currentScrollTop - (safeTop - elTop));
  }
  if (elBottom > safeBottom) {
    return Math.max(0, currentScrollTop + (elBottom - safeBottom));
  }
  return null;
}

export function scrollElementIntoViewVertically(
  el: HTMLElement,
  container: HTMLElement | null,
  margin = 12,
): boolean {
  if (!container) return false;
  const elRect = el.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  const effective = computeEffectiveContainerBounds(
    cRect.top,
    cRect.bottom,
    vv?.offsetTop,
    vv?.height,
  );
  const next = computeVerticalScrollTop(
    elRect.top,
    elRect.bottom,
    effective.top,
    effective.bottom,
    container.scrollTop,
    margin,
  );
  if (next === null) return false;
  container.scrollTop = next;
  return true;
}
