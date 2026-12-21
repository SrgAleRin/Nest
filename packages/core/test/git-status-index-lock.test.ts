import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

// realpath expands Windows 8.3 names (RUNNER~1) so paths match git output.
const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-status-lock-')));
const repoPath = path.join(tempRoot, 'repo');
const lockPath = path.join(repoPath, '.git', 'index.lock');
let core: Core | null = null;
let taskId = '';

function git(args: string[]): void {
  execFileSync('git', args, { cwd: repoPath, stdio: 'pipe', windowsHide: true });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main']);
  writeFileSync(path.join(repoPath, 'tracked.txt'), 'one\ntwo\n', 'utf8');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  writeFileSync(path.join(repoPath, 'tracked.txt'), 'one\nTWO\n', 'utf8');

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

describe('git status while git rewrites the tree', () => {
  it('answers only after the index lock of a checkout is gone', async () => {
    // What `git checkout` holds for as long as it updates the working tree: a
    // status read in that window lists changes that never existed.
    writeFileSync(lockPath, '', 'utf8');
    let answered = false;
    const pending = core!.git.status(taskId).then((status) => {
      answered = true;
      return status;
    });
    await delay(150);
    expect(answered).toBe(false);

    rmSync(lockPath, { force: true });
    const status = await pending;
    expect(status.files.map((file) => file.path)).toEqual(['tracked.txt']);
  });

  it('holds the counted status back the same way', async () => {
    writeFileSync(lockPath, '', 'utf8');
    let answered = false;
    const pending = core!.git.statusWithCounts(taskId).then((status) => {
      answered = true;
      return status;
    });
    await delay(150);
    expect(answered).toBe(false);

    rmSync(lockPath, { force: true });
    const status = await pending;
    expect(status.files.map((file) => file.path)).toEqual(['tracked.txt']);
    expect(status.files[0]?.additions).toBe(1);
    expect(status.files[0]?.deletions).toBe(1);
  });
});
