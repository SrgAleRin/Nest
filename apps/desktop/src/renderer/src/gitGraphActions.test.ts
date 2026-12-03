import { describe, expect, it } from 'vitest';
import type { GitCommit, GitStatus } from '@nest/shared';
import {
  MULTIPLE_BRANCH_REASON,
  MULTIPLE_CHECKOUT_REASON,
  graphActions,
  operationInProgress,
  runnableAction,
  selectedCommits,
} from './gitGraphActions';
import { EMPTY_GRAPH_SELECTION, selectSingle } from './gitGraphSelection';

function commit(hash: string, subject = `commit ${hash}`): GitCommit {
  return {
    hash,
    parents: [],
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authoredAt: '2026-01-01T00:00:00Z',
    committedAt: '2026-01-01T00:00:00Z',
    subject,
    body: '',
    refs: [],
  };
}

const COMMITS = [commit('c9'), commit('c8'), commit('c7')];

const CLEAN: GitStatus = {
  branch: 'main',
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  unborn: false,
  files: [],
};

const DIRTY: GitStatus = {
  ...CLEAN,
  files: [
    {
      path: 'app.ts',
      oldPath: null,
      copied: false,
      indexStatus: 'M',
      worktreeStatus: ' ',
      conflict: false,
      staged: true,
      unstaged: false,
      untracked: false,
      untrackedDir: false,
      additions: 1,
      deletions: 0,
      stagedAdditions: 1,
      stagedDeletions: 0,
      unstagedAdditions: null,
      unstagedDeletions: null,
    },
  ],
};

const CONFLICTED: GitStatus = {
  ...CLEAN,
  files: [
    {
      ...DIRTY.files[0]!,
      path: 'conflict.ts',
      indexStatus: 'U',
      worktreeStatus: 'U',
      conflict: true,
      staged: false,
      unstaged: false,
    },
  ],
};

function actions(
  selection = selectSingle(EMPTY_GRAPH_SELECTION, 'c9'),
  status: GitStatus | null = CLEAN,
) {
  return graphActions({ selection, commits: COMMITS, status });
}

function byId(id: string) {
  return actions().find((action) => action.id === id);
}

describe('graph action availability', () => {
  it('offers every action for one commit on a clean tree', () => {
    const list = actions();
    expect(list.map((action) => action.id)).toEqual([
      'open-commit-diff',
      'ask-agent',
      'checkout-commit',
      'create-branch',
    ]);
    expect(list.every((action) => action.enabled)).toBe(true);
    expect(list.every((action) => action.disabledReason === null)).toBe(true);
  });

  it('offers Ask Agent for a multi-selection and names the count', () => {
    const list = graphActions({
      selection: { activeHash: 'c7', selectedHashes: ['c9', 'c8', 'c7'], anchorHash: 'c9' },
      commits: COMMITS,
      status: CLEAN,
    });
    const ask = list.find((action) => action.id === 'ask-agent');
    expect(ask?.enabled).toBe(true);
    expect(ask?.hint).toContain('3 selected commits');
    // Asking writes to a session PTY only, so a dirty tree does not stop it.
    expect(
      actions(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), DIRTY).find(
        (action) => action.id === 'ask-agent',
      )?.enabled,
    ).toBe(true);
    expect(
      actions(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), CONFLICTED).find(
        (action) => action.id === 'ask-agent',
      )?.enabled,
    ).toBe(true);
    expect(byId('ask-agent')?.hint).toContain('its ref and file summary');
  });

  it('offers the patch for a multi-selection and says why the rest is unavailable', () => {
    const list = graphActions({
      selection: { activeHash: 'c7', selectedHashes: ['c9', 'c8', 'c7'], anchorHash: 'c9' },
      commits: COMMITS,
      status: CLEAN,
    });

    const open = list.find((action) => action.id === 'open-commit-diff');
    expect(open?.enabled).toBe(true);
    expect(open?.hint).toContain('3 selected');

    const checkout = list.find((action) => action.id === 'checkout-commit');
    expect(checkout?.enabled).toBe(false);
    expect(checkout?.disabledReason).toBe(MULTIPLE_CHECKOUT_REASON);

    const branch = list.find((action) => action.id === 'create-branch');
    expect(branch?.enabled).toBe(false);
    expect(branch?.disabledReason).toBe(MULTIPLE_BRANCH_REASON);
  });

  it('disables every action without a selection', () => {
    for (const action of actions(EMPTY_GRAPH_SELECTION)) {
      expect(action.enabled).toBe(false);
      expect(action.disabledReason).not.toBeNull();
    }
  });

  it('disables a checkout on a dirty working tree with the concrete reason', () => {
    const checkout = actions(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), DIRTY).find(
      (action) => action.id === 'checkout-commit',
    );

    expect(checkout?.enabled).toBe(false);
    expect(checkout?.disabledReason).toContain('uncommitted changes');
    // Creating a branch from a commit writes no working tree file.
    expect(
      actions(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), DIRTY).find(
        (action) => action.id === 'create-branch',
      )?.enabled,
    ).toBe(true);
  });

  it('disables a checkout while a merge or rebase is in progress', () => {
    const checkout = actions(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), CONFLICTED).find(
      (action) => action.id === 'checkout-commit',
    );

    expect(checkout?.enabled).toBe(false);
    expect(checkout?.disabledReason).toContain('in progress');
    expect(operationInProgress(CONFLICTED)).toBe('merge or rebase');
    expect(operationInProgress(CLEAN)).toBeNull();
  });

  it('says the working tree is still being read instead of guessing it is clean', () => {
    const checkout = actions(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), null).find(
      (action) => action.id === 'checkout-commit',
    );
    expect(checkout?.enabled).toBe(false);
    expect(checkout?.disabledReason).toContain('still being read');
  });

  it('runs only an enabled descriptor', () => {
    expect(byId('open-commit-diff')).toBeDefined();
    expect(runnableAction(actions(), 'open-commit-diff')?.id).toBe('open-commit-diff');
    expect(runnableAction(actions(EMPTY_GRAPH_SELECTION), 'open-commit-diff')).toBeNull();
  });
});

describe('selected commits', () => {
  it('lists the selected commits in graph order', () => {
    const selection = { activeHash: 'c5', selectedHashes: ['c7', 'c9'], anchorHash: 'c7' };
    expect(selectedCommits(selection, COMMITS).map((entry) => entry.hash)).toEqual(['c9', 'c7']);
  });

  it('ignores a hash that is not in the loaded graph', () => {
    const selection = { activeHash: 'gone', selectedHashes: ['gone', 'c8'], anchorHash: 'gone' };
    expect(selectedCommits(selection, COMMITS).map((entry) => entry.hash)).toEqual(['c8']);
  });
});
