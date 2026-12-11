import { describe, expect, it } from 'vitest';
import type { DiffFile, DiffMode, GitFile } from '@nest/shared';
import {
  allUndoConfirmation,
  allUndoSide,
  fileUndoConfirmation,
  fileUndoPermission,
  fileUndoSide,
  undoAllCounts,
  type UndoAllCounts,
} from './diffUndo';

function diffFile(patch: Partial<DiffFile> = {}): Pick<DiffFile, 'staged'> {
  return { staged: false, ...patch };
}

function gitFile(patch: Partial<GitFile> = {}): GitFile {
  return {
    path: 'src/a.ts',
    oldPath: null,
    copied: false,
    indexStatus: ' ',
    worktreeStatus: ' ',
    conflict: false,
    staged: false,
    unstaged: false,
    untracked: false,
    additions: 1,
    deletions: 0,
    stagedAdditions: 0,
    stagedDeletions: 0,
    unstagedAdditions: 1,
    unstagedDeletions: 0,
    ...patch,
  };
}

function counts(patch: Partial<UndoAllCounts> = {}): UndoAllCounts {
  return { files: 0, untracked: 0, conflicts: 0, ...patch };
}

describe('undo side of a file row', () => {
  it('takes the side of the comparison on screen', () => {
    expect(fileUndoSide('unstaged', diffFile())).toBe('unstaged');
    expect(fileUndoSide('unstaged', diffFile({ staged: true }))).toBe('unstaged');
    expect(fileUndoSide('staged', diffFile({ staged: true }))).toBe('staged');
    expect(fileUndoSide('staged', diffFile())).toBe('staged');
    // The base comparison mixes index and worktree, so both sides go away.
    expect(fileUndoSide('base', diffFile({ staged: true }))).toBe('both');
    expect(fileUndoSide('base', diffFile())).toBe('both');
  });

  it('follows the row side in the mixed view', () => {
    expect(fileUndoSide('both', diffFile({ staged: true }))).toBe('staged');
    expect(fileUndoSide('both', diffFile({ staged: false }))).toBe('unstaged');
  });
});

describe('undo side of the whole comparison', () => {
  it('maps every mode to the side it can drop', () => {
    const modes: DiffMode[] = ['both', 'unstaged', 'staged', 'base'];
    expect(modes.map((mode) => allUndoSide(mode))).toEqual(['both', 'unstaged', 'staged', 'both']);
  });
});

describe('permission of a file undo', () => {
  it('deletes an untracked file even without HEAD', () => {
    expect(fileUndoPermission({ untracked: true, hasHead: false })).toEqual({
      allowed: true,
      reason: null,
    });
    expect(fileUndoPermission({ untracked: true, hasHead: true })).toEqual({
      allowed: true,
      reason: null,
    });
  });

  it('refuses a tracked file on a branch without commits', () => {
    expect(fileUndoPermission({ untracked: false, hasHead: false })).toEqual({
      allowed: false,
      reason: 'Unstage the file first; there is no HEAD commit to restore from',
    });
  });

  it('allows a tracked file that HEAD can restore', () => {
    expect(fileUndoPermission({ untracked: false, hasHead: true })).toEqual({
      allowed: true,
      reason: null,
    });
  });

  it('refuses a conflicted path before every other rule', () => {
    const reason = 'Resolve the conflict before undoing this file';
    expect(fileUndoPermission({ conflict: true, untracked: true, hasHead: true })).toEqual({
      allowed: false,
      reason,
    });
    // The conflict wins over the untracked and the unborn-branch rules too.
    expect(fileUndoPermission({ conflict: true, untracked: false, hasHead: false })).toEqual({
      allowed: false,
      reason,
    });
    expect(fileUndoPermission({ conflict: true, untracked: false, hasHead: true })).toEqual({
      allowed: false,
      reason,
    });
  });

  it('takes a missing conflict flag as not conflicted', () => {
    expect(fileUndoPermission({ untracked: false, hasHead: true }).allowed).toBe(true);
  });
});

