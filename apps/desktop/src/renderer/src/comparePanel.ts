/** The pair of revisions the `Compare` panel shows. */
export interface CompareSelection {
  base: string;
  head: string;
}

/** The pair a freshly loaded branch list suggests. */
export type CompareSeed = CompareSelection;

/**
 * The pair a late branch seed may write, or `null` when the seed must do
 * nothing. A pair the user picked by hand is never overwritten and never
 * reloaded, so a seed that arrives after a pick (or after a comparison opened
 * from the graph or the inspector) cannot jump the pickers back. While nothing
 * was picked the seed keeps its old behaviour: it fills an empty base once and
 * keeps a head that is already set.
 */
export function applyCompareSeed(
  current: CompareSelection,
  seed: CompareSeed,
  touched: boolean,
): CompareSelection | null {
  if (touched) return null;
  // The base was seeded (or chosen) before: a refreshed branch list must not
  // restart the comparison on its own.
  if (current.base) return null;
  if (!seed.base) return null;
  return { base: seed.base, head: current.head || seed.head };
}

/** Everything that may start a comparison, as one comparable value. */
export interface CompareTrigger {
  base: string;
  head: string;
  /** Bumped by an explicit `Compare with current` request in `Branches`. */
  nonce: number;
  /** The parent's refresh counter. */
  refreshKey: number;
  /** The panel's own Refresh button, which also reloads the branch list. */
  reloadKey: number;
}

/**
 * The pair a `git.compare` runs for, or `null` when nothing asks for one. It
 * runs for a changed pair, a parent refresh, the Refresh button and a moved
 * nonce (the same pair applies again after a manual pick), but never twice for
 * the same trigger — a reloaded branch list or a re-render changes none of
 * them. An empty base never starts a comparison.
 */
export function nextCompare(
  previous: CompareTrigger | null,
  current: CompareTrigger,
): CompareSelection | null {
  if (!current.base) return null;
  if (
    previous !== null &&
    previous.base === current.base &&
    previous.head === current.head &&
    previous.nonce === current.nonce &&
    previous.refreshKey === current.refreshKey &&
    previous.reloadKey === current.reloadKey
  ) {
    return null;
  }
  return { base: current.base, head: current.head };
}
