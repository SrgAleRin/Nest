import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GitOptions } from '../src/git/exec.js';

interface RecordedCall {
  entry: 'git' | 'gitRead' | 'gitReadBuffer' | 'gitReadOrNull';
  args: string[];
  priority: string | undefined;
  timeout: number | undefined;
}

const recorded = vi.hoisted(() => ({ calls: [] as RecordedCall[] }));

vi.mock('../src/git/exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git/exec.js')>();
  const note = (entry: RecordedCall['entry'], args: string[], options: GitOptions): void => {
    recorded.calls.push({ entry, args, priority: options.priority, timeout: options.timeout });
  };
  return {
    ...actual,
    git: async (cwd: string, args: string[], options: GitOptions = {}) => {
      note('git', args, options);
      return actual.git(cwd, args, options);
    },
    gitRead: async (cwd: string, args: string[], options: GitOptions = {}) => {
      note('gitRead', args, options);
      return actual.gitRead(cwd, args, options);
    },
    gitReadBuffer: async (cwd: string, args: string[], options: GitOptions = {}) => {
      note('gitReadBuffer', args, options);
      return actual.gitReadBuffer(cwd, args, options);
    },
    gitReadOrNull: async (cwd: string, args: string[], options: GitOptions = {}) => {
      note('gitReadOrNull', args, options);
      return actual.gitReadOrNull(cwd, args, options);
    },
  };
});

import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-git-priority-')));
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
  writeFileSync(path.join(repoPath, 'README.md'), '# base\nmore\n', 'utf8');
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

describe('diff and editor read priority', () => {
  it('reads the open diff interactively and with a timeout', async () => {
    recorded.calls.length = 0;

    const diff = await core!.git.diff(taskId, { mode: 'both', path: 'README.md' });

    expect(diff.files.map((file) => file.path)).toContain('README.md');
    expect(recorded.calls.length).toBeGreaterThan(0);
    for (const call of recorded.calls) {
      expect(call.priority).toBe('interactive');
      expect(typeof call.timeout).toBe('number');
      expect(call.timeout).toBeGreaterThan(0);
    }
  });

  it('reads the in-place editor file interactively', async () => {
    recorded.calls.length = 0;

    const result = await core!.git.readDiffEdit(taskId, 'README.md', 'unstaged');

    expect(result.text).toBe('# base\nmore\n');
    expect(result.originalText).toBe('# base\n');
    expect(recorded.calls.some((call) => call.args.includes('ls-files'))).toBe(true);
    expect(recorded.calls.some((call) => call.args[0] === 'diff')).toBe(true);
    expect(recorded.calls.some((call) => call.args[0] === 'show')).toBe(true);
    for (const call of recorded.calls) {
      expect(call.priority).toBe('interactive');
    }
  });

  it('keeps polls and background reads in the background', async () => {
    recorded.calls.length = 0;

    await core!.git.status(taskId);
    await core!.git.branches(taskId);
    await core!.git.diffPaths(taskId, { mode: 'unstaged', paths: ['README.md'] });

    expect(recorded.calls.length).toBeGreaterThan(0);
    expect(recorded.calls.some((call) => call.priority === 'interactive')).toBe(false);
  });

  it('ends a diff read that outlives its timeout with git_timeout', async () => {
    const previous = process.env.NEST_GIT_TIMEOUT_MS;
    process.env.NEST_GIT_TIMEOUT_MS = '1';
    recorded.calls.length = 0;
    try {
      await expect(
        core!.git.diff(taskId, { mode: 'unstaged', path: 'README.md' }),
      ).rejects.toMatchObject({ code: 'git_timeout' });
    } finally {
      if (previous === undefined) delete process.env.NEST_GIT_TIMEOUT_MS;
      else process.env.NEST_GIT_TIMEOUT_MS = previous;
    }
  });
});
