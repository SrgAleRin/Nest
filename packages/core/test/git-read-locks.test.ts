import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GitOptions } from '../src/git/exec.js';

/**
 * Every git call the services make is recorded here, split by entry point, so a
 * test can tell a read that must not take the index lock from a mutation that
 * must. The wrappers keep the real implementation: the assertions are about
 * which function a call site chose, not about a fake git.
 */
const recorded = vi.hoisted(() => ({ read: [] as string[][], write: [] as string[][] }));

vi.mock('../src/git/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git/exec.js')>();
  return {
    ...actual,
    git: async (cwd: string, args: string[], options: GitOptions = {}) => {
      recorded.write.push(args);
      return actual.git(cwd, args, options);
    },
    gitRead: async (cwd: string, args: string[], options: GitOptions = {}) => {
      recorded.read.push(args);
      return actual.gitRead(cwd, args, options);
    },
  };
});

import { git, gitRead } from '../src/git/exec.js';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-git-locks-')));
const repoPath = path.join(tempRoot, 'repo');
let core: Core | null = null;
let taskId = '';

function gitSync(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  gitSync(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# base\n', 'utf8');
  gitSync(['add', '-A'], repoPath);
  gitSync(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );
  writeFileSync(path.join(repoPath, 'new.txt'), 'new\n', 'utf8');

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

describe('read-only git calls', () => {
  it('reads the status through gitRead and stages through git', async () => {
    recorded.read.length = 0;
    recorded.write.length = 0;

    const status = await core!.git.status(taskId);
    expect(status.files.map((file) => file.path)).toEqual(['new.txt']);
    expect(recorded.read).toContainEqual([
      '-c',
      'status.showUntrackedFiles=normal',
      'status',
      '--porcelain=v1',
      '-z',
      '--branch',
    ]);
    expect(recorded.write.some((args) => args.includes('status'))).toBe(false);

    await core!.git.stage(taskId, ['new.txt']);

    expect(recorded.write).toContainEqual(['add', '--', 'new.txt']);
    expect(recorded.read.some((args) => args.includes('add'))).toBe(false);
  });

  it('passes --no-optional-locks to gitRead and not to git', async () => {
    const tracked = path.join(repoPath, 'README.md');
    const indexPath = path.join(repoPath, '.git', 'index');
    // A fresh mtime makes the index stat stale, so a plain `git status` would
    // rewrite the index with the refreshed stat. `--no-optional-locks` forbids
    // that write, which is exactly what this asserts.
    const now = new Date();
    utimesSync(tracked, now, now);
    const before = statSync(indexPath).mtimeMs;

    await gitRead(repoPath, ['status', '--porcelain=v1']);

    expect(statSync(indexPath).mtimeMs).toBe(before);

    // The same read without the flag refreshes the index, which proves the
    // difference above came from the flag rather than from an idle git.
    await git(repoPath, ['status', '--porcelain=v1']);

    expect(statSync(indexPath).mtimeMs).not.toBe(before);
  });

  it('reads no status for a single-file staged diff', async () => {
    gitSync(['add', '--', 'new.txt'], repoPath);
    recorded.read.length = 0;
    recorded.write.length = 0;

    const diff = await core!.git.diff(taskId, { mode: 'staged', path: 'new.txt' });

    expect(diff.files.map((file) => file.path)).toEqual(['new.txt']);
    // A staged diff has no untracked side to append, so the status read is pure
    // overhead in a huge repository.
    expect(recorded.read.some((args) => args.includes('status'))).toBe(false);
  });
});
