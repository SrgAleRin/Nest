import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

/**
 * The sequencer operations against a real repository: one `git cherry-pick` or
 * `git revert` command for the whole series, the order taken from the commit
 * graph, a mid-series conflict reported instead of thrown, and the two exits
 * (`Continue`, `Abort`) leaving the repository in the state they promise.
 */

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-sequencer-')));
const repoPath = path.join(tempRoot, 'repo');

let core: Core | null = null;
let taskId = '';

/** Root commit, and the commit that introduced `app.txt`. */
let rootHash = '';
let appHash = '';
/** `main`: the commit a series is replayed onto, and one more edit of app.txt. */
let mainHash = '';
let mainTipHash = '';
/** `series`: three commits that only add files, so a replay is conflict free. */
let p1Hash = '';
let p2Hash = '';
let p3Hash = '';
/** `side`: two clean commits around one that edits app.txt. */
let s1Hash = '';
let s2Hash = '';
let s3Hash = '';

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
    // A conflicting sequence exits non-zero and leaves its state behind on purpose.
  }
}

function commitAll(message: string): string {
  git(['add', '-A']);
  git(['commit', '-q', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

function write(name: string, content: string): void {
  writeFileSync(path.join(repoPath, name), content, 'utf8');
}

/** The last `count` subjects, oldest first: the order git actually applied them. */
function appliedSubjects(count: number): string[] {
  return git(['log', `--max-count=${count}`, '--reverse', '--format=%s']).split('\n');
}

/** Every test starts on `main` at one commit, with no operation left behind. */
function resetTo(hash: string): void {
  tryGit(['cherry-pick', '--abort']);
  tryGit(['revert', '--abort']);
  tryGit(['merge', '--abort']);
  git(['switch', '-f', 'main']);
  git(['reset', '--hard', hash]);
  git(['clean', '-f', '-d']);
}

function unmergedPaths(): string {
  return git(['diff', '--name-only', '--diff-filter=U']);
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  git(['config', 'core.autocrlf', 'false'], repoPath);
  git(['config', 'commit.gpgsign', 'false'], repoPath);

  write('root.txt', 'root\n');
  rootHash = commitAll('root commit');

  write('app.txt', 'one\n');
  appHash = commitAll('base: add app');

  // A conflict-free series: each commit adds its own file.
  git(['switch', '-c', 'series'], repoPath);
  write('p1.txt', 'one\n');
  p1Hash = commitAll('P1');
  write('p2.txt', 'two\n');
  p2Hash = commitAll('P2');
  write('p3.txt', 'three\n');
  p3Hash = commitAll('P3');

  // A series whose middle commit edits app.txt, so replaying it onto `main`
  // stops after the first commit of the series.
  git(['switch', '-c', 'side', 'main'], repoPath);
  write('side1.txt', 'one\n');
  s1Hash = commitAll('S1');
  write('app.txt', 'side two\n');
  s2Hash = commitAll('S2');
  write('side3.txt', 'three\n');
  s3Hash = commitAll('S3');

  git(['switch', 'main'], repoPath);
  write('app.txt', 'main\n');
  mainHash = commitAll('M');
  write('app.txt', 'main two\n');
  mainTipHash = commitAll('M2');

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  taskId = core.tasks.ensureCheckout(project.id).id;
});

beforeEach(() => {
  resetTo(mainHash);
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('cherryPick order', () => {
  it('replays ancestors before descendants whatever order the caller sent', async () => {
    const result = await core!.git.cherryPick(taskId, [p3Hash, p1Hash, p2Hash], {
      expectedHead: mainHash,
      expectedBranch: 'main',
    });

    expect(result).toMatchObject({ completed: true, conflicted: false, operation: null });
    // Oldest first: P1 landed before P2, and P2 before P3.
    expect(appliedSubjects(3)).toEqual(['P1', 'P2', 'P3']);
    expect(git(['rev-parse', 'HEAD'])).not.toBe(mainHash);
  });

  it('reports the series as one mutation of the workspace', async () => {
    const before = git(['rev-list', '--count', 'HEAD']);

    await core!.git.cherryPick(taskId, [p1Hash, p2Hash, p3Hash]);

    expect(Number(git(['rev-list', '--count', 'HEAD']))).toBe(Number(before) + 3);
  });
});

describe('revert order', () => {
  it('undoes descendants before ancestors', async () => {
    // The series is already on `main`, so its three commits can be undone.
    await core!.git.cherryPick(taskId, [p1Hash, p2Hash, p3Hash]);
    const head = git(['rev-parse', 'HEAD']);

    const result = await core!.git.revert(taskId, [p1Hash, p3Hash, p2Hash], {
      expectedHead: head,
      expectedBranch: 'main',
    });

    expect(result).toMatchObject({ completed: true, conflicted: false, operation: null });
    // Applied oldest first means P3 was undone first, then P2, then P1.
    expect(appliedSubjects(3)).toEqual(['Revert "P3"', 'Revert "P2"', 'Revert "P1"']);
    // Every file the series added is gone again.
    expect(git(['ls-files', 'p1.txt', 'p2.txt', 'p3.txt'])).toBe('');
  });
});

describe('a series that stops on a conflict', () => {
  it('reports the conflict instead of throwing and finishes on continue', async () => {
    const result = await core!.git.cherryPick(taskId, [s1Hash, s2Hash, s3Hash], {
      expectedHead: mainHash,
      expectedBranch: 'main',
    });

    expect(result).toMatchObject({
      completed: false,
      conflicted: true,
      operation: 'cherry-pick',
    });
    expect(unmergedPaths()).toBe('app.txt');
    expect(result.status.files.some((file) => file.conflict && file.path === 'app.txt')).toBe(true);
    // The first commit of the series landed; the conflicted one did not.
    expect(git(['log', '-1', '--format=%s'])).toBe('S1');

    // Resolve and stage the conflicted file, then finish the series.
    write('app.txt', 'resolved\n');
    git(['add', '--', 'app.txt']);
    const continued = await core!.git.operationContinue(taskId);

    expect(continued).toMatchObject({ completed: true, conflicted: false, operation: null });
    expect(unmergedPaths()).toBe('');
    expect(appliedSubjects(3)).toEqual(['S1', 'S2', 'S3']);
    expect(git(['ls-files', 'side1.txt', 'side3.txt'])).toBe('side1.txt\nside3.txt');
    // A finished series leaves nothing for the banner to report.
    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: null,
      conflicts: [],
      resolved: [],
    });
  });

  it('refuses to continue while a conflict is still unmerged', async () => {
    await core!.git.cherryPick(taskId, [s1Hash, s2Hash, s3Hash]);

    await expect(core!.git.operationContinue(taskId)).rejects.toMatchObject({
      code: 'conflicts_remaining',
    });
    expect(git(['rev-parse', 'HEAD'])).not.toBe(mainHash);
  });

  it('restores the original HEAD on abort', async () => {
    await core!.git.cherryPick(taskId, [s1Hash, s2Hash, s3Hash]);

    const status = await core!.git.operationAbort(taskId);

    expect(git(['rev-parse', 'HEAD'])).toBe(mainHash);
    expect(git(['status', '--porcelain'])).toBe('');
    expect(status.files).toEqual([]);
    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: null,
      conflicts: [],
      resolved: [],
    });
  });

  it('aborts a conflicted revert back to the commit it started from', async () => {
    // Undoing the commit that added app.txt conflicts with the edit on top of it.
    const result = await core!.git.revert(taskId, [appHash], {
      expectedHead: mainHash,
      expectedBranch: 'main',
    });

    expect(result).toMatchObject({ completed: false, conflicted: true, operation: 'revert' });
    expect(unmergedPaths()).toBe('app.txt');

    await core!.git.operationAbort(taskId);

    expect(git(['rev-parse', 'HEAD'])).toBe(mainHash);
    expect(git(['status', '--porcelain'])).toBe('');
  });
});

