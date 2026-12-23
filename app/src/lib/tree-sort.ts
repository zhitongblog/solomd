/**
 * #342 — how the file tree orders a folder's children.
 *
 * Folders always come before files, whatever the mode; every mode below
 * applies within each group. Alphabetical was the only order until a user
 * pointed out that a file they had just created landed in the middle of the
 * list instead of at the end where they were looking for it.
 */

export type TreeSortMode =
  | 'name-asc'
  | 'name-desc'
  | 'created-asc'
  | 'created-desc'
  | 'modified-desc'
  | 'manual';

export const TREE_SORT_MODES: TreeSortMode[] = [
  'name-asc',
  'name-desc',
  'created-asc',
  'created-desc',
  'modified-desc',
  'manual',
];

/** #819 — Modes offered in the one-shot per-folder "Sort" context submenu. */
export type OneShotSortMode = Exclude<TreeSortMode, 'manual'>;
export const ONE_SHOT_SORT_MODES: OneShotSortMode[] = [
  'name-asc',
  'name-desc',
  'created-asc',
  'created-desc',
  'modified-desc',
];

export interface SortableEntry {
  name: string;
  is_dir: boolean;
  modified?: number;
  created?: number;
}

/** Whether the mode needs `list_dir` to stat each entry for its times. */
export function sortNeedsTimes(mode: TreeSortMode): boolean {
  return mode === 'created-asc' || mode === 'created-desc' || mode === 'modified-desc' || mode === 'manual';
}

export function isTreeSortMode(v: unknown): v is TreeSortMode {
  return typeof v === 'string' && (TREE_SORT_MODES as string[]).includes(v);
}

// Natural order: "note 2" before "note 10", case-insensitive, and Chinese
// names compared by the locale rather than by code point.
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a: SortableEntry, b: SortableEntry) => collator.compare(a.name, b.name);

/** Missing times (a SAF listing, a stat that failed) sort after known ones in
 *  both directions, then by name, so the order is still stable. */
function byTime(key: 'created' | 'modified', dir: 1 | -1) {
  return (a: SortableEntry, b: SortableEntry) => {
    const ta = a[key];
    const tb = b[key];
    if (ta == null && tb == null) return byName(a, b);
    if (ta == null) return 1;
    if (tb == null) return -1;
    return ta === tb ? byName(a, b) : (ta - tb) * dir;
  };
}

/**
 * Manual order: names listed in `order` keep that sequence; anything not in
 * it (created since, or never placed) follows in creation order, so a new
 * file appears at the end, which is what the reporter expected to happen.
 */
function byManual(order: string[]) {
  // #865 — When a folder has no explicit manual-order list in `order.json`
  // (e.g. a newly synced subfolder whose files arrived in async HTTP completion
  // order), sort deterministically by natural name rather than download birthtime.
  if (order.length === 0) return byName;
  const rank = new Map(order.map((n, i) => [n, i]));
  const created = byTime('created', 1);
  return (a: SortableEntry, b: SortableEntry) => {
    const ra = rank.get(a.name);
    const rb = rank.get(b.name);
    if (ra != null && rb != null) return ra - rb;
    if (ra != null) return -1;
    if (rb != null) return 1;
    return created(a, b);
  };
}

export function sortEntries<T extends SortableEntry>(
  entries: T[],
  mode: TreeSortMode,
  manualOrder: string[] = [],
): T[] {
  const dirs = entries.filter((e) => e.is_dir);
  const files = entries.filter((e) => !e.is_dir);
  if (mode === 'manual') {
    const rankSet = new Set(manualOrder);
    const manualCmp = byManual(manualOrder);
    // #916 + #865 — If a group (dirs or files) has zero overlap with `manualOrder`
    // (e.g. unranked subfolder or ghost-only stale names after deleting & re-pasting
    // renamed folders), sort deterministically by natural name instead of OS birthtime.
    const sortGroup = (group: T[]) =>
      manualOrder.length === 0 || !group.some((e) => rankSet.has(e.name))
        ? group.sort(byName)
        : group.sort(manualCmp);
    return [...sortGroup(dirs), ...sortGroup(files)];
  }
  const cmp =
    mode === 'name-desc'
      ? (a: T, b: T) => -byName(a, b)
      : mode === 'created-asc'
        ? byTime('created', 1)
        : mode === 'created-desc'
          ? byTime('created', -1)
          : mode === 'modified-desc'
            ? byTime('modified', -1)
            : byName;
  return [...dirs.sort(cmp), ...files.sort(cmp)];
}

/**
 * Move `name` before or after `target` within a folder's current visible
 * order, and return the new full order for that folder. Folders and files
 * are reordered within their own group only, so the result keeps folders
 * first. Returns null when the move is a no-op.
 */
export function reorderedNames(
  current: SortableEntry[],
  name: string,
  target: string,
  pos: 'before' | 'after',
): string[] | null {
  if (name === target) return null;
  const moving = current.find((e) => e.name === name);
  const anchor = current.find((e) => e.name === target);
  if (!moving || !anchor || moving.is_dir !== anchor.is_dir) return null;
  const names = current.map((e) => e.name).filter((n) => n !== name);
  const at = names.indexOf(target);
  names.splice(pos === 'before' ? at : at + 1, 0, name);
  const before = current.map((e) => e.name);
  return names.join('\u0000') === before.join('\u0000') ? null : names;
}

/** #819 — Compute a one-shot 1-level sorted name list for a folder's direct
 *  children without altering the workspace's global sort mode or descending
 *  into subfolders. Folders remain grouped before files. */
export function oneShotSortedNames(
  entries: SortableEntry[],
  mode: OneShotSortMode,
): string[] {
  return sortEntries(entries, mode).map((e) => e.name);
}

/** Manual-order bookkeeping when a child is renamed or leaves the folder. */
export function renameInOrder(order: string[], from: string, to: string): string[] {
  return order.map((n) => (n === from ? to : n));
}
export function removeFromOrder(order: string[], name: string): string[] {
  return order.filter((n) => n !== name);
}
