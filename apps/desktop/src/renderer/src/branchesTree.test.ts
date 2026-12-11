import { describe, expect, it } from 'vitest';
import type { GitBranch, GitFile, GitStatus } from '@nest/shared';
import {
  branchActions,
  buildBranchTree,
  collapsedArrayToSet,
  collapsedSetToArray,
  collectFolderPaths,
  deleteBranchConfirmation,
  filterBranches,
  mergeBranchConfirmation,
  rebaseBranchConfirmation,
  sortBranches,
  type BranchActionContext,
  type BranchTreeNode,
  type BranchTreeFolder,
} from './branchesTree';

function branch(overrides: Partial<GitBranch> & { name: string }): GitBranch {
  return {
    remote: false,
    current: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    gone: false,
    tip: '0000000000000000000000000000000000000000',
    subject: 'subject',
    committedAt: '2026-01-01T00:00:00.000Z',
    worktreePath: null,
    ...overrides,
  };
}

function status(files: GitFile[] = []): GitStatus {
  return {
    branch: 'main',
    upstream: null,
    ahead: 0,
    behind: 0,
    unborn: false,
    files,
  };
}

function changedFile(path: string): GitFile {
  return {
    path,
    oldPath: null,
    copied: false,
    indexStatus: ' ',
    worktreeStatus: 'M',
    conflict: false,
    staged: false,
    unstaged: true,
    untracked: false,
    additions: 1,
    deletions: 0,
    stagedAdditions: null,
    stagedDeletions: null,
    unstagedAdditions: 1,
    unstagedDeletions: 0,
  };
}

function context(overrides: Partial<BranchActionContext> = {}): BranchActionContext {
  return {
    status: status(),
    currentBranch: 'main',
    detached: false,
    operation: null,
    baseRef: 'main',
    ...overrides,
  };
}

function folder(node: BranchTreeNode): BranchTreeFolder {
  if (node.kind !== 'folder') throw new Error(`expected a folder, got ${node.kind}`);
  return node;
}

function names(nodes: readonly BranchTreeNode[]): string[] {
  return nodes.map((node) => (node.kind === 'folder' ? `${node.name}/` : node.name));
}

describe('filterBranches', () => {
  const branches = [
    branch({ name: 'main', subject: 'Initial commit' }),
    branch({ name: 'feat/auth', upstream: 'origin/feat/auth', subject: 'Add login form' }),
    branch({ name: 'fix/Login-Crash', subject: 'Guard null session' }),
  ];

  it('matches the branch name case-insensitively', () => {
    expect(filterBranches(branches, 'AUTH').map((entry) => entry.name)).toEqual(['feat/auth']);
    expect(filterBranches(branches, 'login').map((entry) => entry.name)).toEqual([
      'feat/auth',
      'fix/Login-Crash',
    ]);
  });

  it('matches the upstream name', () => {
    expect(filterBranches(branches, 'origin/feat').map((entry) => entry.name)).toEqual([
      'feat/auth',
    ]);
  });

  it('matches the tip subject', () => {
    expect(filterBranches(branches, 'guard').map((entry) => entry.name)).toEqual([
      'fix/Login-Crash',
    ]);
  });

  it('returns a copy for an empty or whitespace query', () => {
    const all = filterBranches(branches, '   ');
    expect(all).toEqual(branches);
    expect(all).not.toBe(branches);
    expect(filterBranches([], '')).toEqual([]);
  });
});

describe('sortBranches', () => {
  it('keeps the current branch first in every mode', () => {
    const branches = [
      branch({ name: 'aaa', committedAt: '2026-05-01T00:00:00.000Z' }),
      branch({ name: 'zzz', current: true, committedAt: '2020-01-01T00:00:00.000Z' }),
      branch({ name: 'mmm', committedAt: '2026-04-01T00:00:00.000Z' }),
    ];

    expect(sortBranches(branches, 'name').map((entry) => entry.name)).toEqual([
      'zzz',
      'aaa',
      'mmm',
    ]);
    expect(sortBranches(branches, 'recent').map((entry) => entry.name)).toEqual([
      'zzz',
      'aaa',
      'mmm',
    ]);
  });

  it('orders recent first by commit date', () => {
    const branches = [
      branch({ name: 'old', committedAt: '2026-01-01T00:00:00.000Z' }),
      branch({ name: 'new', committedAt: '2026-06-01T00:00:00.000Z' }),
      branch({ name: 'middle', committedAt: '2026-03-01T00:00:00.000Z' }),
    ];

    expect(sortBranches(branches, 'recent').map((entry) => entry.name)).toEqual([
      'new',
      'middle',
      'old',
    ]);
  });

  it('falls back to the name for equal or unreadable dates', () => {
    const branches = [
      branch({ name: 'b', committedAt: 'not a date' }),
      branch({ name: 'a', committedAt: 'not a date' }),
      branch({ name: 'c', committedAt: '2026-01-01T00:00:00.000Z' }),
      branch({ name: 'd', committedAt: '2026-01-01T00:00:00.000Z' }),
    ];

    expect(sortBranches(branches, 'recent').map((entry) => entry.name)).toEqual([
      'c',
      'd',
      'a',
      'b',
    ]);
  });

  it('orders alphabetically in name mode', () => {
    const branches = [
      branch({ name: 'release' }),
      branch({ name: 'main' }),
      branch({ name: 'dev' }),
    ];

    expect(sortBranches(branches, 'name').map((entry) => entry.name)).toEqual([
      'dev',
      'main',
      'release',
    ]);
  });

  it('does not mutate the input', () => {
    const branches = [branch({ name: 'b' }), branch({ name: 'a' })];
    sortBranches(branches, 'name');
    expect(branches.map((entry) => entry.name)).toEqual(['b', 'a']);
  });
});

