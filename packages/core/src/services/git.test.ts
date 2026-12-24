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

  it('does not ask git again while HEAD and the base commit are unchanged', async () => {
    const task = await core!.tasks.create({
      projectId,
      title: 'Cached merge state',
      baseRef: 'main',
    });
    writeFileSync(path.join(task.workspacePath, 'cached.txt'), 'cached\n', 'utf8');
    commit(task.workspacePath, 'cached');

    // Only the two commands the cache is about are counted: the `--first-parent`
    // walk this flag needs and `merge-base --is-ancestor`.
    const probes = (): number =>
      spawned.calls.filter(
        (call) =>
          (call[0] === 'merge-base' && call[1] === '--is-ancestor') ||
          (call[0] === 'rev-list' && call.includes('--not')),
      ).length;

    expect((await core!.git.status(task.id)).mergedIntoBase).toBe(false);
    const afterFirst = probes();
    expect(afterFirst).toBeGreaterThanOrEqual(2);

    // Same HEAD and same base ref: the answer is cached, so neither probe runs
    // again for another status or a status with counts.
    expect((await core!.git.status(task.id)).mergedIntoBase).toBe(false);
    expect((await core!.git.statusWithCounts(task.id)).mergedIntoBase).toBe(false);
    expect(probes()).toBe(afterFirst);

    // A new commit on the branch changes HEAD, so the probes run once more and
    // the fresh answer is false again.
    writeFileSync(path.join(task.workspacePath, 'cached-2.txt'), 'more\n', 'utf8');
    commit(task.workspacePath, 'more');
    expect((await core!.git.status(task.id)).mergedIntoBase).toBe(false);
    expect(probes()).toBeGreaterThan(afterFirst);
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
    expect((await failure(core!.git.rebase(box.taskId, 'no-such-branch'))).code).toBe(
      'ref_missing',
    );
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

    const stillMarked = await core!.git.operationStatus(box.taskId);
    expect(stillMarked.conflicts).toEqual(['base.txt']);
    expect(stillMarked.resolved).toEqual([]);

    writeFileSync(path.join(box.repo, 'base.txt'), 'resolved by hand\n', 'utf8');
    const cleared = await core!.git.operationStatus(box.taskId);
    expect(cleared.conflicts).toEqual(['base.txt']);
    expect(cleared.resolved).toEqual(['base.txt']);

    await core!.git.operationAbort(box.taskId);
    expect(headOf(box.repo)).toBe(before);
    const aborted = await core!.git.operationStatus(box.taskId);
    expect(aborted.operation).toBeNull();
    expect(aborted.resolved).toEqual([]);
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

/** A sandbox repository whose `main` is published to a local bare `origin`. */
async function pushedSandbox(name: string): Promise<Sandbox & { origin: string }> {
  const box = await sandbox(name);
  const origin = path.join(tempRoot, `${name}-origin-${sandboxCount}`);
  mkdirSync(origin, { recursive: true });
  git(['init', '--bare', '-b', 'main'], origin);
  git(['remote', 'add', 'origin', origin], box.repo);
  git(['push', '-u', 'origin', 'main'], box.repo);
  return { ...box, origin };
}

/** One commit on `main` inside a clone, pushed back to the shared origin. */
function pushRemoteCommit(origin: string, name: string, file: string, content: string): void {
  const clone = path.join(tempRoot, `${name}-clone-${sandboxCount}`);
  git(['clone', origin, clone], tempRoot);
  writeFileSync(path.join(clone, file), content, 'utf8');
  commit(clone, `remote ${name}`);
  git(['push', 'origin', 'main'], clone);
}

describe('resolveBranchDiffBase', () => {
  it('never picks the current branch push upstream as the base', async () => {
    const box = await pushedSandbox('branch-diff-base-upstream');
    // Without a project default the resolution has to reach the well-known refs.
    core!.projects.update(box.projectId, { defaultBaseRef: null });
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'feature.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature work');
    git(['push', '-u', 'origin', 'feature'], box.repo);

    const branches = await core!.git.branches(box.taskId);
    expect(branches.local.find((branch) => branch.name === 'feature')?.upstream).toBe(
      'origin/feature',
    );

    const summary = await core!.git.branchDiffSummary(box.taskId);

    // `origin/feature` is the branch itself, so the base is the repository
    // default; comparing with the push upstream would always show nothing.
    expect(summary.base).toBe('origin/main');
    expect(summary.baseSource).toBe('topology');
    expect(summary.ahead).toBe(1);
    expect(summary.files.map((file) => file.path)).toEqual(['feature.txt']);
  });

  it('prefers the task base ref; the project default never wins over git', async () => {
    const box = await sandbox('branch-diff-base-task');
    git(['branch', 'develop', 'main'], box.repo);
    git(['checkout', '-b', 'feature', 'develop'], box.repo);

    const task = await core!.tasks.create({
      projectId: box.projectId,
      title: 'Base priority',
      baseRef: 'main',
    });
    const fromTask = await core!.git.branchDiffSummary(task.id);
    expect(fromTask.base).toBe('main');
    expect(fromTask.baseSource).toBe('task');

    // A checkout task has no base ref of its own, so git decides: `feature` was
    // cut from `develop`, and the project default cannot override that.
    core!.projects.update(box.projectId, { defaultBaseRef: 'main' });
    const checkout = await core!.git.branchDiffSummary(box.taskId);
    expect(checkout.base).toBe('develop');
    expect(checkout.baseSource).toBe('reflog');
    expect(checkout.base).not.toBe('main');
  });

  it('reports the repository default in baseRef and the resolved branch origin', async () => {
    const box = await pushedSandbox('branch-diff-base-branches');
    core!.projects.update(box.projectId, { defaultBaseRef: null });
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'feature.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature work');
    git(['push', '-u', 'origin', 'feature'], box.repo);

    const branches = await core!.git.branches(box.taskId);

    expect(branches.local.find((branch) => branch.name === 'feature')?.upstream).toBe(
      'origin/feature',
    );
    expect(branches.baseRef).toBe('origin/main');
    expect(branches.branchOrigin.base).toBe('origin/main');
  });

  it('falls back to the only local branch when nothing else resolves', async () => {
    const box = await sandbox('branch-diff-base-solo');
    core!.projects.update(box.projectId, { defaultBaseRef: null });

    const summary = await core!.git.branchDiffSummary(box.taskId);

    expect(summary.base).toBe('main');
    expect(summary.ahead).toBe(0);
    expect(summary.baseRemoteStatus).toBeNull();
  });
});

