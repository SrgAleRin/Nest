import { describe, expect, it } from 'vitest';
import type { HarnessProfile, TaskPreview } from '@nest/shared';
import {
  baseRefLabel,
  blockedReason,
  defaultHarnessId,
  parentDirOf,
  parentDirSourceLabel,
  startFailureMessage,
  taskToSelect,
} from './newTask';

function profile(id: string, available: boolean): HarnessProfile {
  return {
    id: id as HarnessProfile['id'],
    label: id,
    description: '',
    command: id,
    args: [],
    resumeArgs: [],
    available,
    source: 'builtin',
  };
}

const harnesses = [profile('claude', false), profile('codex', true), profile('shell', true)];

describe('default harness profile', () => {
  it('shows the first available profile when the preference is "ask"', () => {
    expect(defaultHarnessId(harnesses, 'ask')).toBe('codex');
  });

  it('keeps a specific default when that profile is available', () => {
    expect(defaultHarnessId(harnesses, 'shell')).toBe('shell');
  });

  it('falls back when the preferred profile is hidden or not installed', () => {
    // `claude` is in the list but not installed on this machine.
    expect(defaultHarnessId(harnesses, 'claude')).toBe('codex');
    // Hidden profiles are not passed in at all.
    expect(defaultHarnessId([profile('codex', true)], 'opencode')).toBe('codex');
  });

  it('returns null when no profile is left', () => {
    expect(defaultHarnessId([], 'ask')).toBeNull();
  });
});

describe('dialog summary', () => {
  const preview: TaskPreview = {
    branch: 'nest/fix-x',
    slug: 'fix-x',
    workspacePath: 'C:/worktrees/repo/fix-x',
    baseRef: 'origin/main',
    baseSource: 'project',
    baseAvailable: true,
    folderName: 'fix-x',
    parentDir: 'C:/worktrees/repo',
    parentDirSource: 'sibling',
    workspacePathAvailable: true,
    workspacePathError: null,
    branchAvailable: true,
    branchError: null,
  };

  it('labels the effective base and where it came from', () => {
    expect(baseRefLabel(preview)).toBe('origin/main · project default');
    expect(baseRefLabel({ ...preview, baseSource: 'explicit' })).toBe(
      'origin/main · from this dialog',
    );
    expect(baseRefLabel({ ...preview, baseRef: null, baseSource: 'current' })).toBe('—');
  });

  it('blocks submitting until there is a title and a usable base', () => {
    expect(blockedReason(preview, null, '  ')).toBe('Give the task a title first');
    expect(blockedReason(preview, null, 'Fix x')).toBeNull();
    expect(blockedReason({ ...preview, baseAvailable: false }, null, 'Fix x')).toContain(
      'does not exist',
    );
    expect(blockedReason({ ...preview, baseRef: null }, null, 'Fix x')).toContain('No base branch');
    expect(blockedReason(null, 'project not found', 'Fix x')).toBe('project not found');
    // Before the first preview answer arrives there is nothing to complain about.
    expect(blockedReason(null, null, 'Fix x')).toBeNull();
  });

  it('blocks a worktree path that is not available, with or without a reason', () => {
    expect(
      blockedReason(
        {
          ...preview,
          workspacePathAvailable: false,
          workspacePathError: 'Directory already exists',
        },
        null,
        'Fix x',
      ),
    ).toBe('Directory already exists');
    expect(
      blockedReason(
        { ...preview, workspacePathAvailable: false, workspacePathError: null },
        null,
        'Fix x',
      ),
    ).toBe('Worktree path is not available');
  });

  it('blocks a branch that is not available, with or without a reason', () => {
    expect(
      blockedReason(
        { ...preview, branchAvailable: false, branchError: 'Branch nest/fix-x already exists' },
        null,
        'Fix x',
      ),
    ).toBe('Branch nest/fix-x already exists');
    expect(
      blockedReason({ ...preview, branchAvailable: false, branchError: null }, null, 'Fix x'),
    ).toBe('Branch name is not available');
  });

  it('offers reuse instead of blocking when a new branch name already exists', () => {
    const taken = { ...preview, branchAvailable: false, branchExists: true };

    expect(blockedReason({ ...taken, branchInUse: false }, null, 'Fix x')).toBeNull();
    expect(
      blockedReason(
        { ...taken, branchInUse: true, branchError: 'Branch nest/fix-x already exists' },
        null,
        'Fix x',
      ),
    ).toBeNull();
  });
});

