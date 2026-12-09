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

/** An isolated repository with its own project row, so one case cannot leak state. */
interface Sandbox {
  repo: string;
  projectId: string;
  taskId: string;
}

let sandboxCount = 0;

async function sandbox(name: string): Promise<Sandbox> {
  sandboxCount += 1;
  const repo = path.join(tempRoot, `${name}-${sandboxCount}`);
  mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
  commit(repo, 'init');
  const { project } = await core!.projects.add(repo);
  return { repo, projectId: project.id, taskId: core!.tasks.ensureCheckout(project.id).id };
}

/** The rejection a call must produce, asserted to be a coded `NestError`. */
async function failure(promise: Promise<unknown>): Promise<NestError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(NestError);
  return error as NestError;
}

function headOf(repo: string): string {
  return git(['rev-parse', 'HEAD'], repo);
}

/** `git merge-base --is-ancestor` exits non-zero when the answer is no. */
function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  try {
    git(['merge-base', '--is-ancestor', ancestor, descendant], repo);
    return true;
  } catch {
    return false;
  }
}

describe('rebase', () => {
  it('replays the current branch onto another one and moves HEAD', async () => {
    const box = await sandbox('rebase-clean');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'feature.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature work');
    const before = headOf(box.repo);

    git(['checkout', 'main'], box.repo);
    writeFileSync(path.join(box.repo, 'main.txt'), 'main\n', 'utf8');
    commit(box.repo, 'main work');
    const mainTip = headOf(box.repo);
    git(['checkout', 'feature'], box.repo);

    const result = await core!.git.rebase(box.taskId, 'main');

    expect(result.completed).toBe(true);
    expect(result.conflicted).toBe(false);
    expect(result.operation).toBeNull();
    expect(result.status.branch).toBe('feature');
    expect(headOf(box.repo)).not.toBe(before);
    expect(isAncestor(box.repo, mainTip, 'HEAD')).toBe(true);
    // Only the feature commit is replayed on top of main.
    expect(git(['rev-list', '--count', 'main..HEAD'], box.repo)).toBe('1');
  });

  it('reports a conflict as a state that can be aborted', async () => {
    const box = await sandbox('rebase-conflict');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature edit');
    const before = headOf(box.repo);

    git(['checkout', 'main'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'main\n', 'utf8');
    commit(box.repo, 'main edit');
    git(['checkout', 'feature'], box.repo);

    const result = await core!.git.rebase(box.taskId, 'main');

    expect(result.completed).toBe(false);
    expect(result.conflicted).toBe(true);
    expect(result.operation).toBe('rebase');
    expect(result.status.files.some((file) => file.conflict)).toBe(true);
    expect((await core!.git.operationStatus(box.taskId)).operation).toBe('rebase');

    const aborted = await core!.git.operationAbort(box.taskId);
    expect(aborted.branch).toBe('feature');
    expect(headOf(box.repo)).toBe(before);
    expect((await core!.git.operationStatus(box.taskId)).operation).toBeNull();
  });

  it('refuses a dirty worktree, the same branch, a stale head and a detached HEAD', async () => {
    const box = await sandbox('rebase-refusals');
    git(['checkout', '-b', 'feature'], box.repo);

    writeFileSync(path.join(box.repo, 'base.txt'), 'dirty\n', 'utf8');
    expect((await failure(core!.git.rebase(box.taskId, 'main'))).code).toBe('dirty_worktree');
    git(['checkout', '--', 'base.txt'], box.repo);

    expect((await failure(core!.git.rebase(box.taskId, 'feature'))).code).toBe('same_branch');

    const stale = await failure(
      core!.git.rebase(box.taskId, 'main', { expectedHead: 'f'.repeat(40) }),
    );
    expect(stale.code).toBe('stale_head');

    const moved = await failure(core!.git.rebase(box.taskId, 'main', { expectedBranch: 'main' }));
    expect(moved.code).toBe('stale_head');

    git(['checkout', '--detach'], box.repo);
    expect((await failure(core!.git.rebase(box.taskId, 'main'))).code).toBe('detached_head');

    git(['checkout', 'feature'], box.repo);
    expect((await failure(core!.git.rebase(box.taskId, 'no-such-branch'))).code).toBe('ref_missing');
  });
});

