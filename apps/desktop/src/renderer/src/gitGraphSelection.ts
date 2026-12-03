/**
 * The multi-selection of the commit graph, as pure functions.
 *
 * Three things are kept apart, because each answers a different question:
 *
 * - `activeHash` is the row the inspector and the keyboard act on;
 * - `selectedHashes` is the set of rows an action applies to;
 * - `anchorHash` is where a Shift click or Shift+Arrow range starts, so a range
 *   can grow and shrink without losing its origin.
 *
 * Every function returns the same object when nothing changed, so a caller can
 * use the identity to skip a store write. Selection lives per task and never
 * crosses a task switch: the store keeps one value per task id.
 */
export interface GraphSelection {
  /** The row the inspector and the keyboard act on; `null` without a selection. */
  activeHash: string | null;
  /** Every selected commit, in the order it was selected; a set, not a range. */
  selectedHashes: string[];
  /** Row a Shift click extends from; survives a range that grew or shrank. */
  anchorHash: string | null;
}

export const EMPTY_GRAPH_SELECTION: GraphSelection = {
  activeHash: null,
  selectedHashes: [],
  anchorHash: null,
};

/** The modifiers of a click on a row, with the platform shortcut already folded in. */
export interface ClickModifiers {
  /** `Ctrl` on Windows and Linux, `Cmd` on macOS: toggle the row. */
  toggle?: boolean;
  /** `Shift`: select the range from the anchor to the row. */
  range?: boolean;
}

export function selectionCount(selection: GraphSelection): number {
  return selection.selectedHashes.length;
}

export function isSelected(selection: GraphSelection, hash: string): boolean {
  return selection.selectedHashes.includes(hash);
}

/** A plain click: the row becomes the whole selection and the new anchor. */
export function selectSingle(selection: GraphSelection, hash: string): GraphSelection {
  if (
    selection.activeHash === hash &&
    selection.anchorHash === hash &&
    selection.selectedHashes.length === 1 &&
    selection.selectedHashes[0] === hash
  ) {
    return selection;
  }
  return { activeHash: hash, selectedHashes: [hash], anchorHash: hash };
}

/**
 * `Ctrl`/`Cmd` click: the row joins the selection or leaves it. The anchor
 * follows the click, and the active row becomes the clicked one when it was
 * added or the last remaining selection when it was removed.
 */
export function toggleSelection(selection: GraphSelection, hash: string): GraphSelection {
  if (!isSelected(selection, hash)) {
    return {
      activeHash: hash,
      selectedHashes: [...selection.selectedHashes, hash],
      anchorHash: hash,
    };
  }
  const selectedHashes = selection.selectedHashes.filter((entry) => entry !== hash);
  return {
    activeHash: selectedHashes[selectedHashes.length - 1] ?? null,
    selectedHashes,
    anchorHash: hash,
  };
}

/**
 * `Shift` click: every visible row between the anchor and the clicked one, in
 * graph order. The list is the loaded graph, so a range crosses a page boundary
 * once `Load older commits` appended the older page. Without a usable anchor the
 * click degrades to a plain one.
 */
export function selectRange(
  selection: GraphSelection,
  hash: string,
  visible: readonly string[],
): GraphSelection {
  const anchor = selection.anchorHash;
  const anchorIndex = anchor === null ? -1 : visible.indexOf(anchor);
  const targetIndex = visible.indexOf(hash);
  if (anchor === null || anchorIndex === -1 || targetIndex === -1) {
    return selectSingle(selection, hash);
  }
  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  const selectedHashes = visible.slice(start, end + 1);
  return { activeHash: hash, selectedHashes, anchorHash: anchor };
}

/** One click on a row, with whatever modifiers it carried. */
export function clickSelection(
  selection: GraphSelection,
  hash: string,
  modifiers: ClickModifiers,
  visible: readonly string[],
): GraphSelection {
  if (modifiers.range === true) return selectRange(selection, hash, visible);
  if (modifiers.toggle === true) return toggleSelection(selection, hash);
  return selectSingle(selection, hash);
}

