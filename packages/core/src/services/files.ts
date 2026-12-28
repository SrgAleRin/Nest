import path from 'node:path';
import { spawn } from 'node:child_process';
import { open, stat, type FileHandle } from 'node:fs/promises';
import { MAX_ENCODING_SNIFF_BYTES, detectFileEncoding } from '@nest/shared';
import type {
  FileBlameRange,
  FileContent,
  FileEncoding,
  WorkspaceFile,
  WorkspaceFiles,
} from '@nest/shared';
import { NestError } from '../errors.js';
import { gitRead, gitReadOrNull } from '../git/exec.js';
import { assertRef } from '../git/refs.js';
import { resolveInsideWorkspace } from '../paths.js';
import type { TaskService } from './tasks.js';

/**
 * A wide workspace is listed whole, so its paths can outgrow the default cap:
 * 100k paths of 100 bytes are already 10 MB, and a generated tree is larger.
 */
const LIST_MAX_BUFFER = 512 * 1024 * 1024;
const LIST_TIMEOUT_MS = 20_000;
/** A submodule is a gitlink: an index entry with no blob behind it. */
const GITLINK_MODE = '160000';
/** The preview is read-only, so a cap keeps a stray huge file from stalling the UI. */
const MAX_PREVIEW_BYTES = 512 * 1024;
const BINARY_CHECK_BYTES = 8000;
/** Cap of the encoding batch, matching the RPC contract of `files.encodings`. */
const MAX_ENCODING_PATHS = 500;

/**
 * Deterministic codepoint order, which is what the renderer's tree needs to
 * group sibling paths. `Intl.Collator` would run the ICU collation once per
 * comparison, and a wide workspace sorts tens of thousands of paths.
 */
function comparePath(a: WorkspaceFile, b: WorkspaceFile): number {
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
}

export class FilesService {
  constructor(private readonly tasks: TaskService) {}

  /**
   * Files of the task workspace: tracked files plus untracked files that are
   * not ignored. `git ls-files` already applies `.gitignore`, so a build
   * output directory never reaches the panel.
   *
   * The list is complete: a workspace is never truncated, because the panel is
   * the only way to reach a file of a generated or vendored tree.
   */
  async list(taskId: string, ref?: string): Promise<WorkspaceFiles> {
    const task = this.tasks.get(taskId);
    // With a revision the tree comes from the object database, so a branch that
    // is checked out elsewhere (or not at all) can be browsed without a checkout.
    const revision = ref ? await assertRevision(task.workspacePath, ref) : null;
    const paths = revision
      ? await listRevisionFiles(task.workspacePath, revision)
      : await listWorktreeFiles(task.workspacePath);

    const files: WorkspaceFile[] = paths.map((filePath) => ({ path: filePath }));
    files.sort(comparePath);
    return { files };
  }

  /** UTF-8 preview of one workspace file; binary files return an empty text. */
  async read(taskId: string, filePath: string, ref?: string): Promise<FileContent> {
    const task = this.tasks.get(taskId);
    if (ref) return readRevisionFile(task.workspacePath, filePath, ref);

    const root = path.resolve(task.workspacePath);
    const target = path.resolve(root, filePath);
    if (
      path.isAbsolute(filePath) ||
      (target !== root && !target.startsWith(`${root}${path.sep}`))
    ) {
      throw new NestError('invalid_path', `Path is outside the workspace: ${filePath}`);
    }

    const handle = await openFile(target, filePath);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new NestError('not_a_file', `${filePath} is not a file`);
      }

      // The binary sniff needs a few kilobytes, so a huge blob must not be
      // allocated and read only to be thrown away as binary.
      const checkLen = Math.min(stat.size, BINARY_CHECK_BYTES);
      const checkBuf = Buffer.alloc(checkLen);
      const { bytesRead: checkRead } = await handle.read(checkBuf, 0, checkLen, 0);
      const checkSlice = checkBuf.subarray(0, checkRead);
      if (checkSlice.includes(0)) {
        return {
          path: filePath,
          size: stat.size,
          text: '',
          binary: true,
          truncated: false,
          encoding: detectFileEncoding(checkSlice),
        };
      }

      // Text: read only the bytes the sniff did not cover, up to the preview cap.
      let bytes = checkSlice;
      if (stat.size > checkRead) {
        const restLen = Math.min(stat.size, MAX_PREVIEW_BYTES) - checkRead;
        const restBuf = Buffer.alloc(restLen);
        const { bytesRead: restRead } = await handle.read(restBuf, 0, restLen, checkRead);
        bytes = Buffer.concat([checkSlice, restBuf.subarray(0, restRead)]);
      }

