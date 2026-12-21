import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_FILE_PREVIEW_LINES } from '@nest/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCore, type Core } from '../src/index.js';
import { parseWorktreeListing } from '../src/services/files.js';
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

/** Above the old 5000 cap, so a capped listing cannot pass the count check. */
const BULK_FILES = 5100;
const BULK_PER_DIR = 100;
const COMMIT_AUTHOR = '--author=Nest <nest@example.com>';

async function listPaths(ref?: string): Promise<string[]> {
  const result = await core!.files.list(taskId, ref);
  return result.files.map((file) => file.path);
}

function commit(message: string, ...paths: string[]): void {
  git(
    ['commit', COMMIT_AUTHOR, '-m', message, ...(paths.length ? ['--', ...paths] : [])],
    repoPath,
  );
}

/** Windows-1251 bytes: ASCII as is, Cyrillic А-я as 0xC0..0xFF. */
function cp1251(text: string): Buffer {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code >= 0x0410 && code <= 0x044f) bytes.push(0xc0 + (code - 0x0410));
    else throw new Error(`Cannot encode ${char} as windows-1251`);
  }
  return Buffer.from(bytes);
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
  writeFileSync(path.join(repoPath, 'файл с пробелом.txt'), '# файл\n', 'utf8');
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
  // A Windows runner may still hold a handle inside a five-thousand-file
  // worktree (git's index, a virus scanner walking what was just written), so
  // the cleanup retries and never fails a suite whose assertions passed.
  try {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // A leaked temp directory is cheaper than a red run.
  }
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

  // `realpathSync.native` (libuv, like `fs/promises.realpath` in the core) expands
  // Windows 8.3 short names such as `RUNNER~1`; the JS implementation keeps them.
  it('reveals an existing file by its physical path', async () => {
    const target = await core!.files.reveal(taskId, 'src/app.ts');
    expect(target).toEqual({
      path: realpathSync.native(path.join(repoPath, 'src', 'app.ts')),
      kind: 'file',
    });
  });

  it('reveals a directory as a directory', async () => {
    expect(await core!.files.reveal(taskId, 'src')).toEqual({
      path: realpathSync.native(path.join(repoPath, 'src')),
      kind: 'directory',
    });
  });

  it('falls back to the nearest existing directory for a file that is gone', async () => {
    expect(await core!.files.reveal(taskId, 'src/missing.ts')).toEqual({
      path: realpathSync.native(path.join(repoPath, 'src')),
      kind: 'directory',
    });
  });

  it('rejects paths outside the workspace', async () => {
    await expect(core!.files.reveal(taskId, '../outside.txt')).rejects.toMatchObject({
      code: 'invalid_path',
    });
    await expect(
      core!.files.reveal(taskId, path.join(tempRoot, 'outside.txt')),
    ).rejects.toMatchObject({ code: 'invalid_path' });
  });

  it('rejects a link that resolves outside the workspace', async (context) => {
    const linkPath = path.join(repoPath, 'escape');
    try {
      symlinkSync(tempRoot, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      context.skip();
      return;
    }
    try {
      await expect(core!.files.reveal(taskId, 'escape/outside.txt')).rejects.toMatchObject({
        code: 'path_outside_workspace',
      });
    } finally {
      rmSync(linkPath, { recursive: true, force: true });
    }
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

describe('file encodings', () => {
  it('reports the encoding of a working file and of a revision', async () => {
    expect((await core!.files.read(taskId, 'README.md')).encoding).toBe('utf-8');
    expect((await core!.files.read(taskId, 'blob.bin')).encoding).toBe('binary');
    expect((await core!.files.read(taskId, 'README.md', 'main')).encoding).toBe('utf-8');
  });

  it('reports windows-1251 for cp1251 bytes and utf-8-bom for a BOM', async () => {
    const russian = 'Привет, мир! Это тестовая строка для проверки кодировки.';
    writeFileSync(path.join(repoPath, 'cp1251.txt'), cp1251(russian));
    writeFileSync(
      path.join(repoPath, 'bom.txt'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('plain ascii\n', 'ascii')]),
    );

    expect((await core!.files.read(taskId, 'cp1251.txt')).encoding).toBe('windows-1251');
    expect((await core!.files.read(taskId, 'bom.txt')).encoding).toBe('utf-8-bom');
  });

  it('labels several working files at once and skips what cannot be read', async () => {
    writeFileSync(path.join(repoPath, 'batch-cp1251.txt'), cp1251('Проверка кодировки файла.'));
    const cyrillic = 'файл с пробелом.txt';

    const encodings = await core!.files.encodings(taskId, [
      'README.md',
      'src/app.ts',
      'blob.bin',
      'batch-cp1251.txt',
      cyrillic,
      'missing.txt',
      'src',
      '../outside.txt',
      'README.md',
    ]);

    expect(encodings).toEqual({
      'README.md': 'utf-8',
      'src/app.ts': 'utf-8',
      'blob.bin': 'binary',
      'batch-cp1251.txt': 'windows-1251',
      [cyrillic]: 'utf-8',
    });
    // The repeated path yields one key, and every unreadable path no key at all.
    expect(Object.keys(encodings)).toHaveLength(5);
  });
});

describe('worktree listing records', () => {
  // Windows cannot hold a tab in a filename at all (Win32 rejects control
  // characters, and git calls such a path invalid), so the ambiguous entry is
  // read from the stream git would produce on a filesystem that can:
  // a cached entry is `<mode> <sha> <stage>\t<path>`, while an untracked one is
  // a bare path that may carry a tab of its own.
  const listing = [
    `100644 ${'a'.repeat(40)} 0\tsrc/app.ts`,
    `160000 ${'b'.repeat(40)} 0\tmods/sub`,
    'nested/',
    `100644 ${'c'.repeat(40)} 1\tconflict.txt`,
    `100644 ${'c'.repeat(40)} 2\tconflict.txt`,
    `100644 ${'c'.repeat(40)} 3\tconflict.txt`,
    'untracked\ttab-name.txt',
    '',
  ].join('\0');

  it('keeps a bare path that contains a tab as one whole path', () => {
    // Dropped: the gitlink and the nested repository directory. Folded: the
    // three stages of the conflict. Kept whole: the tab of the untracked name.
    expect(parseWorktreeListing(listing)).toEqual([
      'src/app.ts',
      'conflict.txt',
      'untracked\ttab-name.txt',
    ]);
  });
});

// The listing defects and the bulk listing share one workspace, so these tests
// build on each other and run after every test above, in this order. The bulk
// test comes last: thousands of extra paths would only slow the earlier ones.
describe('a wide workspace', () => {
  it('does not list a nested repository directory', async () => {
    const nested = path.join(repoPath, 'nested-repo');
    mkdirSync(nested, { recursive: true });
    git(['init', '-b', 'main'], nested);
    writeFileSync(path.join(nested, 'inner.txt'), 'inner\n', 'utf8');
    git(['add', '.'], nested);

    const paths = await listPaths();

    // git reports the directory as one `nested-repo/` entry, which is no file.
    expect(paths).not.toContain('nested-repo/');
    expect(paths.some((filePath) => filePath.startsWith('nested-repo'))).toBe(false);
  });

  it('does not list a submodule gitlink', async () => {
    const source = path.join(tempRoot, 'submodule-source');
    mkdirSync(source, { recursive: true });
    git(['init', '-b', 'main'], source);
    writeFileSync(path.join(source, 'inner.txt'), 'inner\n', 'utf8');
    git(['add', '.'], source);
    git(['commit', COMMIT_AUTHOR, '-m', 'inner'], source);
    // A local source needs the file protocol, which git blocks by default.
    git(['-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'mods/sub'], repoPath);

    const paths = await listPaths();

    // The staging record is a mode 160000 gitlink: there is no blob to preview.
    expect(paths).not.toContain('mods/sub');
    expect(paths).toContain('.gitmodules');
  });

  it('skips a gitlink in a revision listing and keeps blobs', async () => {
    commit('add submodule', '.gitmodules', 'mods/sub');

    const paths = await listPaths('main');

    expect(paths).not.toContain('mods/sub');
    expect(paths).toContain('.gitmodules');
    expect(paths).toContain('README.md');
    expect(paths).toContain('src/app.ts');
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('lists a conflicted path exactly once', async () => {
    writeFileSync(path.join(repoPath, 'conflict.txt'), 'base\n', 'utf8');
    git(['add', 'conflict.txt'], repoPath);
    commit('conflict base', 'conflict.txt');

    git(['checkout', '-b', 'conflict-side'], repoPath);
    writeFileSync(path.join(repoPath, 'conflict.txt'), 'side\n', 'utf8');
    commit('conflict side', 'conflict.txt');

    git(['checkout', 'main'], repoPath);
    writeFileSync(path.join(repoPath, 'conflict.txt'), 'main\n', 'utf8');
    commit('conflict main', 'conflict.txt');

    // A conflicted path has one index entry per stage: stage 1, 2 and 3.
    expect(() => git(['merge', 'conflict-side'], repoPath)).toThrow();
    try {
      const paths = await listPaths();
      expect(paths.filter((filePath) => filePath === 'conflict.txt')).toHaveLength(1);
    } finally {
      git(['merge', '--abort'], repoPath);
    }
  });
  it('lists every file above the old 5000 cap', { timeout: 300_000 }, async () => {
    const before = await core!.files.list(taskId);
    const created: string[] = [];

    // Many small directories, because a flat directory of 6000 entries is
    // slower to create, enumerate and sort than a spread-out tree.
    for (let dir = 0; dir < BULK_FILES / BULK_PER_DIR; dir += 1) {
      const directory = path.join(repoPath, 'bulk', `dir${dir}`);
      mkdirSync(directory, { recursive: true });
      for (let file = 0; file < BULK_PER_DIR; file += 1) {
        const name = `file${dir}-${file}.txt`;
        writeFileSync(path.join(directory, name), `${dir} ${file}\n`, 'utf8');
        created.push(`bulk/dir${dir}/${name}`);
      }
    }
    // Tracked, not merely untracked: the listing must be complete either way.
    git(['add', 'bulk'], repoPath);

    const result = await core!.files.list(taskId);
    const paths = result.files.map((file) => file.path);

    expect(created).toHaveLength(BULK_FILES);
    expect(paths).toHaveLength(before.files.length + BULK_FILES);
    expect(new Set(paths).size).toBe(paths.length);
    const listed = new Set(paths);
    expect(created.every((filePath) => listed.has(filePath))).toBe(true);
  });
});
