import { describe, expect, it } from 'vitest';
import type {
  CommentView,
  GitBranchDiffFileContent,
  GitBranchDiffSummary,
  GitCommit,
  GitCommitDiff,
  GitCommitSummary,
  GitCompareDiff,
  GitDiff,
} from '@nest/shared';
import { createDiffCache, diffCache, workingDiffKey } from './diffCache';

const TASK = 'task-a';
const OTHER_TASK = 'task-b';
const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);

function diff(): GitDiff {
  return {
    descriptor: {
      mode: 'both',
      baseRef: null,
      workspaceIncludesIndex: false,
      anchorSide: 'mixed',
    },
    files: [],
  };
}

function comment(id: string): CommentView {
  return {
    id,
    taskId: TASK,
    filePath: 'a.ts',
    line: 1,
    endLine: 1,
    side: 'new',
    scope: 'line',
    body: id,
    status: 'open',
    stale: false,
    excerpt: null,
    anchorMode: null,
    sentAt: null,
    sentSessionId: null,
    sentSessionTitle: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    placement: { kind: 'inline' },
  };
}

function commit(hash: string): GitCommit {
  return {
    hash,
    parents: [],
    authorName: 'Author',
    authorEmail: 'author@example.com',
    authoredAt: '2024-01-01T00:00:00.000Z',
    committedAt: '2024-01-01T00:00:00.000Z',
    subject: `Commit ${hash.slice(0, 4)}`,
    body: '',
    refs: [],
  };
}

function summary(hash = HASH): GitCommitSummary {
  return { commit: commit(hash), files: [] };
}

function commitDiff(hash = HASH): GitCommitDiff {
  return { commit: commit(hash), files: [] };
}

function compareDiff(base = 'main', head = 'HEAD'): GitCompareDiff {
  return { base, head, mergeBase: null, files: [] };
}

function branchSummary(base = 'main'): GitBranchDiffSummary {
  return {
    base,
    resolvedBaseName: base,
    baseSource: 'topology',
    baseRemoteStatus: null,
    headLabel: 'feature',
    mergeBase: null,
    ahead: 0,
    behind: 0,
    commits: [],
    commitsTruncated: false,
    uncommittedCount: 0,
    files: [],
    totalFiles: 0,
    truncated: false,
  };
}

function branchFile(path = 'a.ts'): GitBranchDiffFileContent {
  return {
    path,
    oldPath: null,
    status: 'modified',
    oldText: 'old\n',
    newText: 'new\n',
    binary: false,
    tooLarge: false,
    fromRef: null,
    toRef: null,
  };
}

