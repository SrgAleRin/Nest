import { describe, expect, it } from 'vitest';
import type { BranchDiffRemoteStatus, CommentView, GitBranchDiffFile } from '@nest/shared';
import {
  adjacentBranchDiffFile,
  branchBaseSourceLabel,
  branchDiffAskLabel,
  branchDiffCacheKey,
  branchDiffCommentAnchor,
  branchDiffPatchPlan,
  branchDiffScopeKey,
  branchDiffHeadLabel,
  branchDiffScopeLabel,
  branchDiffSnapshotKey,
  branchDiffTotals,
  createBranchDiffCache,
  createBranchDiffLru,
  describeBranchRemoteNotice,
  editorCommentsForBranchFile,
  filterBranchDiffFiles,
  pickInitialBranchDiffFile,
  planBranchDiffReload,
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

function comment(id: string, patch: Partial<CommentView> = {}): CommentView {
  return {
    id,
    taskId: 'task-a',
    filePath: 'src/app.ts',
    line: 1,
    endLine: 1,
    side: 'new',
    scope: 'line',
    body: 'note',
    status: 'open',
    stale: false,
    excerpt: null,
    anchorMode: 'branch',
    sentAt: null,
    sentSessionId: null,
    sentSessionTitle: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    placement: { kind: 'inline' },
    ...patch,
  };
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
  it('names a base recorded on the task', () => {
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

describe('branchDiffCommentAnchor', () => {
  it('forwards the compared refs as the branch anchor', () => {
    expect(branchDiffCommentAnchor({ fromRef: 'main', toRef: 'abc123' })).toEqual({
      mode: 'branch',
      baseRef: 'main',
      headRef: 'abc123',
    });
  });

  it('keeps null refs for an unborn branch or the worktree head', () => {
    expect(branchDiffCommentAnchor({ fromRef: null, toRef: null })).toEqual({
      mode: 'branch',
      baseRef: null,
      headRef: null,
    });
    expect(branchDiffCommentAnchor({ fromRef: 'main', toRef: null })).toEqual({
      mode: 'branch',
      baseRef: 'main',
      headRef: null,
    });
  });
});

describe('editorCommentsForBranchFile', () => {
  const inline = comment('inline');
  const stale = comment('stale', { placement: { kind: 'stale' }, stale: true });

  it('keeps inline branch notes of the selected file', () => {
    expect(editorCommentsForBranchFile([inline], 'src/app.ts')).toEqual([inline]);
  });

  it('maps a stale note to an inline placement so the editor draws its warning', () => {
    expect(editorCommentsForBranchFile([stale], 'src/app.ts')).toEqual([
      { ...stale, placement: { kind: 'inline' } },
    ]);
  });

  it('drops resolved and non-line notes', () => {
    const resolved = comment('resolved', { status: 'resolved' });
    const fileNote = comment('file', { scope: 'file' });
    expect(editorCommentsForBranchFile([resolved, fileNote], 'src/app.ts')).toEqual([]);
  });

  it('drops working-diff notes and notes without a branch anchor', () => {
    const working = comment('working', { anchorMode: 'both' });
    const legacy = comment('legacy', { anchorMode: null });
    expect(editorCommentsForBranchFile([working, legacy], 'src/app.ts')).toEqual([]);
  });

  it('drops notes of another file and off-patch placements', () => {
    const other = comment('other', { filePath: 'src/other.ts' });
    const outside = comment('outside', {
      placement: { kind: 'outside', reason: 'file_not_in_diff' },
    });
    expect(editorCommentsForBranchFile([other, outside], 'src/app.ts')).toEqual([]);
  });

  it('keeps nothing without a selected path', () => {
    expect(editorCommentsForBranchFile([inline, stale], null)).toEqual([]);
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

describe('planBranchDiffReload', () => {
  const loaded = { scope: 's1', version: '2:0' };

  it('does nothing when the scope is already loaded at this version', () => {
    expect(planBranchDiffReload({ scope: 's1', version: '2:0', loaded, inFlightScope: null })).toBe(
      'loaded',
    );
  });

  it('queues one follow-up for a newer version of the scope that is in flight', () => {
    expect(planBranchDiffReload({ scope: 's1', version: '3:0', loaded, inFlightScope: 's1' })).toBe(
      'follow-up',
    );
  });

  it('loads at once for another scope, even while the old one is in flight', () => {
    expect(planBranchDiffReload({ scope: 's2', version: '3:0', loaded, inFlightScope: 's1' })).toBe(
      'load',
    );
  });

  it('loads when the loaded version is older and nothing is in flight', () => {
    expect(planBranchDiffReload({ scope: 's1', version: '3:0', loaded, inFlightScope: null })).toBe(
      'load',
    );
  });
});

describe('branchDiffSnapshotKey', () => {
  const base = { base: 'main', commitHash: null, path: 'src/app.ts' };

  it('keeps one key for the same file across a watcher refresh', () => {
    // The signature has no refresh input at all, so a tick cannot change the key.
    expect(branchDiffSnapshotKey(base)).toBe(branchDiffSnapshotKey({ ...base }));
  });

  it('changes with the base, the commit and the path', () => {
    expect(branchDiffSnapshotKey(base)).not.toBe(
      branchDiffSnapshotKey({ ...base, base: 'origin/main' }),
    );
    expect(branchDiffSnapshotKey(base)).not.toBe(
      branchDiffSnapshotKey({ ...base, commitHash: 'abc123' }),
    );
    expect(branchDiffSnapshotKey(base)).not.toBe(
      branchDiffSnapshotKey({ ...base, path: 'src/other.ts' }),
    );
  });

  it('names an unborn branch and an empty selection without dropping the parts', () => {
    expect(branchDiffSnapshotKey({ base: null, commitHash: null, path: null })).toBe(':worktree:');
    expect(branchDiffSnapshotKey({ base: null, commitHash: null, path: 'a.ts' })).toBe(
      ':worktree:a.ts',
    );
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