describe('merge', () => {
  it('fast-forwards the current branch when it has no commits of its own', async () => {
    const box = await sandbox('merge-fast-forward');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'feature.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature work');
    const featureTip = headOf(box.repo);
    git(['checkout', 'main'], box.repo);

    const result = await core!.git.merge(box.taskId, 'feature');

    expect(result.completed).toBe(true);
    expect(result.conflicted).toBe(false);
    expect(result.operation).toBeNull();
    expect(result.status.branch).toBe('main');
    expect(headOf(box.repo)).toBe(featureTip);
  });

  it('makes a merge commit when both branches moved', async () => {
    const box = await sandbox('merge-three-way');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'feature.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature work');
    const featureTip = headOf(box.repo);
    git(['checkout', 'main'], box.repo);
    writeFileSync(path.join(box.repo, 'main.txt'), 'main\n', 'utf8');
    commit(box.repo, 'main work');
    const mainTip = headOf(box.repo);

    const result = await core!.git.merge(box.taskId, 'feature');

    expect(result.completed).toBe(true);
    expect(result.conflicted).toBe(false);
    expect(headOf(box.repo)).not.toBe(mainTip);
    // The new commit joins exactly the two tips, in `HEAD first-parent` order.
    const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD'], box.repo).split(' ').slice(1);
    expect(parents).toEqual([mainTip, featureTip]);
  });

  it('reports a conflict as a state that can be aborted', async () => {
    const box = await sandbox('merge-conflict');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature edit');
    git(['checkout', 'main'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'main\n', 'utf8');
    commit(box.repo, 'main edit');
    const before = headOf(box.repo);

    const result = await core!.git.merge(box.taskId, 'feature');

    expect(result.completed).toBe(false);
    expect(result.conflicted).toBe(true);
    expect(result.operation).toBe('merge');
    expect(result.status.files.some((file) => file.conflict)).toBe(true);

    await core!.git.operationAbort(box.taskId);
    expect(headOf(box.repo)).toBe(before);
    expect((await core!.git.operationStatus(box.taskId)).operation).toBeNull();
  });

  it('refuses a dirty worktree, the same branch and a detached HEAD', async () => {
    const box = await sandbox('merge-refusals');
    git(['checkout', '-b', 'feature'], box.repo);

    writeFileSync(path.join(box.repo, 'base.txt'), 'dirty\n', 'utf8');
    expect((await failure(core!.git.merge(box.taskId, 'main'))).code).toBe('dirty_worktree');
    git(['checkout', '--', 'base.txt'], box.repo);

    expect((await failure(core!.git.merge(box.taskId, 'feature'))).code).toBe('same_branch');

    git(['checkout', '--detach'], box.repo);
    expect((await failure(core!.git.merge(box.taskId, 'main'))).code).toBe('detached_head');
  });
});

describe('deleteBranch', () => {
  it('deletes a merged branch and returns the new branch list', async () => {
    const box = await sandbox('delete-merged');
    git(['branch', 'merged', 'main'], box.repo);

    const branches = await core!.git.deleteBranch(box.taskId, 'merged');

    expect(branches.local.map((branch) => branch.name)).not.toContain('merged');
    expect(branches.current).toBe('main');
    expect(git(['branch', '--list', 'merged'], box.repo)).toBe('');
  });

  it('refuses an unmerged branch until it is forced', async () => {
    const box = await sandbox('delete-unmerged');
    git(['checkout', '-b', 'unmerged'], box.repo);
    writeFileSync(path.join(box.repo, 'unmerged.txt'), 'unmerged\n', 'utf8');
    commit(box.repo, 'unmerged work');
    git(['checkout', 'main'], box.repo);

    const refused = await failure(core!.git.deleteBranch(box.taskId, 'unmerged'));
    expect(refused.code).toBe('branch_not_merged');
    expect(refused.message).toBe('Branch unmerged is not fully merged');
    // The git refusal is kept, so the panel can show what git said.
    expect(refused.details ?? '').toContain('not fully merged');

    const branches = await core!.git.deleteBranch(box.taskId, 'unmerged', { force: true });
    expect(branches.local.map((branch) => branch.name)).not.toContain('unmerged');
    expect(git(['branch', '--list', 'unmerged'], box.repo)).toBe('');
  });

  it('refuses the current branch, a protected branch and a missing branch', async () => {
    const box = await sandbox('delete-refusals');

    const current = await failure(core!.git.deleteBranch(box.taskId, 'main'));
    expect(current.code).toBe('branch_is_current');
    expect(current.message).toBe('Cannot delete the currently checked out branch main');

    expect((await failure(core!.git.deleteBranch(box.taskId, 'nope'))).code).toBe('branch_missing');

    // `master` is protected even though nothing checks it out here.
    git(['branch', 'master', 'main'], box.repo);
    const protectedBranch = await failure(core!.git.deleteBranch(box.taskId, 'master'));
    expect(protectedBranch.code).toBe('branch_protected');
    expect(protectedBranch.message).toBe('Cannot delete protected branch master');

    // In a detached HEAD the current-branch check cannot match, so `main` is
    // refused for being protected instead.
    git(['checkout', '--detach'], box.repo);
    expect((await failure(core!.git.deleteBranch(box.taskId, 'main'))).code).toBe(
      'branch_protected',
    );
  });

  it('refuses a branch another worktree has checked out', async () => {
    const box = await sandbox('delete-worktree');
    const holder = await core!.tasks.create({
      projectId: box.projectId,
      title: 'Branch holder',
      baseRef: 'main',
    });

    const refused = await failure(core!.git.deleteBranch(box.taskId, holder.branch));

    expect(refused.code).toBe('branch_in_worktree');
    expect(refused.message).toContain(holder.branch);
    expect(refused.message).toContain(path.basename(holder.workspacePath));
  });
});
