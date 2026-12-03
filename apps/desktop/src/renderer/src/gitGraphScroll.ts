import type { GitCommit } from '@nest/shared';

/**
 * Where the graph list was scrolled to: the top visible commit and the pixel
 * offset from the top of its row. A hash survives a reload that shifts rows,
 * while a raw `scrollTop` would land on a different commit.
 */
export interface GraphScrollAnchor {
  hash: string;
  offset: number;
}

/** A row index and offset to scroll to; `null` means the top of the list. */
export interface ResolvedGraphScroll {
  index: number;
  offset: number;
}

/** The anchor of one row index, or `null` when the list has no such row. */
export function captureGraphScroll(
  commits: readonly GitCommit[],
  index: number,
  offset: number,
): GraphScrollAnchor | null {
  const commit = commits[index];
  if (!commit) return null;
  return { hash: commit.hash, offset };
}

/**
 * Finds the row an anchor points at in a new list. The exact commit wins. When
 * it disappeared, the nearest surviving neighbour of the previous list is used
 * with offset 0, so a rebase or a filter never throws the reader to the top
 * while their place still exists. `null` means no neighbour survived and the
 * list should start at the top.
 */
export function resolveGraphScroll(
  anchor: GraphScrollAnchor | null,
  commits: readonly GitCommit[],
  previous: readonly GitCommit[],
): ResolvedGraphScroll | null {
  if (anchor === null) return null;

  const exact = commits.findIndex((commit) => commit.hash === anchor.hash);
  if (exact >= 0) return { index: exact, offset: anchor.offset };

  const previousIndex = previous.findIndex((commit) => commit.hash === anchor.hash);
  if (previousIndex < 0) return null;

  for (let distance = 1; distance < previous.length; distance += 1) {
    const before = previous[previousIndex - distance];
    const after = previous[previousIndex + distance];
    const survivingBefore = before ? indexOfHash(commits, before.hash) : -1;
    if (survivingBefore >= 0) return { index: survivingBefore, offset: 0 };
    const survivingAfter = after ? indexOfHash(commits, after.hash) : -1;
    if (survivingAfter >= 0) return { index: survivingAfter, offset: 0 };
  }

  return null;
}

function indexOfHash(commits: readonly GitCommit[], hash: string): number {
  return commits.findIndex((commit) => commit.hash === hash);
}