describe('counts of a whole-comparison undo', () => {
  const mixed: readonly GitFile[] = [
    // Partially staged: both sides of one path.
    gitFile({
      path: 'src/both.ts',
      indexStatus: 'M',
      worktreeStatus: 'M',
      staged: true,
      unstaged: true,
    }),
    gitFile({ path: 'src/staged.ts', indexStatus: 'A', staged: true }),
    gitFile({ path: 'src/worktree.ts', worktreeStatus: 'M', unstaged: true }),
    gitFile({ path: 'src/new.ts', indexStatus: '?', worktreeStatus: '?', untracked: true }),
    // An untracked directory entry is one path to delete.
    gitFile({
      path: 'src/newdir/',
      indexStatus: '?',
      worktreeStatus: '?',
      untracked: true,
      untrackedDir: true,
    }),
    gitFile({
      path: 'src/merge.ts',
      indexStatus: 'U',
      worktreeStatus: 'U',
      conflict: true,
      staged: true,
      unstaged: true,
    }),
  ];

  it('counts the unstaged side and never touches conflicts', () => {
    expect(undoAllCounts(mixed, 'unstaged')).toEqual({
      files: 2,
      untracked: 2,
      conflicts: 1,
    });
  });

  it('counts the staged side without untracked paths', () => {
    expect(undoAllCounts(mixed, 'staged')).toEqual({
      files: 2,
      untracked: 0,
      conflicts: 1,
    });
  });

  it('counts every tracked side for both', () => {
    expect(undoAllCounts(mixed, 'both')).toEqual({
      files: 3,
      untracked: 2,
      conflicts: 1,
    });
  });

  it('returns zeroes for an empty change set', () => {
    expect(undoAllCounts([], 'both')).toEqual({ files: 0, untracked: 0, conflicts: 0 });
  });
});

describe('confirmation of a file undo', () => {
  const tracked = { untracked: false, dirtyDraft: false, baseMode: false };

  it('deletes an untracked file', () => {
    expect(
      fileUndoConfirmation({
        path: 'src/new.ts',
        side: 'unstaged',
        ...tracked,
        untracked: true,
      }),
    ).toEqual({
      title: 'Delete src/new.ts?',
      body: ['src/new.ts is untracked: undoing deletes it from disk.', 'This cannot be undone.'],
      acceptLabel: 'Delete file',
      destructive: true,
    });
  });

  it('mentions the open editor even for an untracked file', () => {
    const confirmation = fileUndoConfirmation({
      path: 'src/new.ts',
      side: 'unstaged',
      untracked: true,
      dirtyDraft: true,
      baseMode: false,
    });
    expect(confirmation.body).toEqual([
      'src/new.ts is untracked: undoing deletes it from disk.',
      'This cannot be undone.',
      'Unsaved edits of the in-place editor for this file are dropped too.',
    ]);
  });

  it('keeps the staged part of an unstaged undo', () => {
    expect(fileUndoConfirmation({ path: 'src/a.ts', side: 'unstaged', ...tracked })).toEqual({
      title: 'Undo unstaged changes in src/a.ts?',
      body: [
        'Only the working tree is restored from the index. Staged changes of this file are kept.',
      ],
      acceptLabel: 'Undo changes',
      destructive: true,
    });
  });

  it('returns a staged file to HEAD', () => {
    expect(fileUndoConfirmation({ path: 'src/a.ts', side: 'staged', ...tracked })).toEqual({
      title: 'Undo changes in src/a.ts?',
      body: ['src/a.ts returns to HEAD: its staged and unstaged changes are both discarded.'],
      acceptLabel: 'Undo changes',
      destructive: true,
    });
  });

  it('drops both sides of one file', () => {
    expect(fileUndoConfirmation({ path: 'src/a.ts', side: 'both', ...tracked })).toEqual({
      title: 'Undo all changes in src/a.ts?',
      body: ['src/a.ts returns to HEAD: staged and unstaged changes are discarded.'],
      acceptLabel: 'Undo changes',
      destructive: true,
    });
  });

  it('notes that a base comparison leaves commits alone', () => {
    const confirmation = fileUndoConfirmation({
      path: 'src/a.ts',
      side: 'both',
      untracked: false,
      dirtyDraft: false,
      baseMode: true,
    });
    expect(confirmation.body.at(-1)).toBe('Commits are not touched.');
  });

  it('names both paths of a rename it undoes', () => {
    const confirmation = fileUndoConfirmation({
      path: 'src/new.ts',
      oldPath: 'src/old.ts',
      side: 'staged',
      ...tracked,
    });
    expect(confirmation.body).toEqual([
      'src/new.ts returns to HEAD: its staged and unstaged changes are both discarded.',
      'The rename is undone: src/old.ts comes back and src/new.ts goes away.',
    ]);
  });

  it('stays silent about a rename that did not happen', () => {
    const confirmation = fileUndoConfirmation({
      path: 'src/a.ts',
      oldPath: 'src/a.ts',
      side: 'staged',
      ...tracked,
    });
    expect(confirmation.body).toHaveLength(1);
    const withoutOldPath = fileUndoConfirmation({
      path: 'src/a.ts',
      oldPath: null,
      side: 'staged',
      ...tracked,
    });
    expect(withoutOldPath.body).toHaveLength(1);
  });

  it('mentions the dropped draft after the other paragraphs', () => {
    const confirmation = fileUndoConfirmation({
      path: 'src/a.ts',
      side: 'both',
      untracked: false,
      dirtyDraft: true,
      baseMode: true,
    });
    expect(confirmation.body).toEqual([
      'src/a.ts returns to HEAD: staged and unstaged changes are discarded.',
      'Commits are not touched.',
      'Unsaved edits of the in-place editor for this file are dropped too.',
    ]);
  });
});

