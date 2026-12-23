import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DROP_LIMITATION_NOTICE } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

/**
 * `Drop from current branch` against a real repository.
 *
 * The witness is git, not the return value: every test asserts HEAD, the applied
 * subjects, the tree of the new tip or the unmerged index entries. A drop that
 * claims to have kept the neighbouring commits but rewrote them loses the test.
 *
 * The fixture keeps one branch per scenario, so a refusal can be checked without
 * building the repository again: `feature` is the linear tail the happy paths
 * rewrite, and its commits only add files, so a drop never conflicts unless the
 * test says so.
 */

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-drop-')));
const repoPath = path.join(tempRoot, 'repo');

let core: Core | null = null;
let taskId = '';

let rootHash = '';
let baseHash = '';
/** `feature`: five commits, of which F2 and F4 are dropped; only files are added. */
let f1Hash = '';
let f2Hash = '';
let f3Hash = '';
let f4Hash = '';
let f5Hash = '';
/** `conflict`: K1, D (dropped) and K3 edit the same file, so the replay stops. */
let k1Hash = '';
let conflictDropHash = '';
let k3Hash = '';
/** `merged`: a merge commit inside the tail a drop would rewrite. */
let mergedBaseHash = '';
let mergedMergeHash = '';
let mergedTipHash = '';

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
    // A git command that refuses on purpose is part of the expectation.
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

/** The last `count` subjects, oldest first: the history git actually built. */
function appliedSubjects(count: number): string[] {
  return git(['log', `--max-count=${count}`, '--reverse', '--format=%s']).split('\n');
}

function unmergedPaths(): string {
  return git(['diff', '--name-only', '--diff-filter=U']);
}

function recoveryRefs(): string[] {
  return git(['for-each-ref', '--format=%(refname)', 'refs/nest-recovery'])
    .split('\n')
    .filter(Boolean);
}

/** Every ref a test may leave behind: public ones and recovery ones. */
function clearRefs(): void {
  const refs = git([
    'for-each-ref',
    '--format=%(refname)',
    'refs/remotes',
    'refs/tags',
    'refs/nest-recovery',
  ])
    .split('\n')
    .filter(Boolean);
  for (const ref of refs) git(['update-ref', '-d', ref]);
  for (const key of ['branch.feature.remote', 'branch.feature.merge']) {
    tryGit(['config', '--unset', key]);
  }
}

/** Back to one branch at one commit, with no operation and no extra refs left. */
function resetTo(branch: string, hash: string): void {
  for (const operation of ['rebase', 'cherry-pick', 'revert', 'merge']) {
    tryGit([operation, '--abort']);
  }
  tryGit(['switch', '-f', branch]);
  git(['reset', '--hard', hash]);
  git(['clean', '-f', '-d']);
  clearRefs();
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  git(['config', 'core.autocrlf', 'false'], repoPath);
  git(['config', 'commit.gpgsign', 'false']);

  write('root.txt', 'root\n');
  rootHash = commitAll('root commit');
  write('base.txt', 'base\n');
  baseHash = commitAll('base');

  // A linear tail of five commits, two of which are dropped and two of which
  // stay: the neighbours of a dropped commit must keep their own change.
  git(['switch', '-c', 'feature', baseHash], repoPath);
  write('f1.txt', 'one\n');
  f1Hash = commitAll('F1');
  write('f2.txt', 'two\n');
  f2Hash = commitAll('F2');
  write('f3.txt', 'three\n');
  f3Hash = commitAll('F3');
  write('f4.txt', 'four\n');
  f4Hash = commitAll('F4');
  write('f5.txt', 'five\n');
  f5Hash = commitAll('F5');

  // Dropping D leaves K3's patch looking for a line it cannot find.
  git(['switch', '-c', 'conflict', baseHash], repoPath);
  write('conflict.txt', 'a\n');
  k1Hash = commitAll('K1');
  write('conflict.txt', 'b\n');
  conflictDropHash = commitAll('D');
  write('conflict.txt', 'c\n');
  k3Hash = commitAll('K3');

  // The tail holds a real merge commit, so no single range can be replayed.
  git(['switch', '-c', 'merged-base', baseHash], repoPath);
  write('merged.txt', 'one\n');
  mergedBaseHash = commitAll('MB');
  git(['switch', '-c', 'side', mergedBaseHash], repoPath);
  write('side.txt', 'side\n');
  commitAll('S');
  git(['switch', 'merged-base'], repoPath);
  git(['merge', '--no-ff', '-m', 'merge side', 'side'], repoPath);
  mergedMergeHash = git(['rev-parse', 'HEAD']);
  write('after.txt', 'after\n');
  mergedTipHash = commitAll('MA');

  // The project records the branch it was registered on as its base ref, so the
  // fixture registers on `main` like a real checkout would.
  git(['switch', 'main'], repoPath);

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  taskId = core.tasks.ensureCheckout(project.id).id;
});