describe('refusals', () => {
  it('refuses a dirty working tree', async () => {
    write('dirty.txt', 'pending\n');

    await expect(core!.git.cherryPick(taskId, [p1Hash])).rejects.toMatchObject({
      code: 'dirty_worktree',
    });
    expect(git(['rev-parse', 'HEAD'])).toBe(mainHash);
  });

  it('refuses a stale expectedHead', async () => {
    await expect(
      core!.git.cherryPick(taskId, [p1Hash], { expectedHead: rootHash }),
    ).rejects.toMatchObject({ code: 'stale_head' });
    expect(git(['rev-parse', 'HEAD'])).toBe(mainHash);
  });

  it('refuses a branch other than the one the caller saw', async () => {
    await expect(
      core!.git.revert(taskId, [p1Hash], { expectedHead: mainHash, expectedBranch: 'side' }),
    ).rejects.toMatchObject({ code: 'stale_head' });
    expect(git(['rev-parse', 'HEAD'])).toBe(mainHash);
  });

  it('refuses a merge commit', async () => {
    git(['switch', '-c', 'merged', 'main'], repoPath);
    // `series` only adds files, so the merge succeeds and leaves a real merge
    // commit with two parents.
    git(['merge', '--no-ff', '-m', 'merge series', 'series'], repoPath);
    const mergeHash = git(['rev-parse', 'HEAD']);
    expect(git(['rev-list', '--parents', '-1', 'HEAD']).split(' ')).toHaveLength(3);

    await expect(core!.git.cherryPick(taskId, [mergeHash])).rejects.toMatchObject({
      code: 'merge_commit_unsupported',
      message: 'Merge commits are not supported in v1',
    });
  });

  it('refuses an unknown commit', async () => {
    await expect(core!.git.cherryPick(taskId, ['deadbeefdeadbeef'])).rejects.toMatchObject({
      code: 'ref_missing',
    });
  });

  it('refuses to continue when no operation is in progress', async () => {
    await expect(core!.git.operationContinue(taskId)).rejects.toMatchObject({
      code: 'no_operation',
    });
    await expect(core!.git.operationAbort(taskId)).rejects.toMatchObject({ code: 'no_operation' });
  });

  it('refuses a series while an operation is already queued', async () => {
    await core!.git.cherryPick(taskId, [s1Hash, s2Hash, s3Hash]);

    await expect(core!.git.cherryPick(taskId, [p1Hash])).rejects.toMatchObject({
      code: 'operation_in_progress',
    });
  });
});

describe('operationStatus', () => {
  it('names the operation and the paths it left unmerged', async () => {
    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: null,
      conflicts: [],
      resolved: [],
    });

    await core!.git.cherryPick(taskId, [s1Hash, s2Hash, s3Hash]);

    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: 'cherry-pick',
      conflicts: ['app.txt'],
      resolved: [],
    });
  });

  it('reads a merge the repository was already in', async () => {
    resetTo(mainTipHash);
    tryGit(['merge', '--no-ff', 'side']);

    expect(await core!.git.operationStatus(taskId)).toMatchObject({ operation: 'merge' });
    expect((await core!.git.operationStatus(taskId)).conflicts).toContain('app.txt');
  });
});
