import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-git-commit-diff-'));
const repoPath = path.join(tempRoot, 'repo');
const LARGE_LINES = 1500;

let core: Core | null = null;
let taskId = '';
let rootHash = '';
let renameHash = '';
let mergeHash = '';
let mainTip = '';

function runGit(args: string[], cwd = repoPath): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function configure(cwd: string): void {
  runGit(['config', 'user.name', 'Nest'], cwd);
  runGit(['config', 'user.email', 'nest@example.com'], cwd);
}

function commitAll(message: string): string {
  runGit(['add', '-A']);
  runGit(['commit', '-m', message]);
  return runGit(['rev-parse', 'HEAD']);
}

function write(name: string, content: string): void {
  writeFileSync(path.join(repoPath, name), content, 'utf8');
}

function largeBody(): string {
  const lines: string[] = [];
  for (let index = 1; index <= LARGE_LINES; index += 1) {
    lines.push(`export const line${String(index).padStart(4, '0')} = ${index};`);
  }
  return `${lines.join('\n')}\n`;
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  runGit(['init', '-b', 'main'], repoPath);
  configure(repoPath);

  write('root.txt', 'root\n');
  rootHash = commitAll('root commit');

  write('old.txt', 'rename me\n');
  write('large.txt', largeBody());
  writeFileSync(path.join(repoPath, 'binary.dat'), Buffer.from([0, 1, 2, 3, 4, 5]));
  commitAll('second: add files');

  runGit(['mv', 'old.txt', 'new.txt']);
  write('large.txt', `${largeBody()}export const appended = true;\n`);
  writeFileSync(path.join(repoPath, 'binary.dat'), Buffer.from([0, 9, 8, 7, 6, 5]));
  renameHash = commitAll('third: rename and edit');

  // A merge: the branch adds one file, main adds another. The merge commit's
  // first parent is main, so its own patch is exactly the feature change.
  runGit(['switch', '-c', 'feature'], repoPath);
  write('feature.txt', 'feature work\n');
  commitAll('feature: add file');

  runGit(['switch', 'main'], repoPath);
  write('main.txt', 'main work\n');
  mainTip = commitAll('main: add file');
  runGit(
    [
      '-c',
      'user.name=Nest',
      '-c',
      'user.email=nest@example.com',
      'merge',
      '--no-ff',
      'feature',
      '-m',
      'merge: feature into main',
    ],
    repoPath,
  );
  mergeHash = runGit(['rev-parse', 'HEAD']);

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

describe('git commit summary', () => {
  it('reads a root commit against the empty tree', async () => {
    const summary = await core!.git.commitSummary(taskId, rootHash);
    expect(summary.commit.parents).toEqual([]);
    expect(summary.files).toEqual([
      {
        path: 'root.txt',
        oldPath: null,
        status: 'added',
        additions: 1,
        deletions: 0,
        binary: false,
        modeChanged: false,
      },
    ]);
  });

  it('reads a merge commit against its first parent', async () => {
    const summary = await core!.git.commitSummary(taskId, mergeHash);
    expect(summary.commit.parents[0]).toBe(mainTip);
    expect(summary.files.map((file) => file.path)).toEqual(['feature.txt']);
    expect(summary.files[0]).toMatchObject({ status: 'added', additions: 1, deletions: 0 });
  });

  it('reports a rename with both paths', async () => {
    const summary = await core!.git.commitSummary(taskId, renameHash);
    const renamed = summary.files.find((file) => file.path === 'new.txt');
    expect(renamed).toMatchObject({
      oldPath: 'old.txt',
      status: 'renamed',
      additions: 0,
      deletions: 0,
      binary: false,
    });
  });

  it('marks a binary file and leaves its line counts unknown', async () => {
    const summary = await core!.git.commitSummary(taskId, renameHash);
    const binary = summary.files.find((file) => file.path === 'binary.dat');
    expect(binary).toMatchObject({ binary: true, additions: null, deletions: null });
  });

  it('counts a large patch without reading its text', async () => {
    const log = await core!.git.log(taskId, { limit: 50 });
    const largeCommit = log.commits.find((commit) => commit.subject.startsWith('second:'));
    expect(largeCommit).toBeDefined();
    const summary = await core!.git.commitSummary(taskId, largeCommit!.hash);
    const large = summary.files.find((file) => file.path === 'large.txt');
    expect(large).toMatchObject({ binary: false, additions: LARGE_LINES, deletions: 0 });
  });
});

describe('git commit inspector', () => {
  it.each([
    ['root', () => rootHash],
    ['merge', () => mergeHash],
    ['rename and binary', () => renameHash],
  ])('reads the same paths and counts independently for a %s commit', async (_name, getHash) => {
    const hash = getHash();
    const [summary, files, stats] = await Promise.all([
      core!.git.commitSummary(taskId, hash),
      core!.git.commitFiles(taskId, hash),
      core!.git.commitStats(taskId, hash),
    ]);
    expect(files).toEqual(
      summary.files.map(({ path, oldPath, status, modeChanged }) => ({
        path,
        oldPath,
        status,
        modeChanged,
      })),
    );
    expect(stats).toEqual(
      summary.files.map(({ path, additions, deletions }) => ({ path, additions, deletions })),
    );
  });

  it('rejects missing commits instead of reporting an empty change list', async () => {
    await expect(core!.git.commitFiles(taskId, '0'.repeat(40))).rejects.toMatchObject({
      code: 'git_failed',
    });
  });
});

describe('git commit diff', () => {
  it('loads the patch of a root commit', async () => {
    const diff = await core!.git.commitDiff(taskId, rootHash);
    expect(diff.commit.hash).toBe(rootHash);
    const file = diff.files.find((candidate) => candidate.path === 'root.txt');
    expect(file).toMatchObject({ status: 'added', additions: 1, deletions: 0, binary: false });
    expect(file?.hunks.length).toBeGreaterThan(0);
  });

  it('keeps the first-parent rule of a merge commit', async () => {
    const diff = await core!.git.commitDiff(taskId, mergeHash);
    expect(diff.commit.parents[0]).toBe(mainTip);
    expect(diff.files.map((file) => file.path)).toEqual(['feature.txt']);
  });

  it('detects a rename of a single requested file only with both paths', async () => {
    const full = await core!.git.commitDiff(taskId, renameHash);
    expect(full.files.find((file) => file.path === 'new.txt')).toMatchObject({
      status: 'renamed',
      oldPath: 'old.txt',
    });

    const renamed = await core!.git.commitDiff(taskId, renameHash, {
      path: 'new.txt',
      oldPath: 'old.txt',
    });
    expect(renamed.files).toHaveLength(1);
    expect(renamed.files[0]).toMatchObject({
      path: 'new.txt',
      oldPath: 'old.txt',
      status: 'renamed',
    });
    expect(renamed.files[0]?.raw).toContain('rename from old.txt');

    // Without the source path git cannot pair the two sides, so it reports a
    // new file: the caller has to pass `oldPath` for a single-file rename.
    const withoutOldPath = await core!.git.commitDiff(taskId, renameHash, { path: 'new.txt' });
    expect(withoutOldPath.files[0]?.status).toBe('added');
  });

  it('keeps a binary file binary', async () => {
    const diff = await core!.git.commitDiff(taskId, renameHash, { path: 'binary.dat' });
    expect(diff.files[0]).toMatchObject({ path: 'binary.dat', binary: true, additions: 0 });
    expect(diff.files[0]?.hunks).toEqual([]);
  });

  it('returns the whole large patch', async () => {
    const log = await core!.git.log(taskId, { limit: 50 });
    const largeCommit = log.commits.find((commit) => commit.subject.startsWith('second:'));
    expect(largeCommit).toBeDefined();
    const largeDiff = await core!.git.commitDiff(taskId, largeCommit!.hash, { path: 'large.txt' });
    const file = largeDiff.files[0];
    expect(file?.additions).toBe(LARGE_LINES);
    expect(file?.hunks.reduce((total, hunk) => total + hunk.lines.length, 0)).toBe(LARGE_LINES);
  });

  it('keeps commitDetail working for existing callers', async () => {
    const detail = await core!.git.commitDetail(taskId, renameHash);
    const diff = await core!.git.commitDiff(taskId, renameHash);
    expect(detail).toEqual(diff);
  });
});
