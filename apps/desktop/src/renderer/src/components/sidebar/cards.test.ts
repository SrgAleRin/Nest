import type { GitFile, GitStatus } from '@nest/shared';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SIDEBAR_SHOWN_PROPERTIES } from '../../sidebarView';
import {
  checkoutDisplayBranch,
  formatAgentStatus,
  formatAgentStatusParts,
  formatGitBadge,
  hasCardBadges,
  hasWorktreeMeta,
  hasWorktreeSecondaryMeta,
  nextWorkflowStatus,
  reorderIds,
  shouldShowBranchMeta,
  WORKFLOW_STATUS_CYCLE,
} from './WorkspaceCard';

/** The helpers have one home in the card module; the test re-exports them for callers. */
export {
  checkoutDisplayBranch,
  formatAgentStatus,
  formatAgentStatusParts,
  formatGitBadge,
  hasCardBadges,
  hasWorktreeMeta,
  hasWorktreeSecondaryMeta,
  nextWorkflowStatus,
  reorderIds,
  shouldShowBranchMeta,
  WORKFLOW_STATUS_CYCLE,
};

function gitFile(overrides: Partial<GitFile> = {}): GitFile {
  return {
    path: 'src/a.ts',
    oldPath: null,
    copied: false,
    indexStatus: '',
    worktreeStatus: 'M',
    conflict: false,
    staged: false,
    unstaged: true,
    untracked: false,
    additions: null,
    deletions: null,
    stagedAdditions: null,
    stagedDeletions: null,
    unstagedAdditions: null,
    unstagedDeletions: null,
    ...overrides,
  };
}

function gitStatus(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: 'main',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    unborn: false,
    files: [],
    ...overrides,
  };
}

describe('formatGitBadge', () => {
  it('has no badge without a status', () => {
    expect(formatGitBadge(null)).toBeNull();
    expect(formatGitBadge(undefined)).toBeNull();
  });

  it('counts unique changed paths and keeps the upstream distance', () => {
    const status = gitStatus({
      ahead: 2,
      behind: 1,
      files: [
        gitFile({ path: 'src/a.ts', staged: true, unstaged: true }),
        gitFile({ path: 'src/a.ts', staged: true }),
        gitFile({ path: 'src/b.ts', worktreeStatus: 'A' }),
      ],
    });

    expect(formatGitBadge(status)).toEqual({ files: 2, ahead: 2, behind: 1 });
  });

  it('reports zeroes for a clean worktree', () => {
    expect(formatGitBadge(gitStatus())).toEqual({ files: 0, ahead: 0, behind: 0 });
  });

  it('badges the whole change set of a truncated status', () => {
    // The loaded rows are a prefix of the change set: the card names them all.
    const status = gitStatus({
      files: [gitFile({ path: 'src/a.ts' }), gitFile({ path: 'src/b.ts' })],
      totalFiles: 61_000,
      truncated: true,
    });

    expect(formatGitBadge(status)).toEqual({ files: 61_000, ahead: 0, behind: 0 });
  });
});