beforeEach(() => {
  resetTo('feature', f5Hash);
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('drop preview', () => {
  it('allows a linear tail and names the whole rewritten range', async () => {
    const preview = await core!.git.dropPreview(taskId, [f4Hash, f2Hash]);

    expect(preview.allowed).toBe(true);
    expect(preview.reason).toBeNull();
    expect(preview.branch).toBe('feature');
    expect(preview.head).toBe(f5Hash);
    expect(preview.baseParent).toBe(f1Hash);
    // Newest first, the way the graph lists them, dropped ones included.
    expect(preview.rewrittenCommits.map((commit) => commit.hash)).toEqual([
      f5Hash,
      f4Hash,
      f3Hash,
      f2Hash,
    ]);
    expect(preview.dropHashes).toEqual([f4Hash, f2Hash]);
    expect(preview.limitationNotice).toBe(DROP_LIMITATION_NOTICE);
  });

  it('never changes the repository', async () => {
    await core!.git.dropPreview(taskId, [f2Hash]);

    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
    expect(git(['status', '--porcelain'])).toBe('');
    expect(recoveryRefs()).toEqual([]);
  });

  it('refuses a commit of another branch and says why', async () => {
    const preview = await core!.git.dropPreview(taskId, [k1Hash]);

    expect(preview.allowed).toBe(false);
    expect(preview.reason).toContain('is not on feature');
  });

  it('refuses a commit the repository does not have', async () => {
    const preview = await core!.git.dropPreview(taskId, ['deadbeefdeadbeef']);

    expect(preview.allowed).toBe(false);
    expect(preview.reason).toContain('not in this repository');
  });

  it('refuses a value that is not a commit hash', async () => {
    const preview = await core!.git.dropPreview(taskId, ['--force']);

    expect(preview.allowed).toBe(false);
    expect(preview.reason).toContain('not a commit hash');
  });
});

describe('dropping commits', () => {
  it('drops non-adjacent commits and keeps the neighbours', async () => {
    const result = await core!.git.drop(taskId, [f4Hash, f2Hash], {
      expectedHead: f5Hash,
      expectedBranch: 'feature',
    });

    expect(result.completed).toBe(true);
    expect(result.conflicted).toBe(false);
    expect(result.operation).toBeNull();
    expect(result.status.files).toEqual([]);
    // The rebase kept the range's other commits, in their original order.
    expect(appliedSubjects(3)).toEqual(['F1', 'F3', 'F5']);
    // Their changes are still in the tree; the dropped files are gone.
    expect(git(['ls-files', 'f1.txt', 'f3.txt', 'f5.txt'])).toBe('f1.txt\nf3.txt\nf5.txt');
    expect(git(['ls-files', 'f2.txt', 'f4.txt'])).toBe('');
    // The branch moved forward, not back: the rewrite is a new chain.
    expect(git(['rev-parse', 'HEAD'])).not.toBe(f5Hash);
    expect(git(['rev-list', '--count', `${baseHash}..HEAD`])).toBe('3');
  });

  it('creates the recovery ref before the rebase and restores the exact history', async () => {
    const result = await core!.git.drop(taskId, [f3Hash], {
      expectedHead: f5Hash,
      expectedBranch: 'feature',
    });

    expect(result.completed).toBe(true);
    expect(result.recoveryRef.startsWith('refs/nest-recovery/')).toBe(true);
    expect(result.recoveryRef).toContain('feature');
    expect(result.restoreCommand).toBe(`git reset --hard ${result.recoveryRef}`);
    expect(git(['rev-parse', result.recoveryRef])).toBe(f5Hash);
    expect(appliedSubjects(4)).toEqual(['F1', 'F2', 'F4', 'F5']);

    // The one command the UI shows puts the exact original history back.
    git(['reset', '--hard', result.recoveryRef]);

    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
    expect(appliedSubjects(5)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5']);
    expect(git(['ls-files', 'f3.txt'])).toBe('f3.txt');
    expect(git(['status', '--porcelain'])).toBe('');
  });

  it('drops every commit of the range and lands on its base', async () => {
    const result = await core!.git.drop(taskId, [f5Hash, f4Hash, f3Hash, f2Hash, f1Hash], {
      expectedHead: f5Hash,
      expectedBranch: 'feature',
    });

    expect(result.completed).toBe(true);
    expect(git(['rev-parse', 'HEAD'])).toBe(baseHash);
    expect(git(['ls-files', 'f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt'])).toBe('');
  });
});

describe('a drop that stops on a conflict', () => {
  it('reports the conflict and finishes on continue', async () => {
    resetTo('conflict', k3Hash);

    const result = await core!.git.drop(taskId, [conflictDropHash], {
      expectedHead: k3Hash,
      expectedBranch: 'conflict',
    });

    expect(result.completed).toBe(false);
    expect(result.conflicted).toBe(true);
    expect(result.operation).toBe('rebase');
    // The recovery ref already points at the pre-drop HEAD: it was created
    // before the rebase started, not after it failed.
    expect(git(['rev-parse', result.recoveryRef])).toBe(k3Hash);
    expect(unmergedPaths()).toBe('conflict.txt');
    expect(result.status.files.some((file) => file.conflict)).toBe(true);
    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: 'rebase',
      conflicts: ['conflict.txt'],
      resolved: [],
    });

    write('conflict.txt', 'resolved\n');
    git(['add', '--', 'conflict.txt']);
    const continued = await core!.git.operationContinue(taskId);

    expect(continued.completed).toBe(true);
    expect(unmergedPaths()).toBe('');
    // D is gone and K1 and K3 survive, with K3's own change kept.
    expect(appliedSubjects(2)).toEqual(['K1', 'K3']);
    expect(git(['show', 'HEAD:conflict.txt'])).toBe('resolved');
    expect(git(['rev-list', '--count', `${baseHash}..HEAD`])).toBe('2');
  });

  it('restores the original HEAD on abort', async () => {
    resetTo('conflict', k3Hash);

    const result = await core!.git.drop(taskId, [conflictDropHash], {
      expectedHead: k3Hash,
      expectedBranch: 'conflict',
    });
    expect(result.conflicted).toBe(true);

    const status = await core!.git.operationAbort(taskId);

    expect(git(['rev-parse', 'HEAD'])).toBe(k3Hash);
    expect(git(['status', '--porcelain'])).toBe('');
    expect(status.files).toEqual([]);
    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: null,
      conflicts: [],
      resolved: [],
    });
  });
});

