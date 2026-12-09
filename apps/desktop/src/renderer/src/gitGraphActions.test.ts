import { describe, expect, it } from 'vitest';
import type { GitCommit, GitStatus } from '@nest/shared';
import {
  MERGE_COMMIT_REASON,
  MULTIPLE_BRANCH_REASON,
  MULTIPLE_CHECKOUT_REASON,
  ROOT_COMMIT_REASON,
  cherryPickOrder,
  commitCountLabel,
  graphActions,
  operationInProgress,
  revertOrder,
  runnableAction,
  selectedCommits,
} from './gitGraphActions';
import { EMPTY_GRAPH_SELECTION, selectSingle, type GraphSelection } from './gitGraphSelection';

function commit(hash: string, subject = `commit ${hash}`, parents: string[] = []): GitCommit {
  return {
    hash,
    parents,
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

/** One linear series in graph order, newest first, as `git log` returns it. */
const CHAIN = [
  commit('c3', 'third', ['c2']),
  commit('c2', 'second', ['c1']),
  commit('c1', 'first'),
];

/** A merge commit carries two parents, which a series cannot replay. */
const MERGE = commit('m1', 'merge', ['c2', 'c1']);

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

/** The same clean tree, on the branch a drop is meant for. */
const CLEAN_FEATURE: GitStatus = { ...CLEAN, branch: 'feature' };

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
  it('offers every action for one commit on a clean feature branch', () => {
    const list = graphActions({
      selection: selectSingle(EMPTY_GRAPH_SELECTION, 'c3'),
      commits: CHAIN,
      status: CLEAN_FEATURE,
    });
    expect(list.map((action) => action.id)).toEqual([
      'open-commit-diff',
      'ask-agent',
      'copy-hash',
      'copy-message',
      'checkout-commit',
      'create-branch',
      'cherry-pick',
      'revert',
      'drop',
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

describe('copy actions', () => {
  function copyAction(
    id: 'copy-hash' | 'copy-message',
    selection: GraphSelection = selectSingle(EMPTY_GRAPH_SELECTION, 'c9'),
    status: GitStatus | null = CLEAN,
    extra: { operation?: string | null; detached?: boolean } = {},
  ) {
    return graphActions({ selection, commits: COMMITS, status, ...extra }).find(
      (action) => action.id === id,
    );
  }

  it('is unavailable without a selection', () => {
    for (const id of ['copy-hash', 'copy-message'] as const) {
      const action = copyAction(id, EMPTY_GRAPH_SELECTION);
      expect(action?.enabled).toBe(false);
      expect(action?.disabledReason).toBe('Select at least one commit to copy');
    }
  });

  it('stays available on a dirty tree, a detached HEAD and a merge in progress', () => {
    for (const status of [DIRTY, CONFLICTED, null]) {
      const action = copyAction('copy-message', undefined, status, {
        detached: true,
        operation: 'rebase',
      });
      expect(action?.enabled).toBe(true);
      expect(action?.disabledReason).toBeNull();
    }
  });

  it('names one commit in the singular and several in the plural', () => {
    expect(copyAction('copy-hash')?.label).toBe('Copy commit hash');
    expect(copyAction('copy-hash')?.hint).toBe('Copy the full commit hash to the clipboard');
    expect(copyAction('copy-message')?.label).toBe('Copy commit message');
    expect(copyAction('copy-message')?.hint).toBe('Copy the full commit message to the clipboard');

    const many: GraphSelection = {
      activeHash: 'c7',
      selectedHashes: ['c9', 'c8', 'c7'],
      anchorHash: 'c9',
    };
    expect(copyAction('copy-hash', many)?.label).toBe('Copy commit hashes');
    expect(copyAction('copy-hash', many)?.hint).toBe('Copy 3 commit hashes to the clipboard');
    expect(copyAction('copy-message', many)?.label).toBe('Copy commit messages');
    expect(copyAction('copy-message', many)?.hint).toBe('Copy 3 commit messages to the clipboard');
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

describe('series actions', () => {
  function seriesActions(selection: GraphSelection, status: GitStatus | null, commits = CHAIN) {
    return graphActions({ selection, commits, status });
  }

  function seriesAction(
    selection: GraphSelection,
    status: GitStatus | null,
    id: 'cherry-pick' | 'revert',
  ) {
    return seriesActions(selection, status).find((action) => action.id === id);
  }

  const chainSelection = { activeHash: 'c3', selectedHashes: ['c3', 'c2', 'c1'], anchorHash: 'c1' };

  it('offers both series for a clean tree and names the count', () => {
    const list = seriesActions(chainSelection, CLEAN);
    const pick = list.find((action) => action.id === 'cherry-pick');
    const revert = list.find((action) => action.id === 'revert');

    expect(pick?.enabled).toBe(true);
    expect(pick?.disabledReason).toBeNull();
    expect(pick?.hint).toContain('3 commits');
    expect(revert?.enabled).toBe(true);
    expect(revert?.hint).toContain('3 commits');
  });

  it('disables both without a selection', () => {
    for (const id of ['cherry-pick', 'revert'] as const) {
      const action = seriesAction(EMPTY_GRAPH_SELECTION, CLEAN, id);
      expect(action?.enabled).toBe(false);
      expect(action?.disabledReason).toBe('Select at least one commit to replay');
    }
  });

  it('disables both on a dirty working tree', () => {
    for (const id of ['cherry-pick', 'revert'] as const) {
      const action = seriesAction(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), DIRTY, id);
      expect(action?.enabled).toBe(false);
      expect(action?.disabledReason).toContain('uncommitted changes');
    }
  });

  it('disables both while another operation is in progress', () => {
    for (const id of ['cherry-pick', 'revert'] as const) {
      const action = seriesAction(selectSingle(EMPTY_GRAPH_SELECTION, 'c9'), CONFLICTED, id);
      expect(action?.enabled).toBe(false);
      expect(action?.disabledReason).toContain('in progress');
    }
  });

  it('disables both for a merge commit with its own reason', () => {
    for (const id of ['cherry-pick', 'revert'] as const) {
      const action = graphActions({
        selection: selectSingle(EMPTY_GRAPH_SELECTION, 'm1'),
        commits: [MERGE],
        status: CLEAN,
      }).find((descriptor) => descriptor.id === id);
      expect(action?.enabled).toBe(false);
      expect(action?.disabledReason).toBe(MERGE_COMMIT_REASON);
    }
  });

  it('names the operation the caller reports, not the conflict rows', () => {
    const action = graphActions({
      selection: selectSingle(EMPTY_GRAPH_SELECTION, 'c9'),
      commits: COMMITS,
      status: CLEAN,
      operation: 'cherry-pick',
    }).find((descriptor) => descriptor.id === 'revert');

    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toBe('A cherry-pick is in progress; finish or abort it first');
  });

  it('labels one commit in the singular', () => {
    expect(commitCountLabel(1)).toBe('1 commit');
    expect(commitCountLabel(3)).toBe('3 commits');
  });
});

describe('drop from current branch', () => {
  function dropAction(
    status: GitStatus | null = CLEAN_FEATURE,
    selection: GraphSelection = selectSingle(EMPTY_GRAPH_SELECTION, 'c3'),
    extra: {
      commits?: readonly GitCommit[];
      operation?: string | null;
      detached?: boolean;
      baseRef?: string | null;
    } = {},
  ) {
    return graphActions({
      selection,
      commits: extra.commits ?? CHAIN,
      status,
      ...(extra.operation !== undefined ? { operation: extra.operation } : {}),
      ...(extra.detached !== undefined ? { detached: extra.detached } : {}),
      ...(extra.baseRef !== undefined ? { baseRef: extra.baseRef } : {}),
    }).find((action) => action.id === 'drop');
  }

  it('is offered for one commit on a local branch', () => {
    const action = dropAction();
    expect(action?.enabled).toBe(true);
    expect(action?.disabledReason).toBeNull();
    expect(action?.label).toBe('Drop from current branch');
    expect(action?.hint).toContain('feature');
  });

  it('is offered for several commits, dropped or not', () => {
    const selection = { activeHash: 'c3', selectedHashes: ['c3', 'c2'], anchorHash: 'c2' };
    const action = dropAction(CLEAN_FEATURE, selection);
    expect(action?.enabled).toBe(true);
    expect(action?.hint).toContain('2 commits');
  });

  it('is unavailable without a selection', () => {
    const action = dropAction(CLEAN_FEATURE, EMPTY_GRAPH_SELECTION);
    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toBe('Select at least one commit to drop');
  });

  it('is unavailable on a protected branch', () => {
    const action = dropAction(CLEAN);
    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toContain('main');
    expect(action?.disabledReason).toContain('protected branch');
  });

  it('is unavailable on the project base ref', () => {
    const action = dropAction(CLEAN_FEATURE, selectSingle(EMPTY_GRAPH_SELECTION, 'c3'), {
      baseRef: 'feature',
    });
    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toContain('protected branch');
  });

  it('is unavailable in a detached HEAD', () => {
    const action = dropAction({ ...CLEAN_FEATURE, branch: 'HEAD' }, undefined, {
      detached: true,
    });
    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toBe('Drop needs a local branch; HEAD is detached');
  });

  it('is unavailable on a dirty working tree', () => {
    const action = dropAction({ ...DIRTY, branch: 'feature' });
    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toContain('uncommitted changes');
  });

  it('is unavailable while another operation is in progress', () => {
    const action = dropAction(CLEAN_FEATURE, undefined, { operation: 'rebase' });
    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toBe('A rebase is in progress; finish or abort it first');
  });

  it('says the working tree is still being read instead of guessing it is clean', () => {
    const action = dropAction(null);
    expect(action?.enabled).toBe(false);
    expect(action?.disabledReason).toContain('still being read');
  });

  it('is unavailable for the root commit and for a merge commit', () => {
    const root = dropAction(CLEAN_FEATURE, selectSingle(EMPTY_GRAPH_SELECTION, 'c1'));
    expect(root?.enabled).toBe(false);
    expect(root?.disabledReason).toBe(ROOT_COMMIT_REASON);

    const merge = dropAction(CLEAN_FEATURE, selectSingle(EMPTY_GRAPH_SELECTION, 'm1'), {
      commits: [MERGE],
    });
    expect(merge?.enabled).toBe(false);
    expect(merge?.disabledReason).toBe(MERGE_COMMIT_REASON);
  });
});

describe('execution order', () => {
  it('cherry-picks ancestors before descendants', () => {
    expect(cherryPickOrder(CHAIN).map((entry) => entry.hash)).toEqual(['c1', 'c2', 'c3']);
  });

  it('reverts descendants before ancestors', () => {
    expect(revertOrder(CHAIN).map((entry) => entry.hash)).toEqual(['c3', 'c2', 'c1']);
  });

  it('keeps the graph order, reversed, for commits that know no parent link', () => {
    expect(cherryPickOrder(COMMITS).map((entry) => entry.hash)).toEqual(['c7', 'c8', 'c9']);
    expect(revertOrder(COMMITS).map((entry) => entry.hash)).toEqual(['c9', 'c8', 'c7']);
  });

  it('repairs an order that contradicts the parent links', () => {
    // A caller that hands the series over oldest first still gets a revert that
    // undoes the child first.
    expect(revertOrder([...CHAIN].reverse()).map((entry) => entry.hash)).toEqual([
      'c3',
      'c2',
      'c1',
    ]);
    expect(cherryPickOrder(CHAIN).map((entry) => entry.hash)).toEqual(['c1', 'c2', 'c3']);
  });

  it('does not drop a commit whose link the page cannot resolve', () => {
    const mixed = [commit('c3', 'third', ['c2']), commit('x1', 'unrelated')];
    expect(cherryPickOrder(mixed)).toHaveLength(2);
    expect(revertOrder(mixed).map((entry) => entry.hash)).toEqual(['c3', 'x1']);
  });
});
