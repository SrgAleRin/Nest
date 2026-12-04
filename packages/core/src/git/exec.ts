import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { NestError } from '../errors.js';

const execFileAsync = promisify(execFile);

export interface GitResult {
  stdout: string;
  stderr: string;
}

export interface GitOptions {
  /** Text read by commands that take a patch on stdin. */
  input?: string;
  /** Kill the child process after this many milliseconds (fetch, push). */
  timeout?: number;
  /**
   * Extra environment for this one command, merged over `process.env` by the
   * caller. A rebase needs it: git reads its sequence editor from the
   * environment, and the drop has to see one no profile can override.
   */
  env?: NodeJS.ProcessEnv;
}

/** Every git failure becomes a NestError with the command and its stderr. */
function toGitError(args: string[], error: unknown): NestError {
  const err = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
  if (err.code === 'ENOENT') {
    return new NestError('git_not_found', 'git is not installed or not on PATH');
  }
  const details = (err.stderr || err.stdout || err.message || '').trim();
  return new NestError('git_failed', `git ${args.join(' ')} failed`, details);
}

/** execFile reports a missing workspace as ENOENT, like a missing executable. */
function assertWorkspace(cwd: string): void {
  if (!existsSync(cwd)) {
    throw new NestError('workspace_missing', `Workspace not found: ${cwd}`);
  }
}

export async function git(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<GitResult> {
  assertWorkspace(cwd);
  try {
    const process = execFileAsync('git', args, {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      ...(options.timeout ? { timeout: options.timeout } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    if (options.input !== undefined && process.child.stdin) {
      // Git can reject a patch before it finishes reading stdin.
      process.child.stdin.on('error', () => {});
      process.child.stdin.end(options.input);
    }
    const { stdout, stderr } = await process;
    return { stdout, stderr };
  } catch (error) {
    throw toGitError(args, error);
  }
}

/**
 * Raw stdout of a git command, for object content that must not be decoded.
 *
 * `git cat-file -p <oid>` returns the bytes of a blob: a binary file or one in
 * an encoding Nest does not support would be mangled by a utf8 read, and a
 * lossy decode cannot tell e.g. an invalid sequence from a replacement
 * character. Callers decode the buffer themselves and decide what to report.
 */
export async function gitBuffer(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<Buffer> {
  assertWorkspace(cwd);
  try {
    const result = (await execFileAsync('git', args, {
      cwd,
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      ...(options.timeout ? { timeout: options.timeout } : {}),
    })) as unknown as { stdout: Buffer };
    return result.stdout;
  } catch (error) {
    throw toGitError(args, error);
  }
}

/**
 * Absolute path of the repository's git dir, or null when `repoPath` is not a
 * git repository (or git is unavailable).
 */
export async function gitDir(repoPath: string): Promise<string | null> {
  const result = await gitOrNull(repoPath, ['rev-parse', '--absolute-git-dir'], {
    timeout: 10_000,
  });
  return result || null;
}

export async function gitOrNull(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<string | null> {
  try {
    const result = await git(cwd, args, options);
    return result.stdout.trim();
  } catch {
    return null;
  }
}
