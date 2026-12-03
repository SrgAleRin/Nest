import { describe, expect, it } from 'vitest';
import type { GitCommit } from '@nest/shared';
import { captureGraphScroll, resolveGraphScroll } from './gitGraphScroll';

function commit(hash: string): GitCommit {
  return {
    hash,
    parents: [],
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authoredAt: '2026-01-01T00:00:00Z',
    committedAt: '2026-01-01T00:00:00Z',
    subject: `commit ${hash}`,
    body: '',
    refs: [],
  };
}

function commits(...hashes: string[]): GitCommit[] {
  return hashes.map(commit);
}

describe('graph scroll anchor', () => {
  it('captures the top visible commit and its offset', () => {
    const list = commits('a', 'b', 'c');
    expect(captureGraphScroll(list, 1, 7)).toEqual({ hash: 'b', offset: 7 });
    expect(captureGraphScroll(list, 9, 0)).toBeNull();
  });

  it('restores the exact commit and offset when it is still loaded', () => {
    const anchor = { hash: 'c', offset: 12 };
    expect(resolveGraphScroll(anchor, commits('a', 'b', 'c', 'd'), commits('a', 'b', 'c'))).toEqual(
      {
        index: 2,
        offset: 12,
      },
    );
  });

  it('jumps to the nearest surviving neighbour when the commit disappeared', () => {
    const previous = commits('a', 'b', 'c', 'd', 'e');
    // `c` was rewritten; `b` (above) survives and is nearer than `d`.
    expect(
      resolveGraphScroll({ hash: 'c', offset: 9 }, commits('a', 'b', 'd', 'e'), previous),
    ).toEqual({ index: 1, offset: 0 });
    // Only the row below survives: it is the neighbour that is used.
    expect(resolveGraphScroll({ hash: 'c', offset: 9 }, commits('a', 'd', 'e'), previous)).toEqual({
      index: 1,
      offset: 0,
    });
  });

  it('starts at the top when no neighbour survived', () => {
    expect(
      resolveGraphScroll({ hash: 'c', offset: 9 }, commits('x', 'y'), commits('a', 'b', 'c')),
    ).toBeNull();
    expect(resolveGraphScroll(null, commits('a'), commits('a'))).toBeNull();
  });
});