/**
 * A right click. A row that is already selected keeps the whole selection, so
 * the menu acts on what the user built; another row replaces it with itself.
 */
export function contextMenuSelection(selection: GraphSelection, hash: string): GraphSelection {
  return isSelected(selection, hash) ? selection : selectSingle(selection, hash);
}

/**
 * `ArrowUp` / `ArrowDown`: move the active row by one and replace the
 * selection. With `extend` the move grows the range from the anchor instead,
 * which is `Shift` + arrow.
 */
export function moveSelection(
  selection: GraphSelection,
  visible: readonly string[],
  delta: 1 | -1,
  options: { extend?: boolean } = {},
): GraphSelection {
  if (visible.length === 0) return EMPTY_GRAPH_SELECTION;
  const currentIndex = selection.activeHash === null ? -1 : visible.indexOf(selection.activeHash);
  const targetIndex =
    currentIndex === -1
      ? delta > 0
        ? 0
        : visible.length - 1
      : Math.min(visible.length - 1, Math.max(0, currentIndex + delta));
  const target = visible[targetIndex] as string;
  if (options.extend !== true) return selectSingle(selection, target);

  const anchor =
    selection.anchorHash !== null && visible.includes(selection.anchorHash)
      ? selection.anchorHash
      : (selection.activeHash ?? target);
  return selectRange({ ...selection, anchorHash: anchor }, target, visible);
}

/** `Escape`: the selection goes, the graph tab stays open. */
export function clearSelection(): GraphSelection {
  return EMPTY_GRAPH_SELECTION;
}

/**
 * `Space`: toggles the row under the keyboard focus. A row that was not
 * selected joins the selection and becomes active, which is what a toggle is.
 */
export function toggleAtSelection(
  selection: GraphSelection,
  hash: string,
  visible: readonly string[],
): GraphSelection {
  if (!visible.includes(hash)) return selection;
  return toggleSelection(selection, hash);
}

/**
 * After a reload: hashes that disappeared from the loaded graph leave the
 * selection, and no action can ever run on a missing one. Paging appends rows,
 * so the same call is a no-op for `Load older commits`.
 */
export function pruneSelection(
  selection: GraphSelection,
  visible: readonly string[],
): GraphSelection {
  const present = new Set(visible);
  const selectedHashes = selection.selectedHashes.filter((hash) => present.has(hash));
  const anchorHash =
    selection.anchorHash !== null && present.has(selection.anchorHash)
      ? selection.anchorHash
      : null;
  const activeHash =
    selection.activeHash !== null &&
    present.has(selection.activeHash) &&
    selectedHashes.includes(selection.activeHash)
      ? selection.activeHash
      : (selectedHashes[selectedHashes.length - 1] ?? null);

  if (
    activeHash === selection.activeHash &&
    anchorHash === selection.anchorHash &&
    selectedHashes.length === selection.selectedHashes.length
  ) {
    return selection;
  }
  return { activeHash, selectedHashes, anchorHash };
}

/** The selected hashes in graph order, which is the order the inspector lists. */
export function selectedInGraphOrder(
  selection: GraphSelection,
  visible: readonly string[],
): string[] {
  if (selection.selectedHashes.length === 0) return [];
  const selected = new Set(selection.selectedHashes);
  return visible.filter((hash) => selected.has(hash));
}

/**
 * The selected hashes oldest first, which is the order the historical diff
 * pages through: `Previous commit` moves one commit back in history and `Next
 * commit` moves forward, so the list is the graph order reversed.
 */
export function selectedForNavigation(
  selection: GraphSelection,
  visible: readonly string[],
): string[] {
  return selectedInGraphOrder(selection, visible).reverse();
}

export function sameSelection(left: GraphSelection, right: GraphSelection): boolean {
  if (left === right) return true;
  if (left.activeHash !== right.activeHash || left.anchorHash !== right.anchorHash) return false;
  if (left.selectedHashes.length !== right.selectedHashes.length) return false;
  return left.selectedHashes.every((hash, index) => hash === right.selectedHashes[index]);
}
