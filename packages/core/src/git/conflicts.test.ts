import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  parseConflictBlocks,
  type ConflictBlock,
  type ConflictReadResult,
  type ConflictUnsupportedReason,
} from '@nest/shared';
import { createCore, type Core } from '../index.js';
import { detectOperation, summarizeConflictMarkers } from './conflicts.js';

/**
 * Every git child the conflict code spawns is recorded here, so a test can
 * prove a read asked git once (or not at all) instead of trusting the flow.
 * The wrappers keep the real implementation.
 */
const gitCalls = vi.hoisted(() => ({ calls: [] as string[][] }));

vi.mock('./exec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./exec.js')>();
  return {
    ...actual,
    git: (...args: Parameters<typeof actual.git>) => {
      gitCalls.calls.push(args[1]);
      return actual.git(...args);
    },
    gitRead: (...args: Parameters<typeof actual.gitRead>) => {
      gitCalls.calls.push(args[1]);
      return actual.gitRead(...args);
    },
    gitReadOrNull: (...args: Parameters<typeof actual.gitReadOrNull>) => {
      gitCalls.calls.push(args[1]);
      return actual.gitReadOrNull(...args);
    },
    gitOrNull: (...args: Parameters<typeof actual.gitOrNull>) => {
      gitCalls.calls.push(args[1]);
      return actual.gitOrNull(...args);
    },
    gitBuffer: (...args: Parameters<typeof actual.gitBuffer>) => {
      gitCalls.calls.push(args[1]);
      return actual.gitBuffer(...args);
    },
  };
});

// realpath expands Windows 8.3 names (RUNNER~1) so git output and the task
// workspace path are the same string.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-conflicts-')));
const WINDOWS = process.platform === 'win32';

let core: Core;

beforeAll(() => {
  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

function git(cwd: string, args: string[], input?: Buffer | string): string {
  const result = execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    windowsHide: true,
    ...(input === undefined ? {} : { input }),
  });
  return result.replace(/\r\n/g, '\n').trim();
}

/** Git commands that may legitimately fail (an expected merge conflict). */
function tryGit(cwd: string, args: string[], input?: Buffer | string): string {
  try {
    return git(cwd, args, input);
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string };
    return `${failed.stdout ?? ''}${failed.stderr ?? ''}`.replace(/\r\n/g, '\n').trim();
  }
}

function gitWithInput(cwd: string, args: string[], input: string | Buffer): string {
  return execFileSync('git', args, { cwd, input, encoding: 'utf8', windowsHide: true }).trim();
}