describe('buildBranchTree', () => {
  it('keeps flat branches at the root as leaves', () => {
    const tree = buildBranchTree([branch({ name: 'main' }), branch({ name: 'dev' })]);

    expect(names(tree)).toEqual(['dev', 'main']);
    expect(tree[0]?.kind).toBe('branch');
  });

  it('nests branches under their prefixes and keeps folders before leaves', () => {
    const tree = buildBranchTree([
      branch({ name: 'main' }),
      branch({ name: 'feat/a' }),
      branch({ name: 'feat/b' }),
    ]);

    expect(names(tree)).toEqual(['feat/', 'main']);
    const feat = folder(tree[0] as BranchTreeNode);
    expect(feat.path).toBe('feat');
    expect(feat.branchCount).toBe(2);
    expect(feat.containsCurrent).toBe(false);
    expect(names(feat.children)).toEqual(['a', 'b']);
    const leaf = feat.children[0];
    expect(leaf?.kind === 'branch' ? leaf.fullName : null).toBe('feat/a');
  });

  it('collapses a single-child folder chain', () => {
    const tree = buildBranchTree([branch({ name: 'a/b/c' })]);

    expect(tree).toHaveLength(1);
    const compacted = folder(tree[0] as BranchTreeNode);
    expect(compacted.name).toBe('a/b');
    expect(compacted.path).toBe('a/b');
    expect(compacted.branchCount).toBe(1);
    expect(names(compacted.children)).toEqual(['c']);
  });

  it('counts branches below each folder and marks the one holding the current branch', () => {
    const tree = buildBranchTree([
      branch({ name: 'feat/ui/a' }),
      branch({ name: 'feat/ui/b' }),
      branch({ name: 'feat/api/c', current: true }),
      branch({ name: 'fix/d' }),
    ]);

    expect(names(tree)).toEqual(['feat/', 'fix/']);
    const feat = folder(tree[0] as BranchTreeNode);
    expect(feat.branchCount).toBe(3);
    expect(feat.containsCurrent).toBe(true);
    expect(names(feat.children)).toEqual(['api/', 'ui/']);
    const api = folder(feat.children[0] as BranchTreeNode);
    expect(api.containsCurrent).toBe(true);
    const ui = folder(feat.children[1] as BranchTreeNode);
    expect(ui.containsCurrent).toBe(false);
    expect(ui.branchCount).toBe(2);
  });

  it('sorts leaves with the requested mode, current branch first', () => {
    const branches = [
      branch({ name: 'feat/old', committedAt: '2026-01-01T00:00:00.000Z' }),
      branch({ name: 'feat/new', committedAt: '2026-06-01T00:00:00.000Z' }),
      branch({
        name: 'feat/current',
        current: true,
        committedAt: '2020-01-01T00:00:00.000Z',
      }),
    ];

    const recent = folder(buildBranchTree(branches, 'recent')[0] as BranchTreeNode);
    expect(names(recent.children)).toEqual(['current', 'new', 'old']);

    const byName = folder(buildBranchTree(branches, 'name')[0] as BranchTreeNode);
    expect(names(byName.children)).toEqual(['current', 'new', 'old']);
  });

  it('returns an empty tree for no branches', () => {
    expect(buildBranchTree([])).toEqual([]);
  });
});

describe('collectFolderPaths', () => {
  it('lists every folder path in tree order, compacted chains included', () => {
    const tree = buildBranchTree([
      branch({ name: 'a/b/c' }),
      branch({ name: 'feat/ui/a' }),
      branch({ name: 'main' }),
    ]);

    expect(collectFolderPaths(tree)).toEqual(['a/b', 'feat/ui']);
    expect(collectFolderPaths([])).toEqual([]);
  });
});