      return {
        path: filePath,
        size: stat.size,
        text: bytes.toString('utf8'),
        binary: false,
        truncated: stat.size > bytes.length,
        encoding: detectFileEncoding(bytes.subarray(0, MAX_ENCODING_SNIFF_BYTES)),
      };
    } finally {
      await handle.close();
    }
  }

  /**
   * Detected encodings of working-tree files, for the panels that label several
   * files at once. A path that cannot be read inside the workspace (missing, a
   * directory, outside the boundary, unreadable) simply has no entry: this is a
   * label, never an error.
   */
  async encodings(taskId: string, paths: readonly string[]): Promise<Record<string, FileEncoding>> {
    const task = this.tasks.get(taskId);
    const unique = [...new Set(paths)].slice(0, MAX_ENCODING_PATHS);
    const result: Record<string, FileEncoding> = {};
    await Promise.all(
      unique.map(async (filePath) => {
        try {
          const target = await resolveInsideWorkspace(task.workspacePath, filePath);
          const bytes = await readHead(target, filePath);
          if (bytes === null) return;
          result[filePath] = detectFileEncoding(bytes);
        } catch {
          // One unreadable path must not fail the batch: it keeps no entry.
        }
      }),
    );
    return result;
  }

  async blame(taskId: string, filePath: string, ref?: string): Promise<FileBlameRange[]> {
    const { workspacePath } = this.tasks.get(taskId);
    const relative = assertRevisionPath(filePath);
    const revision = ref ? await assertRevision(workspacePath, ref) : 'HEAD';
    if (!ref) await resolveInsideWorkspace(workspacePath, relative);

    // Files absent from HEAD (including staged additions) have no attribution yet.
    const type = await gitReadOrNull(workspacePath, ['cat-file', '-t', `${revision}:${relative}`], {
      timeout: LIST_TIMEOUT_MS,
    });
    if (type !== 'blob') return [];

    const { stdout } = await gitRead(
      workspacePath,
      [
        'blame',
        '--incremental',
        '--no-textconv',
        '-L',
        // Open-ended: the preview shows its whole file, and blame has to cover
        // every line the preview can draw, not a fixed first slice.
        '1,',
        ...(ref ? [revision] : []),
        '--',
        relative,
      ],
      { timeout: LIST_TIMEOUT_MS },
    );
    return parseBlame(stdout);
  }

  /**
   * What the OS file manager should show for a workspace path: the physical
   * path, and whether it is a file to select or a directory to open.
   *
   * The path passes the same lexical and physical boundary checks as a file
   * read, so the renderer can only ever name something inside the workspace.
   * A path that is gone from disk (a tracked file deleted in the working tree)
   * resolves to its nearest existing directory, because a file manager can
   * select only what exists.
   */
  async reveal(
    taskId: string,
    filePath: string,
  ): Promise<{ path: string; kind: 'file' | 'directory' }> {
    const task = this.tasks.get(taskId);
    const target = await resolveInsideWorkspace(task.workspacePath, filePath);
    for (let current = target; ; current = path.dirname(current)) {
      const stats = await stat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw new NestError('file_unreadable', `Cannot read ${filePath}`);
      });
      if (stats) return { path: current, kind: stats.isDirectory() ? 'directory' : 'file' };
      const parent = path.dirname(current);
      // The workspace root exists, so the walk stops there; a missing root
      // means the workspace itself is gone.
      if (parent === current) throw new NestError('file_missing', `${filePath} was not found`);
    }
  }
}

function parseBlame(stdout: string): FileBlameRange[] {
  const ranges: FileBlameRange[] = [];
  const commits = new Map<string, NonNullable<FileBlameRange['commit']>>();
  let range: FileBlameRange | undefined;

  // Incremental blame emits ranges out of order and sends metadata once per hash.
  for (const line of stdout.split('\n')) {
    const header = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ (\d+) (\d+)$/.exec(line);
    if (header) {
      const hash = header[1]!;
      let commit = commits.get(hash) ?? null;
      if (!commit && !/^0+$/.test(hash)) {
        commit = { hash, author: '', summary: '' };
        commits.set(hash, commit);
      }
      range = { startLine: Number(header[2]), lineCount: Number(header[3]), commit };
    } else if (range && line.startsWith('filename ')) {
      ranges.push(range);
      range = undefined;
    } else if (range?.commit) {
      if (line.startsWith('author ')) range.commit.author = line.slice(7);
      if (line.startsWith('summary ')) range.commit.summary = line.slice(8);
    }
  }
  return ranges.sort((a, b) => a.startLine - b.startLine);
}

