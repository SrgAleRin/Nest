import { describe, expect, it } from 'vitest';
import type { BranchDiffRemoteStatus, GitBranchDiffFile, NestClient } from '@nest/shared';
import {
  adjacentBranchDiffFile,
  branchBaseSourceLabel,
  branchDiffAskLabel,
  branchDiffCacheKey,
  branchDiffPatchPlan,
  branchDiffScopeKey,
  branchDiffHeadLabel,
  branchDiffScopeLabel,
  branchDiffTotals,
  createBranchDiffCache,
  createBranchDiffLru,
  describeBranchRemoteNotice,
  filterBranchDiffFiles,
  pickInitialBranchDiffFile,
  saveBranchDiffBase,
} from './branchDiff';

function file(path: string, patch: Partial<GitBranchDiffFile> = {}): GitBranchDiffFile {
  return {
    path,
    oldPath: null,
    status: 'modified',
    additions: 1,
    deletions: 0,
    binary: false,
    uncommitted: false,
    ...patch,
  };
}

function remote(patch: Partial<BranchDiffRemoteStatus> = {}): BranchDiffRemoteStatus {
  return { remoteRef: 'origin/main', remoteAhead: 0, remoteBehind: 0, gone: false, ...patch };
}

const FILES = [
  file('src/app.ts'),
  file('src/lib/retry.ts'),
  file('docs/notes.md', { status: 'renamed', oldPath: 'docs/old-notes.md' }),
];

describe('filterBranchDiffFiles', () => {
  it('matches the new path, case-insensitively', () => {
    expect(filterBranchDiffFiles(FILES, 'APP')).toEqual([FILES[0]]);
    expect(filterBranchDiffFiles(FILES, 'src/')).toEqual([FILES[0], FILES[1]]);
  });

  it('matches the old path of a rename', () => {
    expect(filterBranchDiffFiles(FILES, 'old-notes')).toEqual([FILES[2]]);
  });

  it('keeps every file for an empty or blank query', () => {
    expect(filterBranchDiffFiles(FILES, '')).toEqual(FILES);
    expect(filterBranchDiffFiles(FILES, '   ')).toEqual(FILES);
  });

  it('returns nothing when no path matches', () => {
    expect(filterBranchDiffFiles(FILES, 'nope')).toEqual([]);
  });
});

describe('adjacentBranchDiffFile', () => {
  it('steps down and up the list', () => {
    expect(adjacentBranchDiffFile(FILES, 'src/app.ts', 1)).toBe('src/lib/retry.ts');
    expect(adjacentBranchDiffFile(FILES, 'src/lib/retry.ts', -1)).toBe('src/app.ts');
  });

  it('clamps at both ends instead of wrapping', () => {
    expect(adjacentBranchDiffFile(FILES, 'src/app.ts', -1)).toBe('src/app.ts');
    expect(adjacentBranchDiffFile(FILES, 'docs/notes.md', 1)).toBe('docs/notes.md');
  });

  it('starts from the edge the step walks away from when nothing is selected', () => {
    expect(adjacentBranchDiffFile(FILES, null, 1)).toBe('src/app.ts');
    expect(adjacentBranchDiffFile(FILES, null, -1)).toBe('docs/notes.md');
    // A filter that hides the current file behaves like no selection.
    expect(adjacentBranchDiffFile(FILES, 'gone.ts', 1)).toBe('src/app.ts');
  });

  it('has nowhere to go in an empty list', () => {
    expect(adjacentBranchDiffFile([], 'src/app.ts', 1)).toBe(null);
  });
});

describe('pickInitialBranchDiffFile', () => {
  it('keeps a selection that is still in the change set', () => {
    expect(pickInitialBranchDiffFile(FILES, 'src/lib/retry.ts')).toBe('src/lib/retry.ts');
  });

  it('falls back to the first file when the selection is gone', () => {
    expect(pickInitialBranchDiffFile(FILES, 'gone.ts')).toBe('src/app.ts');
    expect(pickInitialBranchDiffFile(FILES, null)).toBe('src/app.ts');
  });

  it('selects nothing when there are no files', () => {
    expect(pickInitialBranchDiffFile([], 'src/app.ts')).toBe(null);
  });
});

