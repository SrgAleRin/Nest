import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GitFile } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import {
  MAX_NUMSTAT_FILES,
  MAX_STATUS_FILES,
  MAX_WHOLE_DIFF_FILES,
  capStatusFiles,
  chunkPaths,
} from '../src/services/git.js';
import './gitEnv.js';

// realpath expands Windows 8.3 names (RUNNER~1) so git output and the task
// workspace path are the same string.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-git-perf-')));

/**
 * The fixtures here create thousands of files, which a Windows CI runner with a
 * cold filesystem cache does an order of magnitude slower than a dev machine,
 * so these tests opt out of the 30 s file-wide timeout.
 */
const HEAVY_FIXTURE_TIMEOUT_MS = 180_000;
let core: Core | null = null;

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
    .replace(/\r\n/g, '\n')
    .trim();
}

/** A merge that stops on a conflict is a success for the test. */
function tryGit(args: string[], cwd: string): void {
  try {
    git(args, cwd);
  } catch {
    // the non-zero exit is the point of the call
  }
}

function commit(cwd: string, message: string): void {
  git(['add', '-A'], cwd);
  git(['-c', 'user.name=Nest', '-c', 'user.email=nest@example.com', 'commit', '-m', message], cwd);
}

interface Fixture {
  repoPath: string;
  taskId: string;
}

/** A registered project with one commit and its checkout task. */
async function makeRepo(name: string): Promise<Fixture> {
  const repoPath = path.join(tempRoot, name);
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, 'README.md'), '# base\n', 'utf8');
  commit(repoPath, 'init');
  const { project } = await core!.projects.add(repoPath);
  return { repoPath, taskId: core!.tasks.ensureCheckout(project.id).id };
}

function statusFile(filePath: string, extra: Partial<GitFile> = {}): GitFile {
  return {
    path: filePath,
    oldPath: null,
    copied: false,
    indexStatus: ' ',
    worktreeStatus: 'M',
    conflict: false,
    staged: false,
    unstaged: true,
    untracked: false,
    additions: null,
    deletions: null,
    stagedAdditions: null,
    stagedDeletions: null,
    unstagedAdditions: null,
    unstagedDeletions: null,
    ...extra,
  };
}

beforeAll(() => {
  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
});

afterAll(() => {
  core?.close();
  // Windows may hold the SQLite or a git handle for a moment after the close.
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {
    // A leftover temp directory must not fail the suite.
  }
});

describe('chunkPaths', () => {
  it('splits a long list into chunks that fit the byte budget', () => {
    const paths = Array.from(
      { length: 400 },
      (_, index) => `src/very/deep/directory/number-${index}/file-${index}.ts`,
    );

    const chunks = chunkPaths(paths, 500);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toEqual(paths);
    for (const chunk of chunks) {
      const bytes = chunk.reduce((sum, entry) => sum + Buffer.byteLength(entry, 'utf8') + 1, 0);
      expect(bytes).toBeLessThanOrEqual(500);
    }
  });

  it('keeps a path that is longer than the whole budget in a chunk of its own', () => {
    const long = `dir/${'x'.repeat(200)}.txt`;

    expect(chunkPaths([long, 'a.txt'], 10)).toEqual([[long], ['a.txt']]);
  });

  it('returns no chunk for an empty selection', () => {
    expect(chunkPaths([])).toEqual([]);
  });
});

describe('capStatusFiles', () => {
  it('keeps the whole list when it fits', () => {
    const files = [statusFile('a.txt'), statusFile('b.txt')];

    const capped = capStatusFiles(files, 5);

    expect(capped.truncated).toBe(false);
    expect(capped.files).toEqual(files);
  });

  it('truncates above the cap and says so', () => {
    const files = [statusFile('a.txt'), statusFile('b.txt'), statusFile('c.txt')];

    const capped = capStatusFiles(files, 2);

    expect(capped.truncated).toBe(true);
    expect(capped.files.map((file) => file.path)).toEqual(['a.txt', 'b.txt']);
  });

  it('never drops a conflict, even when it sorts behind the cap', () => {
    const files = [
      statusFile('a.txt'),
      statusFile('b.txt'),
      statusFile('c.txt'),
      statusFile('z-conflict.txt', { conflict: true, indexStatus: 'U', worktreeStatus: 'U' }),
    ];

    const capped = capStatusFiles(files, 2);

    expect(capped.truncated).toBe(true);
    // The conflict is kept first, then the cap is filled from the sorted rest.
    expect(capped.files.map((file) => file.path)).toEqual(['z-conflict.txt', 'a.txt']);
  });

  it('is exported with the documented caps', () => {
    expect(MAX_STATUS_FILES).toBe(2000);
    expect(MAX_NUMSTAT_FILES).toBe(500);
    expect(MAX_WHOLE_DIFF_FILES).toBe(200);
  });
});