/**
 * Path inside a revision: relative, no empty segment and no `..`, so the
 * `<rev>:<path>` expression can never name an object outside the tree.
 */
function assertRevisionPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const invalid =
    normalized.length === 0 ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized) ||
    normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
  if (invalid) throw new NestError('invalid_path', `Invalid file path: ${filePath}`);
  return normalized;
}

async function assertRevision(cwd: string, ref: string): Promise<string> {
  const revision = assertRef(ref, 'revision');
  if (!(await gitReadOrNull(cwd, ['rev-parse', '--verify', '-q', revision]))) {
    throw new NestError('ref_missing', `Unknown revision: ${revision}`);
  }
  return revision;
}

/** Both listing commands can print a whole workspace, far above the default cap. */
const LIST_OPTIONS = { timeout: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BUFFER };

/**
 * Prefix of a cached entry in a `ls-files --stage` listing:
 * `<mode> <sha> <stage>\t<path>`. A bare untracked path never matches it, even
 * when the path itself contains a tab, because only a record has the exact
 * `<mode> <sha> <stage>` prefix before its first tab.
 */
const STAGE_RECORD = /^(\d{6}) [0-9a-f]{40,64} \d\t/;

/**
 * Files from one `git ls-files -z --stage --cached --others --exclude-standard`
 * stream, where `--stage` turns a cached entry into a staging record and leaves
 * an untracked entry a bare path.
 *
 * One call answers both because two would scan the index and the worktree
 * twice, which is exactly what a workspace of 100k+ files cannot afford. The
 * records are parsed strictly: a bare path may contain a tab of its own, so
 * "the first tab" is not the separator.
 *
 * A conflicted path is printed once per index stage, so it comes twice or three
 * times; an untracked nested repository is printed as a directory ending with
 * `/`; a submodule is a gitlink, an index entry with no blob behind it. None of
 * them is a file, so all of them are folded or dropped here.
 *
 * Exported for the test: Windows cannot hold a tab in a filename, so an
 * ambiguous bare path only ever arrives as data.
 */
export function parseWorktreeListing(stdout: string): string[] {
  const paths = new Set<string>();
  for (const entry of stdout.split('\0')) {
    if (!entry) continue;
    const record = STAGE_RECORD.exec(entry);
    if (record && record[1] === GITLINK_MODE) continue;
    // The path starts after the record prefix, which is the whole entry for a
    // bare untracked path.
    const filePath = normalizePath(record ? entry.slice(record[0].length) : entry);
    if (filePath.endsWith('/')) continue;
    paths.add(filePath);
  }
  return [...paths];
}

/** Files of the working tree: tracked and untracked, one entry per path. */
async function listWorktreeFiles(cwd: string): Promise<string[]> {
  const { stdout } = await gitRead(
    cwd,
    ['ls-files', '-z', '--stage', '--cached', '--others', '--exclude-standard'],
    LIST_OPTIONS,
  );
  return parseWorktreeListing(stdout);
}

/**
 * Files of a revision, read from the object database only.
 *
 * Without `--name-only` a `ls-tree` record also names the object type, so a
 * gitlink (type `commit`) is dropped exactly like the worktree listing does.
 */
async function listRevisionFiles(cwd: string, revision: string): Promise<string[]> {
  const { stdout } = await gitRead(cwd, ['ls-tree', '-r', '-z', revision, '--'], LIST_OPTIONS);

  const paths: string[] = [];
  for (const record of stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    // `<mode> <type> <sha>\t<path>`; only a blob is a file.
    if (record.slice(0, tab).split(' ')[1] !== 'blob') continue;
    paths.push(normalizePath(record.slice(tab + 1)));
  }
  // A tree holds one entry per path and `-r` never emits a subtree, so these
  // paths are already unique and no path can end with `/`.
  return paths;
}

/** The renderer's tree is built from `/`-separated paths. */
function normalizePath(raw: string): string {
  return raw.replace(/\\/g, '/');
}

/**
 * Bytes of one blob, read only as far as the preview needs.
 *
 * Git streams the object into a pipe, so the child is stopped at the preview cap
 * and at the first NUL byte of the sniff window: a 40 MB blob in history is
 * neither decoded into a string nor fully buffered. The caller decides what the
 * collected bytes mean, exactly like the working-tree read does.
 */