describe('branchDiffSummary', () => {
  it('merges committed, staged, unstaged and untracked work', async () => {
    const box = await sandbox('branch-diff-summary');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'committed\n', 'utf8');
    commit(box.repo, 'committed change');
    writeFileSync(path.join(box.repo, 'staged.txt'), 'staged\n', 'utf8');
    git(['add', 'staged.txt'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'committed\nunstaged\n', 'utf8');
    writeFileSync(path.join(box.repo, 'untracked.txt'), 'one\ntwo\n', 'utf8');

    const summary = await core!.git.branchDiffSummary(box.taskId);

    expect(summary.base).toBe('main');
    expect(summary.resolvedBaseName).toBe('main');
    expect(summary.headLabel).toBe('feature');
    expect(summary.mergeBase).toBe(git(['rev-parse', 'main'], box.repo));
    expect(summary.ahead).toBe(1);
    expect(summary.behind).toBe(0);
    expect(summary.commits.map((entry) => entry.subject)).toEqual(['committed change']);
    expect(summary.commitsTruncated).toBe(false);
    expect(summary.truncated).toBe(false);
    expect(summary.totalFiles).toBe(3);
    expect(summary.uncommittedCount).toBe(3);

    const paths = summary.files.map((file) => file.path);
    expect(paths).toEqual(['base.txt', 'staged.txt', 'untracked.txt']);
    const modified = summary.files.find((file) => file.path === 'base.txt')!;
    expect(modified).toMatchObject({
      status: 'modified',
      additions: 2,
      deletions: 1,
      binary: false,
      uncommitted: true,
    });
    expect(summary.files.find((file) => file.path === 'staged.txt')).toMatchObject({
      status: 'added',
      additions: 1,
      deletions: 0,
      uncommitted: true,
    });
    expect(summary.files.find((file) => file.path === 'untracked.txt')).toMatchObject({
      status: 'added',
      additions: 2,
      deletions: 0,
      uncommitted: true,
    });
  });

  it('re-resolves the cached branch base when forceBase is set', async () => {
    const box = await sandbox('branch-diff-force-base');
    writeFileSync(path.join(box.repo, 'main.txt'), 'main work\n', 'utf8');
    commit(box.repo, 'main work');
    git(['branch', 'develop', 'main~1'], box.repo);
    git(['checkout', 'develop'], box.repo);
    writeFileSync(path.join(box.repo, 'develop.txt'), 'develop work\n', 'utf8');
    commit(box.repo, 'develop work');
    git(['checkout', '-b', 'feature', 'develop'], box.repo);
    writeFileSync(path.join(box.repo, 'feature.txt'), 'feature work\n', 'utf8');
    commit(box.repo, 'feature work');
    git(['config', 'core.logAllRefUpdates', 'false'], box.repo);
    rmSync(path.join(box.repo, '.git', 'logs'), { recursive: true, force: true });

    const first = await core!.git.branchDiffSummary(box.taskId);
    expect(first.base).toBe('develop');
    expect(first.baseSource).toBe('topology');

    writeFileSync(path.join(box.repo, 'feature2.txt'), 'feature two\n', 'utf8');
    commit(box.repo, 'feature two');
    git(['branch', 'closer', 'feature~1'], box.repo);

    const cached = await core!.git.branchDiffSummary(box.taskId);
    expect(cached.base).toBe('develop');
    expect(cached.baseSource).toBe('topology');

    const forced = await core!.git.branchDiffSummary(box.taskId, { forceBase: true });
    expect(forced.base).toBe('closer');
    expect(forced.baseSource).toBe('topology');
  });

  it('reports an origin that moved ahead of the local base', async () => {
    const box = await pushedSandbox('branch-diff-remote-ahead');
    const task = await core!.tasks.create({
      projectId: box.projectId,
      title: 'Remote ahead',
      baseRef: 'main',
    });
    pushRemoteCommit(box.origin, 'ahead', 'remote.txt', 'remote\n');
    // Only a fetch teaches the local repository about the new remote commit.
    git(['fetch', 'origin'], box.repo);

    const summary = await core!.git.branchDiffSummary(task.id);

    expect(summary.base).toBe('main');
    expect(summary.baseRemoteStatus).toEqual({
      remoteRef: 'origin/main',
      remoteAhead: 1,
      remoteBehind: 0,
      gone: false,
    });
  });

  it('reports a diverged local base', async () => {
    const box = await pushedSandbox('branch-diff-remote-diverged');
    const task = await core!.tasks.create({
      projectId: box.projectId,
      title: 'Diverged',
      baseRef: 'main',
    });
    pushRemoteCommit(box.origin, 'diverged', 'remote.txt', 'remote\n');
    writeFileSync(path.join(box.repo, 'local.txt'), 'local\n', 'utf8');
    commit(box.repo, 'local work');
    git(['fetch', 'origin'], box.repo);

    const summary = await core!.git.branchDiffSummary(task.id);

    expect(summary.baseRemoteStatus).toEqual({
      remoteRef: 'origin/main',
      remoteAhead: 1,
      remoteBehind: 1,
      gone: false,
    });
  });

  it('reports an up-to-date base and a removed upstream', async () => {
    const box = await pushedSandbox('branch-diff-remote-gone');
    const task = await core!.tasks.create({
      projectId: box.projectId,
      title: 'Gone upstream',
      baseRef: 'main',
    });

    expect((await core!.git.branchDiffSummary(task.id)).baseRemoteStatus).toEqual({
      remoteRef: 'origin/main',
      remoteAhead: 0,
      remoteBehind: 0,
      gone: false,
    });

    // A bare repository refuses to delete the branch its HEAD names unless
    // told otherwise, and the local repository only forgets the ref on prune.
    git(['config', 'receive.denyDeleteCurrent', 'ignore'], box.origin);
    git(['push', 'origin', '--delete', 'main'], box.repo);
    git(['fetch', '--prune', 'origin'], box.repo);

    expect((await core!.git.branchDiffSummary(task.id)).baseRemoteStatus).toEqual({
      remoteRef: 'origin/main',
      remoteAhead: 0,
      remoteBehind: 0,
      gone: true,
    });
  });

  it('has no remote status when the base is itself a remote ref', async () => {
    const box = await pushedSandbox('branch-diff-remote-base');
    const task = await core!.tasks.create({
      projectId: box.projectId,
      title: 'Remote base',
      baseRef: 'main',
    });

    const summary = await core!.git.branchDiffSummary(task.id, { base: 'origin/main' });

    expect(summary.base).toBe('origin/main');
    expect(summary.baseRemoteStatus).toBeNull();
  });

  it('shows one commit but keeps the branch metadata and commit list', async () => {
    const box = await sandbox('branch-diff-summary-commit');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'first.txt'), 'first\n', 'utf8');
    commit(box.repo, 'first');
    writeFileSync(path.join(box.repo, 'second.txt'), 'second\n', 'utf8');
    commit(box.repo, 'second');
    const second = headOf(box.repo);
    // Uncommitted work must not leak into a single commit's file list.
    writeFileSync(path.join(box.repo, 'second.txt'), 'second\nunstaged\n', 'utf8');

    const summary = await core!.git.branchDiffSummary(box.taskId, { commitHash: second });

    // The commit picker and the ahead/behind header describe the whole branch
    // even while one commit is selected.
    expect(summary.base).toBe('main');
    expect(summary.mergeBase).toBe(git(['rev-parse', 'main'], box.repo));
    expect(summary.ahead).toBe(2);
    expect(summary.behind).toBe(0);
    expect(summary.commits.map((entry) => entry.subject)).toEqual(['second', 'first']);
    expect(summary.commitsTruncated).toBe(false);
    // Only the files describe the selected commit.
    expect(summary.uncommittedCount).toBe(0);
    expect(summary.files).toEqual([
      {
        path: 'second.txt',
        oldPath: null,
        status: 'added',
        additions: 1,
        deletions: 0,
        binary: false,
        uncommitted: false,
      },
    ]);
    expect(summary.totalFiles).toBe(1);
    expect(summary.truncated).toBe(false);
  });

  it('counts only the files the tree shows as uncommitted', async () => {
    const box = await sandbox('branch-diff-uncommitted-count');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'temp.txt'), 'temporary\n', 'utf8');
    commit(box.repo, 'add a file');
    // Removing the committed file again leaves no net change against `main`,
    // so it is not a row of the branch diff even though git status mentions it.
    rmSync(path.join(box.repo, 'temp.txt'));
    writeFileSync(path.join(box.repo, 'base.txt'), 'base\nedited\n', 'utf8');

    const summary = await core!.git.branchDiffSummary(box.taskId);

    expect(summary.files.map((file) => file.path)).toEqual(['base.txt']);
    expect(summary.uncommittedCount).toBe(1);
    expect(summary.uncommittedCount).toBe(summary.files.filter((file) => file.uncommitted).length);
    expect(summary.totalFiles).toBe(1);
  });

  it('collects the first commit of an unborn branch from the status', async () => {
    const box = await sandbox('branch-diff-unborn');
    git(['checkout', '--orphan', 'fresh'], box.repo);
    git(['rm', '-rf', '--quiet', '.'], box.repo);
    writeFileSync(path.join(box.repo, 'new.txt'), 'one\ntwo\n', 'utf8');

    const summary = await core!.git.branchDiffSummary(box.taskId);

    expect(summary.base).toBeNull();
    expect(summary.mergeBase).toBeNull();
    expect(summary.ahead).toBe(0);
    expect(summary.commits).toEqual([]);
    expect(summary.files.map((file) => file.path)).toEqual(['new.txt']);
    expect(summary.files[0]).toMatchObject({
      status: 'added',
      additions: 2,
      uncommitted: true,
    });
  });

  it('reads the branch context once, without the wide branch list', async () => {
    const box = await sandbox('branch-diff-context');
    spawned.calls.length = 0;

    await core!.git.branchDiffSummary(box.taskId);

    expect(spawned.calls.filter((args) => args[0] === 'for-each-ref')).toHaveLength(1);
    expect(spawned.calls.some((args) => args.some((arg) => arg.includes('%(worktreepath)')))).toBe(
      false,
    );
  });
});

