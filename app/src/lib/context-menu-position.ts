/**
 * #738 — Viewport-aware context menu placement.
 *
 * Opens downward-right from `(x, y)` by default. When the menu would overflow
 * the right edge of the viewport (e.g. right-clicking inside the right sidebar
 * or near the window edge), flips horizontally to open leftward from `x` and
 * clamps within `[margin, viewportWidth - menuWidth - margin]`. Same vertically:
 * flips upward from `y` if it would overflow the bottom edge, then clamps inside
 * the visible viewport.
 */
export function clampContextMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): { x: number; y: number } {
  const safeW = Math.max(0, menuWidth);
  const safeH = Math.max(0, menuHeight);
  const maxX = Math.max(margin, viewportWidth - safeW - margin);
  const maxY = Math.max(margin, viewportHeight - safeH - margin);

  let nx = x;
  if (x + safeW + margin > viewportWidth) {
    nx = x - safeW;
  }
  nx = Math.max(margin, Math.min(nx, maxX));

  let ny = y;
  if (y + safeH + margin > viewportHeight) {
    ny = y - safeH;
  }
  ny = Math.max(margin, Math.min(ny, maxY));

  return { x: Math.round(nx), y: Math.round(ny) };
}
