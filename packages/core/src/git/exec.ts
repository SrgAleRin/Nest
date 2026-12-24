import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { NestError } from '../errors.js';
import { log, loggingVerbose } from '../logging.js';
import { recordGitQueueWait } from '../runtime-profile.js';
import { recordStartupSpawn } from '../startup-profile.js';

const execFileAsync = promisify(execFile);

/** Default stdout cap of a git command, in bytes. */
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

/** How many background (read-only) git commands may run at once. */
export const DEFAULT_BACKGROUND_GIT_CONCURRENCY = 3;

/** How many git commands of any priority may run at once. */
export const DEFAULT_TOTAL_GIT_CONCURRENCY = 6;

/** Slots background work may never take; one stays free for a user action. */
export const DEFAULT_BACKGROUND_RESERVE = 1;

/**
 * - `foreground`: a mutating command the user started.
 * - `interactive`: a read of what the user is looking at; it jumps ahead of
 *   background polls and may use any free slot.
 * - `background`: a read-only poll; it is capped and never takes the reserved slot.
 */
export type GitPriority = 'foreground' | 'interactive' | 'background';

export interface GitConcurrencyLimiter {
  run<T>(priority: GitPriority, task: () => Promise<T>): Promise<T>;
  activeCount(): number;
  pendingCount(): number;
}

interface QueuedGitTask {
  start: () => void;
}

/**
 * Two-tier limiter: background read-only polls may not fill every slot, and a
 * foreground user action always jumps ahead of queued background work.
 */
export function createGitConcurrencyLimiter(limits?: {
  background?: number;
  total?: number;
  /** Slots background work may never take; defaults to {@link DEFAULT_BACKGROUND_RESERVE}. */
  reserve?: number;
}): GitConcurrencyLimiter {
  const backgroundLimit = Math.max(
    1,
    Math.floor(limits?.background ?? DEFAULT_BACKGROUND_GIT_CONCURRENCY),
  );
  const totalLimit = Math.max(
    backgroundLimit,
    Math.floor(limits?.total ?? DEFAULT_TOTAL_GIT_CONCURRENCY),
  );
  const reserve = Math.max(
    0,
    Math.min(totalLimit - 1, Math.floor(limits?.reserve ?? DEFAULT_BACKGROUND_RESERVE)),
  );
  const foregroundQueue: QueuedGitTask[] = [];
  const interactiveQueue: QueuedGitTask[] = [];
  const backgroundQueue: QueuedGitTask[] = [];
  let active = 0;

  const pump = (): void => {
    while (active < totalLimit && foregroundQueue.length > 0) {
      const next = foregroundQueue.shift();
      if (next === undefined) break;
      active += 1;
      next.start();
    }
    while (active < totalLimit && interactiveQueue.length > 0) {
      const next = interactiveQueue.shift();
      if (next === undefined) break;
      active += 1;
      next.start();
    }
    while (
      active < backgroundLimit &&
      active < totalLimit - reserve &&
      backgroundQueue.length > 0
    ) {
      const next = backgroundQueue.shift();
      if (next === undefined) break;
      active += 1;
      next.start();
    }
  };

  const run = <T>(priority: GitPriority, task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = (): void => {
        const release = (): void => {
          active -= 1;
          pump();
        };
        let outcome: Promise<T>;
        try {
          outcome = Promise.resolve(task());
        } catch (error) {
          release();
          reject(error);
          return;
        }
        outcome.then(
          (value) => {
            release();
            resolve(value);
          },
          (error: unknown) => {
            release();
            reject(error);
          },
        );
      };
      const queue =
        priority === 'foreground'
          ? foregroundQueue
          : priority === 'interactive'
            ? interactiveQueue
            : backgroundQueue;
      queue.push({ start });
      pump();
    });

  return {
    run,
    activeCount: () => active,
    pendingCount: () => foregroundQueue.length + interactiveQueue.length + backgroundQueue.length,
  };
}

let gitLimiter = createGitConcurrencyLimiter();

/** Replaces the module limiter. Calling with `undefined` restores defaults. */
export function setGitConcurrencyLimits(limits?: {
  background?: number;
  total?: number;
  reserve?: number;
}): void {
  gitLimiter = createGitConcurrencyLimiter(limits);
}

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
  /**
   * Pass `--no-optional-locks` before the subcommand. A read-only command then
   * never takes the index lock or refreshes the index, so a background poll in
   * a huge repository cannot race a concurrent mutation. Mutating commands must
   * never set this.
   */
  noOptionalLocks?: boolean;
  /**
   * Cap on stdout in bytes, for a command whose output can be huge: a listing
   * of a whole workspace is many megabytes of paths. Defaults to
   * {@link DEFAULT_MAX_BUFFER}.
   */
  maxBuffer?: number;
  /**
   * Scheduling tier for the shared git limiter. Defaults to `background` for
   * read-only commands (`noOptionalLocks`) and `foreground` otherwise.
   */
  priority?: GitPriority;
}