describe('branchDiffFile', () => {
  /** A feature branch with one commit; `base` stays the untouched `main`. */
  async function featureSandbox(name: string): Promise<Sandbox> {
    const box = await sandbox(name);
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'feature\n', 'utf8');
    commit(box.repo, 'feature work');
    return box;
  }

  it('reads both sides of a modified file', async () => {
    const box = await featureSandbox('branch-file-modified');
    writeFileSync(path.join(box.repo, 'base.txt'), 'feature\nmore\n', 'utf8');

    const content = await core!.git.branchDiffFile(box.taskId, { base: 'main', path: 'base.txt' });

    expect(content).toEqual({
      path: 'base.txt',
      oldPath: null,
      status: 'modified',
      oldText: 'base\n',
      newText: 'feature\nmore\n',
      binary: false,
      tooLarge: false,
      fromRef: git(['rev-parse', 'main'], box.repo),
      toRef: null,
    });
  });

  it('reads an added and an untracked file against an empty old side', async () => {
    const box = await featureSandbox('branch-file-added');
    writeFileSync(path.join(box.repo, 'added.txt'), 'added\n', 'utf8');
    commit(box.repo, 'add a file');
    writeFileSync(path.join(box.repo, 'untracked.txt'), 'untracked\n', 'utf8');

    const added = await core!.git.branchDiffFile(box.taskId, { base: 'main', path: 'added.txt' });
    expect(added).toMatchObject({
      status: 'added',
      oldText: '',
      newText: 'added\n',
      binary: false,
      tooLarge: false,
    });

    const untracked = await core!.git.branchDiffFile(box.taskId, {
      base: 'main',
      path: 'untracked.txt',
    });
    expect(untracked).toMatchObject({
      status: 'added',
      oldText: '',
      newText: 'untracked\n',
    });
  });

  it('reads a deleted file as an empty new side', async () => {
    const box = await featureSandbox('branch-file-deleted');
    git(['rm', 'base.txt'], box.repo);
    commit(box.repo, 'delete the file');

    const content = await core!.git.branchDiffFile(box.taskId, { base: 'main', path: 'base.txt' });

    expect(content).toMatchObject({
      status: 'deleted',
      oldText: 'base\n',
      newText: '',
      binary: false,
    });
  });

  it('reads both sides of a renamed file', async () => {
    const box = await sandbox('branch-file-renamed');
    writeFileSync(path.join(box.repo, 'orig.txt'), 'one\ntwo\nthree\n', 'utf8');
    commit(box.repo, 'add the file on the base');
    git(['checkout', '-b', 'feature'], box.repo);
    git(['mv', 'orig.txt', 'moved.txt'], box.repo);
    commit(box.repo, 'rename the file');

    const content = await core!.git.branchDiffFile(box.taskId, {
      base: 'main',
      path: 'moved.txt',
      oldPath: 'orig.txt',
    });

    expect(content).toMatchObject({
      path: 'moved.txt',
      oldPath: 'orig.txt',
      status: 'renamed',
      oldText: 'one\ntwo\nthree\n',
      newText: 'one\ntwo\nthree\n',
    });
  });

  it('marks a binary file without any text', async () => {
    const box = await featureSandbox('branch-file-binary');
    writeFileSync(path.join(box.repo, 'asset.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff]));

    const content = await core!.git.branchDiffFile(box.taskId, {
      base: 'main',
      path: 'asset.bin',
    });

    expect(content).toMatchObject({ binary: true, tooLarge: false, oldText: '', newText: '' });
  });

  it('marks a file above the editor cap as too large', async () => {
    const box = await featureSandbox('branch-file-large');
    writeFileSync(path.join(box.repo, 'huge.txt'), 'x'.repeat(512 * 1024 + 1), 'utf8');

    const content = await core!.git.branchDiffFile(box.taskId, { base: 'main', path: 'huge.txt' });

    expect(content).toMatchObject({ binary: false, tooLarge: true, oldText: '', newText: '' });
  });

  it('rejects a path outside the workspace', async () => {
    const box = await featureSandbox('branch-file-traversal');

    const refused = await failure(
      core!.git.branchDiffFile(box.taskId, { base: 'main', path: '../escape.txt' }),
    );

    expect(refused.code).toBe('invalid_path');
  });

  it('reads both sides of one commit against its parent', async () => {
    const box = await featureSandbox('branch-file-commit');
    const commitHash = headOf(box.repo);

    const content = await core!.git.branchDiffFile(box.taskId, {
      base: 'main',
      path: 'base.txt',
      commitHash,
    });

    expect(content).toMatchObject({
      status: 'modified',
      oldText: 'base\n',
      newText: 'feature\n',
      fromRef: git(['rev-parse', 'main'], box.repo),
      toRef: commitHash,
    });
  });

  it('reads an unborn branch file with an empty old side', async () => {
    const box = await sandbox('branch-file-unborn');
    git(['checkout', '--orphan', 'fresh'], box.repo);
    git(['rm', '-rf', '--quiet', '.'], box.repo);
    writeFileSync(path.join(box.repo, 'first.txt'), 'hello\n', 'utf8');
    git(['add', 'first.txt'], box.repo);
    writeFileSync(path.join(box.repo, 'other.txt'), 'untracked\n', 'utf8');

    const staged = await core!.git.branchDiffFile(box.taskId, { base: null, path: 'first.txt' });
    expect(staged).toEqual({
      path: 'first.txt',
      oldPath: null,
      status: 'added',
      oldText: '',
      newText: 'hello\n',
      binary: false,
      tooLarge: false,
      fromRef: null,
      toRef: null,
    });

    // A missing base means the same thing as an explicit null.
    const untracked = await core!.git.branchDiffFile(box.taskId, { path: 'other.txt' });
    expect(untracked).toMatchObject({
      status: 'added',
      oldText: '',
      newText: 'untracked\n',
      binary: false,
      tooLarge: false,
      fromRef: null,
      toRef: null,
    });
  });
});

describe('branchDiffSearch', () => {
  it('finds changed lines and untracked files case-insensitively', async () => {
    const box = await sandbox('branch-diff-search');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'find.txt'), 'alpha\nneedle here\nbeta\n', 'utf8');
    commit(box.repo, 'add a needle');
    writeFileSync(path.join(box.repo, 'untracked.txt'), 'first\nNEEDLE in untracked\n', 'utf8');

    const result = await core!.git.branchDiffSearch(box.taskId, { base: 'main', query: 'needle' });

    expect(result).toEqual({
      matches: [
        { path: 'find.txt', line: 2, text: 'needle here' },
        { path: 'untracked.txt', line: 2, text: 'NEEDLE in untracked' },
      ],
      truncated: false,
    });
  });

  it('caps the match list and reports the truncation', async () => {
    const box = await sandbox('branch-diff-search-truncated');
    git(['checkout', '-b', 'feature'], box.repo);
    const lines = Array.from({ length: 250 }, (_, index) => `needle ${index + 1}`);
    writeFileSync(path.join(box.repo, 'many.txt'), `${lines.join('\n')}\n`, 'utf8');
    commit(box.repo, 'many needles');

    const result = await core!.git.branchDiffSearch(box.taskId, { base: 'main', query: 'needle' });

    expect(result.truncated).toBe(true);
    expect(result.matches).toHaveLength(200);
    expect(result.matches[0]).toEqual({ path: 'many.txt', line: 1, text: 'needle 1' });
  });

  it('searches staged and untracked text of an unborn branch without a base', async () => {
    const box = await sandbox('branch-diff-search-unborn');
    git(['checkout', '--orphan', 'fresh'], box.repo);
    git(['rm', '-rf', '--quiet', '.'], box.repo);
    writeFileSync(path.join(box.repo, 'staged.txt'), 'first\nneedle staged\n', 'utf8');
    git(['add', 'staged.txt'], box.repo);
    writeFileSync(path.join(box.repo, 'loose.txt'), 'a\n\nneedle loose\n', 'utf8');

    const result = await core!.git.branchDiffSearch(box.taskId, { base: null, query: 'needle' });

    expect(result).toEqual({
      matches: [
        { path: 'staged.txt', line: 2, text: 'needle staged' },
        { path: 'loose.txt', line: 3, text: 'needle loose' },
      ],
      truncated: false,
    });
  });
});