function initRepo(name: string): string {
  const repo = path.join(tempRoot, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Nest Test']);
  git(repo, ['config', 'user.email', 'nest-test@example.com']);
  // Line endings are part of what is asserted here, so git must not rewrite them.
  git(repo, ['config', 'core.autocrlf', 'false']);
  return repo;
}

function file(repo: string, name: string): string {
  return path.join(repo, name);
}

function write(repo: string, name: string, content: string | Uint8Array): void {
  const target = file(repo, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function read(repo: string, name: string): string {
  return readFileSync(file(repo, name), 'utf8');
}

function readBytes(repo: string, name: string): Buffer {
  return readFileSync(file(repo, name));
}

function commitAll(repo: string, message: string): void {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', message]);
}

/** The merge is expected to stop on a conflict; its output is not the subject. */
function conflictingMerge(repo: string, branch = 'other'): string {
  return tryGit(repo, ['merge', branch]);
}

/** Registers the repository and returns the main checkout task id. */
async function register(repo: string): Promise<string> {
  const { project } = await core.projects.add(repo);
  return core.tasks.ensureCheckout(project.id).id;
}

interface Fixture {
  repo: string;
  taskId: string;
}

/**
 * One repository per case: the merge and rebase states are exclusive, so tests
 * never share a workspace. The seed file keeps history non-empty, which is what
 * `projects.add` requires.
 */
async function fixtureWith(name: string, paths: string[]): Promise<Fixture> {
  const repo = initRepo(name);
  for (const target of paths) write(repo, target, 'seed\n');
  commitAll(repo, 'seed');
  return { repo, taskId: await register(repo) };
}

type FullConflictRead = Extract<ConflictReadResult, { supported: true; unchanged: false }>;

function supported(result: ConflictReadResult): FullConflictRead {
  if (!result.supported) throw new Error(`expected a supported conflict, got ${result.reason}`);
  if (result.unchanged !== false) throw new Error('expected a full conflict read');
  return result;
}

/** The answer carries no blocks any more; tests parse its text like the UI. */
function blocksOf(result: FullConflictRead): ConflictBlock[] {
  return parseConflictBlocks(result.text, result.markerLength).blocks;
}

function unsupportedReason(result: ConflictReadResult): ConflictUnsupportedReason {
  if (result.supported) throw new Error('expected an unsupported conflict');
  return result.reason;
}

function entryStages(repo: string, name: string): Array<{ stage: number; mode: string }> {
  const raw = git(repo, ['ls-files', '--stage', '-z', '--', name]);
  return raw
    .split('\0')
    .filter(Boolean)
    .map((record) => {
      const meta = record.slice(0, record.indexOf('\t')).split(' ');
      return { stage: Number(meta[2]), mode: meta[0] ?? '' };
    });
}

/** A file with two separate changed regions, so a merge produces two blocks. */
const MERGE_SEED = 'header\none\nmiddle\ntwo\nfooter\n';
const MERGE_OTHER = 'header\nother one\nmiddle\nother two\nfooter\n';
const MERGE_CURRENT = 'header\nmain one\nmiddle\nmain two\nfooter\n';

async function twoBlockMerge(name: string, conflictStyle?: 'diff3'): Promise<Fixture> {
  const repo = initRepo(name);
  if (conflictStyle) git(repo, ['config', 'merge.conflictStyle', conflictStyle]);
  write(repo, 'src/app.txt', MERGE_SEED);
  commitAll(repo, 'seed');
  git(repo, ['checkout', '-q', '-B', 'other']);
  write(repo, 'src/app.txt', MERGE_OTHER);
  commitAll(repo, 'other');
  git(repo, ['checkout', '-q', 'main']);
  write(repo, 'src/app.txt', MERGE_CURRENT);
  commitAll(repo, 'main');
  conflictingMerge(repo);
  return { repo, taskId: await register(repo) };
}

describe('detectOperation', () => {
  it('reports the operation a linked worktree is in, not the main checkout', async () => {
    const { repo, taskId } = await twoBlockMerge('detect-merge');
    expect(await detectOperation(repo)).toMatchObject({
      operation: 'merge',
      currentRoleLabel: 'Current (HEAD)',
      incomingRoleLabel: 'Incoming (merged)',
    });

    // A linked worktree keeps its merge state under .git/worktrees/<name>, so a
    // hand-joined `.git/MERGE_HEAD` would miss it. The main checkout is not
    // unmerged at the same time.
    const worktree = path.join(tempRoot, 'detect-worktree');
    git(repo, ['worktree', 'add', '-q', '-b', 'side', worktree, 'main']);
    write(worktree, 'src/app.txt', 'header\nside one\nmiddle\nside two\nfooter\n');
    git(worktree, ['add', '-A']);
    git(worktree, ['commit', '-m', 'side']);
    tryGit(worktree, ['merge', 'other']);
    expect((await detectOperation(worktree)).operation).toBe('merge');
    expect((await detectOperation(repo)).operation).toBe('merge');

    // The checkout task and the linked worktree both resolve their own git dir.
    expect(taskId).toBeTruthy();
    git(repo, ['merge', '--abort']);
    expect((await detectOperation(repo)).operation).toBe('other');
  });

  it('reports a rebase and never calls a side "my branch"', async () => {
    const { repo, taskId } = await fixtureWith('detect-rebase', ['f.txt']);
    git(repo, ['checkout', '-q', '-B', 'topic']);
    write(repo, 'f.txt', 'topic\n');
    commitAll(repo, 'topic');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, 'f.txt', 'main\n');
    commitAll(repo, 'main');
    tryGit(repo, ['rebase', 'main', 'topic']);

    const info = await detectOperation(repo);
    expect(info.operation).toBe('rebase');
    expect(info.currentRoleLabel).toBe('Current (onto / upstream)');
    expect(info.incomingRoleLabel).toBe('Incoming (rebased commit)');
    expect(`${info.currentRoleLabel} ${info.incomingRoleLabel}`.toLowerCase()).not.toContain(
      'my branch',
    );

    const result = supported(await core.git.readConflict(taskId, 'f.txt'));
    expect(result.snapshot.operation).toBe('rebase');
    expect(result.snapshot.currentRoleLabel).toBe('Current (onto / upstream)');
    expect(result.snapshot.incomingRoleLabel).toBe('Incoming (rebased commit)');
    expect(blocksOf(result)).toHaveLength(1);

    // Git keeps `REBASE_HEAD` after a continued rebase; that leftover is not an
    // operation, so the workspace is not reported as stuck in a rebase.
    write(repo, 'f.txt', 'resolved\n');
    git(repo, ['add', '-A']);
    git(repo, ['-c', 'core.editor=true', 'rebase', '--continue']);
    expect((await detectOperation(repo)).operation).toBe('other');
  });

  it('resolves the git dir from a nested subdirectory of the repository', async () => {
    const { repo } = await twoBlockMerge('detect-subdir');
    const nested = file(repo, 'src');
    mkdirSync(path.join(nested, 'deep'), { recursive: true });

    // `.git` is in the parent here, so the fast path finds nothing and git has
    // to answer with `--absolute-git-dir` instead.
    expect((await detectOperation(nested)).operation).toBe('merge');
    expect((await detectOperation(path.join(nested, 'deep'))).operation).toBe('merge');
    expect((await detectOperation(repo)).operation).toBe('merge');
  });

  it('detects the operation without spawning git for a repo or a linked worktree', async () => {
    const { repo } = await twoBlockMerge('detect-no-spawn');
    gitCalls.calls.length = 0;
    expect((await detectOperation(repo)).operation).toBe('merge');
    // A plain checkout reads its marker files straight from `.git`.
    expect(gitCalls.calls).toEqual([]);

    // A linked worktree reads the `gitdir:` line of its `.git` file, so it
    // spawns nothing either — and still sees its own merge state.
    const worktree = path.join(tempRoot, 'detect-no-spawn-worktree');
    git(repo, ['worktree', 'add', '-q', '-b', 'no-spawn-side', worktree, 'main']);
    write(worktree, 'src/app.txt', 'header\nside one\nmiddle\nside two\nfooter\n');
    git(worktree, ['add', '-A']);
    git(worktree, ['commit', '-m', 'side']);
    tryGit(worktree, ['merge', 'other']);
    gitCalls.calls.length = 0;
    expect((await detectOperation(worktree)).operation).toBe('merge');
    expect(gitCalls.calls).toEqual([]);
  });
});

describe('readConflict', () => {
  it('reads all three sides in one cat-file --batch child', async () => {
    const { taskId } = await twoBlockMerge('read-batched-sides');
    gitCalls.calls.length = 0;
    const result = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    expect(result.currentFileText).toBe(MERGE_CURRENT);
    expect(result.incomingFileText).toBe(MERGE_OTHER);
    expect(result.baseFileText).toBe(MERGE_SEED);

    // Three sides, one child: the reader no longer spawns one `cat-file -p` per
    // stage.
    expect(gitCalls.calls.filter((call) => call[0] === 'cat-file')).toEqual([
      ['cat-file', '--batch'],
    ]);
  });

  it('answers null for a binary or oversized side while the other sides decode', async () => {
    const repo = initRepo('read-batched-binary-side');
    write(repo, 'seed.txt', 'seed\n');
    commitAll(repo, 'seed');
    const baseOid = gitWithInput(repo, ['hash-object', '-w', '--stdin'], Buffer.from([0x00, 0x01]));
    const currentOid = gitWithInput(repo, ['hash-object', '-w', '--stdin'], 'main version\n');
    const incomingOid = gitWithInput(repo, ['hash-object', '-w', '--stdin'], 'other version\n');
    gitWithInput(
      repo,
      ['update-index', '--index-info'],
      `100644 ${baseOid} 1\tnotes.txt\n` +
        `100644 ${currentOid} 2\tnotes.txt\n` +
        `100644 ${incomingOid} 3\tnotes.txt\n`,
    );
    write(repo, 'notes.txt', '<<<<<<< HEAD\nmain version\n=======\nother version\n>>>>>>> other\n');
    const taskId = await register(repo);

    const result = supported(await core.git.readConflict(taskId, 'notes.txt'));
    // The working file and two sides are text; only the binary base is null.
    expect(result.currentFileText).toBe('main version\n');
    expect(result.incomingFileText).toBe('other version\n');
    expect(result.baseFileText).toBeNull();
    expect(blocksOf(result)).toHaveLength(1);
    expect(result).not.toHaveProperty('blocks');
  });

  it('answers null for a side above the size limit', async () => {
    const repo = initRepo('read-batched-large-side');
    write(repo, 'seed.txt', 'seed\n');
    commitAll(repo, 'seed');
    const huge = Buffer.alloc(2 * 1024 * 1024 + 1, 0x61);
    const baseOid = gitWithInput(repo, ['hash-object', '-w', '--stdin'], huge);
    const currentOid = gitWithInput(repo, ['hash-object', '-w', '--stdin'], 'main version\n');
    const incomingOid = gitWithInput(repo, ['hash-object', '-w', '--stdin'], 'other version\n');
    gitWithInput(
      repo,
      ['update-index', '--index-info'],
      `100644 ${baseOid} 1\tnotes.txt\n` +
        `100644 ${currentOid} 2\tnotes.txt\n` +
        `100644 ${incomingOid} 3\tnotes.txt\n`,
    );
    write(repo, 'notes.txt', '<<<<<<< HEAD\nmain version\n=======\nother version\n>>>>>>> other\n');
    const taskId = await register(repo);

    const result = supported(await core.git.readConflict(taskId, 'notes.txt'));
    expect(result.currentFileText).toBe('main version\n');
    expect(result.incomingFileText).toBe('other version\n');
    expect(result.baseFileText).toBeNull();
  });

  it('reads several diff3 blocks with base, current and incoming sides', async () => {
    const { repo, taskId } = await twoBlockMerge('read-diff3', 'diff3');
    const result = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    const { snapshot } = result;

    expect(snapshot).toMatchObject({
      taskId,
      path: 'src/app.txt',
      exists: true,
      eol: 'lf',
      hasBom: false,
      unmerged: true,
      operation: 'merge',
      currentRoleLabel: 'Current (HEAD)',
      incomingRoleLabel: 'Incoming (merged)',
    });
    expect(snapshot.fileHash).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshot.indexEntries.map((entry) => entry.stage)).toEqual([1, 2, 3]);
    expect(snapshot.indexEntries.every((entry) => entry.mode === '100644')).toBe(true);

    expect(result.markerLength).toBe(7);
    expect(result.text).not.toContain('\r');
    expect(blocksOf(result)).toHaveLength(2);

    const [first, second] = blocksOf(result);
    expect(first).toMatchObject({
      startLine: 2,
      currentText: 'main one\n',
      incomingText: 'other one\n',
      baseText: 'one\n',
      hasBase: true,
      ambiguous: false,
    });
    expect(second).toMatchObject({
      currentText: 'main two\n',
      incomingText: 'other two\n',
      baseText: 'two\n',
      hasBase: true,
    });

    // Each side is the whole file with the markers folded to that side.
    expect(result.currentFileText).toBe(MERGE_CURRENT);
    expect(result.incomingFileText).toBe(MERGE_OTHER);
    expect(result.baseFileText).toBe(MERGE_SEED);
    expect(git(repo, ['status', '--porcelain', '--', 'src/app.txt'])).toBe('UU src/app.txt');
  });

  it('uses the conflict-marker-size attribute of the path', async () => {
    const repo = initRepo('read-marker-size');
    write(repo, '.gitattributes', '*.txt conflict-marker-size=12\n');
    write(repo, 'notes.txt', 'a\nb\nc\n');
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, 'notes.txt', 'a\nother b\nc\n');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, 'notes.txt', 'a\nmain b\nc\n');
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    const result = supported(await core.git.readConflict(taskId, 'notes.txt'));
    expect(result.markerLength).toBe(12);
    expect(result.text).toContain('<<<<<<<<<<<< HEAD');
    expect(blocksOf(result)).toHaveLength(1);
    expect(blocksOf(result)[0]).toMatchObject({
      markerLength: 12,
      currentText: 'main b\n',
      incomingText: 'other b\n',
      // A two-way conflict has no base marker, even with a custom size.
      baseText: null,
      hasBase: false,
    });
  });

  it('reads an add/add conflict without a base side', async () => {
    const repo = initRepo('read-add-add');
    write(repo, 'seed.txt', 'seed\n');
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, 'added.txt', 'other version\nsecond line\n');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, 'added.txt', 'main version\nsecond line\n');
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    const result = supported(await core.git.readConflict(taskId, 'added.txt'));
    // Both sides added the file, so the index has stages 2 and 3 only.
    expect(result.snapshot.indexEntries.map((entry) => entry.stage)).toEqual([2, 3]);
    expect(result.baseFileText).toBeNull();
    expect(blocksOf(result)).toHaveLength(1);
    expect(blocksOf(result)[0]).toMatchObject({
      hasBase: false,
      baseText: null,
      currentText: 'main version\n',
      incomingText: 'other version\n',
    });
  });

  it('keeps the blocks of a file that was already partly resolved by hand', async () => {
    const repo = initRepo('read-partial');
    const seed = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
    const withEdits = (side: string): string =>
      seed
        .map((line, index) => {
          if (index === 1) return `${side} two`;
          if (index === 10) return `${side} eleven`;
          return line;
        })
        .join('\n')
        .concat('\n');

    write(repo, 'f.txt', `${seed.join('\n')}\n`);
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, 'f.txt', withEdits('other'));
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, 'f.txt', withEdits('main'));
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    const unresolved = supported(await core.git.readConflict(taskId, 'f.txt'));
    expect(blocksOf(unresolved)).toHaveLength(2);

    // The user resolved the first block in another editor and kept the second.
    const partiallyResolved = [
      ...seed.slice(0, 1),
      'resolved two',
      ...seed.slice(2, 10),
      '<<<<<<< HEAD',
      'main eleven',
      '=======',
      'other eleven',
      '>>>>>>> other',
      seed[11] ?? '',
      '',
    ].join('\n');
    write(repo, 'f.txt', partiallyResolved);

    const result = supported(await core.git.readConflict(taskId, 'f.txt'));
    expect(blocksOf(result)).toHaveLength(1);
    expect(blocksOf(result)[0]).toMatchObject({
      startLine: 11,
      currentText: 'main eleven\n',
      incomingText: 'other eleven\n',
    });
    expect(result.text).toContain('resolved two');
    expect(result.snapshot.unmerged).toBe(true);
  });

  it('reports a path that is not unmerged and a missing one as unsupported', async () => {
    const { taskId } = await fixtureWith('read-not-unmerged', ['clean.txt']);
    expect(unsupportedReason(await core.git.readConflict(taskId, 'clean.txt'))).toBe(
      'not_unmerged',
    );
    expect(unsupportedReason(await core.git.readConflict(taskId, 'absent.txt'))).toBe(
      'not_unmerged',
    );
  });

  it('reads a path with spaces and Cyrillic characters as a literal', async () => {
    const name = 'папка с пробелом/конфликт file.txt';
    const repo = initRepo('read-cyrillic');
    write(repo, name, 'one\ntwo\nthree\n');
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, name, 'one\nother two\nthree\n');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, name, 'one\nmain two\nthree\n');
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    const result = supported(await core.git.readConflict(taskId, name));
    expect(result.snapshot.path).toBe(name);
    expect(blocksOf(result)).toHaveLength(1);
    expect(blocksOf(result)[0]?.currentText).toBe('main two\n');
    expect(blocksOf(result)[0]?.incomingText).toBe('other two\n');
  });

  it('reports binary, invalid UTF-8, modify/delete and symlink conflicts', async () => {
    const binaryRepo = initRepo('read-binary');
    write(binaryRepo, 'blob.bin', Buffer.from([0x00, 0x01, 0x02]));
    write(binaryRepo, 'seed.txt', 'seed\n');
    commitAll(binaryRepo, 'seed');
    git(binaryRepo, ['checkout', '-q', '-B', 'other']);
    write(binaryRepo, 'blob.bin', Buffer.from([0x00, 0x03, 0x04]));
    commitAll(binaryRepo, 'other');
    git(binaryRepo, ['checkout', '-q', 'main']);
    write(binaryRepo, 'blob.bin', Buffer.from([0x00, 0x05, 0x06]));
    commitAll(binaryRepo, 'main');
    conflictingMerge(binaryRepo);
    const binaryTask = await register(binaryRepo);
    const binary = await core.git.readConflict(binaryTask, 'blob.bin');
    expect(unsupportedReason(binary)).toBe('binary');
    expect(binary.supported).toBe(false);
    expect(binary.snapshot.unmerged).toBe(true);

    const encodingRepo = initRepo('read-encoding');
    write(encodingRepo, 'latin.txt', Buffer.from([0x41, 0xff, 0xfe, 0x0a]));
    write(encodingRepo, 'seed.txt', 'seed\n');
    commitAll(encodingRepo, 'seed');
    git(encodingRepo, ['checkout', '-q', '-B', 'other']);
    write(encodingRepo, 'latin.txt', Buffer.from([0x41, 0xff, 0xfe, 0x42, 0x0a]));
    commitAll(encodingRepo, 'other');
    git(encodingRepo, ['checkout', '-q', 'main']);
    write(encodingRepo, 'latin.txt', Buffer.from([0x41, 0xfe, 0xff, 0x43, 0x0a]));
    commitAll(encodingRepo, 'main');
    conflictingMerge(encodingRepo);
    const encodingTask = await register(encodingRepo);
    // No NUL byte, so the file is not binary; the bytes are just not UTF-8.
    expect(unsupportedReason(await core.git.readConflict(encodingTask, 'latin.txt'))).toBe(
      'unsupported_encoding',
    );

    const deleteRepo = initRepo('read-modify-delete');
    write(deleteRepo, 'gone.txt', 'one\ntwo\nthree\n');
    commitAll(deleteRepo, 'seed');
    git(deleteRepo, ['checkout', '-q', '-B', 'other']);
    git(deleteRepo, ['rm', '-q', 'gone.txt']);
    commitAll(deleteRepo, 'delete');
    git(deleteRepo, ['checkout', '-q', 'main']);
    write(deleteRepo, 'gone.txt', 'one\nchanged\nthree\n');
    commitAll(deleteRepo, 'modify');
    conflictingMerge(deleteRepo);
    const deleteTask = await register(deleteRepo);
    const deleted = await core.git.readConflict(deleteTask, 'gone.txt');
    expect(unsupportedReason(deleted)).toBe('modify_delete');
    // Only the modified side is left in the index: stage 1 and 2, no stage 3.
    expect(deleted.snapshot.indexEntries.map((entry) => entry.stage)).toEqual([1, 2]);

    // A symlink conflict is planted through the index: creating a real link
    // needs privileges on Windows, while the index mode is what is checked.
    const linkRepo = initRepo('read-symlink');
    write(linkRepo, 'seed.txt', 'seed\n');
    commitAll(linkRepo, 'seed');
    const currentBlob = gitWithInput(linkRepo, ['hash-object', '-w', '--stdin'], 'current\n');
    const incomingBlob = gitWithInput(linkRepo, ['hash-object', '-w', '--stdin'], 'incoming\n');
    gitWithInput(
      linkRepo,
      ['update-index', '--index-info'],
      `120000 ${currentBlob} 2\tlink.txt\n120000 ${incomingBlob} 3\tlink.txt\n`,
    );
    const linkTask = await register(linkRepo);
    const link = await core.git.readConflict(linkTask, 'link.txt');
    expect(unsupportedReason(link)).toBe('symlink');
    expect(link.snapshot.indexEntries.every((entry) => entry.mode === '120000')).toBe(true);
  });

  it('carries the encoding of the working file in the snapshot', async () => {
    const { taskId } = await twoBlockMerge('read-encoding-utf8');
    expect(supported(await core.git.readConflict(taskId, 'src/app.txt')).snapshot.encoding).toBe(
      'utf-8',
    );

    const binaryRepo = initRepo('read-encoding-binary');
    write(binaryRepo, 'blob.bin', Buffer.from([0x00, 0x01, 0x02]));
    write(binaryRepo, 'seed.txt', 'seed\n');
    commitAll(binaryRepo, 'seed');
    git(binaryRepo, ['checkout', '-q', '-B', 'other']);
    write(binaryRepo, 'blob.bin', Buffer.from([0x00, 0x03, 0x04]));
    commitAll(binaryRepo, 'other');
    git(binaryRepo, ['checkout', '-q', 'main']);
    write(binaryRepo, 'blob.bin', Buffer.from([0x00, 0x05, 0x06]));
    commitAll(binaryRepo, 'main');
    conflictingMerge(binaryRepo);
    const binaryTask = await register(binaryRepo);
    const binary = await core.git.readConflict(binaryTask, 'blob.bin');
    expect(binary.snapshot.encoding).toBe('binary');

    // No NUL byte, so it is not binary, and too few high bytes for a guess.
    const latinRepo = initRepo('read-encoding-latin');
    write(latinRepo, 'latin.txt', Buffer.from([0x41, 0xff, 0xfe, 0x0a]));
    write(latinRepo, 'seed.txt', 'seed\n');
    commitAll(latinRepo, 'seed');
    git(latinRepo, ['checkout', '-q', '-B', 'other']);
    write(latinRepo, 'latin.txt', Buffer.from([0x41, 0xff, 0xfe, 0x42, 0x0a]));
    commitAll(latinRepo, 'other');
    git(latinRepo, ['checkout', '-q', 'main']);
    write(latinRepo, 'latin.txt', Buffer.from([0x41, 0xfe, 0xff, 0x43, 0x0a]));
    commitAll(latinRepo, 'main');
    conflictingMerge(latinRepo);
    const latinTask = await register(latinRepo);
    const latin = await core.git.readConflict(latinTask, 'latin.txt');
    expect(unsupportedReason(latin)).toBe('unsupported_encoding');
    expect(latin.snapshot.encoding).toBe('unknown');
  });

  it('refuses a path that a junction resolves outside the workspace', async () => {
    const { repo, taskId } = await fixtureWith('read-escape', ['inside.txt']);
    const outside = path.join(tempRoot, 'outside-workspace');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    const link = file(repo, 'escape');
    symlinkSync(outside, link, WINDOWS ? 'junction' : 'dir');

    await expect(core.git.readConflict(taskId, 'escape/secret.txt')).rejects.toMatchObject({
      code: 'path_outside_workspace',
    });
    // A path that climbs out textually never reaches git either.
    await expect(
      core.git.readConflict(taskId, '../outside-workspace/secret.txt'),
    ).rejects.toMatchObject({ code: 'invalid_path' });
    rmSync(link, { recursive: true, force: true });
  });

  it('answers unchanged without check-attr or blobs, and reads fully for a stale known', async () => {
    const { repo, taskId } = await twoBlockMerge('read-known');
    const first = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    expect(first).not.toHaveProperty('blocks');
    const known = { fileHash: first.snapshot.fileHash, indexEntries: first.snapshot.indexEntries };

    gitCalls.calls.length = 0;
    const unchanged = await core.git.readConflict(taskId, 'src/app.txt', known);
    expect(unchanged).toMatchObject({ supported: true, unchanged: true, snapshot: first.snapshot });
    expect(unchanged).not.toHaveProperty('blocks');
    expect(unchanged).not.toHaveProperty('text');
    expect(gitCalls.calls.filter((call) => call[0] === 'check-attr')).toEqual([]);
    expect(gitCalls.calls.filter((call) => call[0] === 'cat-file')).toEqual([]);
    expect(gitCalls.calls.map((call) => call[0])).toEqual(['ls-files']);

    const stale = { fileHash: first.snapshot.fileHash, indexEntries: [] };
    gitCalls.calls.length = 0;
    const full = supported(await core.git.readConflict(taskId, 'src/app.txt', stale));
    expect(full.unchanged).toBe(false);
    expect(full.text).toContain('<<<<<<<');
    expect(full).not.toHaveProperty('blocks');
    expect(gitCalls.calls.some((call) => call[0] === 'cat-file')).toBe(true);

    write(repo, 'src/app.txt', 'changed outside\n');
    const moved = supported(await core.git.readConflict(taskId, 'src/app.txt', known));
    expect(moved.unchanged).toBe(false);
    expect(moved.snapshot.fileHash).not.toBe(first.snapshot.fileHash);
  });
});

