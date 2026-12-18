import { describe, expect, it } from 'vitest';
import { Chunk } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import { diffForEditor, diffLines, editorDiffConfig } from './lineDiff';
import type { Change } from '@codemirror/merge';

/**
 * The diff of the editor is held to two rules. A change list is exact when the
 * text between two changes is the same on both sides, so the changes turn `a`
 * into `b`; it is minimal when the lines it keeps are a longest common
 * subsequence of the two line lists. A list that breaks the first rule would
 * move chunks to the wrong lines, one that breaks the second only draws a
 * longer diff than it has to.
 */

/** `b` rebuilt from `a` through the changes, or `null` when they do not fit. */
function apply(a: string, b: string, changes: readonly Change[]): string | null {
  let atA = 0;
  let atB = 0;
  let result = '';
  for (const change of changes) {
    if (change.fromA < atA || change.toA < change.fromA) return null;
    if (change.fromB < atB || change.toB < change.fromB) return null;
    if (change.toA > a.length || change.toB > b.length) return null;
    const kept = a.slice(atA, change.fromA);
    if (kept !== b.slice(atB, change.fromB)) return null;
    result += kept + b.slice(change.fromB, change.toB);
    atA = change.toA;
    atB = change.toB;
  }
  if (a.slice(atA) !== b.slice(atB)) return null;
  return result + a.slice(atA);
}

