/**
 * #945 / #946 / #953 — Shared utilities for all 3 SoloMD mindmap surfaces:
 *   1. Note Mindmap (`NoteMindmapView.vue`)
 *   2. Global Tasks Mindmap (`GlobalTasksMindmapModal.vue`)
 *   3. Fenced Markmap Graphical Editor (`MindmapEditorOverlay.vue`)
 */

export const MINDMAP_GRID_KEY = 'solomd.mindmap.showGrid';

export const MINDMAP_FOLD_LEVELS = [1, 2, 3, 4, 5] as const;
export type MindmapFoldLevel = (typeof MINDMAP_FOLD_LEVELS)[number] | null;

export function isMindmapZh(lang?: string | null): boolean {
  return (lang || '').toLowerCase().startsWith('zh');
}

export function readMindmapShowGrid(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(MINDMAP_GRID_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeMindmapShowGrid(show: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MINDMAP_GRID_KEY, show ? '1' : '0');
  } catch {
    /* ignore storage errors */
  }
}

/**
 * #953 — Collect the set of collapsed node IDs/keys to fold a tree to `level`:
 * - `level === null`: expand all nodes (returns empty set).
 * - `level >= 1`: collapse every node at `depth >= level` that has children
 *   (root = depth 0; e.g., `level = 1` keeps root + level-1 visible and folds
 *   level-1's children; `level = 2` keeps root + level-1 + level-2 visible).
 */
export function collectCollapsedIdsForLevel<T extends { children: T[] }>(
  root: T,
  level: number | null,
  getId: (node: T, path: number[]) => string,
): Set<string> {
  const next = new Set<string>();
  if (level === null || level < 1) return next;

  const visit = (node: T, path: number[], depth: number) => {
    if (depth >= level) {
      if (node.children.length > 0) {
        next.add(getId(node, path));
      }
      return;
    }
    for (let i = 0; i < node.children.length; i++) {
      visit(node.children[i], [...path, i], depth + 1);
    }
  };

  visit(root, [], 0);
  return next;
}

export function formatFoldLevelLabel(level: MindmapFoldLevel, isZh: boolean): string {
  if (level === null) {
    return isZh ? '全部展开' : 'All';
  }
  return isZh ? `展开 ${level} 级` : `Level ${level}`;
}
