/**
 * Shared layout chrome decisions for desktop titlebar / tabbar merging (#975).
 *
 * Kept pure so `Toolbar.vue`, `PaneHost.vue`, and unit tests share one
 * single source of truth with zero drift across platforms and pane splits.
 */

export interface MergedChromeState {
  winTitleBar: boolean;
  mergeMenuAndTabBar: boolean;
  separateTabBarRow: boolean;
  isNarrow: boolean;
  isSinglePane: boolean;
}

/**
 * True when single-pane tabs should be teleported directly into the Windows
 * titlebar (`#titlebar-tabs`) alongside the menubar and docked toolbar controls.
 */
export function shouldTeleportTabsToTitlebar(state: MergedChromeState): boolean {
  return (
    state.winTitleBar &&
    state.mergeMenuAndTabBar &&
    !state.separateTabBarRow &&
    !state.isNarrow &&
    state.isSinglePane
  );
}

/**
 * True when the secondary header row (`Toolbar.vue` default variant) can be
 * collapsed visually because its controls live in the Windows titlebar and
 * either single-pane tabs are in `#titlebar-tabs` or split panes render their
 * own per-pane tab bars.
 *
 * NOTE: The header `Toolbar` stays mounted (collapsed via CSS, not `v-if`) so
 * its `<Teleport to="#titlebar-toolbar-slot">` and global `solomd:*` listeners
 * remain active.
 */
export function shouldCollapseMergedHeader(
  state: Omit<MergedChromeState, 'isSinglePane'>,
): boolean {
  return (
    state.winTitleBar &&
    state.mergeMenuAndTabBar &&
    !state.separateTabBarRow &&
    !state.isNarrow
  );
}
