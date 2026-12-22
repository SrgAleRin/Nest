import { bench } from 'vitest';
import { selectStatusFiles } from '../src/services/git.js';

interface StatusEntry {
  path: string;
  conflict: boolean;
}

/**
 * A deterministic shuffle so the selector never gets already-sorted input: a
 * capped scan of sorted paths would be the cheapest case, not the typical one.
 */
function shuffledOrder(count: number, seed: number): number[] {
  const order = Array.from({ length: count }, (_value, index) => index);
  let state = seed >>> 0;
  for (let index = count - 1; index > 0; index -= 1) {
    // xorshift32: enough randomness for a shuffle, no dependency.
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const swap = (state >>> 0) % (index + 1);
    const current = order[index] as number;
    order[index] = order[swap] as number;
    order[swap] = current;
  }
  return order;
}

/** A status list of `count` entries, `conflicts` of them conflicted. */
function statusEntries(count: number, conflicts: number, seed: number): StatusEntry[] {
  const order = shuffledOrder(count, seed);
  const conflictAt = new Set(shuffledOrder(count, seed ^ 0x9e3779b9).slice(0, conflicts));
  return order.map((index) => ({
    path: `dir-${index % 97}/file-${index}.ts`,
    conflict: conflictAt.has(index),
  }));
}

const largeStatus = statusEntries(60_000, 40, 0x1234abcd);
const smallStatus = statusEntries(2_000, 3, 0x0badf00d);

bench('selectStatusFiles 60k -> 2000', () => {
  selectStatusFiles(largeStatus, 2000);
});

bench('selectStatusFiles 2k -> 2000', () => {
  selectStatusFiles(smallStatus, 2000);
});
