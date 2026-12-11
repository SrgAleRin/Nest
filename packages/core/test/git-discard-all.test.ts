import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NestEvent } from '@nest/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-git-discard-all-')));
const repoPath = path.join(tempRoot, 'repo');
const unbornPath = path.join(tempRoot, 'unborn');
const conflictPath = path.join(tempRoot, 'conflict');
let core: Core | null = null;
let taskId = '';
let unbornTaskId = '';
let conflictTaskId = '';
const events: NestEvent[] = [];

const BASE = 'base 1\nbase 2\nbase 3\n';
const PARTIAL_INDEX = `${BASE}${'staged 1\nstaged 2\nstaged 3\nstaged 4\nstaged 5\n'}`;
const PARTIAL_WORKTREE = `${PARTIAL_INDEX}worktree 1\n`;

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

function gitOrNull(args: string[], cwd = repoPath): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

function file(name: string, cwd = repoPath): string {
  return path.join(cwd, name);
}

function write(name: string, content: string, cwd = repoPath): void {
  const target = file(name, cwd);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

function read(name: string, cwd = repoPath): string {
  return readFileSync(file(name, cwd), 'utf8');
}

/** Porcelain keeps its columns: only the trailing newline is dropped, never a leading space. */
function porcelain(cwd = repoPath): string {
  const raw = execFileSync('git', ['status', '--porcelain'], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
  });
  return raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
}

function initRepo(cwd: string, seed: Record<string, string>): void {
  mkdirSync(cwd, { recursive: true });
  git(['init', '-b', 'main'], cwd);
  git(['config', 'user.name', 'Nest'], cwd);
  git(['config', 'user.email', 'nest@example.com'], cwd);
  git(['config', 'core.autocrlf', 'false'], cwd);
  for (const [name, content] of Object.entries(seed)) write(name, content, cwd);
  git(['add', '.'], cwd);
  git(['commit', '-m', 'seed'], cwd);
}

const SEED = {
  'a.txt': 'a 1\n',
  'b.txt': 'b 1\n',
  'clean.txt': 'clean 1\n',
  'partial.txt': BASE,
};

/** Every test of the plain repo starts from the seed commit and an empty tree. */
function resetRepo(): void {
  git(['reset', '--hard', 'HEAD']);
  git(['clean', '-f', '-d']);
}

/**
 * Nest registers projects only when they have a commit, so the repository is
 * registered first and then taken back to an unborn branch.
 */
function shedCommit(cwd: string): void {
  git(['update-ref', '-d', 'refs/heads/main'], cwd);
  git(['rm', '-r', '--cached', '--quiet', '--', '.'], cwd);
  for (const name of ['partial.txt', 'a.txt', 'b.txt', 'clean.txt']) {
    rmSync(file(name, cwd), { force: true });
  }
}

/** A real conflict: both branches edit the same lines of `shared.txt`. */
function initConflictRepo(cwd: string): void {
  initRepo(cwd, { 'shared.txt': 'base\n', 'other.txt': 'other 1\n' });
  git(['switch', '-c', 'theirs'], cwd);
  write('shared.txt', 'theirs\n', cwd);
  git(['commit', '-a', '-m', 'theirs'], cwd);
  git(['switch', 'main'], cwd);
  write('shared.txt', 'ours\n', cwd);
  git(['commit', '-a', '-m', 'ours'], cwd);
  // The merge stops on the conflict; its non-zero exit is the expected result.
  expect(gitOrNull(['merge', 'theirs'], cwd)).toBeNull();
}

