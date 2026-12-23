import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GitFile, GitStatus } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import {
  MAX_NUMSTAT_FILES,
  MAX_STATUS_FILES,
  MAX_WHOLE_DIFF_FILES,
  capStatusFiles,
  chunkPaths,
  selectStatusFiles,
} from '../src/services/git.js';
import './gitEnv.js';

/**
 * Bytes every file was asked to read, keyed by resolved path. `open` and
 * `readFile` are wrapped and the real implementation still does the work, so a
 * test can prove a huge file is never loaded instead of trusting a code path.
 */
const readBytes = vi.hoisted(() => new Map<string, number>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const { resolve } = await import('node:path');
  type Handle = import('node:fs/promises').FileHandle;
  const realOpen = actual.open as unknown as (target: string, flags?: string) => Promise<Handle>;
  const keyOf = (target: string): string => {
    const resolved = resolve(target);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const record = (target: string, bytes: number): void => {
    const key = keyOf(target);
    readBytes.set(key, (readBytes.get(key) ?? 0) + bytes);
  };
  const open = (async (target: string, flags?: string) => {
    const handle = await realOpen(target, flags);
    const key = keyOf(target);
    if (!readBytes.has(key)) readBytes.set(key, 0);
    const realRead = handle.read.bind(handle) as unknown as (
      ...args: unknown[]
    ) => Promise<{ bytesRead: number }>;
    handle.read = (async (...args: unknown[]) => {
      const result = await realRead(...args);
      record(target, result.bytesRead);
      return result;
    }) as unknown as typeof handle.read;
    return handle;
  }) as unknown as typeof actual.open;
  // A whole-file read is recorded too, so a regression back to it is caught.
  const realReadFile = actual.readFile as unknown as (
    target: string,
    options?: unknown,
  ) => Promise<unknown>;
  const readFile = (async (target: string, options?: unknown) => {
    const data = await realReadFile(target, options);
    const size =
      typeof data === 'string' ? Buffer.byteLength(data) : Buffer.isBuffer(data) ? data.length : 0;
    record(target, size);
    return data;
  }) as unknown as typeof actual.readFile;
  return { ...actual, default: actual, open, readFile };
});

/** The 8000 bytes git sniffs for the NUL byte that makes a file binary. */
const SNIFF_BYTES = 8000;
/** The 1 MB cap an untracked file must stay below to reach the diff. */
const UNTRACKED_CAP_BYTES = 1024 * 1024;

/** Bytes read from `target` so far, or 0 when it was never read or opened. */
function readTotal(target: string): number {
  const resolved = path.resolve(target);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return readBytes.get(key) ?? 0;
}

/** Forgets what `target` read so far, so one call can be measured on its own. */
function resetReadTotal(target: string): void {
  const resolved = path.resolve(target);
  readBytes.delete(process.platform === 'win32' ? resolved.toLowerCase() : resolved);
}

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