describe('summarizeConflictMarkers', () => {
  it('counts blocks, clears a marker-free file and keeps a stray marker uncleared', async () => {
    const repo = initRepo('probe-markers');
    write(repo, 'with-markers.txt', '<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> other\n');
    write(repo, 'clean.txt', 'one\ntwo\n');
    write(repo, 'stray.txt', 'text\n>>>>>>> nope\n');

    gitCalls.calls.length = 0;
    const summaries = await summarizeConflictMarkers(repo, [
      'with-markers.txt',
      'clean.txt',
      'stray.txt',
    ]);
    expect(summaries.get('with-markers.txt')).toEqual({ blocks: 1, markersCleared: false });
    expect(summaries.get('clean.txt')).toEqual({ blocks: 0, markersCleared: true });
    expect(summaries.get('stray.txt')).toEqual({ blocks: 0, markersCleared: false });
    const checkAttr = gitCalls.calls.filter((call) => call[0] === 'check-attr');
    expect(checkAttr).toHaveLength(1);
    expect(checkAttr[0]).toContain('--stdin');
  });

  it('uses one check-attr child for several paths and honours conflict-marker-size', async () => {
    const repo = initRepo('probe-marker-size');
    write(repo, '.gitattributes', '*.txt conflict-marker-size=12\n');
    write(repo, 'twelve.txt', '<<<<<<<<<<<< HEAD\nmine\n============\ntheirs\n>>>>>>>>>>>> other\n');
    write(repo, 'seven.txt', '<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> other\n');

    const summaries = await summarizeConflictMarkers(repo, ['twelve.txt', 'seven.txt']);
    expect(summaries.get('twelve.txt')).toEqual({ blocks: 1, markersCleared: false });
    // Seven markers are below the configured minimum, so they are ordinary text.
    expect(summaries.get('seven.txt')).toEqual({ blocks: 0, markersCleared: true });
  });

  it('does not probe a binary file, a file above 1 MB or a symlink', async () => {
    const repo = initRepo('probe-skips');
    write(repo, 'binary.bin', Buffer.from([0x00, 0x01, 0x02]));
    write(repo, 'large.txt', 'a'.repeat(1024 * 1024 + 1));
    const target = file(repo, 'link-target');
    mkdirSync(target, { recursive: true });
    const link = file(repo, 'link-dir');
    symlinkSync(target, link, WINDOWS ? 'junction' : 'dir');

    const summaries = await summarizeConflictMarkers(repo, ['binary.bin', 'large.txt', 'link-dir']);
    expect(summaries.get('binary.bin')).toEqual({ blocks: null, markersCleared: null });
    expect(summaries.get('large.txt')).toEqual({ blocks: null, markersCleared: null });
    expect(summaries.get('link-dir')).toEqual({ blocks: null, markersCleared: null });
    rmSync(link, { recursive: true, force: true });
  });

  it('probes at most 50 paths per call', async () => {
    const repo = initRepo('probe-limit');
    const paths = Array.from({ length: 51 }, (_, index) => `file-${index}.txt`);
    for (const name of paths) write(repo, name, 'clean\n');

    gitCalls.calls.length = 0;
    const summaries = await summarizeConflictMarkers(repo, paths);
    expect(summaries.get('file-0.txt')).toEqual({ blocks: 0, markersCleared: true });
    expect(summaries.get('file-49.txt')).toEqual({ blocks: 0, markersCleared: true });
    expect(summaries.get('file-50.txt')).toEqual({ blocks: null, markersCleared: null });
    expect(gitCalls.calls.filter((call) => call[0] === 'check-attr')).toHaveLength(1);
  });
});