describe('working diff cache', () => {
  it('returns the cached diff and comments for the matching version', () => {
    const cache = createDiffCache();
    const working = diff();
    const comments = [comment('note-1')];
    cache.setWorking(TASK, 'both', 'a.ts', 7, { diff: working, comments });

    const hit = cache.getWorking(TASK, 'both', 'a.ts', 7);

    expect(hit?.diff).toBe(working);
    expect(hit?.comments).toBe(comments);
  });

  it('drops an entry read with another version so a stale diff is never served', () => {
    const cache = createDiffCache();
    cache.setWorking(TASK, 'both', 'a.ts', 1, { diff: diff(), comments: [] });

    expect(cache.getWorking(TASK, 'both', 'a.ts', 2)).toBeNull();
    // The stale entry was dropped, not just skipped.
    expect(cache.getWorking(TASK, 'both', 'a.ts', 1)).toBeNull();

    const fresh = diff();
    cache.setWorking(TASK, 'both', 'a.ts', 2, { diff: fresh, comments: [] });
    expect(cache.getWorking(TASK, 'both', 'a.ts', 2)?.diff).toBe(fresh);
  });

  it('promotes a read entry so the untouched one is evicted first', () => {
    const cache = createDiffCache({ maxWorkingEntries: 2 });
    const first = diff();
    const second = diff();
    const third = diff();
    cache.setWorking(TASK, 'both', 'first.ts', 1, { diff: first, comments: [] });
    cache.setWorking(TASK, 'both', 'second.ts', 1, { diff: second, comments: [] });

    // Reading the older entry makes it the most recently used one.
    expect(cache.getWorking(TASK, 'both', 'first.ts', 1)?.diff).toBe(first);
    cache.setWorking(TASK, 'both', 'third.ts', 1, { diff: third, comments: [] });

    expect(cache.getWorking(TASK, 'both', 'second.ts', 1)).toBeNull();
    expect(cache.getWorking(TASK, 'both', 'first.ts', 1)?.diff).toBe(first);
    expect(cache.getWorking(TASK, 'both', 'third.ts', 1)?.diff).toBe(third);
  });

  it('separates entries by task, mode and path, including null and empty paths', () => {
    const cache = createDiffCache();
    const wholeTree = diff();
    const emptyPath = diff();
    const filePath = diff();
    const otherTask = diff();
    const otherMode = diff();
    cache.setWorking(TASK, 'both', null, 1, { diff: wholeTree, comments: [] });
    cache.setWorking(TASK, 'both', '', 1, { diff: emptyPath, comments: [] });
    cache.setWorking(TASK, 'both', 'a.ts', 1, { diff: filePath, comments: [] });
    cache.setWorking(OTHER_TASK, 'both', null, 1, { diff: otherTask, comments: [] });
    cache.setWorking(TASK, 'unstaged', null, 1, { diff: otherMode, comments: [] });

    expect(cache.getWorking(TASK, 'both', null, 1)?.diff).toBe(wholeTree);
    expect(cache.getWorking(TASK, 'both', '', 1)?.diff).toBe(emptyPath);
    expect(cache.getWorking(TASK, 'both', 'a.ts', 1)?.diff).toBe(filePath);
    expect(cache.getWorking(OTHER_TASK, 'both', null, 1)?.diff).toBe(otherTask);
    expect(cache.getWorking(TASK, 'unstaged', null, 1)?.diff).toBe(otherMode);
    expect(cache.getWorking(TASK, 'staged', null, 1)).toBeNull();

    expect(workingDiffKey(TASK, 'both', null)).not.toBe(workingDiffKey(TASK, 'both', ''));
    expect(workingDiffKey(TASK, 'both', 'a.ts')).not.toBe(workingDiffKey(TASK, 'both', 'b.ts'));
  });

  it('updates comments of every working entry of one task only', () => {
    const cache = createDiffCache();
    const both = diff();
    const unstaged = diff();
    const otherTaskDiff = diff();
    const original = [comment('note-1')];
    cache.setWorking(TASK, 'both', 'a.ts', 4, { diff: both, comments: original });
    cache.setWorking(TASK, 'unstaged', 'a.ts', 4, { diff: unstaged, comments: original });
    cache.setWorking(OTHER_TASK, 'both', 'a.ts', 4, { diff: otherTaskDiff, comments: original });

    cache.updateWorkingComments(TASK, (comments) => [...comments, comment('note-2')]);

    expect(cache.getWorking(TASK, 'both', 'a.ts', 4)?.comments.map((entry) => entry.id)).toEqual([
      'note-1',
      'note-2',
    ]);
    expect(
      cache.getWorking(TASK, 'unstaged', 'a.ts', 4)?.comments.map((entry) => entry.id),
    ).toEqual(['note-1', 'note-2']);
    expect(
      cache.getWorking(OTHER_TASK, 'both', 'a.ts', 4)?.comments.map((entry) => entry.id),
    ).toEqual(['note-1']);
    // Updating notes keeps the cached diffs and versions in place.
    expect(cache.getWorking(TASK, 'both', 'a.ts', 4)?.diff).toBe(both);
  });
});