/**
 * Output of a failed command as text. A `gitBuffer` call reads bytes, so its
 * stderr arrives as a Buffer and must be decoded before it is trimmed: calling
 * `.trim()` on it would throw a TypeError instead of reporting a NestError.
 */
function outputText(value: string | Buffer | undefined): string {
  if (value === undefined) return '';
  return Buffer.isBuffer(value) ? value.toString('utf8') : value;
}

/** Every git failure becomes a NestError with the command and its stderr. */
function toGitError(args: string[], error: unknown, timeout?: number): NestError {
  const err = error as NodeJS.ErrnoException & {
    stderr?: string | Buffer;
    stdout?: string | Buffer;
    killed?: boolean;
  };
  if (err.code === 'ENOENT') {
    return new NestError('git_not_found', 'git is not installed or not on PATH');
  }
  const details = (outputText(err.stderr) || outputText(err.stdout) || '').trim();
  // A command killed by its own timeout has no stderr to report, so without
  // this branch the caller only sees node's bare `Command failed: git ...`.
  if (err.killed === true && timeout !== undefined) {
    const limit = timeout % 1000 === 0 ? `${timeout / 1000}s` : `${timeout}ms`;
    return new NestError('git_timeout', `git ${args.join(' ')} timed out after ${limit}`, details);
  }
  return new NestError(
    'git_failed',
    `git ${args.join(' ')} failed`,
    details || (err.message ?? '').trim(),
  );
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
  const fullArgs = options.noOptionalLocks ? ['--no-optional-locks', ...args] : args;
  const priority: GitPriority =
    options.priority ?? (options.noOptionalLocks ? 'background' : 'foreground');
  const verbose = loggingVerbose();
  const queuedAt = performance.now();
  return gitLimiter.run(priority, async () => {
    const queuedMs = performance.now() - queuedAt;
    recordGitQueueWait(queuedMs);
    const endProfile = recordStartupSpawn('git', args[0] ?? 'git');
    const startedAt = performance.now();
    try {
      const process = execFileAsync('git', fullArgs, {
        cwd,
        encoding: 'utf8',
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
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
      if (verbose) {
        log(
          'info',
          'git',
          `ok ms=${Math.round(performance.now() - startedAt)} queued=${Math.round(queuedMs)} priority=${priority} cmd=${fullArgs.join(' ')}`,
        );
      }
      return { stdout, stderr };
    } catch (error) {
      if (verbose) {
        log(
          'warn',
          'git',
          `failed ms=${Math.round(performance.now() - startedAt)} queued=${Math.round(queuedMs)} priority=${priority} cmd=${fullArgs.join(' ')}`,
        );
      }
      throw toGitError(fullArgs, error, options.timeout);
    } finally {
      endProfile();
    }
  });
}

/**
 * A read-only git command. `--no-optional-locks` keeps it from taking the index
 * lock or refreshing the index, which matters when a status poll runs next to a
 * mutation in a repository with tens of thousands of files.
 */
export async function gitRead(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<GitResult> {
  return git(cwd, args, { ...options, noOptionalLocks: true });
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
  const fullArgs = options.noOptionalLocks ? ['--no-optional-locks', ...args] : args;
  const priority: GitPriority =
    options.priority ?? (options.noOptionalLocks ? 'background' : 'foreground');
  const verbose = loggingVerbose();
  const queuedAt = performance.now();
  return gitLimiter.run(priority, async () => {
    const queuedMs = performance.now() - queuedAt;
    recordGitQueueWait(queuedMs);
    const endProfile = recordStartupSpawn('git', args[0] ?? 'git');
    const startedAt = performance.now();
    try {
      const process = execFileAsync('git', fullArgs, {
        cwd,
        encoding: 'buffer',
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        ...(options.timeout ? { timeout: options.timeout } : {}),
      });
      if (options.input !== undefined && process.child.stdin) {
        // Git can reject a request before it finishes reading stdin.
        process.child.stdin.on('error', () => {});
        process.child.stdin.end(options.input);
      }
      const result = (await process) as unknown as { stdout: Buffer };
      if (verbose) {
        log(
          'info',
          'git',
          `ok ms=${Math.round(performance.now() - startedAt)} queued=${Math.round(queuedMs)} priority=${priority} cmd=${fullArgs.join(' ')}`,
        );
      }
      return result.stdout;
    } catch (error) {
      if (verbose) {
        log(
          'warn',
          'git',
          `failed ms=${Math.round(performance.now() - startedAt)} queued=${Math.round(queuedMs)} priority=${priority} cmd=${fullArgs.join(' ')}`,
        );
      }
      throw toGitError(fullArgs, error, options.timeout);
    } finally {
      endProfile();
    }
  });
}

/** {@link gitBuffer} for a read-only command that must not take the index lock. */
export async function gitReadBuffer(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<Buffer> {
  return gitBuffer(cwd, args, { ...options, noOptionalLocks: true });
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

/** {@link gitOrNull} for a read-only command that must not take the index lock. */
export async function gitReadOrNull(
  cwd: string,
  args: string[],
  options: GitOptions = {},
): Promise<string | null> {
  return gitOrNull(cwd, args, { ...options, noOptionalLocks: true });
}
