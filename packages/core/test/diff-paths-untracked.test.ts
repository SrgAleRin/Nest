import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

/**
 * A pathspec diff answers with the paths it was asked for. The untracked files
 * of a workspace are built from disk, so they must be listed for those paths
 * alone: a review panel that places notes in two files has no reason to read
 * the build output of the whole tree.
 */

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-diff-paths-'));
const repoPath = path.join(tempRoot, 'repo');
const dbPath = path.join(tempRoot, 'nest.db');

const tracked = 'src/a.ts';
const notedUntracked = 'src/new.ts';
/** Untracked noise no caller asked for. */
const noise = ['build/one.txt', 'build/two.txt', 'docs/notes.md'];

let core: Core | null = null;
let taskId = '';

function git(args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'ignore', windowsHide: true });
}

function write(filePath: string, content: string): void {
  const full = path.join(repoPath, filePath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main']);
  write(tracked, 'one\ntwo\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  write(tracked, 'one\ntwo\nthree\n');
  for (const filePath of [notedUntracked, ...noise]) write(filePath, 'new\n');

  core = createCore({
    dbPath,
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

function pathsOf(files: Array<{ path: string }>): string[] {
  return files.map((file) => file.path).sort();
}

describe('GitService.diffPaths', () => {
  it('answers with the tracked paths it was asked for and nothing else', async () => {
    const diff = await core!.git.diffPaths(taskId, { mode: 'unstaged', paths: [tracked] });
    expect(pathsOf(diff.files)).toEqual([tracked]);
  });

  it('builds an untracked file only when it is one of the paths', async () => {
    const diff = await core!.git.diffPaths(taskId, {
      mode: 'unstaged',
      paths: [tracked, notedUntracked],
    });
    expect(pathsOf(diff.files)).toEqual([notedUntracked, tracked].sort());
    const added = diff.files.find((file) => file.path === notedUntracked);
    expect(added?.status).toBe('added');
    expect(added?.staged).toBe(false);
  });

  it('keeps the untracked files of the workspace out of a both-mode diff', async () => {
    const diff = await core!.git.diffPaths(taskId, { mode: 'both', paths: [tracked] });
    expect(pathsOf(diff.files)).toEqual([tracked]);
  });

  it('lists the untracked children of a requested directory once', async () => {
    const diff = await core!.git.diffPaths(taskId, {
      mode: 'unstaged',
      paths: ['build/', 'build/one.txt'],
    });
    expect(pathsOf(diff.files)).toEqual(['build/one.txt', 'build/two.txt']);
  });
});