describe('reusing an existing branch', () => {
  const reusable: TaskPreview = {
    branch: 'existing/parser-work',
    slug: 'parser-work',
    workspacePath: 'C:/worktrees/repo/parser-work',
    // An existing branch carries its own history, so no base ref is needed.
    baseRef: null,
    baseSource: 'current',
    baseAvailable: false,
    folderName: 'parser-work',
    parentDir: 'C:/worktrees/repo',
    parentDirSource: 'sibling',
    workspacePathAvailable: true,
    workspacePathError: null,
    branchAvailable: true,
    branchError: null,
    branchExists: true,
    branchInUse: false,
    branchWorktreePath: null,
    branchReusable: true,
  };

  it('does not block a free existing branch on a missing base ref', () => {
    expect(blockedReason(reusable, null, 'Fix x', true)).toBeNull();
    // The title and the preview failure still decide first.
    expect(blockedReason(reusable, null, ' ', true)).toBe('Give the task a title first');
    expect(blockedReason(reusable, 'project not found', 'Fix x', true)).toBe('project not found');
  });

  it('blocks a branch that git does not know', () => {
    expect(
      blockedReason(
        {
          ...reusable,
          branchAvailable: false,
          branchError: 'Branch "existing/parser-work" does not exist',
          branchExists: false,
          branchReusable: false,
        },
        null,
        'Fix x',
        true,
      ),
    ).toBe('Branch "existing/parser-work" does not exist');
    expect(
      blockedReason(
        { ...reusable, branchExists: false, branchAvailable: false, branchReusable: false },
        null,
        'Fix x',
        true,
      ),
    ).toBe('Branch does not exist');
  });

  it('blocks a branch another worktree already holds, with or without a reason', () => {
    expect(
      blockedReason(
        {
          ...reusable,
          branchAvailable: false,
          branchError:
            'Branch "existing/parser-work" is already checked out in another worktree or task',
          branchInUse: true,
          branchWorktreePath: 'C:/worktrees/repo/parser-work',
          branchReusable: false,
        },
        null,
        'Fix x',
        true,
      ),
    ).toBe('Branch "existing/parser-work" is already checked out in another worktree or task');
    expect(
      blockedReason(
        { ...reusable, branchInUse: true, branchAvailable: false, branchReusable: false },
        null,
        'Fix x',
        true,
      ),
    ).toBe('Branch is already checked out in another worktree or task');
  });
});

describe('worktree parent directory', () => {
  it('labels where the parent directory came from', () => {
    expect(parentDirSourceLabel('explicit')).toBe('custom folder');
    expect(parentDirSourceLabel('settings')).toBe('from settings');
    expect(parentDirSourceLabel('env')).toBe('from environment');
    expect(parentDirSourceLabel('sibling')).toBe('next to repository');
  });

  it('strips the last segment with either separator', () => {
    expect(parentDirOf('C:\\worktrees\\repo\\fix-x')).toBe('C:\\worktrees\\repo');
    expect(parentDirOf('C:/worktrees/repo/fix-x')).toBe('C:/worktrees/repo');
  });

  it('ignores trailing separators', () => {
    expect(parentDirOf('C:\\worktrees\\repo\\fix-x\\')).toBe('C:\\worktrees\\repo');
    expect(parentDirOf('C:/worktrees/repo/fix-x/')).toBe('C:/worktrees/repo');
    expect(parentDirOf('C:/worktrees/repo/fix-x//')).toBe('C:/worktrees/repo');
  });

  it('keeps a drive root absolute', () => {
    expect(parentDirOf('C:\\repo')).toBe('C:\\');
    expect(parentDirOf('C:\\')).toBe('C:\\');
  });

  it('handles a path without a parent segment', () => {
    expect(parentDirOf('/repo')).toBe('/');
    expect(parentDirOf('')).toBe('');
  });
});

describe('focus after creation', () => {
  it('selects the new task only when the selection did not change', () => {
    expect(taskToSelect('checkout', 'checkout', 'new')).toBe('new');
  });

  it('leaves the user where they moved to', () => {
    expect(taskToSelect('other', 'checkout', 'new')).toBe('other');
    expect(taskToSelect(null, 'checkout', 'new')).toBe('new');
  });
});

describe('failed start step', () => {
  it('keeps the task id out of the message and names the profile', () => {
    expect(startFailureMessage('fake', 'spawn failed')).toBe('fake did not start: spawn failed');
  });
});