/** Lines of a text, terminators included. */
function linesOf(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const end = text.indexOf('\n', start);
    if (end < 0) break;
    lines.push(text.slice(start, end + 1));
    start = end + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/** Number of lines of a text inside a range. */
function countLines(text: string, from: number, to: number): number {
  return linesOf(text.slice(from, to)).length;
}

/** Length of the longest common subsequence of two line lists. */
function lcsLength(left: readonly string[], right: readonly string[]): number {
  let previous = new Int32Array(right.length + 1);
  let current = new Int32Array(right.length + 1);
  for (let i = 1; i <= left.length; i += 1) {
    for (let j = 1; j <= right.length; j += 1) {
      current[j] =
        left[i - 1] === right[j - 1]
          ? (previous[j - 1] ?? 0) + 1
          : Math.max(previous[j] ?? 0, current[j - 1] ?? 0);
    }
    [previous, current] = [current, previous];
  }
  return previous[right.length] ?? 0;
}

/** Whether the changes keep exactly a longest common subsequence of lines. */
function isMinimal(a: string, b: string, changes: readonly Change[]): boolean {
  const left = linesOf(a);
  const right = linesOf(b);
  const removed = changes.reduce((sum, change) => sum + countLines(a, change.fromA, change.toA), 0);
  const added = changes.reduce((sum, change) => sum + countLines(b, change.fromB, change.toB), 0);
  const kept = lcsLength(left, right);
  return left.length - removed === kept && right.length - added === kept;
}

/** Deterministic pseudo-random numbers in `[0, 1)`. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/** A text of a few short lines, some of them empty, sometimes without a final newline. */
function randomText(next: () => number, alphabet: string): string {
  const lines: string[] = [];
  const count = Math.floor(next() * 12);
  for (let line = 0; line < count; line += 1) {
    let text = '';
    const length = Math.floor(next() * 4);
    for (let char = 0; char < length; char += 1) {
      text += alphabet[Math.floor(next() * alphabet.length)] ?? '';
    }
    lines.push(text);
  }
  return `${lines.join('\n')}${next() < 0.5 ? '\n' : ''}`;
}

/** `count` lines, every `every`-th of them changed on side B. */
function bigFile(count: number, every: number): [string, string] {
  const left: string[] = [];
  const right: string[] = [];
  for (let line = 0; line < count; line += 1) {
    const text = `line ${line} ${'x'.repeat(20 + ((line * 7) % 40))} value=${line * 31}`;
    left.push(text);
    right.push(line % every === 0 ? `${text} CHANGED` : text);
  }
  return [`${left.join('\n')}\n`, `${right.join('\n')}\n`];
}

describe('diffLines', () => {
  it('has no change for the same text', () => {
    expect(diffLines('a\nb\n', 'a\nb\n')).toEqual([]);
  });

  it('reports a changed line as one whole-line change', () => {
    const a = 'a\nb\nc\n';
    const b = 'a\nB\nc\n';
    const changes = diffLines(a, b);
    expect(changes).toHaveLength(1);
    expect(a.slice(changes[0]?.fromA ?? 0, changes[0]?.toA ?? 0)).toBe('b\n');
    expect(b.slice(changes[0]?.fromB ?? 0, changes[0]?.toB ?? 0)).toBe('B\n');
  });

  it('reports an inserted line as a change without an old side', () => {
    const [change] = diffLines('a\nc\n', 'a\nb\nc\n');
    expect(change?.fromA).toBe(change?.toA);
    expect(change?.fromB).toBe(2);
    expect(change?.toB).toBe(4);
  });

  it('reports a deleted line as a change without a new side', () => {
    const [change] = diffLines('a\nb\nc\n', 'a\nc\n');
    expect(change?.fromB).toBe(change?.toB);
    expect(change?.fromA).toBe(2);
    expect(change?.toA).toBe(4);
  });

  it('treats a missing final newline as a change of the last line', () => {
    const changes = diffLines('a\nb\n', 'a\nb');
    expect(changes).toHaveLength(1);
    expect(changes[0]?.fromA).toBe(2);
    expect(changes[0]?.toB).toBe(3);
  });

  it('handles an empty side as one insertion or one deletion', () => {
    expect(diffLines('', 'a\nb\n')).toHaveLength(1);
    expect(diffLines('a\nb\n', '')).toHaveLength(1);
    expect(diffLines('', '')).toEqual([]);
  });

  it('is exact and minimal on random short texts', () => {
    const next = random(42);
    for (let round = 0; round < 3000; round += 1) {
      const a = randomText(next, 'ab\n ');
      const b = randomText(next, 'ab\n ');
      const changes = diffLines(a, b);
      expect(apply(a, b, changes)).toBe(b);
      expect(isMinimal(a, b, changes)).toBe(true);
    }
  });

  it('keeps a run of repeated rows that stayed in place', () => {
    const rows = (count: number): string[] => Array.from({ length: count }, () => 'row\n');
    const left = rows(5000);
    const right = rows(5000);
    right[2500] = 'row changed\n';
    const a = left.join('');
    const b = right.join('');
    const changes = diffLines(a, b);
    expect(apply(a, b, changes)).toBe(b);
    expect(changes).toHaveLength(1);
    expect(b.slice(changes[0]?.fromB ?? 0, changes[0]?.toB ?? 0)).toBe('row changed\n');
  });

  it('stays exact and minimal when the blank lines alone exceed the pair budget', () => {
    const build = (): string[] =>
      Array.from({ length: 3000 }, (_, line) => (line % 2 === 0 ? '' : `line ${line}`));
    const left = build();
    const right = build();
    right[1501] = 'line changed';
    right.splice(2000, 0, 'inserted');
    right.splice(100, 1);
    const a = `${left.join('\n')}\n`;
    const b = `${right.join('\n')}\n`;
    const changes = diffLines(a, b);
    expect(apply(a, b, changes)).toBe(b);
    expect(isMinimal(a, b, changes)).toBe(true);
  });
});

describe('diffForEditor', () => {
  it('is exact on random short texts', () => {
    const next = random(7);
    for (let round = 0; round < 3000; round += 1) {
      const a = randomText(next, 'ab\n ');
      const b = randomText(next, 'ab\n ');
      expect(apply(a, b, diffForEditor(a, b))).toBe(b);
    }
  });

  it('narrows a changed line down to the characters that differ', () => {
    const a = 'const value = 1;\n';
    const b = 'const value = 2;\n';
    const changes = diffForEditor(a, b);
    expect(changes).toHaveLength(1);
    expect(a.slice(changes[0]?.fromA ?? 0, changes[0]?.toA ?? 0)).toBe('1');
    expect(b.slice(changes[0]?.fromB ?? 0, changes[0]?.toB ?? 0)).toBe('2');
  });

  it('leaves a block too long to refine line-aligned', () => {
    const [a, b] = bigFile(600, 1);
    const changes = diffForEditor(a, b);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.fromA).toBe(0);
    expect(changes[0]?.toA).toBe(a.length);
  });

  it('reports the scattered edits of a large file one by one', () => {
    const [a, b] = bigFile(10_000, 25);
    const changes = diffForEditor(a, b);
    expect(changes).toHaveLength(400);
    expect(apply(a, b, changes)).toBe(b);
  });
});

describe('editorDiffConfig', () => {
  it('gives a large file with scattered edits one chunk per edit', () => {
    const [a, b] = bigFile(10_000, 25);
    const chunks = Chunk.build(Text.of(a.split('\n')), Text.of(b.split('\n')), editorDiffConfig);
    expect(chunks).toHaveLength(400);
    for (const chunk of chunks) {
      // One changed line with its line break, never a stretch of the file.
      expect(countLines(b, chunk.fromB, chunk.toB)).toBe(1);
    }
  });
});
