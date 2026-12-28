import type { DiffHunk, DiffLine, DiffLineType } from '@nest/shared';
import { describe, expect, it } from 'vitest';
import {
  highlightHunk,
  highlightLines,
  highlightLinesProgressively,
  hunkCacheKey,
  languageForPath,
} from './highlight';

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

describe('languageForPath', () => {
  it('maps a known extension whatever the case and the separator', () => {
    expect(languageForPath('Assets/Scripts/Program.cs')).toEqual({
      lang: 'csharp',
      modules: ['csharp'],
    });
    expect(languageForPath('Assets\\Scripts\\Program.CS')).toEqual({
      lang: 'csharp',
      modules: ['csharp'],
    });
    expect(languageForPath('Dockerfile')).toEqual({ lang: 'docker', modules: ['dockerfile'] });
  });

  it('answers null for a name without an extension', () => {
    expect(languageForPath('.gitignore')).toBeNull();
    expect(languageForPath('Makefile')).toBeNull();
    expect(languageForPath('notes.unknownext')).toBeNull();
  });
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

describe('preview highlighting', () => {
  /** A file long enough to cross the chunk boundary, with a comment spanning it. */
  function longFile(lines: number): string[] {
    const out: string[] = [];
    for (let index = 0; index < lines; index += 1) {
      if (index === 399) out.push('/* a block comment that outlives the chunk');
      else if (index === 401) out.push('*/');
      else out.push(`public int Value${index} => ${index};`);
    }
    return out;
  }

  it('tokenizes a long file chunk by chunk, matching the single-shot tokens', async () => {
    const lines = longFile(900);
    const updates: number[] = [];
    const job = highlightLinesProgressively(lines, 'Big.cs', (tokens) =>
      updates.push(tokens.length),
    );
    const tokens = await job.done;
    expect(tokens).toHaveLength(900);
    // The first chunk lands on its own, before the whole file is done.
    expect(updates.length).toBeGreaterThan(1);
    expect(updates[0]).toBe(400);
    expect(updates.at(-1)).toBe(900);

    expect(await highlightLines(lines.join('\n'), 'Big.cs')).toEqual(tokens);
  }, 20_000);

  it('colours the inside of a comment that crosses the chunk boundary', async () => {
    const tokens = await highlightLines(longFile(900).join('\n'), 'Big.cs');
    const line = tokens?.[400] ?? [];
    expect(line.length).toBeGreaterThan(0);
    expect(line.every((token) => token.color === tokens?.[399]?.[0]?.color)).toBe(true);
  }, 20_000);

  it('stops a cancelled run and drops its answer from the cache', async () => {
    const lines = longFile(1300);
    const updates: number[] = [];
    const job = highlightLinesProgressively(lines, 'Other.cs', (tokens) => {
      updates.push(tokens.length);
      job.cancel();
    });
    await expect(job.done).resolves.toBeNull();
    expect(updates).toEqual([400]);
  }, 20_000);
});
