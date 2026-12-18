import { Change, diff } from '@codemirror/merge';
import type { DiffConfig } from '@codemirror/merge';

/**
 * The diff every editor of Nest draws: the in-place working diff and the
 * Branch Diff content alike, both through `unifiedMergeView`.
 *
 * The built-in algorithm of `@codemirror/merge` cannot be used on a real file.
 * Its default configuration is `{ scanLimit: 500 }`, and once the range between
 * the first and the last change is longer than `scanLimit / 2 * 64` = 16 000
 * characters on both sides, with no shared block of a quarter of it, it gives
 * up and reports that whole range as one change. A file of thousands of lines
 * with edits scattered over it is therefore drawn as fully rewritten.
 *
 * This module aligns lines instead of characters: a longest common subsequence
 * of the two line lists, which never degrades into "everything changed". Blocks
 * that have both sides are then refined by the built-in character diff, so an
 * edit inside a line still highlights the words that differ rather than the
 * whole line.
 *
 * `Chunk.precise` then speaks about the last refined block, not about the line
 * alignment, which is always exact. Nothing in Nest reads it.
 */

/** The built-in algorithm, used on blocks small enough for it to be precise. */
const BUILT_IN: DiffConfig = { scanLimit: 500 };
/** Longest block, per side, the built-in algorithm is asked to refine. */
const REFINE_BLOCK = 16_000;
/** Characters of blocks refined in one diff; the rest stays line-aligned. */
const REFINE_BUDGET = 64_000;
/**
 * Candidate pairs of equal lines one diff may weigh. A text that needs more
 * is first aligned by its rarer lines, and the stretches between those anchors
 * are aligned afterwards.
 */
const PAIR_BUDGET = 1_000_000;
/** A line is rare while it occurs at most this often on each side. */
const RARE_LIMIT = 256;
/** Levels of anchoring between stretches; beyond it only positions count. */
const MAX_DEPTH = 2;

/** Lines of a text with their terminators, and where each one starts. */
interface Lines {
  /** Line texts, terminator included; only the last one may lack it. */
  text: string[];
  /** Offset of every line; `length` is the end of the last one. */
  starts: number[];
  /** Length of the whole text. */
  length: number;
}

function splitLines(text: string): Lines {
  const lines: string[] = [];
  const starts: number[] = [];
  let start = 0;
  for (;;) {
    const end = text.indexOf('\n', start);
    if (end < 0) break;
    lines.push(text.slice(start, end + 1));
    starts.push(start);
    start = end + 1;
  }
  if (start < text.length) {
    lines.push(text.slice(start));
    starts.push(start);
  }
  return { text: lines, starts, length: text.length };
}

/** Offset of line `index`; one past the last line is the end of the text. */
function startOf(lines: Lines, index: number): number {
  return lines.starts[index] ?? lines.length;
}

/** Which lines of two ranges are equal, and where the right ones are. */
interface LineIndex {
  /** Line number of the first line of the left range. */
  leftFrom: number;
  /** Line number of the first line of the right range. */
  rightFrom: number;
  /** Number of lines of each side. */
  countLeft: number;
  countRight: number;
  /** Line value of every left line. */
  idLeft: Int32Array;
  /** Occurrences of every value on each side; `0` for the right when absent. */
  inLeft: number[];
  inRight: number[];
  /** Relative positions of every value in the right range, ascending. */
  atRight: number[][];
}

function indexLines(
  left: Lines,
  leftFrom: number,
  leftTo: number,
  right: Lines,
  rightFrom: number,
  rightTo: number,
): LineIndex {
  const countLeft = leftTo - leftFrom;
  const countRight = rightTo - rightFrom;
  const ids = new Map<string, number>();
  const idLeft = new Int32Array(countLeft);
  const inLeft: number[] = [];
  for (let index = 0; index < countLeft; index += 1) {
    const line = left.text[leftFrom + index] ?? '';
    let id = ids.get(line);
    if (id === undefined) {
      id = inLeft.length;
      ids.set(line, id);
      inLeft.push(0);
    }
    idLeft[index] = id;
    inLeft[id] = (inLeft[id] ?? 0) + 1;
  }
  const inRight: number[] = [];
  const atRight: number[][] = [];
  for (let index = 0; index < countRight; index += 1) {
    const id = ids.get(right.text[rightFrom + index] ?? '');
    if (id === undefined) continue;
    let positions = atRight[id];
    if (positions === undefined) {
      positions = [];
      atRight[id] = positions;
      inRight[id] = 0;
    }
    positions.push(index);
    inRight[id] = (inRight[id] ?? 0) + 1;
  }
  return { leftFrom, rightFrom, countLeft, countRight, idLeft, inLeft, inRight, atRight };
}

