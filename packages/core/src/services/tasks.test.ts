import { afterEach, describe, expect, it, vi } from 'vitest';
import { NestError } from '../errors.js';

// `removeDirectoryBounded` is the `rm` fallback of a worktree removal. The
// filesystem is replaced so the bounded wait is proven without touching a real
// locked directory.
const mocks = vi.hoisted(() => ({ rm: vi.fn() }));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  rm: mocks.rm,
}));

const { removeDirectoryBounded } = await import('./tasks.js');

const WORKTREE_PATH = 'C:/repo/worktrees/fix-login';

describe('removeDirectoryBounded', () => {
  afterEach(() => {
    vi.useRealTimers();
    mocks.rm.mockReset();
  });

  it('removes the directory tree with the retry policy of a removal', async () => {
    mocks.rm.mockResolvedValue(undefined);

    await expect(removeDirectoryBounded(WORKTREE_PATH)).resolves.toBeUndefined();

    expect(mocks.rm).toHaveBeenCalledTimes(1);
    expect(mocks.rm).toHaveBeenCalledWith(WORKTREE_PATH, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 300,
    });
  });

  it('rejects an rm that never settles instead of hanging the removal', async () => {
    vi.useFakeTimers();
    mocks.rm.mockImplementation(() => new Promise<void>(() => {}));

    const failure = removeDirectoryBounded(WORKTREE_PATH).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const error = await failure;

    expect(error).toBeInstanceOf(NestError);
    expect((error as NestError).code).toBe('worktree_remove_failed');
    expect((error as NestError).message).toContain(WORKTREE_PATH);
  });

  it('wraps filesystem errors from rm as worktree_remove_failed', async () => {
    mocks.rm.mockRejectedValue(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }));

    const error = await removeDirectoryBounded(WORKTREE_PATH).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(NestError);
    expect((error as NestError).code).toBe('worktree_remove_failed');
    expect((error as NestError).message).toContain(WORKTREE_PATH);
    expect((error as NestError).details).toContain('EBUSY');
  });
});
