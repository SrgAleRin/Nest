import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommentView } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

/**
 * Notes anchored to the Branch Diff comparison (`anchor.mode = 'branch'`):
 *
 * - the old side is the base ref (empty when null), the new side is the
 *   worktree or the selected commit;
 * - a branch note is re-anchored against those sides and never goes stale
 *   because the worktree moved, when its new side is a commit;
 * - placement in the branch view needs no git call: a note of another
 *   comparison is `other_mode`, a note on another file is `file_not_in_diff`.
 */

const tempRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'nest-comments-branch-')));
const repoPath = path.join(tempRoot, 'repo');
const dbPath = path.join(tempRoot, 'nest.db');
const file = 'src/notes.txt';
const otherFile = 'src/other.txt';

let core: Core | null = null;
let projectId = '';
let taskId = '';
let baseHash = '';

function git(args: string[], cwd = repoPath): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

function write(filePath: string, lines: string[], cwd = repoPath): void {
  const full = path.join(cwd, filePath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, `${lines.join('\n')}\n`, 'utf8');
}

async function listBranch(pathArg?: string): Promise<CommentView[]> {
  return core!.comments.list(taskId, {
    mode: 'branch',
    ...(pathArg === undefined ? {} : { path: pathArg }),
  });
}

async function findBranch(id: string, pathArg?: string): Promise<CommentView> {
  const found = (await listBranch(pathArg)).find((item) => item.id === id);
  if (!found) throw new Error(`comment ${id} is not listed in the branch view`);
  return found;
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Nest']);
  git(['config', 'user.email', 'nest@example.com']);
  write(file, ['alpha', 'beta', 'gamma']);
  write(otherFile, ['other one', 'other two']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  baseHash = git(['rev-parse', 'HEAD']);
  // A branch-style commit on top of the base: the branch diff compares the
  // base commit against the worktree.
  write(file, ['alpha', 'beta', 'gamma', 'delta']);
  git(['add', file]);
  git(['commit', '-m', 'add delta']);

  core = createCore({
    dbPath,
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  projectId = project.id;
  taskId = core.tasks.ensureCheckout(projectId).id;
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('branch-diff notes anchored to the worktree side', () => {
  let noteId = '';

  it('stores a branch anchor and places it inline, then follows the moved line', async () => {
    const note = await core!.comments.create({
      taskId,
      filePath: file,
      line: 4,
      side: 'new',
      body: 'Is delta intended?',
      anchor: { mode: 'branch', baseRef: baseHash, headRef: null },
    });
    noteId = note.id;
    expect(note).toMatchObject({
      anchorMode: 'branch',
      line: 4,
      excerpt: 'delta',
      stale: false,
    });
    expect((await findBranch(noteId, file)).placement).toEqual({ kind: 'inline' });

    // Insert a line above in the worktree: the note follows its text down.
    write(file, ['header', 'alpha', 'beta', 'gamma', 'delta']);
    const moved = await findBranch(noteId, file);
    expect(moved).toMatchObject({ line: 5, stale: false, placement: { kind: 'inline' } });
    expect(moved.excerpt).toBe('delta');
  });

  it('turns stale when the anchored text is rewritten', async () => {
    write(file, ['header', 'alpha', 'beta', 'gamma', 'DELTA']);
    const stale = await findBranch(noteId, file);
    expect(stale).toMatchObject({ stale: true, placement: { kind: 'stale' } });
  });

  it('lists a working-diff note as outside with reason other_mode', async () => {
    const note = await core!.comments.create({
      taskId,
      filePath: file,
      line: 5,
      side: 'new',
      body: 'Written against the unstaged view',
      anchor: { mode: 'unstaged' },
    });
    expect(note.anchorMode).toBe('unstaged');
    expect((await findBranch(note.id, file)).placement).toEqual({
      kind: 'outside',
      reason: 'other_mode',
    });
  });

  it('treats a null base ref as an empty old side instead of falling back to HEAD', async () => {
    const note = await core!.comments.create({
      taskId,
      filePath: file,
      line: 5,
      side: 'old',
      body: 'Nothing to compare the old side against',
      anchor: { mode: 'branch', baseRef: null, headRef: null },
    });
    expect(note).toMatchObject({ anchorMode: 'branch', excerpt: null, stale: false });
    expect((await findBranch(note.id, file)).placement).toEqual({ kind: 'inline' });
  });

  it('reports a branch note on another file as file_not_in_diff', async () => {
    const note = await core!.comments.create({
      taskId,
      filePath: otherFile,
      line: 2,
      side: 'new',
      body: 'Is other two final?',
      anchor: { mode: 'branch', baseRef: baseHash, headRef: null },
    });
    expect(note).toMatchObject({
      anchorMode: 'branch',
      excerpt: 'other two',
      stale: false,
    });
    expect((await findBranch(note.id, file)).placement).toEqual({
      kind: 'outside',
      reason: 'file_not_in_diff',
    });
    expect((await findBranch(note.id, otherFile)).placement).toEqual({ kind: 'inline' });
  });
});

describe('branch-diff notes anchored to a selected commit', () => {
  const commitRepo = path.join(tempRoot, 'commit-repo');
  const commitFile = 'src/commit.txt';
  let commitTaskId = '';
  let parentHash = '';
  let headHash = '';

  beforeAll(async () => {
    mkdirSync(commitRepo, { recursive: true });
    git(['init', '-b', 'main'], commitRepo);
    git(['config', 'user.name', 'Nest'], commitRepo);
    git(['config', 'user.email', 'nest@example.com'], commitRepo);
    write(commitFile, ['a1', 'a2'], commitRepo);
    git(['add', '.'], commitRepo);
    git(['commit', '-m', 'init'], commitRepo);
    parentHash = git(['rev-parse', 'HEAD'], commitRepo);
    write(commitFile, ['a1', 'a2', 'b3'], commitRepo);
    git(['add', '.'], commitRepo);
    git(['commit', '-m', 'add b3'], commitRepo);
    headHash = git(['rev-parse', 'HEAD'], commitRepo);

    const { project } = await core!.projects.add(commitRepo);
    commitTaskId = core!.tasks.ensureCheckout(project.id).id;
  });

  it('anchors to the commit blob, not the worktree, and stays inline after the file changes', async () => {
    const note = await core!.comments.create({
      taskId: commitTaskId,
      filePath: commitFile,
      line: 3,
      side: 'new',
      body: 'Why add b3?',
      anchor: { mode: 'branch', baseRef: parentHash, headRef: headHash },
    });
    expect(note).toMatchObject({
      anchorMode: 'branch',
      line: 3,
      excerpt: 'b3',
      stale: false,
    });

    // The worktree no longer has the anchored line; the commit still does.
    write(commitFile, ['a1', 'rewritten'], commitRepo);
    const listed = (
      await core!.comments.list(commitTaskId, { mode: 'branch', path: commitFile })
    ).find((item) => item.id === note.id);
    expect(listed).toMatchObject({
      line: 3,
      stale: false,
      placement: { kind: 'inline' },
    });
    expect(listed?.excerpt).toBe('b3');
  });
});