/**
 * Candidate pairs of equal lines a chain search has to weigh.
 *
 * A value that occurs at most `limit` times on both sides is a candidate with
 * every one of its occurrences on the other side. Any other value is a
 * candidate with the occurrence of the same ordinal only, which pairs up a run
 * of repeated rows that stayed in place at one pair per line. `Infinity`
 * therefore weighs every pair, `0` nothing but positions.
 */
function pairCount(index: LineIndex, limit: number): number {
  let total = 0;
  for (let line = 0; line < index.countLeft; line += 1) {
    const id = index.idLeft[line] ?? 0;
    const occurrences = index.inRight[id] ?? 0;
    if (occurrences === 0) continue;
    total += (index.inLeft[id] ?? 0) <= limit && occurrences <= limit ? occurrences : 1;
  }
  return total;
}

/**
 * Longest chain of candidate pairs that increases on both sides (Hunt–
 * Szymanski): `tails[length]` is the pair ending the best chain of that
 * length, `before[pair]` the pair before it. The result is flat pairs of line
 * numbers, `[left0, right0, left1, right1, ...]`, both sides ascending.
 */
function chain(index: LineIndex, limit: number): number[] {
  const total = pairCount(index, limit);
  // Candidates in the order the search needs: left line ascending, and for
  // one left line its right positions descending.
  const pairLeft = new Int32Array(total);
  const pairRight = new Int32Array(total);
  const ordinal = new Int32Array(index.inLeft.length);
  let cursor = 0;
  for (let line = 0; line < index.countLeft; line += 1) {
    const id = index.idLeft[line] ?? 0;
    const positions = index.atRight[id];
    const seen = ordinal[id] ?? 0;
    ordinal[id] = seen + 1;
    if (positions === undefined) continue;
    if ((index.inLeft[id] ?? 0) <= limit && positions.length <= limit) {
      for (let at = positions.length - 1; at >= 0; at -= 1) {
        pairLeft[cursor] = line;
        pairRight[cursor] = positions[at] ?? 0;
        cursor += 1;
      }
    } else if (seen < positions.length) {
      pairLeft[cursor] = line;
      pairRight[cursor] = positions[seen] ?? 0;
      cursor += 1;
    }
  }

  const before = new Int32Array(total).fill(-1);
  const tails: number[] = [];
  for (let pair = 0; pair < total; pair += 1) {
    const position = pairRight[pair] ?? 0;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((pairRight[tails[middle] ?? 0] ?? 0) < position) low = middle + 1;
      else high = middle;
    }
    if (low > 0) before[pair] = tails[low - 1] ?? -1;
    if (low === tails.length) tails.push(pair);
    else tails[low] = pair;
  }

  const chosen: number[] = [];
  for (let pair = tails[tails.length - 1] ?? -1; pair >= 0; pair = before[pair] ?? -1) {
    chosen.push(pair);
  }
  chosen.reverse();
  const pairs: number[] = [];
  for (const pair of chosen) {
    pairs.push((pairLeft[pair] ?? 0) + index.leftFrom, (pairRight[pair] ?? 0) + index.rightFrom);
  }
  return pairs;
}

/** Pairs of equal lines left for the rest of the diff to weigh. */
interface PairBudget {
  left: number;
}

/**
 * Equal lines of two ranges that form a longest common subsequence of their
 * line lists, as flat pairs of line numbers in ascending order.
 *
 * While every candidate pair fits the budget the answer is the exact longest
 * common subsequence. A text with more pairs than that — a lock file, where
 * one blank line is worth a million pairs — is first aligned by its rarer
 * lines and the stretches between those anchors are aligned afterwards, down
 * to positions alone at the last level.
 */
