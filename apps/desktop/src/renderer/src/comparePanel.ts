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

/**
 * Where a picker row comes from. The row carries its group as a tag, because
 * ranking mixes the groups: an exact remote match outranks a prefix local one.
 */
export type CompareRefGroup = 'head' | 'stale' | 'local' | 'remote' | 'typed';

/** One ref a picker may offer. */
export interface CompareRefOption {
  name: string;
  group: CompareRefGroup;
}

/** A row of the open picker list: an option plus the rank it matched with. */
export interface CompareRefRow extends CompareRefOption {
  /** 0 exact, 1 prefix, 2 substring; the typed row is always last at 3. */
  rank: number;
}

/**
 * The options a picker offers before anything is typed: `HEAD` when the side
 * may use it, then a value that is no longer in the branch list (so a stale
 * selection stays visible and can be re-picked), then the local and the remote
 * branches in the order git reported them. A name is offered once.
 */
export function compareRefOptions(
  local: readonly string[],
  remote: readonly string[],
  extra: { stale?: readonly string[]; head?: boolean } = {},
): CompareRefOption[] {
  const seen = new Set<string>();
  const options: CompareRefOption[] = [];
  const add = (name: string, group: CompareRefGroup): void => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    options.push({ name, group });
  };
  if (extra.head) add('HEAD', 'head');
  for (const name of extra.stale ?? []) add(name, 'stale');
  for (const name of local) add(name, 'local');
  for (const name of remote) add(name, 'remote');
  return options;
}

/**
 * How well a ref matches the typed text: 0 for the same name, 1 for a name
 * that starts with it, 2 for one that contains it, `null` for no match. The
 * comparison ignores case, so `FEATURE` finds `feature` and `Мастер` finds
 * `мастер`; an empty query matches everything at rank 2, which keeps the
 * branch list in its natural order.
 */
export function compareRefRank(name: string, query: string): number | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return 2;
  const candidate = name.toLowerCase();
  if (candidate === needle) return 0;
  if (candidate.startsWith(needle)) return 1;
  if (candidate.includes(needle)) return 2;
  return null;
}

/** The matching options, best rank first and stable inside a rank. */
export function filterCompareRefs(
  options: readonly CompareRefOption[],
  query: string,
): CompareRefRow[] {
  const ranked: { row: CompareRefRow; index: number }[] = [];
  options.forEach((option, index) => {
    const rank = compareRefRank(option.name, query);
    if (rank === null) return;
    ranked.push({ row: { ...option, rank }, index });
  });
  ranked.sort((left, right) => left.row.rank - right.row.rank || left.index - right.index);
  return ranked.map((entry) => entry.row);
}

/**
 * The manual entry the picker offers: the typed text, trimmed, unless it
 * already names an option that is on the list. `null` means there is nothing
 * to type in beyond the rows themselves.
 */
export function compareRefDraft(
  options: readonly CompareRefOption[],
  query: string,
): string | null {
  const text = query.trim();
  if (!text) return null;
  const known = options.some((option) => option.name.toLowerCase() === text.toLowerCase());
  return known ? null : text;
}

/**
 * The rows the open picker shows: the ranked matches, then the manual entry.
 * Filtering never commits anything — only a key, a click or a blur does.
 */
export function compareRefRows(
  options: readonly CompareRefOption[],
  query: string,
): CompareRefRow[] {
  const rows = filterCompareRefs(options, query);
  const draft = compareRefDraft(options, query);
  if (draft !== null) rows.push({ name: draft, group: 'typed', rank: 3 });
  return rows;
}

/** What a key press does to the open picker. */
export type CompareRefKeyOutcome =
  | { type: 'commit'; name: string }
  | { type: 'move'; active: number }
  | { type: 'close' }
  | { type: 'none' };

/**
 * Arrow keys move the highlight and wrap around, Enter commits the highlighted
 * row (the manual entry, when nothing else matched), Escape closes. Any other
 * key is left to the input: typing only refilters the list.
 */
export function compareRefKey(
  key: string,
  rows: readonly CompareRefRow[],
  active: number,
): CompareRefKeyOutcome {
  if (key === 'Escape') return { type: 'close' };
  if (rows.length === 0) return { type: 'none' };
  if (key === 'ArrowDown') return { type: 'move', active: (active + 1) % rows.length };
  if (key === 'ArrowUp') return { type: 'move', active: (active - 1 + rows.length) % rows.length };
  if (key === 'Enter') {
    const row = rows[Math.min(Math.max(active, 0), rows.length - 1)];
    return row ? { type: 'commit', name: row.name } : { type: 'none' };
  }
  return { type: 'none' };
}

/**
 * Leaving the field commits the typed text as a ref only when the list knows
 * no ref with that text: a name the user knows but git does not list is one
 * blur away, while a search fragment such as `feat` for `feature/x` is only a
 * filter and is dropped. An unchanged or empty field commits nothing either.
 */
export function compareRefBlur(
  query: string,
  value: string,
  options: readonly CompareRefOption[],
): string | null {
  const text = query.trim();
  if (!text || text === value) return null;
  const known = options.some((option) => compareRefRank(option.name, text) !== null);
  return known ? null : text;
}
