/**
 * Keyboard regions of the workbench: the three columns, cycled with `F6` and
 * `Shift+F6`.
 *
 * Every column already owns a focus target — the workspace list of the left
 * panel, the active layer of the center and the selected tab of the right
 * panel — so a region never needs its own tab stop: it only names the element
 * that takes the focus when the cycle arrives. The decision is one pure
 * function (`nextRegion`) plus a table of selectors; the DOM is only read to
 * find the element to focus.
 */

/** One column of the window. */
export type RegionId = 'left' | 'center' | 'right';

/** The cycle order: left to right, the way the columns are laid out. */
export const REGION_ORDER: readonly RegionId[] = ['left', 'center', 'right'];

/** The attribute that marks a region root in the DOM. */
export const REGION_ATTRIBUTE = 'data-region';

/** The region a `data-region` value names; `null` for anything else. */
export function regionOf(value: string | null | undefined): RegionId | null {
  return REGION_ORDER.find((region) => region === value) ?? null;
}

/**
 * The region the cycle moves to.
 *
 * A region that is not on screen is skipped. A focus outside every region
 * (the document body, a dialog that is not part of a column) starts at the
 * edge the step points to, so `F6` from nowhere lands on the left panel and
 * `Shift+F6` on the right one.
 */
export function nextRegion(
  current: RegionId | null,
  available: readonly RegionId[],
  step: 1 | -1,
): RegionId | null {
  const order = REGION_ORDER.filter((region) => available.includes(region));
  const first = step === 1 ? order[0] : order[order.length - 1];
  if (first === undefined) return null;
  if (current === null) return first;
  const index = order.indexOf(current);
  if (index === -1) return first;
  return order[(index + step + order.length) % order.length] ?? first;
}

/**
 * Where the focus of a region lands, most specific first. The list is read
 * as a whole across every root of the region, so an open drawer wins over the
 * collapsed rail that stays in the DOM behind it.
 */
export const REGION_TARGETS: Readonly<Record<RegionId, readonly string[]>> = {
  left: [
    // The selected workspace card, so the arrow keys walk from where the user is.
    '.ws-card.selected',
    // No visible card: the list itself still navigates (roving focus).
    '.sidebar-scroll',
    '.left-rail-toggle',
    'button:not([disabled])',
  ],
  center: [
    // The active layer owns the center: the terminal first, then an editor.
    '.center-layer.is-active .terminal-view.active .xterm-helper-textarea',
    '.center-layer.is-active .cm-content',
    '.center-layer.is-active [contenteditable="true"]',
    '.center-layer.is-active [tabindex="0"]',
    '.center-layer.is-active button:not([disabled])',
    // Nothing in the layer takes a caret: the strip of the surface does.
    '.center-tool-tab.selected',
    '.terminal-tab.selected',
  ],
  right: [
    '.right-tabs [role="tab"][aria-selected="true"]',
    '.rail-toggle',
    'button:not([disabled])',
  ],
};

/**
 * Moves the focus into a region. `roots` are the elements marked with
 * `data-region`, in DOM order; the first selector that matches anywhere wins.
 * Returns `false` when the region has nothing on screen to focus.
 */
export function focusRegion(roots: readonly ParentNode[], region: RegionId): boolean {
  for (const selector of REGION_TARGETS[region]) {
    for (const root of roots) {
      const target = root.querySelector<HTMLElement>(selector);
      if (!target) continue;
      target.focus();
      return true;
    }
  }
  return false;
}

/** The region roots currently in the document, in DOM order. */
export function regionRoots(root: ParentNode, region: RegionId): ParentNode[] {
  return [...root.querySelectorAll(`[${REGION_ATTRIBUTE}="${region}"]`)];
}
