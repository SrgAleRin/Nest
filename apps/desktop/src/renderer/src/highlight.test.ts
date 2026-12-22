import type { DiffHunk, DiffLine, DiffLineType } from '@nest/shared';
import { describe, expect, it } from 'vitest';
import { highlightHunk, hunkCacheKey } from './highlight';

const line = (type: DiffLineType, text: string): DiffLine => ({
  type,
  oldLine: null,
  newLine: null,
  text,
});

const hunk = (lines: string[], header = '@@ -1,2 +1,2 @@'): DiffHunk => ({
  header,
  section: '',
  lines: lines.map((text, index) => line(index === 0 ? 'del' : 'add', text)),
});

describe('hunkCacheKey', () => {
  it('keys on content, not on the hunk object', () => {
    const a = hunk(['const one = 1;', 'const two = 2;']);
    const b = hunk(['const one = 1;', 'const two = 2;']);
    expect(hunkCacheKey(a, 'typescript')).toBe(hunkCacheKey(b, 'typescript'));

    const otherText = hunk(['const one = 1;', 'const two = 3;']);
    expect(hunkCacheKey(otherText, 'typescript')).not.toBe(hunkCacheKey(a, 'typescript'));

    const otherHeader = hunk(['const one = 1;', 'const two = 2;'], '@@ -4,2 +4,2 @@');
    expect(hunkCacheKey(otherHeader, 'typescript')).not.toBe(hunkCacheKey(a, 'typescript'));

    expect(hunkCacheKey(a, 'typescript')).not.toBe(hunkCacheKey(a, 'javascript'));
  });
});

describe('highlightHunk', () => {
  it('caches by hunk content across distinct objects', async () => {
    const first = highlightHunk(hunk(['const one = 1;', 'const two = 2;']), 'file.ts');
    const second = highlightHunk(hunk(['const one = 1;', 'const two = 2;']), 'file.ts');
    expect(second).toBe(first);

    const other = highlightHunk(hunk(['const one = 1;', 'const two = 3;']), 'file.ts');
    expect(other).not.toBe(first);

    const result = await first;
    expect(result?.lines.length).toBe(2);
    expect(result?.lines[0]?.length).toBeGreaterThan(0);
  }, 20_000);

  it('resolves null for an unknown language', async () => {
    await expect(highlightHunk(hunk(['anything']), 'file.unknown')).resolves.toBeNull();
  });
});
