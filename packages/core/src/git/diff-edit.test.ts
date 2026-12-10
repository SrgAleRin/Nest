import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodePreservingMixedEol, readOriginalDiffEditText, splitRawLines } from './diff-edit.js';
import '../../test/gitEnv.js';

describe('encodePreservingMixedEol', () => {
  it('keeps untouched line endings intact and uses defaultEol for edited or inserted lines', () => {
    const raw = 'a\r\nb\nc\r\nd\r\n';
    const oldLines = splitRawLines(raw);
    const out = encodePreservingMixedEol(oldLines, 'a\nb\nc edited\ninserted\nd\n', false, '\r\n');
    expect(out.toString('utf8')).toBe('a\r\nb\nc edited\r\ninserted\r\nd\r\n');
  });

  it('preserves trailing EOF without newline and handles adding or removing it', () => {
    const oldWithoutNewline = splitRawLines('first\r\nsecond\nlast');
    const kept = encodePreservingMixedEol(
      oldWithoutNewline,
      'first\nsecond\nlast edited',
      false,
      '\r\n',
    );
    expect(kept.toString('utf8')).toBe('first\r\nsecond\nlast edited');

    const added = encodePreservingMixedEol(
      oldWithoutNewline,
      'first\nsecond\nlast\n',
      false,
      '\r\n',
    );
    expect(added.toString('utf8')).toBe('first\r\nsecond\nlast\r\n');

    const oldWithNewline = splitRawLines('first\r\nsecond\n');
    const removed = encodePreservingMixedEol(oldWithNewline, 'first\nsecond', false, '\r\n');
    expect(removed.toString('utf8')).toBe('first\r\nsecond');
  });

  it('preserves standalone CR endings and UTF-8 BOM', () => {
    const oldLines = splitRawLines('one\rtwo\r\nthree\n');
    const out = encodePreservingMixedEol(oldLines, 'one\ntwo edited\nthree\n', true, '\r\n');
    expect(out.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(out.subarray(3).toString('utf8')).toBe('one\rtwo edited\r\nthree\n');
  });

  it('handles edits across multiple separated regions in a large mixed-EOL file', () => {
    const oldText = Array.from(
      { length: 2500 },
      (_, i) => `line ${i}${i % 7 === 0 ? '\n' : '\r\n'}`,
    ).join('');
    const oldLines = splitRawLines(oldText);
    const newLines = Array.from({ length: 2500 }, (_, i) =>
      i === 10 || i === 2400 ? `changed ${i}` : `line ${i}`,
    );
    const out = encodePreservingMixedEol(oldLines, `${newLines.join('\n')}\n`, false, '\r\n');
    const expected = Array.from({ length: 2500 }, (_, i) => {
      if (i === 10 || i === 2400) return `changed ${i}\r\n`;
      return `line ${i}${i % 7 === 0 ? '\n' : '\r\n'}`;
    }).join('');
    expect(out.toString('utf8')).toBe(expected);
  });
});

/**
 * Baselines are read from git objects, so these tests need a real repository.
 * A blob that revision does not hold is the interesting case: it must read as an
 * empty document instead of failing, because a new file has no baseline.
 */
describe('readOriginalDiffEditText', () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-diff-edit-'));
  const repoPath = path.join(tempRoot, 'repo');

  function git(args: string[]): string {
    return execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', windowsHide: true }).trim();
  }

  function write(name: string, content: string): void {
    writeFileSync(path.join(repoPath, name), content, 'utf8');
  }

  beforeAll(() => {
    mkdirSync(repoPath, { recursive: true });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Nest']);
    git(['config', 'user.email', 'nest@example.com']);
    write('tracked.txt', 'tracked\n');
    write('rename-source.txt', 'source\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
  });

  afterAll(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('reads the index blob of a tracked file', async () => {
    write('tracked.txt', 'tracked\nstaged\n');
    git(['add', 'tracked.txt']);

    expect(await readOriginalDiffEditText(repoPath, 'tracked.txt', { kind: 'index' })).toBe(
      'tracked\nstaged\n',
    );
    expect(
      await readOriginalDiffEditText(repoPath, 'tracked.txt', { kind: 'ref', ref: 'main' }),
    ).toBe('tracked\n');
  });

  it('reads an empty baseline for a path that side does not hold', async () => {
    write('fresh.txt', 'fresh\n');

    // Untracked in the index, and never committed: both sides are absent.
    expect(await readOriginalDiffEditText(repoPath, 'fresh.txt', { kind: 'index' })).toBe('');
    expect(
      await readOriginalDiffEditText(repoPath, 'fresh.txt', { kind: 'ref', ref: 'main' }),
    ).toBe('');
  });

  it('falls back to the rename source when the destination has no baseline', async () => {
    git(['mv', 'rename-source.txt', 'rename-target.txt']);

    // `main` holds the source of the rename, not its destination.
    expect(
      await readOriginalDiffEditText(repoPath, 'rename-target.txt', { kind: 'ref', ref: 'main' }),
    ).toBe('');
    expect(
      await readOriginalDiffEditText(
        repoPath,
        'rename-target.txt',
        { kind: 'ref', ref: 'main' },
        'rename-source.txt',
      ),
    ).toBe('source\n');
  });
});