describe('task invalidation', () => {
  it('drops working and compare entries of one task but keeps its immutable commits', () => {
    const cache = createDiffCache();
    cache.setWorking(TASK, 'both', null, 1, { diff: diff(), comments: [] });
    cache.setWorking(OTHER_TASK, 'both', null, 1, { diff: diff(), comments: [] });
    cache.setCompareDiff(TASK, 'main', 'HEAD', null, 1, compareDiff());
    cache.setCompareDiff(OTHER_TASK, 'main', 'HEAD', null, 1, compareDiff());
    cache.setBranchDiffSummary(TASK, 'main', null, 1, branchSummary());
    cache.setBranchDiffSummary(OTHER_TASK, 'main', null, 1, branchSummary());
    cache.setBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1, branchFile());
    cache.setBranchDiffFile(OTHER_TASK, 'main', 'a.ts', null, null, 1, branchFile());
    cache.setCommitSummary(TASK, HASH, summary());
    cache.setCommitDiff(TASK, HASH, 'a.ts', null, commitDiff());

    cache.invalidateTask(TASK);

    expect(cache.getWorking(TASK, 'both', null, 1)).toBeNull();
    expect(cache.getWorking(OTHER_TASK, 'both', null, 1)).not.toBeNull();
    expect(cache.getCompareDiff(TASK, 'main', 'HEAD', null, 1)).toBeNull();
    expect(cache.getCompareDiff(OTHER_TASK, 'main', 'HEAD', null, 1)).not.toBeNull();
    expect(cache.getBranchDiffSummary(TASK, 'main', null, 1)).toBeNull();
    expect(cache.getBranchDiffSummary(OTHER_TASK, 'main', null, 1)).not.toBeNull();
    expect(cache.getBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1)).toBeNull();
    expect(cache.getBranchDiffFile(OTHER_TASK, 'main', 'a.ts', null, null, 1)).not.toBeNull();
    // Commit hashes are content-addressed, so a moved ref cannot change them.
    expect(cache.getCommitSummary(TASK, HASH)).not.toBeNull();
    expect(cache.getCommitDiff(TASK, HASH, 'a.ts', null)).not.toBeNull();
  });

  it('clearTask drops every kind of entry of one task and leaves the others', () => {
    const cache = createDiffCache();
    cache.setWorking(TASK, 'both', null, 1, { diff: diff(), comments: [] });
    cache.setWorking(OTHER_TASK, 'both', null, 1, { diff: diff(), comments: [] });
    cache.setCompareDiff(TASK, 'main', 'HEAD', null, 1, compareDiff());
    cache.setCompareDiff(OTHER_TASK, 'main', 'HEAD', null, 1, compareDiff());
    cache.setCommitSummary(TASK, HASH, summary());
    cache.setCommitSummary(OTHER_TASK, HASH, summary());
    cache.setCommitDiff(TASK, HASH, 'a.ts', null, commitDiff());
    cache.setCommitDiff(OTHER_TASK, HASH, 'a.ts', null, commitDiff());
    cache.setBranchDiffSummary(TASK, 'main', null, 1, branchSummary());
    cache.setBranchDiffSummary(OTHER_TASK, 'main', null, 1, branchSummary());
    cache.setBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1, branchFile());
    cache.setBranchDiffFile(OTHER_TASK, 'main', 'a.ts', null, null, 1, branchFile());

    cache.clearTask(TASK);

    expect(cache.getWorking(TASK, 'both', null, 1)).toBeNull();
    expect(cache.getCompareDiff(TASK, 'main', 'HEAD', null, 1)).toBeNull();
    expect(cache.getBranchDiffSummary(TASK, 'main', null, 1)).toBeNull();
    expect(cache.getBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1)).toBeNull();
    expect(cache.getCommitSummary(TASK, HASH)).toBeNull();
    expect(cache.getCommitDiff(TASK, HASH, 'a.ts', null)).toBeNull();
    expect(cache.getWorking(OTHER_TASK, 'both', null, 1)).not.toBeNull();
    expect(cache.getCompareDiff(OTHER_TASK, 'main', 'HEAD', null, 1)).not.toBeNull();
    expect(cache.getBranchDiffSummary(OTHER_TASK, 'main', null, 1)).not.toBeNull();
    expect(cache.getBranchDiffFile(OTHER_TASK, 'main', 'a.ts', null, null, 1)).not.toBeNull();
    expect(cache.getCommitSummary(OTHER_TASK, HASH)).not.toBeNull();
    expect(cache.getCommitDiff(OTHER_TASK, HASH, 'a.ts', null)).not.toBeNull();
  });

  it('clear empties every cache of the instance', () => {
    const cache = createDiffCache();
    cache.setWorking(TASK, 'both', null, 1, { diff: diff(), comments: [] });
    cache.setCommitSummary(TASK, HASH, summary());
    cache.setCommitDiff(TASK, HASH, 'a.ts', null, commitDiff());
    cache.setCompareDiff(TASK, 'main', 'HEAD', null, 1, compareDiff());
    cache.setBranchDiffSummary(TASK, 'main', null, 1, branchSummary());
    cache.setBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1, branchFile());

    cache.clear();

    expect(cache.getWorking(TASK, 'both', null, 1)).toBeNull();
    expect(cache.getCommitSummary(TASK, HASH)).toBeNull();
    expect(cache.getCommitDiff(TASK, HASH, 'a.ts', null)).toBeNull();
    expect(cache.getCompareDiff(TASK, 'main', 'HEAD', null, 1)).toBeNull();
    expect(cache.getBranchDiffSummary(TASK, 'main', null, 1)).toBeNull();
    expect(cache.getBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1)).toBeNull();
  });
});