describe('status fields', () => {
  it('reports totalFiles and truncated for a small change set', async () => {
    const { repoPath, taskId } = await makeRepo('status-fields');
    writeFileSync(path.join(repoPath, 'a.txt'), 'a\n', 'utf8');
    writeFileSync(path.join(repoPath, 'b.txt'), 'b\n', 'utf8');

    const status = await core!.git.status(taskId);

    expect(status.totalFiles).toBe(2);
    expect(status.truncated).toBe(false);
    expect(status.files.map((file) => file.path)).toEqual(['a.txt', 'b.txt']);
  });
});

describe('readStatusWithCounts', () => {
  it('skips numstat and untracked counting for a clean repository', async () => {
    const { taskId } = await makeRepo('clean-counts');

    const status = await core!.git.statusWithCounts(taskId);

    expect(status.files).toEqual([]);
    expect(status.totalFiles).toBe(0);
    expect(status.countsOmitted).toBe(false);
  });

  it('counts a small change set and marks the counts as present', async () => {
    const { repoPath, taskId } = await makeRepo('small-counts');
    writeFileSync(path.join(repoPath, 'README.md'), '# base\nmore\n', 'utf8');
    writeFileSync(path.join(repoPath, 'new.txt'), 'one\ntwo\n', 'utf8');

    const status = await core!.git.statusWithCounts(taskId);
    const byPath = new Map(status.files.map((file) => [file.path, file]));

    expect(status.countsOmitted).toBe(false);
    expect(byPath.get('README.md')).toMatchObject({ additions: 1, deletions: 0 });
    expect(byPath.get('new.txt')).toMatchObject({ additions: 2, deletions: 0 });
  });

  it('omits counts above the numstat threshold', async () => {
    const { repoPath, taskId } = await makeRepo('many-counts');
    for (let index = 0; index <= MAX_NUMSTAT_FILES; index += 1) {
      writeFileSync(path.join(repoPath, `file-${index}.txt`), `${index}\n`, 'utf8');
    }

    const status = await core!.git.statusWithCounts(taskId);

    expect(status.totalFiles).toBe(MAX_NUMSTAT_FILES + 1);
    // Below the status cap, so the file list itself is complete.
    expect(status.truncated).toBe(false);
    expect(status.files).toHaveLength(MAX_NUMSTAT_FILES + 1);
    expect(status.countsOmitted).toBe(true);
    for (const file of status.files) {
      expect(file.additions).toBeNull();
      expect(file.deletions).toBeNull();
      expect(file.unstagedAdditions).toBeNull();
    }
  });
});

describe('operationStatus', () => {
  it('reports nothing in progress for a clean repository', async () => {
    const { taskId } = await makeRepo('clean-operation');

    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: null,
      conflicts: [],
    });
  });

  it('reports no conflicts for an unborn repository', async () => {
    const { repoPath, taskId } = await makeRepo('unborn-operation');
    // Nest registers projects only once they have a commit, so the commit is
    // dropped again to leave an unborn branch and an empty index.
    git(['update-ref', '-d', 'refs/heads/main'], repoPath);
    git(['rm', '-r', '--cached', '--quiet', '--', '.'], repoPath);
    rmSync(path.join(repoPath, 'README.md'), { force: true });

    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: null,
      conflicts: [],
    });
  });

  it('lists unmerged paths once each, read from the index', async () => {
    const { repoPath, taskId } = await makeRepo('conflicted-operation');
    git(['checkout', '-q', '-b', 'side'], repoPath);
    writeFileSync(path.join(repoPath, 'app.txt'), 'side\n', 'utf8');
    commit(repoPath, 'side');
    git(['checkout', '-q', 'main'], repoPath);
    writeFileSync(path.join(repoPath, 'app.txt'), 'main\n', 'utf8');
    commit(repoPath, 'main');
    tryGit(['merge', '--no-ff', 'side'], repoPath);

    // Three index entries (stages 1..3) describe one conflicted path.
    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: 'merge',
      conflicts: ['app.txt'],
    });
  });
});

