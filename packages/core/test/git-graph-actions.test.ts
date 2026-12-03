import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-graph-actions-')));
const repoPath = path.join(tempRoot, 'repo');

let core: Core | null = null;
let taskId = '';
let rootHash = '';
let tipHash = '';

function git(args: string[], cwd = repoPath): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
  })
    .replace(/\r\n/g, '\n')
    .trim();
}

function tryGit(args: string[], cwd = repoPath): void {
  try {
    git(args, cwd);
  } catch {
    // A conflicting merge exits non-zero and leaves MERGE_HEAD behind on purpose.
  }
}

function commitAll(message: string): string {
  git(['add', '-A']);
  git(['commit', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

function write(name: string, content: string): void {
  writeFileSync(path.join(repoPath, name), content, 'utf8');
}

/** Every test starts from a clean `main` with no merge, rebase or conflict left. */
function resetWorkspace(): void {
  // `merge --abort` is a no-op when nothing is in progress.
  tryGit(['merge', '--abort']);
  git(['switch', '-f', 'main']);
  git(['reset', '--hard', 'HEAD']);
  git(['clean', '-f', '-d']);
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  git(['config', 'core.autocrlf', 'false'], repoPath);

  write('root.txt', 'root\n');
  rootHash = commitAll('root commit');

  write('app.txt', 'one\n');
  commitAll('second: add app');

  // A diverging branch that touches the same file, so a merge conflicts and
  // leaves the repository mid-operation. It leaves `main` before the tip
  // commit, so the merge cannot fast-forward.
  git(['switch', '-c', 'side'], repoPath);
  write('app.txt', 'side\n');
  commitAll('side: edit app');
  git(['switch', 'main'], repoPath);

  write('app.txt', 'two\n');
  tipHash = commitAll('third: edit app');

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  taskId = core.tasks.ensureCheckout(project.id).id;
});

beforeEach(() => {
  resetWorkspace();
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('checkoutCommit', () => {
  it('detaches HEAD at the commit of a clean workspace', async () => {
    const status = await core!.git.checkoutCommit(taskId, rootHash, { expectedHead: tipHash });

    expect(status.branch).toBe('HEAD');
    expect(git(['rev-parse', 'HEAD'])).toBe(rootHash);
    const branches = await core!.git.branches(taskId);
    expect(branches.detached).toBe(true);
    expect(branches.current).toBeNull();
    // The branch ref itself did not move.
    expect(git(['rev-parse', 'main'])).toBe(tipHash);
  });

  it('refuses a dirty working tree', async () => {
    write('dirty.txt', 'pending\n');

    await expect(core!.git.checkoutCommit(taskId, rootHash)).rejects.toMatchObject({
      code: 'dirty_worktree',
    });
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  });

  it('refuses a workspace that is halfway through a merge', async () => {
    tryGit(['merge', 'side']);
    expect(git(['rev-parse', '--git-path', 'MERGE_HEAD'])).toContain('MERGE_HEAD');

    await expect(core!.git.checkoutCommit(taskId, rootHash)).rejects.toMatchObject({
      code: 'operation_in_progress',
    });
  });

  it('refuses an unknown commit', async () => {
    await expect(core!.git.checkoutCommit(taskId, 'deadbeefdeadbeef')).rejects.toMatchObject({
      code: 'ref_missing',
    });
  });

  it('refuses a stale expectedHead', async () => {
    await expect(
      core!.git.checkoutCommit(taskId, rootHash, { expectedHead: rootHash }),
    ).rejects.toMatchObject({ code: 'stale_head' });
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  });
});

describe('createBranch', () => {
  it('creates the branch without touching a dirty working tree', async () => {
    write('dirty.txt', 'pending\n');

    const branches = await core!.git.createBranch(taskId, 'feature/from-root', rootHash);

    expect(branches.local.some((branch) => branch.name === 'feature/from-root')).toBe(true);
    expect(git(['rev-parse', 'feature/from-root'])).toBe(rootHash);
    // Still on the original branch, with the pending file untouched.
    expect(branches.current).toBe('main');
    expect(branches.detached).toBe(false);
  });

  it('switches to the new branch on a clean workspace', async () => {
    const branches = await core!.git.createBranch(taskId, 'feature/switch', rootHash, {
      checkout: true,
    });

    expect(branches.current).toBe('feature/switch');
    expect(branches.detached).toBe(false);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/switch');
    expect(git(['rev-parse', 'HEAD'])).toBe(rootHash);
  });

  it('refuses to switch to a new branch with a dirty working tree', async () => {
    write('dirty.txt', 'pending\n');

    await expect(
      core!.git.createBranch(taskId, 'feature/dirty', rootHash, { checkout: true }),
    ).rejects.toMatchObject({ code: 'dirty_worktree' });
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  });

  it('refuses a duplicate branch name', async () => {
    git(['branch', 'taken', rootHash]);

    await expect(core!.git.createBranch(taskId, 'taken', tipHash)).rejects.toMatchObject({
      code: 'branch_exists',
    });
  });

  it('refuses an invalid branch name', async () => {
    await expect(core!.git.createBranch(taskId, 'bad name', rootHash)).rejects.toMatchObject({
      code: 'invalid_ref',
    });
  });

  it('refuses an unknown starting commit', async () => {
    await expect(
      core!.git.createBranch(taskId, 'feature/nowhere', 'deadbeefdeadbeef'),
    ).rejects.toMatchObject({ code: 'ref_missing' });
  });
});