function readBlobPreview(cwd: string, target: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const args = ['--no-optional-locks', 'cat-file', 'blob', target];
    const command = `git ${args.join(' ')}`;
    const child = spawn('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let collected = 0;
    let sniff = Buffer.alloc(0);
    let stderr = '';
    let settled = false;

    const settle = (error: NestError | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).subarray(0, MAX_PREVIEW_BYTES));
    };

    /** The bytes collected so far answer the read, so git does not have to finish. */
    const stop = (error: NestError | null): void => {
      // A destroyed stream stops buffered pipe chunks from landing in `chunks`
      // after the promise settled; the kill then ends git itself.
      child.stdout?.destroy();
      child.kill();
      settle(error);
    };

    // A stalled git must not hold the preview open forever; the timer is armed
    // before any stream so a fast failure still clears it.
    const timer = setTimeout(() => {
      stop(new NestError('git_failed', `${command} timed out`));
    }, LIST_TIMEOUT_MS);
    // A pending timeout is no reason to keep the process alive.
    timer.unref();

    child.stdout!.on('data', (chunk: Buffer) => {
      if (settled) return;
      chunks.push(chunk);
      collected += chunk.length;
      // The sniff window is git's own binary test; once a NUL byte lands in it,
      // no further byte can change the answer.
      if (sniff.length < BINARY_CHECK_BYTES) {
        const room = BINARY_CHECK_BYTES - sniff.length;
        sniff = Buffer.concat([sniff, chunk.subarray(0, room)]);
        if (sniff.includes(0)) {
          stop(null);
          return;
        }
      }
      if (collected >= MAX_PREVIEW_BYTES) stop(null);
    });

    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });

    child.on('error', (error: NodeJS.ErrnoException) => {
      settle(
        error.code === 'ENOENT'
          ? new NestError('git_not_found', 'git is not installed or not on PATH')
          : new NestError('git_failed', `${command} failed`, error.message),
      );
    });

    child.on('close', (code) => {
      if (code === 0) settle(null);
      else settle(new NestError('git_failed', `${command} failed`, stderr.trim()));
    });
  });
}

/**
 * A file of a revision, read from Git objects only: the worktree is never
 * touched and the file does not have to exist on disk at all.
 */
async function readRevisionFile(cwd: string, filePath: string, ref: string): Promise<FileContent> {
  const revision = await assertRevision(cwd, ref);
  const target = `${revision}:${assertRevisionPath(filePath)}`;

  // One `cat-file --batch-check` answers the type and the size of the object in
  // a single spawn, where a missing path, a directory and a blob each say which
  // they are: `blob 42`, `tree 42` or `<target> missing`.
  const info = await gitReadOrNull(cwd, ['cat-file', '--batch-check=%(objecttype) %(objectsize)'], {
    input: `${target}\n`,
    timeout: LIST_TIMEOUT_MS,
  });
  if (info === null || info === '' || info.endsWith(' missing')) {
    throw new NestError('file_missing', `${filePath} was not found`);
  }
  const [objectType, sizeText] = info.split(' ');
  if (objectType !== 'blob') throw new NestError('not_a_file', `${filePath} is not a file`);

  const objectSize = Number(sizeText);
  const bytes = await readBlobPreview(cwd, target);
  const binary = bytes.subarray(0, BINARY_CHECK_BYTES).includes(0);
  const size = Number.isFinite(objectSize) ? objectSize : bytes.length;

  return {
    path: filePath,
    size,
    text: binary ? '' : bytes.toString('utf8'),
    binary,
    // Same rule as the working-tree read: a binary file returns no text at all,
    // so it is never a truncated preview; a text one is truncated only above the
    // cap, which is where the bounded read stopped.
    truncated: !binary && size > MAX_PREVIEW_BYTES,
    encoding: detectFileEncoding(bytes.subarray(0, MAX_ENCODING_SNIFF_BYTES)),
  };
}

/**
 * Leading bytes of a regular file, capped at the encoding sniff window. Anything
 * that is not a readable regular file answers null instead of throwing.
 */
async function readHead(target: string, filePath: string): Promise<Buffer | null> {
  const handle = await openFile(target, filePath);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const length = Math.min(info.size, MAX_ENCODING_SNIFF_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function openFile(target: string, filePath: string): Promise<FileHandle> {
  try {
    return await open(target, 'r');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new NestError('file_missing', `${filePath} was not found`);
    }
    throw new NestError('file_unreadable', `Cannot read ${filePath}`);
  }
}