describe('collapsed folder helpers', () => {
  it('builds a set from the stored array', () => {
    const set = collapsedArrayToSet(['local:a', 'remote:b']);
    expect(set.has('local:a')).toBe(true);
    expect(set.has('missing')).toBe(false);
    expect(set.size).toBe(2);
  });

  it('returns an empty set for an empty array', () => {
    expect(collapsedArrayToSet([]).size).toBe(0);
  });

  it('writes back a sorted, unique array', () => {
    expect(collapsedSetToArray(new Set(['b', 'a', 'b', 'c']))).toEqual(['a', 'b', 'c']);
    expect(collapsedSetToArray(new Set<string>())).toEqual([]);
  });

  it('round-trips an array through a set', () => {
    const keys = ['local:feat/a', 'remote:origin'];
    expect(collapsedSetToArray(collapsedArrayToSet(keys))).toEqual([...keys].sort());
  });
});

describe('branchActions', () => {
  function action(
    branchEntry: GitBranch,
    overrides: Partial<BranchActionContext> = {},
    id: string = 'checkout',
  ) {
    const found = branchActions(branchEntry, context(overrides)).find((entry) => entry.id === id);
    if (!found) throw new Error(`missing action ${id}`);
    return found;
  }

  it('enables checkout for a free branch', () => {
    const checkout = action(branch({ name: 'feat/x' }));
    expect(checkout.enabled).toBe(true);
    expect(checkout.disabledReason).toBeNull();
    expect(checkout.hint).toContain('feat/x');
  });

  it('disables checkout on the current branch', () => {
    const checkout = action(branch({ name: 'main', current: true }));
    expect(checkout.enabled).toBe(false);
    expect(checkout.disabledReason).toBe('Already checked out');
    expect(checkout.hint).toBe('Already checked out');
  });

  it('disables checkout for a branch another worktree holds', () => {
    const checkout = action(branch({ name: 'feat/x', worktreePath: 'D:/repo-wt' }));
    expect(checkout.enabled).toBe(false);
    expect(checkout.disabledReason).toBe('Checked out in D:/repo-wt');
  });

  it('disables checkout while an operation is in progress', () => {
    const checkout = action(branch({ name: 'feat/x' }), { operation: 'rebase' });
    expect(checkout.disabledReason).toBe('A rebase is in progress; finish or abort it first');
  });

  it('disables rebase and merge on the current branch', () => {
    const current = branch({ name: 'main', current: true });
    expect(action(current, {}, 'rebase').disabledReason).toBe('Cannot rebase a branch onto itself');
    expect(action(current, {}, 'merge').disabledReason).toBe('Cannot merge a branch into itself');
  });

  it('disables rebase and merge in a detached HEAD', () => {
    const entry = branch({ name: 'feat/x' });
    const detached = { detached: true, currentBranch: null };
    expect(action(entry, detached, 'rebase').disabledReason).toBe(
      'Switch to a local branch first (HEAD is detached)',
    );
    expect(action(entry, detached, 'merge').disabledReason).toBe(
      'Switch to a local branch first (HEAD is detached)',
    );
  });

  it('disables rebase and merge while a status is still loading', () => {
    const entry = branch({ name: 'feat/x' });
    expect(action(entry, { status: null }, 'rebase').disabledReason).toBe(
      'Git status is still loading',
    );
    expect(action(entry, { status: null }, 'merge').disabledReason).toBe(
      'Git status is still loading',
    );
  });

  it('disables rebase and merge on a dirty worktree', () => {
    const entry = branch({ name: 'feat/x' });
    const dirty = { status: status([changedFile('src/app.ts')]) };
    expect(action(entry, dirty, 'rebase').disabledReason).toBe(
      'Working tree has uncommitted changes; commit or discard them first',
    );
    expect(action(entry, dirty, 'merge').disabledReason).toBe(
      'Working tree has uncommitted changes; commit or discard them first',
    );
  });

  it('disables rebase and merge while an operation is in progress', () => {
    const entry = branch({ name: 'feat/x' });
    expect(action(entry, { operation: 'merge' }, 'rebase').disabledReason).toBe(
      'A merge is in progress; finish or abort it first',
    );
    expect(action(entry, { operation: 'merge' }, 'merge').disabledReason).toBe(
      'A merge is in progress; finish or abort it first',
    );
  });

  it('enables rebase and merge for a free branch and names the target', () => {
    const entry = branch({ name: 'feat/x' });
    const rebase = action(entry, {}, 'rebase');
    const merge = action(entry, {}, 'merge');
    expect(rebase.enabled).toBe(true);
    expect(rebase.disabledReason).toBeNull();
    expect(rebase.label).toBe('Rebase onto');
    expect(rebase.hint).toContain('feat/x');
    expect(rebase.hint).toContain('main');
    expect(merge.enabled).toBe(true);
    expect(merge.label).toBe('Merge into current');
  });

  it('disables compare on the current branch and enables it otherwise', () => {
    expect(action(branch({ name: 'main', current: true }), {}, 'compare').disabledReason).toBe(
      'Already comparing with the current branch',
    );
    expect(action(branch({ name: 'feat/x' }), {}, 'compare').enabled).toBe(true);
  });

  it('always enables inspect-graph and copy-name', () => {
    const actions = branchActions(branch({ name: 'main', current: true }), context());
    for (const id of ['inspect-graph', 'copy-name'] as const) {
      const found = actions.find((entry) => entry.id === id);
      expect(found?.enabled).toBe(true);
      expect(found?.disabledReason).toBeNull();
    }
  });

  it('omits delete for a remote branch', () => {
    const remote = branch({ name: 'origin/feat/x', remote: true });
    expect(branchActions(remote, context()).some((entry) => entry.id === 'delete')).toBe(false);
    expect(
      branchActions(branch({ name: 'feat/x' }), context()).some((entry) => entry.id === 'delete'),
    ).toBe(true);
  });

  it('disables delete for the current branch and for a branch another worktree holds', () => {
    expect(action(branch({ name: 'main', current: true }), {}, 'delete').disabledReason).toBe(
      'Cannot delete the currently checked out branch',
    );
    expect(
      action(branch({ name: 'feat/x', worktreePath: 'D:/repo-wt' }), {}, 'delete').disabledReason,
    ).toBe('Checked out in D:/repo-wt');
  });

  it('disables delete for protected branches, including a custom base ref', () => {
    expect(action(branch({ name: 'main' }), {}, 'delete').disabledReason).toBe(
      'Cannot delete protected branch main',
    );
    expect(action(branch({ name: 'master' }), {}, 'delete').disabledReason).toBe(
      'Cannot delete protected branch master',
    );
    const custom = action(branch({ name: 'trunk' }), { baseRef: 'trunk' }, 'delete');
    expect(custom.disabledReason).toBe('Cannot delete protected branch trunk');
    const plain = action(branch({ name: 'trunk' }), { baseRef: null }, 'delete');
    expect(plain.enabled).toBe(true);
  });

  it('marks delete as destructive and enabled for a free branch', () => {
    const remove = action(branch({ name: 'feat/x' }), {}, 'delete');
    expect(remove.destructive).toBe(true);
    expect(remove.enabled).toBe(true);
    expect(remove.label).toBe('Delete branch');
  });
});

