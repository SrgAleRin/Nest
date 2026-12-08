import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-branch-reuse-')));
const cores: Core[] = [];
let scratchCount = 0;

afterAll(() => {
  for (const core of cores) {
    try {
      core.close();
    } catch {
      // an already closed core is fine
    }
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

/** Fresh directory below the temp root; every test owns its own tree. */
function scratch(label: string): string {
  scratchCount += 1;
  const dir = path.join(tempRoot, `${scratchCount}-${label}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

function commit(cwd: string, message = 'initial'): void {
  git(
    [
      '-c',
      'user.name=Nest Test',
      '-c',
      'user.email=nest-test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-verify',
      '-m',
      message,
    ],
    cwd,
  );
}

function repoWithCommit(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true });
  git(['init', '-b', 'main'], dirPath);
  writeFileSync(path.join(dirPath, 'README.md'), '# fixture\n', 'utf8');
  git(['add', '.'], dirPath);
  commit(dirPath);
  return dirPath;
}

/** Branch names of a repository, sorted so two lists compare regardless of order. */
function branchNames(repoPath: string): string[] {
  return git(['branch', '--list', '--format=%(refname:short)'], repoPath)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

/** Git prints worktree paths with forward slashes on every platform. */
function samePath(a: string, b: string): boolean {
  const normalize = (value: string): string =>
    path.resolve(value).replace(/\\/g, '/').toLowerCase();
  return normalize(a) === normalize(b);
}

let coreCount = 0;

function makeCore(label: string): Core {
  coreCount += 1;
  const core = createCore({
    dbPath: path.join(tempRoot, `${label}-${coreCount}.db`),
    worktreesRoot: path.join(tempRoot, `${label}-${coreCount}-worktrees`),
    fakeHarnessScript,
  });
  cores.push(core);
  return core;
}

describe('tasks.create with reuseBranch', () => {
  it('checks out an existing branch without creating a new one', async () => {
    const core = makeCore('reuse-existing');
    const repo = repoWithCommit(scratch('reuse-existing-repo'));
    git(['branch', 'reuse-me'], repo);
    const { project } = await core.projects.add(repo);
    const before = branchNames(repo);

    const task = await core.tasks.create({
      projectId: project.id,
      title: 'Reuse existing',
      branch: 'reuse-me',
      reuseBranch: true,
      setupScript: null,
    });

    expect(task.branch).toBe('reuse-me');
    expect(task.baseRef).toBeNull();
    expect(existsSync(task.workspacePath)).toBe(true);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], task.workspacePath)).toBe('reuse-me');
    // The existing branch was checked out, not recreated or renamed.
    expect(branchNames(repo)).toEqual(before);
  });

  it('rejects a reuse of a branch that does not exist', async () => {
    const core = makeCore('reuse-missing');
    const repo = repoWithCommit(scratch('reuse-missing-repo'));
    const { project } = await core.projects.add(repo);

    await expect(
      core.tasks.create({
        projectId: project.id,
        title: 'Reuse missing',
        branch: 'nope',
        reuseBranch: true,
        setupScript: null,
      }),
    ).rejects.toMatchObject({ code: 'branch_missing' });
    expect(core.tasks.list(project.id).filter((task) => task.kind === 'worktree')).toHaveLength(0);
  });

  it('rejects a reuse without a branch name, keeping the planner message', async () => {
    const core = makeCore('reuse-nameless');
    const repo = repoWithCommit(scratch('reuse-nameless-repo'));
    const { project } = await core.projects.add(repo);

    await expect(
      core.tasks.create({
        projectId: project.id,
        title: 'Reuse nameless',
        reuseBranch: true,
        setupScript: null,
      }),
    ).rejects.toMatchObject({
      code: 'branch_missing',
      message: 'Branch name is required to reuse an existing branch',
    });
    expect(core.tasks.list(project.id).filter((task) => task.kind === 'worktree')).toHaveLength(0);
  });

  it('rejects a branch another worktree holds and leaves no worktree behind', async () => {
    const core = makeCore('reuse-in-use');
    const repo = repoWithCommit(scratch('reuse-in-use-repo'));
    const { project } = await core.projects.add(repo);
    git(['branch', 'held'], repo);
    const heldPath = scratch('held-worktree');
    rmSync(heldPath, { recursive: true, force: true });
    git(['worktree', 'add', heldPath, 'held'], repo);

    const preview = await core.tasks.preview({
      projectId: project.id,
      title: 'Reuse held',
      branch: 'held',
      reuseBranch: true,
    });
    expect(preview.branchAvailable).toBe(false);
    expect(preview.workspacePath).not.toBeNull();

    const failure = await core.tasks
      .create({
        projectId: project.id,
        title: 'Reuse held',
        branch: 'held',
        reuseBranch: true,
        setupScript: null,
      })
      .then(
        () => null,
        (error: unknown) => error as { code?: string },
      );
    expect(failure?.code).toBe('branch_in_use');
    expect(existsSync(preview.workspacePath ?? '')).toBe(false);
    // The branch belongs to the other worktree and was never deleted.
    expect(branchNames(repo)).toContain('held');
    expect(core.tasks.list(project.id).filter((task) => task.kind === 'worktree')).toHaveLength(0);
  });

  it('still rejects an existing branch without reuseBranch', async () => {
    const core = makeCore('no-reuse');
    const repo = repoWithCommit(scratch('no-reuse-repo'));
    git(['branch', 'taken'], repo);
    const { project } = await core.projects.add(repo);

    await expect(
      core.tasks.create({
        projectId: project.id,
        title: 'No reuse',
        branch: 'taken',
        setupScript: null,
      }),
    ).rejects.toMatchObject({ code: 'branch_exists' });
    expect(core.tasks.list(project.id).filter((task) => task.kind === 'worktree')).toHaveLength(0);
  });
});

describe('tasks.preview with reuseBranch', () => {
  it('reports a free existing branch as reusable', async () => {
    const core = makeCore('preview-free');
    const repo = repoWithCommit(scratch('preview-free-repo'));
    git(['branch', 'free'], repo);
    const { project } = await core.projects.add(repo);

    const preview = await core.tasks.preview({
      projectId: project.id,
      title: 'Preview free',
      branch: 'free',
      reuseBranch: true,
    });

    expect(preview.branch).toBe('free');
    expect(preview.branchAvailable).toBe(true);
    expect(preview.branchExists).toBe(true);
    expect(preview.branchInUse).toBe(false);
    expect(preview.branchWorktreePath).toBeNull();
    expect(preview.branchReusable).toBe(true);
  });

  it('reports a held branch as in use and names its worktree', async () => {
    const core = makeCore('preview-held');
    const repo = repoWithCommit(scratch('preview-held-repo'));
    const { project } = await core.projects.add(repo);
    git(['branch', 'held'], repo);
    const heldPath = scratch('preview-held-worktree');
    rmSync(heldPath, { recursive: true, force: true });
    git(['worktree', 'add', heldPath, 'held'], repo);

    const preview = await core.tasks.preview({
      projectId: project.id,
      title: 'Preview held',
      branch: 'held',
      reuseBranch: true,
    });

    expect(preview.branchExists).toBe(true);
    expect(preview.branchInUse).toBe(true);
    expect(preview.branchReusable).toBe(false);
    expect(preview.branchAvailable).toBe(false);
    expect(preview.branchWorktreePath).not.toBeNull();
    expect(samePath(preview.branchWorktreePath ?? '', heldPath)).toBe(true);
  });

  it('reports a held branch as in use without reuseBranch too', async () => {
    const core = makeCore('preview-held-plain');
    const repo = repoWithCommit(scratch('preview-held-plain-repo'));
    const { project } = await core.projects.add(repo);
    git(['branch', 'held'], repo);
    const heldPath = scratch('preview-held-plain-worktree');
    rmSync(heldPath, { recursive: true, force: true });
    git(['worktree', 'add', heldPath, 'held'], repo);

    // Without reuseBranch the branch is still a name collision, but the dialog
    // must not offer to reuse a branch somebody already has checked out.
    const preview = await core.tasks.preview({
      projectId: project.id,
      title: 'Preview held plain',
      branch: 'held',
    });

    expect(preview.branchAvailable).toBe(false);
    expect(preview.branchError).toBe('Branch "held" already exists');
    expect(preview.branchExists).toBe(true);
    expect(preview.branchInUse).toBe(true);
    expect(preview.branchReusable).toBe(false);
    expect(preview.branchWorktreePath).not.toBeNull();
    expect(samePath(preview.branchWorktreePath ?? '', heldPath)).toBe(true);
  });
});