describe('saveConflict', () => {
  it('preserves the BOM and CRLF endings of the working file', async () => {
    const { repo, taskId } = await twoBlockMerge('save-bom-crlf');
    // Git writes LF markers, so the CRLF/BOM file is planted by hand: what is
    // asserted is the round trip of the bytes on save, not git's own output.
    const planted = Buffer.from(
      '\uFEFFhead\r\n<<<<<<< HEAD\r\nmain\r\n=======\r\nother\r\n>>>>>>> other\r\ntail\r\n',
      'utf8',
    );
    writeFileSync(file(repo, 'src/app.txt'), planted);

    const before = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    expect(before.snapshot.hasBom).toBe(true);
    expect(before.snapshot.eol).toBe('crlf');
    expect(before.text.startsWith('head\n')).toBe(true);
    expect(blocksOf(before)).toHaveLength(1);

    const saved = await core.git.saveConflict(
      taskId,
      'src/app.txt',
      before.snapshot,
      'resolved\nsecond\n',
    );
    expect(saved.snapshot.hasBom).toBe(true);
    expect(saved.snapshot.eol).toBe('crlf');
    expect(saved.snapshot.unmerged).toBe(true);
    expect(saved.snapshot.fileHash).not.toBe(before.snapshot.fileHash);

    const bytes = readBytes(repo, 'src/app.txt');
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(3).toString('utf8')).toBe('resolved\r\nsecond\r\n');
  });

  it('keeps the line endings of untouched lines in a file with mixed endings', async () => {
    const { repo, taskId } = await twoBlockMerge('save-mixed-eol');
    // Planted by hand like the BOM/CRLF case: git writes LF markers, and what is
    // asserted is the round trip of the bytes on save.
    const planted = 'head\r\n<<<<<<< HEAD\r\nmain\n=======\nother\r\n>>>>>>> other\r\ntail\n';
    writeFileSync(file(repo, 'src/app.txt'), planted);

    const before = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    expect(before.snapshot.eol).toBe('crlf'); // the first ending in the file
    expect(blocksOf(before)).toHaveLength(1);

    await core.git.saveConflict(taskId, 'src/app.txt', before.snapshot, 'head\nresolved\ntail\n');

    // `head` keeps its CRLF and `tail` keeps its LF, while the new line gets the
    // dominant ending (4 CRLF against 3 LF in the planted file).
    expect(readBytes(repo, 'src/app.txt').toString('utf8')).toBe('head\r\nresolved\r\ntail\n');
  });

  it('writes the file without touching the index', async () => {
    const { repo, taskId } = await twoBlockMerge('save-index');
    const before = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    await core.git.saveConflict(
      taskId,
      'src/app.txt',
      before.snapshot,
      'header\nresolved one\nmiddle\nresolved two\nfooter\n',
    );

    expect(read(repo, 'src/app.txt')).toBe('header\nresolved one\nmiddle\nresolved two\nfooter\n');
    // Saving is a draft write: the path stays unmerged until it is staged.
    expect(entryStages(repo, 'src/app.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);
    expect(git(repo, ['status', '--porcelain', '--', 'src/app.txt'])).toBe('UU src/app.txt');
  });

  it('keeps the file mode when it is writable only by its owner', async () => {
    const { repo, taskId } = await twoBlockMerge('save-mode');
    const target = file(repo, 'src/app.txt');
    chmodSync(target, 0o600);
    const before = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    await core.git.saveConflict(taskId, 'src/app.txt', before.snapshot, 'resolved\n');
    expect(read(repo, 'src/app.txt')).toBe('resolved\n');
    // Windows has no POSIX mode bits; everywhere else the original one is back.
    if (!WINDOWS) expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it('writes a path with spaces and Cyrillic characters', async () => {
    const name = 'папка с пробелом/конфликт file.txt';
    const repo = initRepo('save-cyrillic');
    write(repo, name, 'one\ntwo\nthree\n');
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, name, 'one\nother two\nthree\n');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, name, 'one\nmain two\nthree\n');
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    const before = supported(await core.git.readConflict(taskId, name));
    await core.git.saveConflict(taskId, name, before.snapshot, 'one\nresolved\nthree\n');
    expect(read(repo, name)).toBe('one\nresolved\nthree\n');
  });

  it('refuses a snapshot whose file or index moved', async () => {
    const { repo, taskId } = await twoBlockMerge('save-stale-file');
    const before = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    write(repo, 'src/app.txt', 'edited outside Nest\n');
    await expect(
      core.git.saveConflict(taskId, 'src/app.txt', before.snapshot, 'resolved\n'),
    ).rejects.toMatchObject({ code: 'conflict_stale_snapshot' });

    const indexRepo = await twoBlockMerge('save-stale-index');
    const indexBefore = supported(await core.git.readConflict(indexRepo.taskId, 'src/app.txt'));
    git(indexRepo.repo, ['add', '--', 'src/app.txt']);
    await expect(
      core.git.saveConflict(indexRepo.taskId, 'src/app.txt', indexBefore.snapshot, 'resolved\n'),
    ).rejects.toMatchObject({ code: 'conflict_stale_snapshot' });
  });
});

describe('stageConflict', () => {
  it('refuses a file that still has markers and stages only the named path', async () => {
    const repo = initRepo('stage-two-paths');
    write(repo, 'a.txt', 'a one\n');
    write(repo, 'b.txt', 'b one\n');
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, 'a.txt', 'a other\n');
    write(repo, 'b.txt', 'b other\n');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, 'a.txt', 'a main\n');
    write(repo, 'b.txt', 'b main\n');
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    const a = supported(await core.git.readConflict(taskId, 'a.txt'));
    const b = supported(await core.git.readConflict(taskId, 'b.txt'));

    // Saving keeps the markers, so staging has to refuse the saved file.
    const stillMarked = await core.git.saveConflict(taskId, 'a.txt', a.snapshot, a.text);
    await expect(
      core.git.stageConflict(taskId, 'a.txt', stillMarked.snapshot),
    ).rejects.toMatchObject({ code: 'conflict_markers_remaining' });

    const savedA = await core.git.saveConflict(
      taskId,
      'a.txt',
      stillMarked.snapshot,
      'a resolved\n',
    );
    const savedB = await core.git.saveConflict(taskId, 'b.txt', b.snapshot, 'b resolved\n');
    expect(entryStages(repo, 'a.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);

    const status = await core.git.stageConflict(taskId, 'a.txt', savedA.snapshot);
    const staged = status.files.find((entry) => entry.path === 'a.txt');
    const untouched = status.files.find((entry) => entry.path === 'b.txt');
    expect(staged?.conflict).toBe(false);
    expect(staged?.staged).toBe(true);
    // The other conflict is untouched: only the named path went into the index.
    expect(untouched?.conflict).toBe(true);
    expect(entryStages(repo, 'a.txt')).toEqual([{ stage: 0, mode: '100644' }]);
    expect(entryStages(repo, 'b.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);
    expect(read(repo, 'b.txt')).toBe('b resolved\n');
    expect(savedB.snapshot.unmerged).toBe(true);
  });

  it('stages a path with spaces and Cyrillic characters', async () => {
    const name = 'папка с пробелом/конфликт file.txt';
    const repo = initRepo('stage-cyrillic');
    write(repo, name, 'one\ntwo\nthree\n');
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, name, 'one\nother two\nthree\n');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, name, 'one\nmain two\nthree\n');
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    const before = supported(await core.git.readConflict(taskId, name));
    const saved = await core.git.saveConflict(
      taskId,
      name,
      before.snapshot,
      'one\nresolved\nthree\n',
    );
    const status = await core.git.stageConflict(taskId, name, saved.snapshot);
    expect(status.files.find((entry) => entry.path === name)?.conflict).toBe(false);
    expect(entryStages(repo, name)).toEqual([{ stage: 0, mode: '100644' }]);
  });

  it('refuses a snapshot whose file moved before staging', async () => {
    const { repo, taskId } = await twoBlockMerge('stage-stale');
    const before = supported(await core.git.readConflict(taskId, 'src/app.txt'));
    write(repo, 'src/app.txt', 'edited outside Nest\n');
    await expect(
      core.git.stageConflict(taskId, 'src/app.txt', before.snapshot),
    ).rejects.toMatchObject({ code: 'conflict_stale_snapshot' });
    // Nothing was staged by the attempt.
    expect(entryStages(repo, 'src/app.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);
  });
});

describe('stageResolvedConflicts', () => {
  it('skips a path whose markers are still there and keeps it unmerged', async () => {
    const { repo, taskId } = await twoBlockMerge('stage-resolved-markers');
    const result = await core.git.stageResolvedConflicts(taskId, ['src/app.txt']);

    expect(result.staged).toEqual([]);
    expect(result.skipped).toEqual([{ path: 'src/app.txt', reason: 'markers_remaining' }]);
    expect(entryStages(repo, 'src/app.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);
    expect(git(repo, ['ls-files', '-u', '--', 'src/app.txt'])).toContain('src/app.txt');
  });

  it('stages a resolved path and removes it from the unmerged list', async () => {
    const { repo, taskId } = await twoBlockMerge('stage-resolved-clean');
    write(repo, 'src/app.txt', 'resolved by hand\n');

    const result = await core.git.stageResolvedConflicts(taskId, ['src/app.txt']);

    expect(result).toEqual({
      status: expect.objectContaining({
        files: expect.arrayContaining([
          expect.objectContaining({ path: 'src/app.txt', conflict: false, staged: true }),
        ]),
      }),
      staged: ['src/app.txt'],
      skipped: [],
    });
    expect(entryStages(repo, 'src/app.txt')).toEqual([{ stage: 0, mode: '100644' }]);
    expect(git(repo, ['ls-files', '-u', '--', 'src/app.txt'])).toBe('');
  });

  it('skips a path that is not unmerged and leaves it untouched', async () => {
    const { repo, taskId } = await fixtureWith('stage-resolved-not-unmerged', ['clean.txt']);
    const result = await core.git.stageResolvedConflicts(taskId, ['clean.txt']);

    expect(result.staged).toEqual([]);
    expect(result.skipped).toEqual([{ path: 'clean.txt', reason: 'not_unmerged' }]);
    expect(read(repo, 'clean.txt')).toBe('seed\n');
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('skips a missing unmerged file as unreadable', async () => {
    const { repo, taskId } = await twoBlockMerge('stage-resolved-missing');
    rmSync(file(repo, 'src/app.txt'));

    const result = await core.git.stageResolvedConflicts(taskId, ['src/app.txt']);

    expect(result.staged).toEqual([]);
    expect(result.skipped).toEqual([{ path: 'src/app.txt', reason: 'unreadable' }]);
    expect(entryStages(repo, 'src/app.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);
  });

  it('skips a path outside the workspace without staging anything outside', async () => {
    const { repo, taskId } = await fixtureWith('stage-resolved-outside', ['inside.txt']);
    const outside = path.join(tempRoot, 'stage-resolved-outside-secret');
    mkdirSync(outside, { recursive: true });
    const secret = path.join(outside, 'secret.txt');
    writeFileSync(secret, 'secret\n');

    const escape = '../stage-resolved-outside-secret/secret.txt';
    const result = await core.git.stageResolvedConflicts(taskId, [escape]);

    expect(result.staged).toEqual([]);
    expect(result.skipped).toEqual([{ path: escape, reason: 'unreadable' }]);
    expect(readFileSync(secret, 'utf8')).toBe('secret\n');
    expect(git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('stages only the clean paths of a mixed batch and reports the rest in order', async () => {
    const repo = initRepo('stage-resolved-mixed');
    write(repo, 'a.txt', 'a base\n');
    write(repo, 'b.txt', 'b base\n');
    write(repo, 'c.txt', 'c base\n');
    write(repo, 'clean.txt', 'clean\n');
    commitAll(repo, 'seed');
    git(repo, ['checkout', '-q', '-B', 'other']);
    write(repo, 'a.txt', 'a other\n');
    write(repo, 'b.txt', 'b other\n');
    write(repo, 'c.txt', 'c other\n');
    commitAll(repo, 'other');
    git(repo, ['checkout', '-q', 'main']);
    write(repo, 'a.txt', 'a main\n');
    write(repo, 'b.txt', 'b main\n');
    write(repo, 'c.txt', 'c main\n');
    commitAll(repo, 'main');
    conflictingMerge(repo);
    const taskId = await register(repo);

    write(repo, 'a.txt', 'a resolved\n');
    rmSync(file(repo, 'c.txt'));
    const result = await core.git.stageResolvedConflicts(taskId, [
      'b.txt',
      'a.txt',
      'clean.txt',
      'c.txt',
    ]);

    expect(result.staged).toEqual(['a.txt']);
    expect(result.skipped).toEqual([
      { path: 'b.txt', reason: 'markers_remaining' },
      { path: 'clean.txt', reason: 'not_unmerged' },
      { path: 'c.txt', reason: 'unreadable' },
    ]);
    expect(entryStages(repo, 'a.txt')).toEqual([{ stage: 0, mode: '100644' }]);
    expect(entryStages(repo, 'b.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);
    expect(entryStages(repo, 'c.txt').map((entry) => entry.stage)).toEqual([1, 2, 3]);
  });
});