describe('commit cache', () => {
  it('returns summaries and diffs by full hash and distinguishes oldPath', () => {
    const cache = createDiffCache();
    const cachedSummary = summary();
    const wholeTree = commitDiff();
    const file = commitDiff();
    const renamed = commitDiff();
    cache.setCommitSummary(TASK, HASH, cachedSummary);
    cache.setCommitDiff(TASK, HASH, null, null, wholeTree);
    cache.setCommitDiff(TASK, HASH, 'a.ts', null, file);
    cache.setCommitDiff(TASK, HASH, 'a.ts', 'old-a.ts', renamed);

    expect(cache.getCommitSummary(TASK, HASH)).toBe(cachedSummary);
    expect(cache.getCommitSummary(TASK, OTHER_HASH)).toBeNull();
    expect(cache.getCommitSummary(OTHER_TASK, HASH)).toBeNull();
    expect(cache.getCommitDiff(TASK, HASH, null, null)).toBe(wholeTree);
    expect(cache.getCommitDiff(TASK, HASH, 'a.ts', null)).toBe(file);
    expect(cache.getCommitDiff(TASK, HASH, 'a.ts', 'old-a.ts')).toBe(renamed);
    expect(cache.getCommitDiff(TASK, HASH, 'a.ts', 'other.ts')).toBeNull();
  });

  it('evicts the least recently used commit summary', () => {
    const cache = createDiffCache({ maxCommitSummaries: 2 });
    const first = summary('a'.repeat(64));
    const second = summary('b'.repeat(64));
    const third = summary('c'.repeat(64));
    cache.setCommitSummary(TASK, first.commit.hash, first);
    cache.setCommitSummary(TASK, second.commit.hash, second);

    expect(cache.getCommitSummary(TASK, first.commit.hash)).toBe(first);
    cache.setCommitSummary(TASK, third.commit.hash, third);

    expect(cache.getCommitSummary(TASK, second.commit.hash)).toBeNull();
    expect(cache.getCommitSummary(TASK, first.commit.hash)).toBe(first);
    expect(cache.getCommitSummary(TASK, third.commit.hash)).toBe(third);
  });

  it('evicts the least recently used commit diff', () => {
    const cache = createDiffCache({ maxCommitDiffs: 2 });
    const first = commitDiff();
    const second = commitDiff();
    const third = commitDiff();
    cache.setCommitDiff(TASK, HASH, 'first.ts', null, first);
    cache.setCommitDiff(TASK, HASH, 'second.ts', null, second);

    expect(cache.getCommitDiff(TASK, HASH, 'first.ts', null)).toBe(first);
    cache.setCommitDiff(TASK, HASH, 'third.ts', null, third);

    expect(cache.getCommitDiff(TASK, HASH, 'second.ts', null)).toBeNull();
    expect(cache.getCommitDiff(TASK, HASH, 'first.ts', null)).toBe(first);
    expect(cache.getCommitDiff(TASK, HASH, 'third.ts', null)).toBe(third);
  });
});

describe('compare diff cache', () => {
  it('returns a cached compare diff for the matching version', () => {
    const cache = createDiffCache();
    const cached = compareDiff('main', 'feature');
    cache.setCompareDiff(TASK, 'main', 'feature', 'a.ts', 5, cached);

    expect(cache.getCompareDiff(TASK, 'main', 'feature', 'a.ts', 5)).toBe(cached);
    expect(cache.getCompareDiff(TASK, 'main', 'other', 'a.ts', 5)).toBeNull();
  });

  it('drops an entry read with another version so a moved ref is reread', () => {
    const cache = createDiffCache();
    cache.setCompareDiff(TASK, 'main', 'HEAD', null, 1, compareDiff());

    expect(cache.getCompareDiff(TASK, 'main', 'HEAD', null, 2)).toBeNull();
    expect(cache.getCompareDiff(TASK, 'main', 'HEAD', null, 1)).toBeNull();
  });

  it('evicts the least recently used compare diff', () => {
    const cache = createDiffCache({ maxCompareDiffs: 2 });
    const first = compareDiff('main', 'HEAD');
    const second = compareDiff('dev', 'HEAD');
    const third = compareDiff('release', 'HEAD');
    cache.setCompareDiff(TASK, first.base, first.head, null, 1, first);
    cache.setCompareDiff(TASK, second.base, second.head, null, 1, second);

    expect(cache.getCompareDiff(TASK, first.base, first.head, null, 1)).toBe(first);
    cache.setCompareDiff(TASK, third.base, third.head, null, 1, third);

    expect(cache.getCompareDiff(TASK, second.base, second.head, null, 1)).toBeNull();
    expect(cache.getCompareDiff(TASK, first.base, first.head, null, 1)).toBe(first);
    expect(cache.getCompareDiff(TASK, third.base, third.head, null, 1)).toBe(third);
  });
});

it('exports the renderer singleton', () => {
  expect(diffCache).toBeDefined();
});