function commonLines(
  left: Lines,
  leftFrom: number,
  leftTo: number,
  right: Lines,
  rightFrom: number,
  rightTo: number,
  budget: PairBudget,
  depth: number,
): number[] {
  if (leftFrom >= leftTo || rightFrom >= rightTo) return [];
  const index = indexLines(left, leftFrom, leftTo, right, rightFrom, rightTo);
  const every = pairCount(index, Number.POSITIVE_INFINITY);
  if (every <= budget.left) {
    budget.left -= every;
    return chain(index, Number.POSITIVE_INFINITY);
  }
  if (budget.left <= 0 || depth >= MAX_DEPTH) return chain(index, 0);

  let limit = RARE_LIMIT;
  while (limit > 1 && pairCount(index, limit) > budget.left) limit >>= 1;
  budget.left -= pairCount(index, limit);
  const anchors = chain(index, limit);
  if (anchors.length === 0) return [];

  const pairs: number[] = [];
  let atLeft = leftFrom;
  let atRight = rightFrom;
  for (let at = 0; at < anchors.length; at += 2) {
    const lineLeft = anchors[at] ?? 0;
    const lineRight = anchors[at + 1] ?? 0;
    pairs.push(
      ...commonLines(left, atLeft, lineLeft, right, atRight, lineRight, budget, depth + 1),
      lineLeft,
      lineRight,
    );
    atLeft = lineLeft + 1;
    atRight = lineRight + 1;
  }
  pairs.push(...commonLines(left, atLeft, leftTo, right, atRight, rightTo, budget, depth + 1));
  return pairs;
}

/** Line-aligned changes of two texts: one per run of lines that differ. */
export function diffLines(a: string, b: string): Change[] {
  if (a === b) return [];
  const left = splitLines(a);
  const right = splitLines(b);
  let prefix = 0;
  while (
    prefix < left.text.length &&
    prefix < right.text.length &&
    left.text[prefix] === right.text[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < left.text.length - prefix &&
    suffix < right.text.length - prefix &&
    left.text[left.text.length - 1 - suffix] === right.text[right.text.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const leftTo = left.text.length - suffix;
  const rightTo = right.text.length - suffix;
  const pairs = commonLines(left, prefix, leftTo, right, prefix, rightTo, { left: PAIR_BUDGET }, 0);

  const changes: Change[] = [];
  let atLeft = prefix;
  let atRight = prefix;
  for (let index = 0; index < pairs.length; index += 2) {
    const lineLeft = pairs[index] ?? 0;
    const lineRight = pairs[index + 1] ?? 0;
    if (lineLeft > atLeft || lineRight > atRight) {
      changes.push(
        new Change(
          startOf(left, atLeft),
          startOf(left, lineLeft),
          startOf(right, atRight),
          startOf(right, lineRight),
        ),
      );
    }
    atLeft = lineLeft + 1;
    atRight = lineRight + 1;
  }
  if (atLeft < leftTo || atRight < rightTo) {
    changes.push(
      new Change(
        startOf(left, atLeft),
        startOf(left, leftTo),
        startOf(right, atRight),
        startOf(right, rightTo),
      ),
    );
  }
  return changes;
}

/**
 * Splits a block that has both sides into the character changes the built-in
 * algorithm finds in it, while the budget lasts. Everything else is kept as
 * the line-aligned change it already is.
 */
function refine(changes: readonly Change[], a: string, b: string): Change[] {
  const refined: Change[] = [];
  let budget = REFINE_BUDGET;
  for (const change of changes) {
    const size = Math.max(change.toA - change.fromA, change.toB - change.fromB);
    if (change.fromA === change.toA || change.fromB === change.toB) {
      refined.push(change);
      continue;
    }
    if (size > REFINE_BLOCK || size > budget) {
      refined.push(change);
      continue;
    }
    budget -= size;
    const inner = diff(
      a.slice(change.fromA, change.toA),
      b.slice(change.fromB, change.toB),
      BUILT_IN,
    );
    for (const part of inner) {
      refined.push(
        new Change(
          part.fromA + change.fromA,
          part.toA + change.fromA,
          part.fromB + change.fromB,
          part.toB + change.fromB,
        ),
      );
    }
  }
  return refined;
}

/** The diff of the editor: line-aligned, with words refined inside a line. */
export function diffForEditor(a: string, b: string): Change[] {
  return refine(diffLines(a, b), a, b);
}

/** `diffConfig` of every `unifiedMergeView` Nest mounts. */
export const editorDiffConfig: DiffConfig = { override: diffForEditor };