describe('confirmation of a whole-comparison undo', () => {
  it('restores tracked files to the index version', () => {
    expect(
      allUndoConfirmation({
        side: 'unstaged',
        counts: counts({ files: 1 }),
        dirtyDrafts: 0,
        baseMode: false,
      }),
    ).toEqual({
      title: 'Undo all unstaged changes?',
      body: ['1 file returns to the index version; staged changes are kept.'],
      acceptLabel: 'Undo all',
      destructive: true,
    });
    expect(
      allUndoConfirmation({
        side: 'unstaged',
        counts: counts({ files: 3 }),
        dirtyDrafts: 0,
        baseMode: false,
      }).body,
    ).toEqual(['3 files return to the index version; staged changes are kept.']);
  });

  it('returns staged files to HEAD', () => {
    const single = allUndoConfirmation({
      side: 'staged',
      counts: counts({ files: 1 }),
      dirtyDrafts: 0,
      baseMode: false,
    });
    expect(single.title).toBe('Undo all staged changes?');
    expect(single.body).toEqual([
      '1 file returns to HEAD: staged and unstaged changes of those files are discarded.',
    ]);
    expect(single.acceptLabel).toBe('Undo all');
    expect(
      allUndoConfirmation({
        side: 'staged',
        counts: counts({ files: 2 }),
        dirtyDrafts: 0,
        baseMode: false,
      }).body,
    ).toEqual([
      '2 files return to HEAD: staged and unstaged changes of those files are discarded.',
    ]);
  });

  it('returns both sides of each file to HEAD', () => {
    const single = allUndoConfirmation({
      side: 'both',
      counts: counts({ files: 1 }),
      dirtyDrafts: 0,
      baseMode: false,
    });
    expect(single.title).toBe('Undo all uncommitted changes?');
    expect(single.body).toEqual([
      '1 file returns to HEAD: staged and unstaged changes are discarded.',
    ]);
    expect(
      allUndoConfirmation({
        side: 'both',
        counts: counts({ files: 5 }),
        dirtyDrafts: 0,
        baseMode: false,
      }).body,
    ).toEqual(['5 files return to HEAD: staged and unstaged changes are discarded.']);
  });

  it('says that deleting untracked files cannot be undone', () => {
    expect(
      allUndoConfirmation({
        side: 'both',
        counts: counts({ untracked: 1 }),
        dirtyDrafts: 0,
        baseMode: false,
      }).body,
    ).toEqual(['1 untracked file is deleted from disk. This cannot be undone.']);
    expect(
      allUndoConfirmation({
        side: 'unstaged',
        counts: counts({ untracked: 3 }),
        dirtyDrafts: 0,
        baseMode: false,
      }).body,
    ).toEqual(['3 untracked files are deleted from disk. This cannot be undone.']);
  });

  it('adds the untracked deletion to a restore without the warning', () => {
    const confirmation = allUndoConfirmation({
      side: 'both',
      counts: counts({ files: 2, untracked: 1 }),
      dirtyDrafts: 0,
      baseMode: false,
    });
    expect(confirmation.body).toEqual([
      '2 files return to HEAD: staged and unstaged changes are discarded.',
      '1 untracked file is deleted from disk.',
    ]);
  });

  it('lists every exception of the undo in order', () => {
    const confirmation = allUndoConfirmation({
      side: 'both',
      counts: counts({ files: 2, untracked: 1, conflicts: 1 }),
      dirtyDrafts: 1,
      baseMode: true,
    });
    expect(confirmation.body).toEqual([
      '2 files return to HEAD: staged and unstaged changes are discarded.',
      '1 untracked file is deleted from disk.',
      'Commits are not touched.',
      '1 conflicted file is left untouched.',
      'Unsaved edits in 1 open editor are dropped.',
    ]);
    expect(
      allUndoConfirmation({
        side: 'staged',
        counts: counts({ files: 1, conflicts: 2 }),
        dirtyDrafts: 2,
        baseMode: false,
      }).body,
    ).toEqual([
      '1 file returns to HEAD: staged and unstaged changes of those files are discarded.',
      '2 conflicted files are left untouched.',
      'Unsaved edits in 2 open editors are dropped.',
    ]);
  });

  it('has nothing to report for an empty change set', () => {
    const confirmation = allUndoConfirmation({
      side: 'both',
      counts: counts(),
      dirtyDrafts: 0,
      baseMode: false,
    });
    expect(confirmation.body).toEqual([]);
    expect(confirmation.acceptLabel).toBe('Undo all');
  });
});