describe('reorderIds', () => {
  it('moves an id down onto the target position', () => {
    expect(reorderIds(['a', 'b', 'c', 'd'], 'a', 'c')).toEqual(['b', 'c', 'a', 'd']);
  });

  it('moves an id up onto the target position', () => {
    expect(reorderIds(['a', 'b', 'c', 'd'], 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
  });

  it('leaves the list alone when the drag does not change the order', () => {
    const ids = ['a', 'b', 'c'];
    expect(reorderIds(ids, 'b', 'b')).toBe(ids);
    expect(reorderIds(ids, 'b', 'missing')).toBe(ids);
    expect(reorderIds(ids, 'missing', 'b')).toBe(ids);
  });

  it('never mutates the given list', () => {
    const ids = ['a', 'b', 'c'];
    reorderIds(ids, 'c', 'a');
    expect(ids).toEqual(['a', 'b', 'c']);
  });
});

describe('shouldShowBranchMeta', () => {
  it('hides an empty branch', () => {
    expect(shouldShowBranchMeta('Fix login', '')).toBe(false);
    expect(shouldShowBranchMeta('Fix login', '   ')).toBe(false);
  });

  it('hides a branch identical to the title, ignoring case and space', () => {
    expect(shouldShowBranchMeta('Fix login', 'Fix login')).toBe(false);
    expect(shouldShowBranchMeta('  Fix login ', 'fix LOGIN')).toBe(false);
  });

  it('hides a nest/ branch that equals the slugified title', () => {
    expect(shouldShowBranchMeta('Fix login', 'nest/fix-login')).toBe(false);
    expect(shouldShowBranchMeta('Fix Login Now', 'nest/fix-login-now')).toBe(false);
  });

  it('hides a nest/ branch equal to the plain title', () => {
    expect(shouldShowBranchMeta('fix-login', 'nest/fix-login')).toBe(false);
  });

  it('shows a branch that carries new information', () => {
    expect(shouldShowBranchMeta('Fix login', 'feature/oauth')).toBe(true);
    expect(shouldShowBranchMeta('Fix login', 'nest/feature-oauth')).toBe(true);
  });
});

describe('formatAgentStatus', () => {
  it('is null without a label', () => {
    expect(formatAgentStatus(null, 'running')).toBeNull();
    expect(formatAgentStatus('', 'running')).toBeNull();
  });

  it('returns the bare label when the state is unknown', () => {
    expect(formatAgentStatus('claude', null)).toBe('claude');
  });

  it('joins the label and state with a middle dot', () => {
    expect(formatAgentStatus('claude', 'running')).toBe('claude · running');
    expect(formatAgentStatus('2 sessions', 'waiting')).toBe('2 sessions · waiting');
    expect(formatAgentStatus('codex', 'idle')).toBe('codex · idle');
  });
});

describe('formatAgentStatus running count', () => {
  it('counts the busy sessions when only some of them run', () => {
    expect(formatAgentStatus('3 sessions', 'running', 1, 3)).toBe('3 sessions · 1 running');
  });

  it('keeps the plain state when every session runs', () => {
    expect(formatAgentStatus('2 sessions', 'running', 2, 2)).toBe('2 sessions · running');
  });

  it('keeps the plain state for a single session', () => {
    expect(formatAgentStatus('claude', 'running', 1, 1)).toBe('claude · running');
  });

  it('ignores the count when the agent is not running', () => {
    expect(formatAgentStatus('3 sessions', 'waiting', 1, 3)).toBe('3 sessions · waiting');
    expect(formatAgentStatus('3 sessions', 'idle', 1, 3)).toBe('3 sessions · idle');
  });
});

describe('formatAgentStatusParts', () => {
  it('is null without a label', () => {
    expect(formatAgentStatusParts(null, 'running')).toBeNull();
    expect(formatAgentStatusParts('', 'running')).toBeNull();
  });

  it('splits the label from the state', () => {
    expect(formatAgentStatusParts('claude', 'running')).toEqual({
      label: 'claude',
      stateText: 'running',
    });
  });

  it('has no state text when the state is unknown', () => {
    expect(formatAgentStatusParts('claude', null)).toEqual({ label: 'claude', stateText: null });
  });

  it('names the busy sessions when only some of them run', () => {
    expect(formatAgentStatusParts('3 sessions', 'running', 1, 3)).toEqual({
      label: '3 sessions',
      stateText: '1 running',
    });
  });

  it('keeps the plain state when every session runs', () => {
    expect(formatAgentStatusParts('2 sessions', 'running', 2, 2)).toEqual({
      label: '2 sessions',
      stateText: 'running',
    });
  });

  it('falls back to the plain state without a usable count', () => {
    expect(formatAgentStatusParts('3 sessions', 'running', 0, 3)).toEqual({
      label: '3 sessions',
      stateText: 'running',
    });
    expect(formatAgentStatusParts('3 sessions', 'running', 1, 1)).toEqual({
      label: '3 sessions',
      stateText: 'running',
    });
  });
});

describe('checkoutDisplayBranch', () => {
  it('prefers the fetched branch', () => {
    expect(checkoutDisplayBranch({ branch: 'fallback' }, gitStatus({ branch: 'main' }))).toBe(
      'main',
    );
  });

  it('falls back to the task branch without a status', () => {
    expect(checkoutDisplayBranch({ branch: 'release' }, null)).toBe('release');
    expect(checkoutDisplayBranch({ branch: 'release' }, undefined)).toBe('release');
  });

  it('falls back when the fetched branch is empty', () => {
    expect(checkoutDisplayBranch({ branch: 'release' }, gitStatus({ branch: '  ' }))).toBe(
      'release',
    );
  });
});

describe('hasCardBadges', () => {
  const empty = { unread: false, setup: false, retry: false };

  it('is false without any badge', () => {
    expect(hasCardBadges(empty)).toBe(false);
    expect(hasCardBadges({ ...empty, workflow: false, time: false })).toBe(false);
  });

  it('is true for each attention badge', () => {
    expect(hasCardBadges({ ...empty, unread: true })).toBe(true);
    expect(hasCardBadges({ ...empty, setup: true })).toBe(true);
    expect(hasCardBadges({ ...empty, retry: true })).toBe(true);
  });

  it('counts the opt-in workflow chip and the relative time', () => {
    expect(hasCardBadges({ ...empty, workflow: true })).toBe(true);
    expect(hasCardBadges({ ...empty, time: true })).toBe(true);
  });
});

describe('hasWorktreeMeta', () => {
  const empty = { branch: false, git: false, merged: false, agent: false, notes: false };

  it('is false when every meta item is absent', () => {
    expect(hasWorktreeMeta(empty)).toBe(false);
  });

  it('is true when any single item is present', () => {
    expect(hasWorktreeMeta({ ...empty, branch: true })).toBe(true);
    expect(hasWorktreeMeta({ ...empty, git: true })).toBe(true);
    expect(hasWorktreeMeta({ ...empty, merged: true })).toBe(true);
    expect(hasWorktreeMeta({ ...empty, agent: true })).toBe(true);
    expect(hasWorktreeMeta({ ...empty, notes: true })).toBe(true);
  });
});

describe('hasWorktreeSecondaryMeta', () => {
  const empty = { branch: false, git: false, merged: false, agent: false, notes: false };

  it('is false when every item under the branch line is absent', () => {
    expect(hasWorktreeSecondaryMeta(empty)).toBe(false);
  });

  it('ignores the branch, which owns its own row', () => {
    const withBranch = { ...empty, branch: true };
    expect(hasWorktreeMeta(withBranch)).toBe(true);
    // The secondary helper takes no `branch` input at all: a branch alone draws
    // the full-width branch row and nothing under it.
    expect(
      hasWorktreeSecondaryMeta({ git: false, merged: false, agent: false, notes: false }),
    ).toBe(false);
  });

  it('is true when any single item is present', () => {
    expect(hasWorktreeSecondaryMeta({ ...empty, git: true })).toBe(true);
    expect(hasWorktreeSecondaryMeta({ ...empty, merged: true })).toBe(true);
    expect(hasWorktreeSecondaryMeta({ ...empty, agent: true })).toBe(true);
    expect(hasWorktreeSecondaryMeta({ ...empty, notes: true })).toBe(true);
  });
});

describe('nextWorkflowStatus', () => {
  it('cycles through every stage and back to todo', () => {
    expect(nextWorkflowStatus('todo')).toBe('in_progress');
    expect(nextWorkflowStatus('in_progress')).toBe('in_review');
    expect(nextWorkflowStatus('in_review')).toBe('done');
    expect(nextWorkflowStatus('done')).toBe('todo');
  });

  it('matches the cycle the workflow picker shows', () => {
    expect(WORKFLOW_STATUS_CYCLE).toEqual(['todo', 'in_progress', 'in_review', 'done']);
  });
});

describe('default card properties', () => {
  it('keeps the noisy facts off and the useful ones on', () => {
    expect(DEFAULT_SIDEBAR_SHOWN_PROPERTIES.branch).toBe(false);
    expect(DEFAULT_SIDEBAR_SHOWN_PROPERTIES.relativeTime).toBe(false);
    expect(DEFAULT_SIDEBAR_SHOWN_PROPERTIES.workflowStatus).toBe(false);
    expect(DEFAULT_SIDEBAR_SHOWN_PROPERTIES.gitChanges).toBe(true);
    expect(DEFAULT_SIDEBAR_SHOWN_PROPERTIES.agentActivity).toBe(true);
    expect(DEFAULT_SIDEBAR_SHOWN_PROPERTIES.notes).toBe(true);
  });

  it('draws no branch row on a card that only has a branch to show', () => {
    // The default view hides the branch line, so a card whose only fact is the
    // branch stays a single row; the branch lives in the title tooltip instead.
    const showBranchMeta =
      DEFAULT_SIDEBAR_SHOWN_PROPERTIES.branch && shouldShowBranchMeta('Fix login', 'feature/oauth');

    expect(showBranchMeta).toBe(false);
    expect(
      hasWorktreeMeta({
        branch: showBranchMeta,
        git: false,
        merged: false,
        agent: false,
        notes: false,
      }),
    ).toBe(false);
  });
});