describe('refusals', () => {
  async function refusal(
    hashes: string[],
    options: { expectedHead?: string; expectedBranch?: string } = {},
  ) {
    return core!.git.drop(taskId, hashes, {
      expectedHead: options.expectedHead ?? git(['rev-parse', 'HEAD']),
      expectedBranch: options.expectedBranch ?? git(['symbolic-ref', '--short', '-q', 'HEAD']),
    });
  }

  it('refuses the root commit', async () => {
    await expect(refusal([rootHash])).rejects.toMatchObject({
      code: 'root_commit_unsupported',
    });
    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
  });

  it('refuses a merge commit', async () => {
    resetTo('merged-base', mergedTipHash);

    await expect(refusal([mergedMergeHash])).rejects.toMatchObject({
      code: 'merge_commit_unsupported',
    });
    expect(git(['rev-parse', 'HEAD'])).toBe(mergedTipHash);
  });

  it('refuses a non-linear range with a merge inside it', async () => {
    resetTo('merged-base', mergedTipHash);

    // MB is a plain commit, but replaying it would rebuild the merge above it.
    await expect(refusal([mergedBaseHash])).rejects.toMatchObject({
      code: 'non_linear_history',
    });
    expect(git(['rev-parse', 'HEAD'])).toBe(mergedTipHash);
  });

  it('refuses the protected branch main', async () => {
    resetTo('main', baseHash);

    await expect(refusal([rootHash])).rejects.toMatchObject({ code: 'protected_branch' });
    expect(git(['rev-parse', 'HEAD'])).toBe(baseHash);
  });

  it('refuses a commit reachable from a remote-tracking ref', async () => {
    git(['update-ref', 'refs/remotes/origin/feature', f3Hash]);

    const preview = await core!.git.dropPreview(taskId, [f2Hash]);
    expect(preview.allowed).toBe(false);
    expect(preview.reason).toContain('remote-tracking ref or a tag');

    await expect(refusal([f2Hash])).rejects.toMatchObject({ code: 'public_commit' });
    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
  });

  it('refuses a commit reachable from a tag', async () => {
    git(['tag', 'v1.0.0', f3Hash]);

    await expect(refusal([f2Hash])).rejects.toMatchObject({ code: 'public_commit' });
    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
  });

  it('allows a branch whose upstream only reaches the base', async () => {
    git(['update-ref', 'refs/remotes/origin/feature', baseHash]);
    git(['config', 'branch.feature.remote', 'origin']);
    git(['config', 'branch.feature.merge', 'refs/heads/feature']);

    const preview = await core!.git.dropPreview(taskId, [f2Hash]);

    expect(preview.allowed).toBe(true);
  });

  it('refuses when the configured upstream cannot be resolved locally', async () => {
    // The branch claims an upstream nobody can read here: the drop cannot prove
    // the commits are private, so it refuses instead of assuming.
    git(['config', 'branch.feature.remote', 'origin']);
    git(['config', 'branch.feature.merge', 'refs/heads/feature']);

    await expect(refusal([f2Hash])).rejects.toMatchObject({
      code: 'unverifiable_locality',
    });
    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
  });

  it('refuses a dirty working tree', async () => {
    write('dirty.txt', 'pending\n');

    await expect(refusal([f2Hash])).rejects.toMatchObject({ code: 'dirty_worktree' });
    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
    expect(recoveryRefs()).toEqual([]);
  });

  it('refuses a stale expectedHead', async () => {
    await expect(
      refusal([f2Hash], { expectedHead: f3Hash, expectedBranch: 'feature' }),
    ).rejects.toMatchObject({ code: 'stale_head' });
    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
  });

  it('refuses a branch other than the one the caller saw', async () => {
    await expect(
      refusal([f2Hash], { expectedHead: f5Hash, expectedBranch: 'main' }),
    ).rejects.toMatchObject({ code: 'stale_head' });
    expect(git(['rev-parse', 'HEAD'])).toBe(f5Hash);
  });

  it('refuses a detached HEAD', async () => {
    git(['switch', '--detach', f5Hash]);

    const preview = await core!.git.dropPreview(taskId, [f2Hash]);

    expect(preview.allowed).toBe(false);
    expect(preview.reason).toContain('detached');
  });

  it('refuses while another operation is in progress', async () => {
    resetTo('conflict', k3Hash);
    await core!.git.drop(taskId, [conflictDropHash], {
      expectedHead: k3Hash,
      expectedBranch: 'conflict',
    });

    // The branch and the HEAD a caller would name are the ones the stopped rebase
    // reports, so the refusal is about the operation, not about a stale anchor.
    await expect(
      core!.git.drop(taskId, [k1Hash], { expectedHead: k3Hash, expectedBranch: 'conflict' }),
    ).rejects.toMatchObject({ code: 'operation_in_progress' });

    tryGit(['rebase', '--abort']);
  });

  it('is refused by the preview as data instead of an error', async () => {
    write('dirty.txt', 'pending\n');

    const preview = await core!.git.dropPreview(taskId, [f2Hash]);

    expect(preview.allowed).toBe(false);
    expect(preview.reason).toContain('uncommitted changes');
    expect(preview.rewrittenCommits).toEqual([]);
    expect(preview.dropHashes).toEqual([]);
    expect(preview.limitationNotice).toBe(DROP_LIMITATION_NOTICE);
  });
});