beforeAll(async () => {
  initRepo(repoPath, SEED);
  initRepo(unbornPath, SEED);
  initConflictRepo(conflictPath);

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
    onEvent: (event) => events.push(event),
  });
  const { project } = await core.projects.add(repoPath);
  taskId = core.tasks.ensureCheckout(project.id).id;
  const unbornProject = await core.projects.add(unbornPath);
  unbornTaskId = core.tasks.ensureCheckout(unbornProject.project.id).id;
  const conflictProject = await core.projects.add(conflictPath);
  conflictTaskId = core.tasks.ensureCheckout(conflictProject.project.id).id;

  shedCommit(unbornPath);
  expect(gitOrNull(['rev-parse', '--verify', '-q', 'HEAD'], unbornPath)).toBeNull();
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('discardAll', () => {
  it('restores every worktree change, deletes untracked entries and keeps the index', async () => {
    resetRepo();
    write('partial.txt', PARTIAL_INDEX);
    git(['add', '--', 'partial.txt']);
    write('partial.txt', PARTIAL_WORKTREE);
    write('a.txt', 'a 1\na 2\n');
    rmSync(file('b.txt'));
    write('clean.txt', 'clean 1\nclean 2\n');
    git(['add', '--', 'clean.txt']);
    write('scratch.md', 'scratch\n');
    write('newdir/inside.txt', 'inside\n');

    const result = await core!.git.discardAll(taskId, 'unstaged');

    // partial, a, the deletion of b, the untracked file and the directory.
    expect(result.discarded).toBe(5);
    expect(result.skippedConflicts).toBe(0);
    expect(result.status.files.map((entry) => entry.path)).toEqual(['clean.txt', 'partial.txt']);
    expect(result.status.files.find((entry) => entry.path === 'partial.txt')).toMatchObject({
      staged: true,
      unstaged: false,
    });

    expect(read('partial.txt')).toBe(PARTIAL_INDEX);
    expect(git(['diff', '--numstat'])).toBe('');
    expect(git(['diff', '--cached', '--numstat', '--', 'partial.txt'])).toBe('5\t0\tpartial.txt');
    expect(read('a.txt')).toBe('a 1\n');
    expect(read('b.txt')).toBe('b 1\n');
    // The staged part of clean.txt survives: only the worktree side was asked for.
    expect(porcelain()).toBe('M  clean.txt\nM  partial.txt');
    expect(existsSync(file('scratch.md'))).toBe(false);
    expect(existsSync(file('newdir'))).toBe(false);
  });

  it('drops only the staged side back to HEAD and leaves untracked files alone', async () => {
    resetRepo();
    write('a.txt', 'a 1\na 2\n');
    git(['add', '--', 'a.txt']);
    write('b.txt', 'b 1\nb 2\n');
    write('scratch.md', 'scratch\n');

    const result = await core!.git.discardAll(taskId, 'staged');

    expect(result.discarded).toBe(1);
    expect(read('a.txt')).toBe('a 1\n');
    expect(read('b.txt')).toBe('b 1\nb 2\n');
    expect(existsSync(file('scratch.md'))).toBe(true);
    expect(porcelain()).toBe(' M b.txt\n?? scratch.md');
  });

  it('brings every tracked file back to HEAD and cleans untracked paths for both', async () => {
    resetRepo();
    write('a.txt', 'a 1\na 2\n');
    git(['add', '--', 'a.txt']);
    write('b.txt', 'b 1\nb 2\n');
    write('scratch.md', 'scratch\n');
    write('newdir/inside.txt', 'inside\n');

    const result = await core!.git.discardAll(taskId, 'both');

    expect(result.discarded).toBe(4);
    expect(result.skippedConflicts).toBe(0);
    expect(result.status.files).toHaveLength(0);
    expect(result.status.truncated).toBe(false);
    expect(porcelain()).toBe('');
    expect(read('a.txt')).toBe('a 1\n');
    expect(read('b.txt')).toBe('b 1\n');
    expect(existsSync(file('scratch.md'))).toBe(false);
    expect(existsSync(file('newdir'))).toBe(false);
  });

  it('leaves a real conflict untouched and counts it', async () => {
    write('other.txt', 'other 2\n', conflictPath);
    write('scratch.md', 'scratch\n', conflictPath);

    const result = await core!.git.discardAll(conflictTaskId, 'both');

    expect(result.discarded).toBe(2);
    expect(result.skippedConflicts).toBe(1);
    // The unmerged file keeps its markers and its index entry.
    expect(read('shared.txt', conflictPath)).toContain('<<<<<<<');
    expect(git(['diff', '--name-only', '--diff-filter=U'], conflictPath)).toBe('shared.txt');
    expect(porcelain(conflictPath)).toBe('UU shared.txt');
    expect(existsSync(file('scratch.md', conflictPath))).toBe(false);
    expect(read('other.txt', conflictPath)).toBe('other 1\n');
  });

  it('refuses both on an unborn branch and touches nothing', async () => {
    write('scratch.md', 'scratch\n', unbornPath);
    write('in-index.txt', 'one\ntwo\n', unbornPath);
    git(['add', '--', 'in-index.txt'], unbornPath);

    const failure = await core!.git.discardAll(unbornTaskId, 'both').then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toMatchObject({ code: 'no_head' });
    // Neither the index nor the untracked file was touched: the refusal ran first.
    expect(git(['status', '--porcelain'], unbornPath)).toBe('A  in-index.txt\n?? scratch.md');
    expect(read('in-index.txt', unbornPath)).toBe('one\ntwo\n');
    expect(existsSync(file('scratch.md', unbornPath))).toBe(true);
  });

  it('deletes untracked files on an unborn branch for the unstaged side', async () => {
    const result = await core!.git.discardAll(unbornTaskId, 'unstaged');

    expect(result.discarded).toBe(1);
    expect(existsSync(file('scratch.md', unbornPath))).toBe(false);
    // The staged addition has no worktree side; it stays exactly as it was.
    expect(git(['status', '--porcelain'], unbornPath)).toBe('A  in-index.txt');
  });

  it('restores a rename as a pair and counts it once', async () => {
    resetRepo();
    git(['mv', 'clean.txt', 'renamed.txt']);

    const result = await core!.git.discardAll(taskId, 'both');

    expect(result.discarded).toBe(1);
    expect(porcelain()).toBe('');
    expect(existsSync(file('renamed.txt'))).toBe(false);
    expect(read('clean.txt')).toBe('clean 1\n');
  });

  it('is safe to call twice and still emits for an empty change set', async () => {
    resetRepo();
    write('a.txt', 'a 1\na 2\n');
    write('scratch.md', 'scratch\n');

    const first = await core!.git.discardAll(taskId, 'both');
    expect(first.discarded).toBe(2);

    events.length = 0;
    const second = await core!.git.discardAll(taskId, 'both');

    expect(second.discarded).toBe(0);
    expect(second.skippedConflicts).toBe(0);
    expect(second.status.files).toHaveLength(0);
    expect(events).toEqual([{ type: 'git:changed', taskId }]);
  });
});