describe('whole-tree diff guard', () => {
  it(
    'refuses a whole-tree diff above the limit but still diffs one file',
    async () => {
      const { repoPath, taskId } = await makeRepo('huge-diff');
      for (let index = 0; index <= MAX_WHOLE_DIFF_FILES; index += 1) {
        writeFileSync(path.join(repoPath, `file-${index}.txt`), `${index}\n`, 'utf8');
      }

      const whole = await core!.git.diff(taskId);

      expect(whole.truncated).toBe(true);
      expect(whole.totalFiles).toBe(MAX_WHOLE_DIFF_FILES + 1);
      expect(whole.files).toEqual([]);

      const single = await core!.git.diff(taskId, { path: 'file-0.txt' });

      expect(single.truncated).toBeUndefined();
      expect(single.files.map((file) => file.path)).toEqual(['file-0.txt']);
    },
    HEAVY_FIXTURE_TIMEOUT_MS,
  );

  it(
    'stages a selection that spans more than one argv chunk',
    async () => {
      const { repoPath, taskId } = await makeRepo('batched-stage');
      const names = Array.from(
        { length: 400 },
        (_, index) => `nested/directory/number-${index}/file-with-a-long-name-${index}.txt`,
      );
      for (const name of names) {
        const target = path.join(repoPath, name);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, `${name}\n`, 'utf8');
      }

      const status = await core!.git.stage(taskId, names);

      expect(status.totalFiles).toBe(names.length);
      expect(status.files.every((file) => file.staged)).toBe(true);
      expect(chunkPaths(names).length).toBeGreaterThan(1);
    },
    HEAVY_FIXTURE_TIMEOUT_MS,
  );

  it(
    'counts the whole change set even when the status list is capped',
    async () => {
      const { repoPath, taskId } = await makeRepo('truncated-diff');
      // More entries than the status cap, so the list is a prefix and only the
      // counts can tell the whole change set.
      const names = Array.from(
        { length: MAX_STATUS_FILES + 100 },
        (_, index) => `bulk-${String(index).padStart(4, '0')}.txt`,
      );
      for (const name of names) writeFileSync(path.join(repoPath, name), `${name}\n`, 'utf8');

      const status = await core!.git.status(taskId);
      expect(status.truncated).toBe(true);
      expect(status.totalFiles).toBe(names.length);
      expect(status.files).toHaveLength(MAX_STATUS_FILES);

      const unstaged = await core!.git.diff(taskId, { mode: 'unstaged' });
      expect(unstaged).toMatchObject({ truncated: true, totalFiles: names.length, files: [] });

      const both = await core!.git.diff(taskId, { mode: 'both' });
      expect(both).toMatchObject({ truncated: true, totalFiles: names.length, files: [] });

      // An untracked file past the cap is still diffed on its own.
      const last = names[names.length - 1] ?? '';
      const single = await core!.git.diff(taskId, { path: last });
      expect(single.truncated).toBeUndefined();
      expect(single.files.map((file) => file.path)).toEqual([last]);

      // Staging the whole set keeps the staged count exact: it is asked from git
      // itself, never from the capped status list.
      await core!.git.stage(taskId, names);
      const staged = await core!.git.diff(taskId, { mode: 'staged' });
      expect(staged).toMatchObject({ truncated: true, totalFiles: names.length, files: [] });

      // Three partially staged files add one worktree entry each on top.
      for (const name of names.slice(0, 3)) {
        writeFileSync(path.join(repoPath, name), 'changed\n', 'utf8');
      }
      const mixed = await core!.git.diff(taskId, { mode: 'both' });
      expect(mixed).toMatchObject({
        truncated: true,
        totalFiles: names.length + 3,
        files: [],
      });

      const stagedOnly = await core!.git.diff(taskId, { mode: 'staged' });
      expect(stagedOnly.totalFiles).toBe(names.length);
    },
    HEAVY_FIXTURE_TIMEOUT_MS,
  );
});