describe('describeBranchRemoteNotice', () => {
  it('says nothing when the base is up to date or is a remote ref', () => {
    expect(describeBranchRemoteNotice(null)).toBe(null);
    expect(describeBranchRemoteNotice(remote())).toBe(null);
  });

  it('warns that the remote moved and offers the remote ref', () => {
    const notice = describeBranchRemoteNotice(remote({ remoteAhead: 3 }));
    expect(notice?.tone).toBe('warn');
    expect(notice?.label).toBe('origin/main updated (+3)');
    expect(notice?.switchTarget).toBe('origin/main');
    expect(notice?.detail).toContain('local base');
  });

  it('warns about a diverged base with both counts and offers the remote ref', () => {
    const notice = describeBranchRemoteNotice(remote({ remoteAhead: 3, remoteBehind: 1 }));
    expect(notice?.tone).toBe('warn');
    expect(notice?.label).toBe('origin/main diverged (+3 / -1)');
    expect(notice?.switchTarget).toBe('origin/main');
  });

  it('quietly notes a local base ahead of the remote without a switch', () => {
    const notice = describeBranchRemoteNotice(remote({ remoteBehind: 2 }));
    expect(notice?.tone).toBe('info');
    expect(notice?.label).toBe('Local base +2 ahead of origin/main');
    expect(notice?.switchTarget).toBe(null);
  });

  it('reports a gone upstream as a warning that cannot switch anywhere', () => {
    const notice = describeBranchRemoteNotice(
      remote({ gone: true, remoteAhead: 4, remoteBehind: 2 }),
    );
    expect(notice?.tone).toBe('warn');
    expect(notice?.label).toBe('Upstream gone');
    expect(notice?.detail).toContain('no longer exists');
    expect(notice?.switchTarget).toBe(null);
  });
});

describe('branchBaseSourceLabel', () => {
  it('names a manual override and a base recorded on the task', () => {
    expect(branchBaseSourceLabel('manual')).toBe('manual');
    expect(branchBaseSourceLabel('task')).toBe('task base');
  });

  it('names a base the caller picked explicitly', () => {
    expect(branchBaseSourceLabel('explicit')).toBe('picked');
  });

  it('groups every base git resolved under one label', () => {
    expect(branchBaseSourceLabel('reflog')).toBe('from git');
    expect(branchBaseSourceLabel('upstream')).toBe('from git');
    expect(branchBaseSourceLabel('topology')).toBe('from git');
    expect(branchBaseSourceLabel('default')).toBe('from git');
  });
});

describe('saveBranchDiffBase', () => {
  function stubClient(
    invoke: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  ): NestClient {
    return { invoke, on: () => () => undefined } as unknown as NestClient;
  }

  it('saves a picked base and marks the target as touched', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = stubClient(async (method, params) => {
      calls.push({ method, params });
      return { base: 'develop' };
    });
    await expect(saveBranchDiffBase(client, 'task-a', 'develop')).resolves.toEqual({
      base: 'develop',
      baseTouched: true,
    });
    expect(calls).toEqual([
      { method: 'git.setBranchDiffBase', params: { taskId: 'task-a', base: 'develop' } },
    ]);
  });

  it('clears the saved base without marking the target as touched', async () => {
    const client = stubClient(async () => ({ base: null }));
    await expect(saveBranchDiffBase(client, 'task-a', null)).resolves.toEqual({
      base: null,
      baseTouched: false,
    });
  });

  it('passes a rejected invoke through', async () => {
    const client = stubClient(async () => {
      throw new Error('ref_missing');
    });
    await expect(saveBranchDiffBase(client, 'task-a', 'gone')).rejects.toThrow('ref_missing');
  });
});

