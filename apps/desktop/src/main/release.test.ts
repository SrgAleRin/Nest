import { describe, expect, it, vi } from 'vitest';
import { createBoundedRelease, settledWithin } from './release';

/** A promise with its settle functions, so a test decides when it finishes. */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

describe('settledWithin', () => {
  it('reports true once the work fulfils', async () => {
    await expect(settledWithin(Promise.resolve(), 1000)).resolves.toBe(true);
  });

  it('reports false when the work is still running at the bound', async () => {
    const work = deferred();
    await expect(settledWithin(work.promise, 5)).resolves.toBe(false);
    work.resolve();
  });

  it('rejects with the reason when the work fails, instead of reporting success', async () => {
    await expect(settledWithin(Promise.reject(new Error('watch handle gone')), 1000)).rejects.toThrow(
      'watch handle gone',
    );
  });

  it('rejects with the reason even when the bound ran out first', async () => {
    const work = deferred();
    const result = settledWithin(work.promise, 5);
    work.reject(new Error('late failure'));
    await expect(result).rejects.toThrow('late failure');
  });
});

describe('createBoundedRelease', () => {
  it('runs the release once, however many callers ask', async () => {
    const release = vi.fn(async () => undefined);
    const bounded = createBoundedRelease(release, 1000);

    await expect(Promise.all([bounded(), bounded(), bounded()])).resolves.toEqual([true, true, true]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('answers every caller with the outcome of the one run', async () => {
    const work = deferred();
    const release = vi.fn(() => work.promise);
    const bounded = createBoundedRelease(release, 1000);

    const first = bounded();
    const second = bounded();
    work.resolve();

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('reports false to every caller when the one run is too slow', async () => {
    const work = deferred();
    const bounded = createBoundedRelease(() => work.promise, 5);

    await expect(bounded()).resolves.toBe(false);
    await expect(bounded()).resolves.toBe(false);
    work.resolve();
  });

  it('turns a synchronous throw of the release into a rejection, once', async () => {
    const release = vi.fn(() => {
      throw new Error('the watcher was already closed');
    });
    const bounded = createBoundedRelease(release, 1000);

    await expect(bounded()).rejects.toThrow('the watcher was already closed');
    await expect(bounded()).rejects.toThrow('the watcher was already closed');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('never runs the release again after a failure', async () => {
    const release = vi.fn(async () => {
      throw new Error('stuck');
    });
    const bounded = createBoundedRelease(release, 1000);

    await expect(bounded()).rejects.toThrow('stuck');
    await expect(bounded()).rejects.toThrow('stuck');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
