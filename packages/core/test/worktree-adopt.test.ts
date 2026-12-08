import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-adopt-')));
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

/** Repository with one commit on `main`. */
function repoWithCommit(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true });
  git(['init', '-b', 'main'], dirPath);
  writeFileSync(path.join(dirPath, 'README.md'), '# fixture\n', 'utf8');
  git(['add', '.'], dirPath);
  commit(dirPath);
  return dirPath;
}

/** A linked worktree of `mainRepo`, which adoption may register as a task. */
function linkedWorktree(mainRepo: string, target: string, branch = 'feature'): string {
  git(['worktree', 'add', '-b', branch, target], mainRepo);
  return target;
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

describe('tasks.adoptWorktree', () => {
  it('registers a live linked worktree as a worktree task', async () => {
    const core = makeCore('adopt');
    const parent = scratch('adopt');
    const repo = repoWithCommit(path.join(parent, 'main'));
    const { project } = await core.projects.add(repo);
    // Created after the project, so nothing registered it yet.
    const worktree = linkedWorktree(repo, path.join(parent, 'adopted worktree'), 'feature/adopted');

    const task = await core.tasks.adoptWorktree(worktree);

    expect(task).toMatchObject({
      projectId: project.id,
      kind: 'worktree',
      title: 'adopted worktree',
      slug: 'adopted-worktree',
      branch: 'feature/adopted',
      baseRef: null,
      workspacePath: worktree,
      status: 'active',
    });
    expect(core.tasks.get(task.id)).toEqual(task);
    expect(core.tasks.list(project.id).map((entry) => entry.id)).toContain(task.id);
  });

  it('adopts the worktree root when a folder inside it is given', async () => {
    const core = makeCore('adopt-nested');
    const parent = scratch('adopt-nested');
    const repo = repoWithCommit(path.join(parent, 'main'));
    const { project } = await core.projects.add(repo);
    const worktree = linkedWorktree(repo, path.join(parent, 'nested'), 'nested-branch');
    const inside = path.join(worktree, 'src');
    mkdirSync(inside, { recursive: true });

    const task = await core.tasks.adoptWorktree(inside);

    expect(task).toMatchObject({
      projectId: project.id,
      kind: 'worktree',
      workspacePath: worktree,
      branch: 'nested-branch',
    });
  });

  it('returns the existing task when a worktree is already a task', async () => {
    const core = makeCore('adopt-twice');
    const parent = scratch('adopt-twice');
    const repo = repoWithCommit(path.join(parent, 'main'));
    const { project } = await core.projects.add(repo);
    const worktree = linkedWorktree(repo, path.join(parent, 'twice'), 'twice');

    const first = await core.tasks.adoptWorktree(worktree);
    const before = core.tasks.list(project.id).length;
    const second = await core.tasks.adoptWorktree(worktree);

    expect(second.id).toBe(first.id);
    expect(core.tasks.list(project.id)).toHaveLength(before);
    expect(
      core.tasks.list(project.id).filter((task) => task.workspacePath === worktree),
    ).toHaveLength(1);
  });

  it('rejects a plain repository and a plain folder', async () => {
    const core = makeCore('adopt-plain');
    const parent = scratch('adopt-plain');
    const repo = repoWithCommit(path.join(parent, 'main'));
    await core.projects.add(repo);
    const plain = scratch('adopt-plain-folder');

    await expect(core.tasks.adoptWorktree(repo)).rejects.toMatchObject({
      code: 'not_a_linked_worktree',
    });
    await expect(core.tasks.adoptWorktree(plain)).rejects.toMatchObject({
      code: 'not_a_linked_worktree',
    });
    expect(core.tasks.list()).toHaveLength(1);
  });

  it('rejects a worktree whose main checkout is not registered', async () => {
    const core = makeCore('adopt-missing-project');
    const parent = scratch('adopt-missing-project');
    const registered = repoWithCommit(path.join(parent, 'registered'));
    const other = repoWithCommit(path.join(parent, 'other'));
    await core.projects.add(registered);
    const worktree = linkedWorktree(other, path.join(parent, 'orphan'), 'orphan');

    await expect(core.tasks.adoptWorktree(worktree)).rejects.toMatchObject({
      code: 'worktree_project_missing',
    });
    expect(core.tasks.list()).toHaveLength(1);
  });

  it('rejects a folder git no longer lists as a worktree', async () => {
    const core = makeCore('adopt-gone');
    const parent = scratch('adopt-gone');
    const repo = repoWithCommit(path.join(parent, 'main'));
    await core.projects.add(repo);
    const worktree = linkedWorktree(repo, path.join(parent, 'gone'), 'gone');

    // The worktree is deleted and git forgets it, so the folder is no longer a
    // live worktree even though its path still exists as an empty directory.
    rmSync(worktree, { recursive: true, force: true });
    git(['worktree', 'prune'], repo);
    mkdirSync(worktree, { recursive: true });

    await expect(core.tasks.adoptWorktree(worktree)).rejects.toMatchObject({
      code: 'not_a_linked_worktree',
    });
    expect(core.tasks.list()).toHaveLength(1);
  });
});

describe('tasks.syncWorktrees', () => {
  it('rescans one project and reports whether anything changed', async () => {
    const core = makeCore('sync-one');
    const parent = scratch('sync-one');
    const repo = repoWithCommit(path.join(parent, 'main'));
    const { project } = await core.projects.add(repo);
    const worktree = linkedWorktree(
      repo,
      path.join(scratch('sync-one-linked'), 'external'),
      'external-branch',
    );

    expect(await core.tasks.syncWorktrees(project.id)).toBe(true);
    expect(await core.tasks.syncWorktrees(project.id)).toBe(false);
    expect(await core.tasks.syncWorktrees()).toBe(false);

    expect(
      core.tasks.list(project.id).find((task) => task.workspacePath === worktree),
    ).toMatchObject({
      kind: 'worktree',
      branch: 'external-branch',
      baseRef: null,
      slug: 'external',
    });
  });
});

describe('projects.discover on a linked worktree', () => {
  it('reports the worktree as belonging to its project', async () => {
    const core = makeCore('discover-worktree');
    const parent = scratch('discover-worktree');
    const repo = repoWithCommit(path.join(parent, 'main'));
    const { project } = await core.projects.add(repo);
    const worktree = linkedWorktree(repo, path.join(parent, 'discovered'), 'discovered');

    const result = await core.projects.discover(worktree);

    expect(result.rootIsLinkedWorktree).toBe(true);
    expect(result.enclosingRepoPath).toBe(repo);
    expect(result.enclosingProjectId).toBe(project.id);
    expect(result.candidates).toEqual([]);
  });
});
