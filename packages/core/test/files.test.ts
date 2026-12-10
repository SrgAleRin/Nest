import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_FILE_PREVIEW_LINES } from '@nest/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import './gitEnv.js';

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-files-'));
const repoPath = path.join(tempRoot, 'repo');
/** The 512 KB cap on a revision preview. */
const MAX_PREVIEW_BYTES = 512 * 1024;
const largeContent = 'x'.repeat(600 * 1024);
const largeBinarySize = 64 * 1024;
const largeBinary = Buffer.alloc(largeBinarySize, 0x41);
largeBinary[0] = 0;
// Above the preview cap as well, so a binary blob in history proves it is not
// reported as a truncated text preview.
const hugeBinarySize = 3 * MAX_PREVIEW_BYTES;
const hugeBinary = Buffer.alloc(hugeBinarySize, 0x41);
hugeBinary[0] = 0;
let core: Core | null = null;
let taskId = '';

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true });
}

beforeAll(async () => {
  mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  git(['init', '-b', 'main'], repoPath);
  writeFileSync(path.join(repoPath, '.gitignore'), 'ignored.txt\n', 'utf8');
  writeFileSync(path.join(repoPath, 'README.md'), '# files\n', 'utf8');
  writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const answer = 42;\n', 'utf8');
  writeFileSync(path.join(repoPath, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0]));
  writeFileSync(path.join(repoPath, 'large.txt'), largeContent, 'utf8');
  writeFileSync(path.join(repoPath, 'large-blob.bin'), largeBinary);
  writeFileSync(path.join(repoPath, 'huge-blob.bin'), hugeBinary);
  writeFileSync(path.join(repoPath, 'blame file.txt'), 'first\nlast\n', 'utf8');
  writeFileSync(
    path.join(repoPath, 'many-lines.txt'),
    'line\n'.repeat(MAX_FILE_PREVIEW_LINES + 1),
    'utf8',
  );
  git(['add', '.'], repoPath);
  git(['commit', '--author=Nest <nest@example.com>', '-m', 'init'], repoPath);

  // Untracked but not ignored: it belongs in the list. Ignored files do not.
  writeFileSync(path.join(repoPath, 'notes.md'), '# notes\n', 'utf8');
  writeFileSync(path.join(repoPath, 'blame file.txt'), 'first\nlocal edit\nlast\n', 'utf8');
  writeFileSync(path.join(repoPath, 'ignored.txt'), 'nope\n', 'utf8');
  writeFileSync(path.join(tempRoot, 'outside.txt'), 'outside\n', 'utf8');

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

describe('workspace files', () => {
  it('lists tracked and untracked files, skipping ignored ones', async () => {
    const result = await core!.files.list(taskId);
    const paths = result.files.map((file) => file.path);

    expect(paths).toEqual(
      expect.arrayContaining(['.gitignore', 'README.md', 'notes.md', 'src/app.ts']),
    );
    expect(paths).not.toContain('ignored.txt');
    // Sorted by codepoint, the order the renderer's tree rebuilds from anyway.
    expect(paths).toEqual([...paths].sort());
    expect(result.truncated).toBe(false);
  });

  it('reads a text file with its size', async () => {
    const content = await core!.files.read(taskId, 'src/app.ts');

    expect(content).toMatchObject({ path: 'src/app.ts', binary: false, truncated: false });
    expect(content.text).toBe('export const answer = 42;\n');
    expect(content.size).toBe(Buffer.byteLength(content.text));
  });

  it('marks binary files and does not return their bytes as text', async () => {
    const content = await core!.files.read(taskId, 'blob.bin');

    expect(content).toMatchObject({ binary: true, text: '', truncated: false });
    expect(content.size).toBe(5);
  });

  it('detects a large binary file without reading the preview', async () => {
    const content = await core!.files.read(taskId, 'large-blob.bin');

    expect(content).toMatchObject({ binary: true, text: '', truncated: false });
    expect(content.size).toBe(largeBinarySize);
  });

  it('truncates a large preview but reports the full size', async () => {
    const content = await core!.files.read(taskId, 'large.txt');

    expect(content.truncated).toBe(true);
    expect(content.size).toBe(largeContent.length);
    expect(content.text.length).toBeLessThan(content.size);
  });

  it('rejects paths outside the workspace', async () => {
    await expect(core!.files.read(taskId, '../outside.txt')).rejects.toMatchObject({
      code: 'invalid_path',
    });
    await expect(
      core!.files.read(taskId, path.join(tempRoot, 'outside.txt')),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });

  it('reports missing files and directories', async () => {
    await expect(core!.files.read(taskId, 'missing.txt')).rejects.toMatchObject({
      code: 'file_missing',
    });
    await expect(core!.files.read(taskId, 'src')).rejects.toMatchObject({ code: 'not_a_file' });
  });

  it('attributes working-tree lines and marks uncommitted lines', async () => {
    const commit = { hash: expect.stringMatching(/^[0-9a-f]+$/), author: 'Nest', summary: 'init' };

    expect(await core!.files.blame(taskId, 'blame file.txt')).toEqual([
      { startLine: 1, lineCount: 1, commit },
      { startLine: 2, lineCount: 1, commit: null },
      { startLine: 3, lineCount: 1, commit },
    ]);
  });

  it('attributes a revision without reading working-tree changes', async () => {
    expect(await core!.files.blame(taskId, 'blame file.txt', 'main')).toMatchObject([
      { startLine: 1, lineCount: 2, commit: { author: 'Nest', summary: 'init' } },
    ]);
  });

  it('only returns blame for preview lines', async () => {
    expect(await core!.files.blame(taskId, 'many-lines.txt')).toMatchObject([
      { startLine: 1, lineCount: MAX_FILE_PREVIEW_LINES },
    ]);
  });

  it('returns no history for untracked files and rejects paths outside the workspace', async () => {
    expect(await core!.files.blame(taskId, 'notes.md')).toEqual([]);
    await expect(core!.files.blame(taskId, '../outside.txt')).rejects.toMatchObject({
      code: 'invalid_path',
    });
  });
});

describe('revision files', () => {
  it('truncates a preview above the cap and reports the full size', async () => {
    const content = await core!.files.read(taskId, 'large.txt', 'main');

    expect(content).toMatchObject({ path: 'large.txt', binary: false, truncated: true });
    // The size comes from the object, not from the bytes the preview kept.
    expect(content.size).toBe(largeContent.length);
    expect(content.text).toHaveLength(MAX_PREVIEW_BYTES);
  });

  it('marks a binary blob in a revision and returns no text', async () => {
    const content = await core!.files.read(taskId, 'large-blob.bin', 'main');

    expect(content).toMatchObject({ binary: true, text: '', truncated: false });
    expect(content.size).toBe(largeBinarySize);
  });

  it('reports a large binary blob as untruncated, like the worktree read', async () => {
    const content = await core!.files.read(taskId, 'huge-blob.bin', 'main');

    // The read stops at the first NUL byte, so the size comes from the object
    // and no text is ever a truncated preview of a binary file.
    expect(content).toMatchObject({ path: 'huge-blob.bin', binary: true, text: '' });
    expect(content.size).toBe(hugeBinarySize);
    expect(content.truncated).toBe(false);
  });

  it('keeps the error codes of a revision path', async () => {
    await expect(core!.files.read(taskId, 'missing.txt', 'main')).rejects.toMatchObject({
      code: 'file_missing',
    });
    await expect(core!.files.read(taskId, 'src', 'main')).rejects.toMatchObject({
      code: 'not_a_file',
    });
    await expect(core!.files.read(taskId, 'README.md', 'no-such-ref')).rejects.toMatchObject({
      code: 'ref_missing',
    });
  });

  it('rejects an invalid revision path', async () => {
    await expect(core!.files.read(taskId, '../outside.txt', 'main')).rejects.toMatchObject({
      code: 'invalid_path',
    });
  });
});
