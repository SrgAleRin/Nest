import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createCore, NestError, type Core } from '../index.js';
import '../../test/gitEnv.js';

/**
 * Every git command the services spawn is recorded here, so a call that must be
 * refused before anything runs can prove it never reached a child process. The
 * wrappers keep the real implementation.
 */
const spawned = vi.hoisted(() => ({ calls: [] as string[][] }));

vi.mock('../git/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/exec.js')>();
  return {
    ...actual,
    git: (...args: Parameters<typeof actual.git>) => {
      spawned.calls.push(args[1]);
      return actual.git(...args);
    },
    gitRead: (...args: Parameters<typeof actual.gitRead>) => {
      spawned.calls.push(args[1]);
      return actual.gitRead(...args);
    },
    gitOrNull: (...args: Parameters<typeof actual.gitOrNull>) => {
      spawned.calls.push(args[1]);
      return actual.gitOrNull(...args);
    },
    gitReadOrNull: (...args: Parameters<typeof actual.gitReadOrNull>) => {
      spawned.calls.push(args[1]);
      return actual.gitReadOrNull(...args);
    },
  };
});

// realpath expands Windows 8.3 names (RUNNER~1) so git output and the task
// workspace path are the same string.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-git-service-')));
const repoPath = path.join(tempRoot, 'repo');
let core: Core | null = null;
let projectId = '';
let checkoutTaskId = '';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  }).trim();
}

function commit(cwd: string, message: string): void {
  git(['add', '-A'], cwd);
  git(['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', message], cwd);
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# merged\n', 'utf8');
  commit(repoPath, 'init');
  // A second local branch, so one task can lose the base ref it was cut from.
  git(['branch', 'doomed'], repoPath);

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  projectId = project.id;
  checkoutTaskId = core.tasks.ensureCheckout(project.id).id;
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('mergedIntoBase', () => {
  it('is false for the checkout task, which is never a merge candidate', async () => {
    const status = await core!.git.status(checkoutTaskId);
    expect(status.mergedIntoBase).toBe(false);
  });

  it('is false for a brand-new worktree whose HEAD equals its base', async () => {
    const task = await core!.tasks.create({
      projectId,
      title: 'Fresh worktree',
      baseRef: 'main',
    });
    // Nothing was committed yet, so HEAD and main are the same commit: that is
    // a fresh worktree, not a merged one.
    expect(git(['rev-parse', 'HEAD'], task.workspacePath)).toBe(
      git(['rev-parse', 'main'], repoPath),
    );
    const status = await core!.git.status(task.id);
    expect(status.mergedIntoBase).toBe(false);
    expect((await core!.git.statusWithCounts(task.id)).mergedIntoBase).toBe(false);
  });

  it('is false for a worktree commit that is not in the base', async () => {
    const task = await core!.tasks.create({
      projectId,
      title: 'Unmerged worktree',
      baseRef: 'main',
    });
    writeFileSync(path.join(task.workspacePath, 'feature.txt'), 'work\n', 'utf8');
    commit(task.workspacePath, 'work');

    expect((await core!.git.status(task.id)).mergedIntoBase).toBe(false);
  });

  it('is true once a merge commit on the base contains the worktree commit', async () => {
    const task = await core!.tasks.create({
      projectId,
      title: 'Merged worktree',
      baseRef: 'main',
    });
    writeFileSync(path.join(task.workspacePath, 'merged.txt'), 'landed\n', 'utf8');
    commit(task.workspacePath, 'landed');
    expect((await core!.git.status(task.id)).mergedIntoBase).toBe(false);

    // A real merge commit moves main past the worktree HEAD, so HEAD becomes an
    // ancestor of the base without sharing its tip.
    git(['merge', '--no-ff', '-m', 'merge', task.branch], repoPath);

    expect((await core!.git.status(task.id)).mergedIntoBase).toBe(true);
    expect((await core!.git.statusWithCounts(task.id)).mergedIntoBase).toBe(true);
  });

  it('is false for an untouched worktree whose base later moved ahead', async () => {
    const untouched = await core!.tasks.create({
      projectId,
      title: 'Untouched behind base',
      baseRef: 'main',
    });
    const other = await core!.tasks.create({
      projectId,
      title: 'Other merged worktree',
      baseRef: 'main',
    });
    writeFileSync(path.join(other.workspacePath, 'other-landed.txt'), 'landed\n', 'utf8');
    commit(other.workspacePath, 'other landed');
    git(['merge', '--no-ff', '-m', 'merge other', other.branch], repoPath);

    // `other` landed in main, while `untouched` still points at the older main
    // commit on main's first-parent line — only `other` is merged.
    expect((await core!.git.status(other.id)).mergedIntoBase).toBe(true);
    expect((await core!.git.status(untouched.id)).mergedIntoBase).toBe(false);
  });

  it('keeps the status working when the base ref is gone', async () => {
    const task = await core!.tasks.create({
      projectId,
      title: 'Orphaned base',
      baseRef: 'doomed',
    });
    writeFileSync(path.join(task.workspacePath, 'orphan.txt'), 'orphan\n', 'utf8');
    commit(task.workspacePath, 'orphan');
    git(['branch', '-D', 'doomed'], repoPath);

    const status = await core!.git.status(task.id);
    expect(status.branch).toBe(task.branch);
    expect(status.mergedIntoBase).toBe(false);
    expect((await core!.git.statusWithCounts(task.id)).mergedIntoBase).toBe(false);
  });
});

describe('a removal in flight', () => {
  /**
   * A git child spawned with its working directory inside the worktree being
   * removed keeps the folder handle open on Windows, so the removal fails with
   * `EBUSY`. Every method that would enter the workspace has to refuse instead.
   */
  it('refuses to run git inside the workspace being removed', async () => {
    const task = await core!.tasks.create({
      projectId,
      title: 'Removing worktree',
      baseRef: 'main',
    });
    const removing = vi.spyOn(core!.tasks, 'isRemoving').mockReturnValue(true);
    spawned.calls.length = 0;
    try {
      const statusFailure = await core!.git.status(task.id).then(
        () => null,
        (error: unknown) => error,
      );
      expect(statusFailure).toBeInstanceOf(NestError);
      expect((statusFailure as NestError).code).toBe('task_removing');
      expect((statusFailure as NestError).message).toBe('This workspace is being removed');

      const branchesFailure = await core!.git.branches(task.id).then(
        () => null,
        (error: unknown) => error,
      );
      expect((branchesFailure as NestError).code).toBe('task_removing');
      // Nothing was spawned at all: the guard runs before the first child.
      expect(spawned.calls).toEqual([]);
    } finally {
      removing.mockRestore();
    }
  });

  it('runs git again once the removal flag is gone', async () => {
    const task = await core!.tasks.create({
      projectId,
      title: 'Kept worktree',
      baseRef: 'main',
    });
    const removing = vi.spyOn(core!.tasks, 'isRemoving').mockReturnValue(true);
    await expect(core!.git.status(task.id)).rejects.toMatchObject({ code: 'task_removing' });
    removing.mockRestore();

    const status = await core!.git.status(task.id);
    expect(status.branch).toBe(task.branch);
  });
});