/** Counts of the spawns a base or branch diff resolution must not repeat. */
const originHeadReads = (): number =>
  spawned.calls.filter(
    (call) => call[0] === 'symbolic-ref' && call.includes('refs/remotes/origin/HEAD'),
  ).length;

describe('base resolution spawn budget', () => {
  it('diffs against the task base without listing remotes or rereading origin/HEAD', async () => {
    const box = await pushedSandbox('diff-base-spawns');
    git(['remote', 'set-head', 'origin', '-a'], box.repo);
    spawned.calls.length = 0;

    const diff = await core!.git.diff(box.taskId, { mode: 'base', path: 'base.txt' });

    expect(diff.descriptor.mode).toBe('base');
    expect(spawned.calls.some((call) => call[0] === 'remote')).toBe(false);
    expect(originHeadReads()).toBeLessThanOrEqual(1);
  });

  it('summarises the branch diff with a single origin/HEAD read', async () => {
    const box = await pushedSandbox('branch-diff-summary-spawns');
    git(['remote', 'set-head', 'origin', '-a'], box.repo);
    spawned.calls.length = 0;

    const summary = await core!.git.branchDiffSummary(box.taskId);

    expect(summary.headLabel).toBe('main');
    // The checkout sits on the trunk, so its base is the remote mirror.
    expect(summary.base).toBe('origin/main');
    expect(originHeadReads()).toBeLessThanOrEqual(1);
  });
});

