import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GitOptions } from '../src/git/exec.js';
import { NestError } from '../src/errors.js';
import { createCore, type Core } from '../src/index.js';

/** The whole-worktree branch diff is the read this test makes time out. */
const refused = vi.hoisted(() => ({ calls: [] as string[][] }));

vi.mock('../src/git/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git/exec.js')>();
  return {
    ...actual,
    gitRead: async (cwd: string, args: string[], options: GitOptions = {}) => {
      // `diff ... <sha>` with a single revision is exactly `<diffFrom>` against
      // the working tree; the commit mode passes a two-revision range instead.
      const isWholeWorktreeDiff =
        args[0] === 'diff' &&
        args.includes('-z') &&
        /^[0-9a-f]{40}$/.test(args[args.length - 1] ?? '');
      if (isWholeWorktreeDiff) {
        refused.calls.push(args);
        throw new NestError('git_timeout', `git ${args.join(' ')} timed out after 60s`);
      }
      return actual.gitRead(cwd, args, options);
    },
  };
});

const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-branch-timeout-')));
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
  writeFileSync(path.join(repoPath, 'base.txt'), 'base\n', 'utf8');
  gitSync(['add', '-A'], repoPath);
  gitSync(
    ['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', 'init'],
    repoPath,
  );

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
  // A git child still exiting can hold the directory for a moment on Windows.
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  } catch {
    // The temp directory is disposable; a stuck handle must not fail the suite.
  }
});

describe('branchDiffSummary on a timed-out diff', () => {
  it('reports the timeout instead of degrading the summary', async () => {
    const failure = await core!.git.branchDiffSummary(taskId).then(
      () => null,
      (error: unknown) => error,
    );

    expect(refused.calls).toHaveLength(2);
    expect(failure).toBeInstanceOf(NestError);
    expect(failure).toMatchObject({
      code: 'git_timeout',
      message: expect.stringContaining('timed out after 60s'),
    });
  });
});
