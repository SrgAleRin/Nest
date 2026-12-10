import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiffFile, GitDiff } from '@nest/shared';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-diff-modes-'));
const repoPath = path.join(tempRoot, 'repo');

let core: Core | null = null;
let projectId = '';
let checkoutId = '';
let worktreeId = '';
/** Workspace of the worktree task the diff modes are tested against. */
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

/** Ten-line fixture committed on `main`, so a one-line edit keeps the rename. */
function baselineText(fifth = '5'): string {
  return `${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    .map((n) => `baseline ${n === 5 ? fifth : n}`)
    .join('\n')}\n`;
}

function fileByPath(diff: GitDiff, filePath: string, staged?: boolean): DiffFile | undefined {
  return diff.files.find(
    (file) => file.path === filePath && (staged === undefined || file.staged === staged),
  );
}

/** Added lines as [new-side line number, text]; new-side numbers are the anchors. */
function addedLines(file: DiffFile | undefined): Array<[number, string]> {
  if (!file) throw new Error('diff file is missing');
  return file.hunks.flatMap((hunk) =>
    hunk.lines
      .filter((line) => line.type === 'add')
      .map((line): [number, string] => [line.newLine ?? 0, line.text]),
  );
}

beforeAll(async () => {
  mkdirSync(repoPath, { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  git(['config', 'user.name', 'Nest'], repoPath);
  git(['config', 'user.email', 'nest@example.com'], repoPath);
  write('one\ntwo\nthree\n', 'base.txt', repoPath);
  write('line1\nline2\n', 'partial.txt', repoPath);
  // Long enough for git to keep the rename when one line changes.
  write(baselineText(), 'baseline.txt', repoPath);
  const context = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`);
  write(`${context.join('\n')}\n`, 'context.txt', repoPath);
  git(['add', '.'], repoPath);
  git(['commit', '-m', 'init'], repoPath);

  core = createCore({
    dbPath: path.join(tempRoot, 'nest.db'),
    worktreesRoot: path.join(tempRoot, 'worktrees'),
    fakeHarnessScript: path.join(tempRoot, 'missing-harness.mjs'),
  });
  const { project } = await core.projects.add(repoPath);
  projectId = project.id;
  checkoutId = core.tasks.ensureCheckout(projectId).id;

  const task = await core.tasks.create({ projectId, title: 'diff modes', baseRef: 'main' });
  worktreeId = task.id;
  workspace = task.workspacePath;
  context[49] = 'changed';
  write(`${context.join('\n')}\n`, 'context.txt');

  // One file per state the modes must distinguish: staged only, unstaged only,
  // partially staged (index keeps line3, the worktree adds line4) and untracked.
  write('const staged = 1;\nconst stagedTwo = 2;\n', 'staged-only.ts');
  git(['add', 'staged-only.ts'], workspace);
  write('unstaged line\n', 'unstaged-only.ts');
  write('line1\nline2\nline3\n', 'partial.txt');
  git(['add', 'partial.txt'], workspace);
  write('line1\nline2\nline3\nline4\n', 'partial.txt');
  write('untracked\n', 'untracked.txt');
});

afterAll(() => {
  core?.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('diff modes', () => {
  it('shows a staged-only file in the default flow', async () => {
    const diff = await core!.git.diff(worktreeId);

    expect(diff.descriptor).toEqual({
      mode: 'both',
      baseRef: null,
      workspaceIncludesIndex: false,
      anchorSide: 'mixed',
    });
    // The default view is a per-file union, so a full index never reads as
    // "no changes to review".
    const sides = diff.files.map((file) => `${file.path}:${file.staged ? 'staged' : 'unstaged'}`);
    expect(sides).toContain('staged-only.ts:staged');
    expect(sides).toContain('unstaged-only.ts:unstaged');
    expect(sides).toContain('partial.txt:staged');
    expect(sides).toContain('partial.txt:unstaged');
    expect(sides).toContain('untracked.txt:unstaged');
  });

  it('reports the staged side with index line numbers', async () => {
    const diff = await core!.git.diff(worktreeId, { mode: 'staged' });

    expect(diff.descriptor).toMatchObject({ mode: 'staged', baseRef: null, anchorSide: 'index' });
    expect(addedLines(fileByPath(diff, 'staged-only.ts'))).toEqual([
      [1, 'const staged = 1;'],
      [2, 'const stagedTwo = 2;'],
    ]);
    // Worktree-only and untracked files are not on this side.
    expect(fileByPath(diff, 'unstaged-only.ts')).toBeUndefined();
    expect(fileByPath(diff, 'untracked.txt')).toBeUndefined();
    // Only the staged part of a partially staged file: the index stops at line3.
    expect(addedLines(fileByPath(diff, 'partial.txt', true))).toEqual([[3, 'line3']]);
  });

  it('reports the unstaged side with working tree line numbers', async () => {
    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged' });

    expect(diff.descriptor).toMatchObject({
      mode: 'unstaged',
      baseRef: null,
      anchorSide: 'worktree',
    });
    expect(addedLines(fileByPath(diff, 'unstaged-only.ts'))).toEqual([[1, 'unstaged line']]);
    expect(addedLines(fileByPath(diff, 'untracked.txt'))).toEqual([[1, 'untracked']]);
    expect(fileByPath(diff, 'staged-only.ts')).toBeUndefined();
    // The index already has line3, so the worktree change starts at line4.
    expect(addedLines(fileByPath(diff, 'partial.txt', false))).toEqual([[4, 'line4']]);
  });

  it('compares the workspace against the recorded task base, index included', async () => {
    const diff = await core!.git.diff(worktreeId, { mode: 'base' });

    expect(diff.descriptor).toEqual({
      mode: 'base',
      baseRef: 'main',
      workspaceIncludesIndex: true,
      anchorSide: 'worktree',
    });
    // Both index-only and worktree-only work is visible, because the workspace
    // side is the working tree with the index applied.
    expect(fileByPath(diff, 'staged-only.ts')).toBeDefined();
    expect(fileByPath(diff, 'unstaged-only.ts')).toBeDefined();
    expect(fileByPath(diff, 'untracked.txt')).toBeDefined();
    expect(addedLines(fileByPath(diff, 'partial.txt'))).toEqual([
      [3, 'line3'],
      [4, 'line4'],
    ]);
    expect(addedLines(fileByPath(diff, 'staged-only.ts'))).toEqual([
      [1, 'const staged = 1;'],
      [2, 'const stagedTwo = 2;'],
    ]);
  });

  it('labels the base of a checkout that sits on its own base branch as HEAD', async () => {
    write('one\nTWO\nthree\n', 'base.txt', repoPath);
    write('staged in the checkout\n', 'checkout-only.js', repoPath);
    git(['add', 'checkout-only.js'], repoPath);

    const diff = await core!.git.diff(checkoutId, { mode: 'base' });
    expect(diff.descriptor).toMatchObject({ mode: 'base', baseRef: 'HEAD' });
    expect(diff.descriptor.workspaceIncludesIndex).toBe(true);
    expect(diff.files.map((file) => file.path).sort()).toEqual(['base.txt', 'checkout-only.js']);
  });

  it('scopes a mode to one path when a file is named', async () => {
    const diff = await core!.git.diff(worktreeId, { mode: 'staged', path: 'staged-only.ts' });
    expect(diff.files.map((file) => file.path)).toEqual(['staged-only.ts']);
  });

  it('expands context for one file and keeps notes on those lines visible', async () => {
    const git = core!.git;
    const notes = core!.comments;
    const mode = 'unstaged';
    const filePath = 'context.txt';
    const overview = await git.diff(worktreeId, { mode });
    const focused = await git.diff(worktreeId, { mode, path: filePath });
    const compact = fileByPath(overview, filePath)?.hunks[0]?.lines ?? [];
    const expanded = fileByPath(focused, filePath)?.hunks[0]?.lines ?? [];
    expect(compact[0]?.newLine).toBe(47);
    expect(expanded[0]?.newLine).toBe(1);
    expect(expanded.at(-1)?.newLine).toBe(130);
    expect(addedLines(fileByPath(focused, filePath))).toEqual([[50, 'changed']]);

    const note = await notes.create({
      taskId: worktreeId,
      filePath,
      line: 1,
      side: 'new',
      body: 'Check the file header',
      anchor: { mode },
    });
    const listed = async (path?: string) =>
      (await notes.list(worktreeId, { mode, path })).find((item) => item.id === note.id);
    expect((await listed(filePath))?.placement).toEqual({ kind: 'inline' });
    expect((await listed())?.placement).toEqual({ kind: 'outside', reason: 'not_in_patch' });
  });

  it('refuses a traversal path instead of reading outside the workspace', async () => {
    await expect(core!.git.diff(worktreeId, { path: '../outside.txt' })).rejects.toMatchObject({
      code: 'invalid_path',
    });
  });

  it('refuses an absolute path outside the workspace', async () => {
    await expect(
      core!.git.diff(worktreeId, { path: path.join(repoPath, 'base.txt') }),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });

  it('edits only the working file and refuses to save a stale draft', async () => {
    const service = core!.git;
    const name = 'editable.txt';
    write('\uFEFFstaged\r\n', name);
    git(['add', '--', name], workspace);
    await expect(service.readDiffEdit(worktreeId, name, 'both')).rejects.toMatchObject({
      code: 'diff_edit_unavailable',
    });
    write('\uFEFFworking\r\n', name);
    const opened = await service.readDiffEdit(worktreeId, name, 'unstaged');
    expect(opened.text).toBe('working\n');
    // The baseline is the index blob, normalized the same way as the draft.
    expect(opened.originalText).toBe('staged\n');

    const edit = { path: name, mode: 'unstaged' as const, expectedHash: opened.fileHash };
    const saved = await service.saveDiffEdit(worktreeId, { ...edit, text: 'edited\nagain\n' });
    expect(read(name)).toBe('\uFEFFedited\r\nagain\r\n');
    // The returned hash describes the bytes now on disk.
    expect(saved.fileHash).toBe(
      createHash('sha256')
        .update(readFileSync(path.join(workspace, name)))
        .digest('hex'),
    );
    // A second save can use that hash without reading the file again.
    const resaved = await service.saveDiffEdit(worktreeId, {
      ...edit,
      expectedHash: saved.fileHash,
      text: 'edited\nagain\nthird\n',
    });
    expect(read(name)).toBe('\uFEFFedited\r\nagain\r\nthird\r\n');
    expect(resaved.fileHash).toBe(
      createHash('sha256')
        .update(readFileSync(path.join(workspace, name)))
        .digest('hex'),
    );
    expect(saved.fileHash).not.toBe(resaved.fileHash);
    expect(await service.diff(worktreeId, { path: name, mode: 'staged' })).toMatchObject({
      files: [{ hunks: [{ lines: [{ text: expect.stringContaining('staged') }] }] }],
    });

    const later = await service.readDiffEdit(worktreeId, name, 'unstaged');
    write('\uFEFFexternal\r\n', name);
    await expect(
      service.saveDiffEdit(worktreeId, { ...edit, expectedHash: later.fileHash, text: 'draft' }),
    ).rejects.toMatchObject({ code: 'diff_edit_stale' });
    expect(read(name)).toBe('\uFEFFexternal\r\n');
    await expect(service.readDiffEdit(worktreeId, '../outside.txt', 'both')).rejects.toMatchObject({
      code: 'invalid_path',
    });
    // A rename source is a path too, so it is validated like one.
    await expect(
      service.readDiffEdit(worktreeId, name, 'both', '../outside.txt'),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });

  it('reads the index as the baseline in both and unstaged modes', async () => {
    const service = core!.git;
    const both = await service.readDiffEdit(worktreeId, 'partial.txt', 'both');
    expect(both.text).toBe('line1\nline2\nline3\nline4\n');
    expect(both.originalText).toBe('line1\nline2\nline3\n');

    const unstaged = await service.readDiffEdit(worktreeId, 'partial.txt', 'unstaged');
    expect(unstaged.originalText).toBe('line1\nline2\nline3\n');
    expect(unstaged.text).toBe(both.text);
  });

  it('reads an empty baseline for an untracked file', async () => {
    write('brand new\n', 'fresh.txt');

    const opened = await core!.git.readDiffEdit(worktreeId, 'fresh.txt', 'unstaged');
    expect(opened.text).toBe('brand new\n');
    expect(opened.originalText).toBe('');
  });

  it('reads the task base ref as the baseline in base mode', async () => {
    write(baselineText('FIVE'), 'baseline.txt');

    const opened = await core!.git.readDiffEdit(worktreeId, 'baseline.txt', 'base');
    expect(opened.text).toBe(baselineText('FIVE'));
    expect(opened.originalText).toBe(baselineText());
  });

  it('reads the rename source as the baseline when oldPath is given', async () => {
    git(['mv', 'baseline.txt', 'renamed.txt'], workspace);
    write(baselineText('FIVE'), 'renamed.txt');

    const opened = await core!.git.readDiffEdit(worktreeId, 'renamed.txt', 'base', 'baseline.txt');
    expect(opened.text).toBe(baselineText('FIVE'));
    // The baseline comes from the source path, which still holds `baseline 5`.
    expect(opened.originalText).toBe(baselineText());
  });

  it('edits mixed CRLF/LF files while preserving untouched line endings and BOM', async () => {
    const service = core!.git;
    const name = 'mixed-eol.cs';
    write('\uFEFFline1\r\nline2\nline3\r\nline4\r\n', name);
    git(['add', '--', name], workspace);
    write('\uFEFFline1\r\nline2\nline3 changed\r\nline4\r\n', name);

    const opened = await service.readDiffEdit(worktreeId, name, 'unstaged');
    expect(opened.text).toBe('line1\nline2\nline3 changed\nline4\n');
    expect(opened.originalText).toBe('line1\nline2\nline3\nline4\n');

    const saved = await service.saveDiffEdit(worktreeId, {
      path: name,
      mode: 'unstaged',
      expectedHash: opened.fileHash,
      text: 'line1\nline2\nline3 edited\ninserted\nline4\n',
    });

    // Line 2 keeps its original LF; untouched CRLF lines keep CRLF; new/edited
    // lines pick the dominant ending (CRLF) and BOM stays intact.
    expect(read(name)).toBe('\uFEFFline1\r\nline2\nline3 edited\r\ninserted\r\nline4\r\n');
    expect(saved.fileHash).toBe(
      createHash('sha256')
        .update(readFileSync(path.join(workspace, name)))
        .digest('hex'),
    );
  });

  it('still rejects invalid UTF-8 files in the diff editor', async () => {
    const name = 'latin1.txt';
    writeFileSync(path.join(workspace, name), Buffer.from([0x61, 0xff, 0x62, 0x0a]));
    await expect(core!.git.readDiffEdit(worktreeId, name, 'unstaged')).rejects.toMatchObject({
      code: 'diff_edit_unsupported',
    });
  });
});

describe('single-file diff', () => {
  it('diffs one modified file and keeps its working line count', async () => {
    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged', path: 'context.txt' });

    expect(diff.descriptor).toMatchObject({ mode: 'unstaged', anchorSide: 'worktree' });
    expect(diff.files.map((file) => `${file.path}:${file.staged}:${file.status}`)).toEqual([
      'context.txt:false:modified',
    ]);
    expect(fileByPath(diff, 'context.txt')?.worktreeLineCount).toBe(200);
  });

  it('diffs an untracked file at the root as one addition block', async () => {
    const name = 'single untracked.txt';
    write('one\ntwo\n', name);

    const diff = await core!.git.diff(worktreeId, { mode: 'unstaged', path: name });

    expect(diff.files.map((file) => `${file.path}:${file.status}:${file.additions}`)).toEqual([
      `${name}:added:2`,
    ]);
    // The patch was built from the working file, so its line count is already
    // known: the file is not read a second time.
    expect(fileByPath(diff, name)?.worktreeLineCount).toBe(2);
  });

  it('reaches a file inside a new directory, by file and by directory path', async () => {
    mkdirSync(path.join(workspace, 'new dir'), { recursive: true });
    write('nested\n', 'new dir/inner file.txt');

    const file = await core!.git.diff(worktreeId, {
      mode: 'unstaged',
      path: 'new dir/inner file.txt',
    });
    expect(file.files.map((entry) => entry.path)).toEqual(['new dir/inner file.txt']);

    // The status reports the whole new tree as one `new dir/` entry, which is
    // the path the panel asks for when the directory is picked.
    const dir = await core!.git.diff(worktreeId, { mode: 'unstaged', path: 'new dir/' });
    expect(dir.files.map((entry) => entry.path)).toEqual(['new dir/inner file.txt']);
  });

  it('answers an unchanged path with no files and no truncation note', async () => {
    const diff = await core!.git.diff(worktreeId, { mode: 'both', path: 'base.txt' });

    expect(diff.files).toEqual([]);
    expect(diff.truncated).toBeUndefined();
    expect(diff.descriptor).toMatchObject({ mode: 'both', anchorSide: 'mixed' });
  });
});

describe('stage and unstage from the diff panel', () => {
  it('stages and unstages a tracked file without touching the worktree copy', async () => {
    const before = read('unstaged-only.ts');

    const stagedStatus = await core!.git.stage(worktreeId, ['unstaged-only.ts']);
    expect(read('unstaged-only.ts')).toBe(before);
    expect(stagedStatus.files.find((file) => file.path === 'unstaged-only.ts')).toMatchObject({
      staged: true,
      worktreeStatus: ' ',
    });
    const stagedDiff = await core!.git.diff(worktreeId, { mode: 'staged' });
    expect(fileByPath(stagedDiff, 'unstaged-only.ts')?.staged).toBe(true);

    const unstagedStatus = await core!.git.unstage(worktreeId, ['unstaged-only.ts']);
    expect(read('unstaged-only.ts')).toBe(before);
    // Unstaging a file that was never committed leaves it untracked, not gone.
    expect(unstagedStatus.files.find((file) => file.path === 'unstaged-only.ts')).toMatchObject({
      staged: false,
      untracked: true,
    });
  });

  it('round-trips a staged file back to the same staged state', async () => {
    const before = read('staged-only.ts');

    const unstagedStatus = await core!.git.unstage(worktreeId, ['staged-only.ts']);
    expect(read('staged-only.ts')).toBe(before);
    expect(unstagedStatus.files.find((file) => file.path === 'staged-only.ts')).toMatchObject({
      staged: false,
      untracked: true,
    });

    const stagedStatus = await core!.git.stage(worktreeId, ['staged-only.ts']);
    expect(read('staged-only.ts')).toBe(before);
    expect(stagedStatus.files.find((file) => file.path === 'staged-only.ts')).toMatchObject({
      staged: true,
      untracked: false,
    });
  });

  it('refuses paths outside the workspace', async () => {
    await expect(core!.git.stage(worktreeId, ['../outside.txt'])).rejects.toMatchObject({
      code: 'invalid_path',
    });
    await expect(
      core!.git.unstage(worktreeId, [path.join(repoPath, 'base.txt')]),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });
});