describe('confirmation helpers', () => {
  it('builds a rebase confirmation without a warning for an unprotected branch', () => {
    const request = rebaseBranchConfirmation({
      currentBranch: 'feat/x',
      onto: 'main',
      baseRef: 'main',
    });

    expect(request.title).toBe('Rebase feat/x onto main?');
    expect(request.acceptLabel).toBe('Rebase');
    expect(request.destructive).toBe(false);
    expect(request.body.some((line) => line.includes('Warning'))).toBe(false);
  });

  it('warns and marks a protected rebase as destructive', () => {
    const request = rebaseBranchConfirmation({
      currentBranch: 'main',
      onto: 'feat/x',
      baseRef: 'main',
    });

    expect(request.title).toBe('Rebase main onto feat/x?');
    expect(request.destructive).toBe(true);
    expect(request.body.some((line) => line.includes('force push'))).toBe(true);
    expect(request.body.some((line) => line.includes('main is a protected branch'))).toBe(true);
  });

  it('builds a merge confirmation', () => {
    const request = mergeBranchConfirmation({ currentBranch: 'main', branch: 'feat/x' });

    expect(request.title).toBe('Merge feat/x into main?');
    expect(request.acceptLabel).toBe('Merge');
    expect(request.destructive).toBe(false);
    expect(request.body.length).toBeGreaterThan(0);
  });

  it('builds a plain delete confirmation', () => {
    const request = deleteBranchConfirmation({ branch: 'feat/x', force: false });

    expect(request.title).toBe('Delete local branch feat/x?');
    expect(request.acceptLabel).toBe('Delete');
    expect(request.destructive).toBe(true);
  });

  it('builds a force delete confirmation that names the lost commits', () => {
    const request = deleteBranchConfirmation({ branch: 'feat/x', force: true });

    expect(request.title).toBe('Force delete unmerged branch feat/x?');
    expect(request.acceptLabel).toBe('Force delete');
    expect(request.destructive).toBe(true);
    expect(request.body.some((line) => line.includes('unreachable'))).toBe(true);
  });
});
