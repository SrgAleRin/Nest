import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(
  mkdtempSync(path.join(os.tmpdir(), 'nest-git-discard-conflict-')),
);
const repoPath = path.join(tempRoot, 'repo');
let core: Core | null = null;
let taskId = '';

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

function file(name: string): string {
  return path.join(repoPath, name);
}

function write(name: string, content: string): void {
  writeFileSync(file(name), content, 'utf8');
}

function read(name: string): string {
  return readFileSync(file(name), 'utf8');
}

/** Porcelain keeps its columns: only the trailing newline is dropped, never a leading space. */
function porcelain(): string {
  const raw = execFileSync('git', ['status', '--porcelain'], {
    cwd: repoPath,
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
  });
  return raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
}

function seedRepo(): void {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  git(['config', 'core.autocrlf', 'false'], repoPath);
  write('shared.txt', 'base\n');
  write('other.txt', 'other 1\n');
  git(['add', '.'], repoPath);
  git(['commit', '-m', 'seed'], repoPath);
}

/** A real conflict: both branches edit the same lines of `shared.txt`. */
function mergeConflict(): void {
  git(['switch', '-c', 'theirs'], repoPath);
  write('shared.txt', 'theirs\n');
  git(['commit', '-a', '-m', 'theirs'], repoPath);
  git(['switch', 'main'], repoPath);
  write('shared.txt', 'ours\n');
  git(['commit', '-a', '-m', 'ours'], repoPath);
  // The merge stops on the conflict; its non-zero exit is the expected result.
  expect(gitOrNull(['merge', 'theirs'])).toBeNull();
  expect(porcelain()).toBe('UU shared.txt');
}

const SIDES = ['both', 'staged', 'unstaged'] as const;

beforeAll(async () => {
  seedRepo();
  mergeConflict();

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  taskId = core.tasks.ensureCheckout(project.id).id;
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('discard on a conflicted path', () => {
  it('refuses every side and leaves the unmerged entry and its markers alone', async () => {
    for (const side of SIDES) {
      const failure = await core!.git.discard(taskId, ['shared.txt'], side).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toMatchObject({
        code: 'conflict_not_discardable',
        message: 'Resolve the conflict before discarding this path',
      });
      expect(porcelain()).toBe('UU shared.txt');
      expect(read('shared.txt')).toContain('<<<<<<<');
      expect(read('shared.txt')).toContain('>>>>>>>');
    }
  });

  it('refuses a batch with one conflicted path and leaves the other path untouched', async () => {
    write('other.txt', 'other 2\n');

    const failure = await core!.git.discard(taskId, ['other.txt', 'shared.txt'], 'both').then(
      () => null,
      (error: unknown) => error,
    );

    expect(failure).toMatchObject({ code: 'conflict_not_discardable' });
    // All-or-nothing: the clean path was not restored either.
    expect(read('other.txt')).toBe('other 2\n');
    expect(porcelain()).toBe(' M other.txt\nUU shared.txt');
    expect(read('shared.txt')).toContain('<<<<<<<');
  });

  it('still lets discardAll skip the conflict and report it', async () => {
    write('other.txt', 'other 3\n');

    const result = await core!.git.discardAll(taskId);

    expect(result.discarded).toBe(1);
    expect(result.skippedConflicts).toBe(1);
    expect(read('other.txt')).toBe('other 1\n');
    expect(porcelain()).toBe('UU shared.txt');
    expect(read('shared.txt')).toContain('<<<<<<<');
  });
});