/** Status entries by path, for the assertions that read one row. */
function byPath(status: GitStatus): Map<string, GitFile> {
  return new Map(status.files.map((file) => [file.path, file]));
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

describe('selectStatusFiles', () => {
  it('keeps exactly what a full sort plus the cap keeps', () => {
    // The pseudo-random stride scatters the entries, so nothing but the selector
    // can be holding their order.
    const files = Array.from({ length: 3000 }, (_, index) =>
      statusFile(`dir-${String((index * 7919) % 3000).padStart(4, '0')}/file.txt`),
    );
    const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const selected = selectStatusFiles(files, 500);
    const capped = capStatusFiles(sorted, 500);

    expect(selected.truncated).toBe(true);
    expect(selected.files.map((file) => file.path)).toEqual(capped.files.map((file) => file.path));
  });

  it('keeps every conflict even when it sorts behind the cap', () => {
    const files = [
      statusFile('a.txt'),
      statusFile('b.txt'),
      statusFile('c.txt'),
      statusFile('z-conflict.txt', { conflict: true, indexStatus: 'U', worktreeStatus: 'U' }),
    ];

    const selected = selectStatusFiles(files, 2);

    expect(selected.truncated).toBe(true);
    expect(selected.files.map((file) => file.path)).toEqual(['z-conflict.txt', 'a.txt']);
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

describe('untracked line counts', () => {
  it('does not re-read an unchanged untracked file', async () => {
    const { repoPath, taskId } = await makeRepo('untracked-cache');
    const first = path.join(repoPath, 'first.txt');
    const second = path.join(repoPath, 'second.txt');
    writeFileSync(first, 'one\ntwo\nthree\n', 'utf8');
    writeFileSync(second, 'a\nb\n', 'utf8');

    const before = byPath(await core!.git.statusWithCounts(taskId));
    const readBefore = readTotal(first) + readTotal(second);
    expect(readBefore).toBeGreaterThan(0);
    expect(before.get('first.txt')).toMatchObject({ additions: 3, unstagedAdditions: 3 });
    expect(before.get('second.txt')).toMatchObject({ additions: 2, unstagedAdditions: 2 });

    const after = byPath(await core!.git.statusWithCounts(taskId));

    // The size and the mtime still match the memo, so neither file is read again.
    expect(readTotal(first) + readTotal(second)).toBe(readBefore);
    expect(after.get('first.txt')).toMatchObject({ additions: 3, unstagedAdditions: 3 });
    expect(after.get('second.txt')).toMatchObject({ additions: 2, unstagedAdditions: 2 });
  });

  it('counts a changed untracked file again', async () => {
    const { repoPath, taskId } = await makeRepo('untracked-cache-changed');
    const file = path.join(repoPath, 'notes.txt');
    writeFileSync(file, 'one\ntwo\n', 'utf8');
    expect(byPath(await core!.git.statusWithCounts(taskId)).get('notes.txt')).toMatchObject({
      additions: 2,
    });

    // A different size misses the memo even inside one mtime tick.
    writeFileSync(file, 'one\ntwo\nthree\nfour\nfive\n', 'utf8');
    expect(byPath(await core!.git.statusWithCounts(taskId)).get('notes.txt')).toMatchObject({
      additions: 5,
      unstagedAdditions: 5,
    });
  });
});

describe('operationStatus', () => {
  it('reports nothing in progress for a clean repository', async () => {
    const { taskId } = await makeRepo('clean-operation');

    expect(await core!.git.operationStatus(taskId)).toEqual({
      operation: null,
      conflicts: [],
      resolved: [],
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
      resolved: [],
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
      resolved: [],
    });
  });
});

describe('single-file diff', () => {
  it(
    'answers one path without reading the whole change set',
    async () => {
      const { repoPath, taskId } = await makeRepo('single-file-diff');
      writeFileSync(path.join(repoPath, 'tracked.txt'), 'one\n', 'utf8');
      commit(repoPath, 'tracked');
      writeFileSync(path.join(repoPath, 'tracked.txt'), 'one\ntwo\n', 'utf8');
      // More changes than the whole-tree guard allows, none of them this path.
      for (let index = 0; index <= MAX_WHOLE_DIFF_FILES; index += 1) {
        writeFileSync(path.join(repoPath, `bulk-${index}.txt`), `${index}\n`, 'utf8');
      }

      const diff = await core!.git.diff(taskId, { mode: 'unstaged', path: 'tracked.txt' });

      expect(diff.truncated).toBeUndefined();
      expect(diff.files.map((file) => `${file.path}:${file.status}:${file.staged}`)).toEqual([
        'tracked.txt:modified:false',
      ]);
      // The working file is read once: the count comes from that same read.
      expect(diff.files[0]).toMatchObject({ additions: 1, worktreeLineCount: 2 });
    },
    HEAVY_FIXTURE_TIMEOUT_MS,
  );

  it('adds an untracked file at the root and inside a new directory', async () => {
    const { repoPath, taskId } = await makeRepo('single-untracked');
    writeFileSync(path.join(repoPath, 'root.txt'), 'root\n', 'utf8');
    mkdirSync(path.join(repoPath, 'new dir', 'inner'), { recursive: true });
    writeFileSync(path.join(repoPath, 'new dir', 'inner', 'deep.txt'), 'deep\n', 'utf8');

    const root = await core!.git.diff(taskId, { path: 'root.txt' });
    expect(root.files.map((file) => `${file.path}:${file.status}:${file.additions}`)).toEqual([
      'root.txt:added:1',
    ]);

    // The status reports one `new dir/` entry; the diff still reaches the file.
    const deep = await core!.git.diff(taskId, { path: 'new dir/inner/deep.txt' });
    expect(deep.files.map((file) => file.path)).toEqual(['new dir/inner/deep.txt']);

    // A directory pathspec names no file of its own, so its children are listed.
    const dir = await core!.git.diff(taskId, { path: 'new dir/' });
    expect(dir.files.map((file) => file.path)).toEqual(['new dir/inner/deep.txt']);
  });

  it('answers an unchanged path with no files', async () => {
    const { taskId } = await makeRepo('single-unchanged');

    const diff = await core!.git.diff(taskId, { mode: 'base', path: 'README.md' });

    expect(diff.files).toEqual([]);
    expect(diff.descriptor).toMatchObject({ mode: 'base', anchorSide: 'worktree' });
  });
});

describe('diff edit refusals', () => {
  it('keeps the exact code of every refused edit', async () => {
    const { repoPath, taskId } = await makeRepo('edit-refusals');
    writeFileSync(path.join(repoPath, 'text.txt'), 'one\n', 'utf8');
    writeFileSync(path.join(repoPath, 'binary.bin'), Buffer.from([1, 0, 2]), 'utf8');
    writeFileSync(path.join(repoPath, 'gone.txt'), 'gone\n', 'utf8');
    writeFileSync(path.join(repoPath, 'big.txt'), 'small\n', 'utf8');
    commit(repoPath, 'files');

    writeFileSync(path.join(repoPath, 'text.txt'), 'one\ntwo\n', 'utf8');
    writeFileSync(path.join(repoPath, 'binary.bin'), Buffer.from([1, 0, 3]));
    rmSync(path.join(repoPath, 'gone.txt'));
    writeFileSync(path.join(repoPath, 'big.txt'), `${'x'.repeat(600 * 1024)}\n`, 'utf8');
    writeFileSync(path.join(repoPath, 'staged.txt'), 'staged\n', 'utf8');
    git(['add', '--', 'staged.txt'], repoPath);
    writeFileSync(path.join(repoPath, 'untracked.txt'), 'untracked\n', 'utf8');
    writeFileSync(path.join(repoPath, 'untracked.bin'), Buffer.from([0, 1]));

    /** The snapshot of an editable file, or the code of the refusal. */
    const edit = async (filePath: string, mode: 'unstaged' | 'both' | 'base' = 'both') =>
      core!.git.readDiffEdit(taskId, filePath, mode).then(
        (snapshot) => ({ snapshot, code: undefined }),
        (error: { code?: string }) => ({ snapshot: undefined, code: error.code }),
      );

    // A modified text file opens with the index as its baseline...
    expect(await edit('text.txt')).toMatchObject({
      snapshot: { text: 'one\ntwo\n', originalText: 'one\n' },
    });
    // ...and an untracked one against an empty baseline.
    expect(await edit('untracked.txt')).toMatchObject({
      snapshot: { text: 'untracked\n', originalText: '' },
    });
    // In base mode a staged-only file is compared with the base ref.
    expect(await edit('staged.txt', 'base')).toMatchObject({
      snapshot: { text: 'staged\n', originalText: '' },
    });

    // Everything else keeps the code it answered before this shortcut existed.
    for (const refused of ['binary.bin', 'gone.txt', 'staged.txt', 'README.md', 'untracked.bin']) {
      expect(await edit(refused)).toMatchObject({ code: 'diff_edit_unavailable' });
    }
    expect(await edit('big.txt')).toMatchObject({ code: 'diff_edit_too_large' });
  });

  it('refuses a conflicted file before anything else', async () => {
    const { repoPath, taskId } = await makeRepo('edit-conflict');
    writeFileSync(path.join(repoPath, 'app.txt'), 'base\n', 'utf8');
    commit(repoPath, 'base');
    git(['checkout', '-q', '-b', 'side'], repoPath);
    writeFileSync(path.join(repoPath, 'app.txt'), 'side\n', 'utf8');
    commit(repoPath, 'side');
    git(['checkout', '-q', 'main'], repoPath);
    writeFileSync(path.join(repoPath, 'app.txt'), 'main\n', 'utf8');
    commit(repoPath, 'main');
    tryGit(['merge', '--no-ff', 'side'], repoPath);

    for (const mode of ['both', 'unstaged', 'base'] as const) {
      await expect(core!.git.readDiffEdit(taskId, 'app.txt', mode)).rejects.toMatchObject({
        code: 'diff_edit_conflict',
      });
    }
  });

  it('answers a conflict before a base ref that cannot be resolved', async () => {
    const { repoPath, taskId } = await makeRepo('edit-conflict-unborn');
    // A repository without a commit cannot resolve a base ref at all; the
    // unmerged entries are written straight into the index.
    git(['update-ref', '-d', 'refs/heads/main'], repoPath);
    git(['rm', '-r', '--cached', '--quiet', '--', '.'], repoPath);
    rmSync(path.join(repoPath, 'README.md'), { force: true });
    const blobs = ['base\n', 'ours\n', 'theirs\n'].map((content) =>
      execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: repoPath,
        input: content,
        encoding: 'utf8',
        windowsHide: true,
      }).trim(),
    );
    execFileSync('git', ['update-index', '--index-info'], {
      cwd: repoPath,
      input: blobs.map((sha, index) => `100644 ${sha} ${index + 1}\tapp.txt\n`).join(''),
      encoding: 'utf8',
      windowsHide: true,
    });

    // The base ref fails on its own for any other path in this repository...
    await expect(core!.git.readDiffEdit(taskId, 'README.md', 'base')).rejects.toMatchObject({
      code: 'no_head',
    });
    // ...and the unmerged path is still reported as the conflict it is.
    await expect(core!.git.readDiffEdit(taskId, 'app.txt', 'base')).rejects.toMatchObject({
      code: 'diff_edit_conflict',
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

describe('untracked file reads', () => {
  it('skips an oversized untracked file without reading it whole', async () => {
    const { repoPath, taskId } = await makeRepo('oversized-untracked');
    const huge = path.join(repoPath, 'huge.log');
    writeFileSync(huge, 'dump\n'.repeat(300_000), 'utf8');
    writeFileSync(path.join(repoPath, 'small.txt'), 'one\ntwo\n', 'utf8');

    const status = await core!.git.statusWithCounts(taskId);
    const byPath = new Map(status.files.map((file) => [file.path, file]));

    expect(byPath.get('huge.log')).toMatchObject({ untracked: true, additions: null });
    // The file below the cap still reports its lines.
    expect(byPath.get('small.txt')).toMatchObject({ additions: 2 });
    // The size comes from `stat`, so a 1.5 MB dump never reaches memory.
    expect(readTotal(huge)).toBeLessThanOrEqual(SNIFF_BYTES);

    resetReadTotal(huge);
    const diff = await core!.git.diff(taskId, { path: 'huge.log' });
    expect(diff.files).toEqual([]);
    // Not even opened again: the stat in the status read answered it.
    expect(readTotal(huge)).toBe(0);
  });

  it('skips a binary untracked file at the first NUL byte', async () => {
    const { repoPath, taskId } = await makeRepo('binary-untracked');
    const binary = path.join(repoPath, 'blob.bin');
    // The NUL byte sits inside the sniff window, so the rest must stay unread.
    const bytes = Buffer.alloc(500_000, 0x41);
    bytes[100] = 0;
    writeFileSync(binary, bytes);

    const status = await core!.git.statusWithCounts(taskId);

    expect(status.files.map((file) => [file.path, file.additions])).toEqual([['blob.bin', null]]);
    expect(readTotal(binary)).toBeLessThanOrEqual(SNIFF_BYTES);

    // The sniff window is read once; the rest of the binary is never touched.
    resetReadTotal(binary);
    const diff = await core!.git.diff(taskId, { path: 'blob.bin' });
    expect(diff.files).toEqual([]);
    expect(readTotal(binary)).toBeLessThanOrEqual(SNIFF_BYTES);
  });

  it('reads a text file under the cap once and counts its lines', async () => {
    const { repoPath, taskId } = await makeRepo('text-untracked');
    const text = path.join(repoPath, 'notes.txt');
    writeFileSync(text, 'first\nsecond\n', 'utf8');

    const status = await core!.git.statusWithCounts(taskId);

    expect(status.files.map((file) => [file.path, file.additions])).toEqual([['notes.txt', 2]]);
    expect(readTotal(text)).toBe(Buffer.byteLength('first\nsecond\n'));
  });

  it('counts the lines of every line-ending shape', async () => {
    const cases: [string, number][] = [
      ['', 0],
      ['\n', 0],
      ['\r\n', 0],
      ['a', 1],
      ['a\n', 1],
      ['a\r\n', 1],
      ['a\nb', 2],
      ['a\r\nb', 2],
      ['a\r\nb\r\n', 2],
      ['a\rb', 1],
      ['\n\n', 2],
    ];
    const { repoPath, taskId } = await makeRepo('line-counts');
    cases.forEach(([content], index) => {
      writeFileSync(path.join(repoPath, `counted-${index}.txt`), content, 'utf8');
    });

    const status = await core!.git.statusWithCounts(taskId);
    const byPath = new Map(status.files.map((file) => [file.path, file.additions]));

    cases.forEach(([, lines], index) => {
      expect(byPath.get(`counted-${index}.txt`)).toBe(lines);
    });
  });
});

describe('untracked size cap', () => {
  it('counts a file under the cap and skips one above it', async () => {
    // The 1 MB cap is asserted through behavior: a file just under it is
    // counted, one just above it is not.
    const { repoPath, taskId } = await makeRepo('cap-edge');
    const under = path.join(repoPath, 'under.txt');
    const over = path.join(repoPath, 'over.txt');
    writeFileSync(under, 'x'.repeat(UNTRACKED_CAP_BYTES - 1), 'utf8');
    writeFileSync(over, 'x'.repeat(UNTRACKED_CAP_BYTES + 1), 'utf8');

    const status = await core!.git.statusWithCounts(taskId);
    const byPath = new Map(status.files.map((file) => [file.path, file.additions]));

    expect(byPath.get('under.txt')).toBe(1);
    expect(byPath.get('over.txt')).toBeNull();
    expect(readTotal(under)).toBe(UNTRACKED_CAP_BYTES - 1);
    expect(readTotal(over)).toBe(0);
  });
});