describe('conflicted status rows', () => {
  it('keeps all counters empty and probes conflict markers only with counts', async () => {
    const box = await sandbox('conflict-status');
    git(['checkout', '-b', 'feature'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'feature side\n', 'utf8');
    commit(box.repo, 'feature edit');
    git(['checkout', 'main'], box.repo);
    writeFileSync(path.join(box.repo, 'base.txt'), 'main side\n', 'utf8');
    commit(box.repo, 'main edit');

    const merged = await core!.git.merge(box.taskId, 'feature');
    expect(merged.conflicted).toBe(true);

    const status = await core!.git.statusWithCounts(box.taskId);
    const row = status.files.find((file) => file.path === 'base.txt');
    expect(row).toMatchObject({
      path: 'base.txt',
      conflict: true,
      additions: null,
      deletions: null,
      stagedAdditions: null,
      stagedDeletions: null,
      unstagedAdditions: null,
      unstagedDeletions: null,
      conflictMarkersCleared: false,
    });
    expect(row?.conflictBlocks).toBeGreaterThan(0);

    // The cheap status never reads the disk or fills the probe fields.
    const cheap = await core!.git.status(box.taskId);
    const cheapRow = cheap.files.find((file) => file.path === 'base.txt');
    expect(cheapRow).toBeDefined();
    expect(cheapRow?.conflictBlocks).toBeUndefined();
    expect(cheapRow?.conflictMarkersCleared).toBeUndefined();

    writeFileSync(path.join(box.repo, 'base.txt'), 'resolved by hand\n', 'utf8');
    const cleared = await core!.git.statusWithCounts(box.taskId);
    const clearedRow = cleared.files.find((file) => file.path === 'base.txt');
    expect(clearedRow).toMatchObject({
      conflict: true,
      additions: null,
      deletions: null,
      conflictBlocks: 0,
      conflictMarkersCleared: true,
    });
  });
});
