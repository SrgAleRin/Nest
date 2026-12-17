import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-diff-eol-'));
const repoPath = path.join(tempRoot, 'repo');

let core: Core | null = null;
let worktreeId = '';
/** Workspace of the worktree task the line-ending cases run against. */
let workspace = '';

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function write(content: string, name: string, root = workspace): void {
  writeFileSync(path.join(root, name), content, 'utf8');
}

function read(name: string, root = workspace): string {
  return readFileSync(path.join(root, name), 'utf8');
}

/** Put the committed LF content back before each case builds on it. */
function restore(name = 'mixed.txt'): void {
  git(['checkout', '--', name], workspace);
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  // A developer machine with `core.autocrlf=true` would normalize the file on
  // commit, and every case below would pass without the fix.
  git(['config', 'core.autocrlf', 'false'], repoPath);
  write('a\nb\nc\nd\ne\n', 'mixed.txt', repoPath);
  write('a\nb\nc\nd\ne\nf\ng\nh\n', 'blocks.txt', repoPath);
  git(['add', '.'], repoPath);
  git(['commit', '-m', 'init'], repoPath);

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  const task = await core.tasks.create({
    projectId: project.id,
    title: 'diff eol',
    baseRef: 'main',
  });
  worktreeId = task.id;
  workspace = task.workspacePath;
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('diff line endings', () => {
  it('shows only the real change of a file with mixed line endings', async () => {
    write('a\r\nb\nc edited\r\nd\ne\r\n', 'mixed.txt');

    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged', path: 'mixed.txt' });

    expect(diff.files).toHaveLength(1);
    const file = diff.files[0]!;
    expect(file.additions).toBe(1);
    expect(file.deletions).toBe(1);
    expect(file.hunks).toHaveLength(1);
    const lines = file.hunks[0]!.lines;
    // Git keeps the CR of the new side, so the added text ends with one.
    expect(lines.filter((line) => line.type === 'del').map((line) => line.text)).toEqual(['c']);
    expect(lines.filter((line) => line.type === 'add').map((line) => line.text)).toEqual([
      'c edited\r',
    ]);
    restore();
  });

  it('reports no change when only line endings differ', async () => {
    write('a\r\nb\nc\r\nd\ne\r\n', 'mixed.txt');

    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged', path: 'mixed.txt' });
    expect(diff.files).toEqual([]);
    expect(diff.truncated).toBeFalsy();
    expect(diff.eolOnly).toBe(true);

    const status = await core!.git.statusWithCounts(worktreeId);
    const row = status.files.find((entry) => entry.path === 'mixed.txt');
    // Git still calls the file modified, but its insensitive numstat has no
    // record for it, so the row carries no counts.
    expect(row).toMatchObject({ additions: null, deletions: null, unstaged: true });
    restore();
  });

  it('leaves eolOnly out for a path with no change at all', async () => {
    restore();

    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged', path: 'mixed.txt' });
    expect(diff.files).toEqual([]);
    expect(diff.eolOnly).toBeUndefined();
  });

  it('sets eolOnly for the staged side too', async () => {
    write('a\r\nb\nc\r\nd\ne\r\n', 'mixed.txt');
    git(['add', '--', 'mixed.txt'], workspace);

    const diff = await core!.git.diff(worktreeId, { mode: 'staged', path: 'mixed.txt' });
    expect(diff.files).toEqual([]);
    expect(diff.eolOnly).toBe(true);
    git(['reset', '-q', 'HEAD', '--', 'mixed.txt'], workspace);
    restore();
  });

  it('never probes a whole-tree diff', async () => {
    write('a\r\nb\nc\r\nd\ne\r\n', 'mixed.txt');

    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged' });
    expect(diff.files).toEqual([]);
    expect(diff.eolOnly).toBeUndefined();
    restore();
  });

  it('undoes a real change inside a CRLF file without touching line endings', async () => {
    write('a\r\nb\r\nc edited\r\nd\r\ne\r\n', 'mixed.txt');

    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged', path: 'mixed.txt' });
    const hunk = diff.files[0]?.hunks[0];
    if (!hunk) throw new Error('diff hunk is missing');
    const start = hunk.lines.findIndex((line) => line.type === 'del');
    expect(start).toBeGreaterThanOrEqual(0);

    await core!.git.discardChange(worktreeId, {
      path: 'mixed.txt',
      expanded: false,
      hunk,
      start,
    });

    expect(read('mixed.txt')).toBe('a\r\nb\r\nc\r\nd\r\ne\r\n');
    restore();
  });

  it('undoes one block of a mixed file without changing any line ending', async () => {
    // Both edits land in one hunk: they are three context lines apart.
    write('a\r\nb\nc edited\nd\ne\nf\ng edited\r\nh\n', 'blocks.txt');

    /** Undo the block whose `del` line is `text`, by that line's index. */
    const undo = async (text: string): Promise<void> => {
      // A whole-tree read uses the same three context lines `discardChange`
      // reads, so the hunk handed back is the one it matches.
      const diff = await core!.git.diff(worktreeId, { mode: 'unstaged' });
      const hunk = diff.files.find((file) => file.path === 'blocks.txt')?.hunks[0];
      if (!hunk) throw new Error('diff hunk is missing');
      const start = hunk.lines.findIndex((line) => line.type === 'del' && line.text === text);
      expect(start).toBeGreaterThanOrEqual(0);
      await core!.git.discardChange(worktreeId, {
        path: 'blocks.txt',
        expanded: false,
        hunk,
        start,
      });
    };

    await undo('g');
    expect(read('blocks.txt')).toBe('a\r\nb\nc edited\nd\ne\nf\ng\r\nh\n');

    await undo('c');
    expect(read('blocks.txt')).toBe('a\r\nb\nc\nd\ne\nf\ng\r\nh\n');
    restore('blocks.txt');
  });
});