describe('branchDiffHeadLabel', () => {
  const summary = { headLabel: 'feat/retry', uncommittedCount: 0 };

  it('names the selected commit by its short hash', () => {
    expect(branchDiffHeadLabel(summary, 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678')).toBe(
      'a1b2c3d',
    );
  });

  it('names the branch when only committed work is compared', () => {
    expect(branchDiffHeadLabel(summary, null)).toBe('feat/retry');
  });

  it('marks the working tree while uncommitted changes are in the comparison', () => {
    expect(branchDiffHeadLabel({ ...summary, uncommittedCount: 2 }, null)).toBe(
      'feat/retry + uncommitted',
    );
  });

  it('falls back to the working tree without a summary or a branch name', () => {
    expect(branchDiffHeadLabel(null, null)).toBe('working tree');
    expect(branchDiffHeadLabel({ headLabel: '  ', uncommittedCount: 0 }, null)).toBe(
      'working tree',
    );
  });
});

describe('branchDiffAskLabel', () => {
  it('names the whole file, or the selected line range', () => {
    expect(branchDiffAskLabel(null)).toBe('Ask Agent');
    expect(branchDiffAskLabel({ startLine: 12, endLine: 18 })).toBe('Ask Agent (L12-18)');
  });
});

describe('branchDiffPatchPlan', () => {
  it('reads one commit without any fallback', () => {
    expect(branchDiffPatchPlan({ commitHash: 'abc123', base: 'main' })).toEqual(['commit']);
    expect(branchDiffPatchPlan({ commitHash: 'abc123', base: null })).toEqual(['commit']);
  });

  it('tries the commit comparison first and the working diff after it', () => {
    expect(branchDiffPatchPlan({ commitHash: null, base: 'main' })).toEqual([
      'compare',
      'worktree',
    ]);
  });

  it('reads the working diff of an unborn branch, which has no comparison', () => {
    expect(branchDiffPatchPlan({ commitHash: null, base: null })).toEqual(['worktree']);
  });
});

describe('branchDiffScopeLabel', () => {
  it('spells the commit count and the uncommitted files', () => {
    expect(branchDiffScopeLabel({ ahead: 1, uncommittedCount: 0 })).toBe(
      'All branch changes (1 commit)',
    );
    expect(branchDiffScopeLabel({ ahead: 4, uncommittedCount: 2 })).toBe(
      'All branch changes (4 commits, 2 uncommitted)',
    );
  });
});

describe('branchDiffTotals', () => {
  it('sums the counted files and treats binary files as zero', () => {
    const totals = branchDiffTotals([
      file('a.ts', { additions: 4, deletions: 2 }),
      file('b.bin', { additions: null, deletions: null, binary: true }),
      file('c.ts', { additions: 1, deletions: 7 }),
    ]);
    expect(totals).toEqual({ additions: 5, deletions: 9 });
  });
});

describe('branch diff cache', () => {
  it('keys one answer by task, base, commit, path and refresh', () => {
    const base = { taskId: 'task-a', base: 'main', commitHash: null, path: 'a.ts', refreshKey: 1 };
    expect(branchDiffCacheKey(base)).toBe(branchDiffCacheKey({ ...base }));
    expect(branchDiffCacheKey(base)).not.toBe(branchDiffCacheKey({ ...base, base: 'origin/main' }));
    expect(branchDiffCacheKey(base)).not.toBe(branchDiffCacheKey({ ...base, commitHash: 'abc' }));
    expect(branchDiffCacheKey(base)).not.toBe(branchDiffCacheKey({ ...base, path: 'b.ts' }));
    expect(branchDiffCacheKey(base)).not.toBe(branchDiffCacheKey({ ...base, refreshKey: 2 }));
  });

  it('keeps the scope of a comparison across refreshes', () => {
    const base = { taskId: 'task-a', base: 'main', commitHash: null, path: 'a.ts' };
    expect(branchDiffScopeKey(base)).toBe(branchDiffScopeKey({ ...base }));
    expect(branchDiffScopeKey(base)).not.toBe(branchDiffScopeKey({ ...base, path: 'b.ts' }));
  });

  it('evicts the least recently used entry past its limit', () => {
    const lru = createBranchDiffLru<number>(2);
    lru.set('a', 1);
    lru.set('b', 2);
    // Reading `a` makes `b` the oldest entry.
    expect(lru.get('a')).toBe(1);
    lru.set('c', 3);
    expect(lru.get('b')).toBe(null);
    expect(lru.get('a')).toBe(1);
    expect(lru.get('c')).toBe(3);
    expect(lru.size).toBe(2);
  });

  it('drops the entries of one task and keeps the others', () => {
    const cache = createBranchDiffCache();
    const keyOf = (taskId: string) =>
      branchDiffCacheKey({
        taskId,
        base: 'main',
        commitHash: null,
        path: 'a.ts',
        refreshKey: 0,
      });
    cache.file.set(keyOf('task-a'), {
      path: 'a.ts',
      oldPath: null,
      status: 'modified',
      oldText: 'a',
      newText: 'b',
      binary: false,
      tooLarge: false,
      fromRef: 'abc',
      toRef: null,
    });
    cache.patch.set(keyOf('task-b'), []);

    cache.clearTask('task-a');

    expect(cache.file.get(keyOf('task-a'))).toBe(null);
    expect(cache.patch.get(keyOf('task-b'))).toEqual([]);

    cache.clear();
    expect(cache.patch.get(keyOf('task-b'))).toBe(null);
  });
});
