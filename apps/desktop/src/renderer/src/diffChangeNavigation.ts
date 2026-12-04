/**
 * Where the `Previous change` / `Next change` buttons of a whole-patch diff
 * point, given the rows the view built and the rows it is actually showing.
 *
 * The viewport decides where the reader is. A jump the reader made counts only
 * while the row it landed on is still on screen, because the virtualiser keeps
 * moving the visible window while it settles on a far index.
 */
export interface ChangeNavigation {
  /** Row index of the change before the reader, `undefined` at the first one. */
  previous: number | undefined;
  /** Row index of the change after the reader, `undefined` at the last one. */
  next: number | undefined;
}

/**
 * The row a remembered jump still points at.
 *
 * A jump is remembered by row key, not by row object: `rows` is rebuilt from
 * the diff on every refresh, so an object from the previous build would miss,
 * and the buttons would silently forget that the reader already reached the
 * last change.
 */
export function rowKeyIndex(rows: readonly { key: string }[], key: string | null): number {
  if (key === null) return -1;
  return rows.findIndex((row) => row.key === key);
}

/** Which change the buttons can reach, from the change blocks and the viewport. */
export function changeNavigation(
  changeBlocks: readonly number[],
  firstVisible: number,
  lastVisible: number,
  jumpedIndex: number,
): ChangeNavigation {
  const jumped = jumpedIndex >= firstVisible && jumpedIndex <= lastVisible;
  const current = jumped ? jumpedIndex : firstVisible;
  return {
    previous: changeBlocks.findLast((index) => index < current),
    // Without a landing, the change the viewport sits on is still ahead of the
    // reader, so it stays reachable.
    next: changeBlocks.find((index) => index >= current + Number(jumped)),
  };
}