describe('branch diff cache', () => {
  it('returns a cached summary for the matching version and base', () => {
    const cache = createDiffCache();
    const cached = branchSummary('main');
    cache.setBranchDiffSummary(TASK, 'main', null, 3, cached);

    expect(cache.getBranchDiffSummary(TASK, 'main', null, 3)).toBe(cached);
    // Another base, another commit and another task are different entries.
    expect(cache.getBranchDiffSummary(TASK, 'origin/main', null, 3)).toBeNull();
    expect(cache.getBranchDiffSummary(TASK, 'main', HASH, 3)).toBeNull();
    expect(cache.getBranchDiffSummary(OTHER_TASK, 'main', null, 3)).toBeNull();
    // The null base is the auto-detected one and stays distinct from a name.
    expect(cache.getBranchDiffSummary(TASK, null, null, 3)).toBeNull();
  });

  it('drops a summary read with another version so a moved base is reread', () => {
    const cache = createDiffCache();
    cache.setBranchDiffSummary(TASK, 'main', null, 1, branchSummary());

    expect(cache.getBranchDiffSummary(TASK, 'main', null, 2)).toBeNull();
    // The stale entry was dropped, not just skipped.
    expect(cache.getBranchDiffSummary(TASK, 'main', null, 1)).toBeNull();

    const fresh = branchSummary();
    cache.setBranchDiffSummary(TASK, 'main', null, 2, fresh);
    expect(cache.getBranchDiffSummary(TASK, 'main', null, 2)).toBe(fresh);
  });

  it('separates files by path, old path and commit', () => {
    const cache = createDiffCache();
    const whole = branchFile('a.ts');
    const renamed = branchFile('a.ts');
    const otherPath = branchFile('b.ts');
    const commit = branchFile('a.ts');
    cache.setBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1, whole);
    cache.setBranchDiffFile(TASK, 'main', 'a.ts', 'old-a.ts', null, 1, renamed);
    cache.setBranchDiffFile(TASK, 'main', 'b.ts', null, null, 1, otherPath);
    cache.setBranchDiffFile(TASK, 'main', 'a.ts', null, HASH, 1, commit);

    expect(cache.getBranchDiffFile(TASK, 'main', 'a.ts', null, null, 1)).toBe(whole);
    expect(cache.getBranchDiffFile(TASK, 'main', 'a.ts', 'old-a.ts', null, 1)).toBe(renamed);
    expect(cache.getBranchDiffFile(TASK, 'main', 'b.ts', null, null, 1)).toBe(otherPath);
    expect(cache.getBranchDiffFile(TASK, 'main', 'a.ts', null, HASH, 1)).toBe(commit);
    expect(cache.getBranchDiffFile(TASK, 'main', 'a.ts', null, null, 2)).toBeNull();
    expect(cache.getBranchDiffFile(OTHER_TASK, 'main', 'a.ts', null, null, 1)).toBeNull();
  });

  it('evicts the least recently used branch summary and file', () => {
    const cache = createDiffCache({ maxBranchDiffSummaries: 2, maxBranchDiffFiles: 2 });
    const first = branchSummary('main');
    const second = branchSummary('dev');
    const third = branchSummary('release');
    cache.setBranchDiffSummary(TASK, first.base, null, 1, first);
    cache.setBranchDiffSummary(TASK, second.base, null, 1, second);
    const firstFile = branchFile('first.ts');
    const secondFile = branchFile('second.ts');
    const thirdFile = branchFile('third.ts');
    cache.setBranchDiffFile(TASK, 'main', 'first.ts', null, null, 1, firstFile);
    cache.setBranchDiffFile(TASK, 'main', 'second.ts', null, null, 1, secondFile);

    // Reading the older entries makes them the most recently used ones.
    expect(cache.getBranchDiffSummary(TASK, first.base, null, 1)).toBe(first);
    expect(cache.getBranchDiffFile(TASK, 'main', 'first.ts', null, null, 1)).toBe(firstFile);
    cache.setBranchDiffSummary(TASK, third.base, null, 1, third);
    cache.setBranchDiffFile(TASK, 'main', 'third.ts', null, null, 1, thirdFile);

    expect(cache.getBranchDiffSummary(TASK, second.base, null, 1)).toBeNull();
    expect(cache.getBranchDiffSummary(TASK, first.base, null, 1)).toBe(first);
    expect(cache.getBranchDiffFile(TASK, 'main', 'second.ts', null, null, 1)).toBeNull();
    expect(cache.getBranchDiffFile(TASK, 'main', 'first.ts', null, null, 1)).toBe(firstFile);
    expect(cache.getBranchDiffFile(TASK, 'main', 'third.ts', null, null, 1)).toBe(thirdFile);
  });
});
