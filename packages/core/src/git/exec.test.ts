import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BACKGROUND_GIT_CONCURRENCY,
  DEFAULT_TOTAL_GIT_CONCURRENCY,
  createGitConcurrencyLimiter,
  git,
  setGitConcurrencyLimits,
} from './exec.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  setGitConcurrencyLimits(undefined);
});

describe('createGitConcurrencyLimiter', () => {
  it('caps background tasks at the background limit in FIFO order', async () => {
    const limiter = createGitConcurrencyLimiter({ background: 2, total: 4 });
    const gates = Array.from({ length: 6 }, () => deferred());
    const started: number[] = [];
    let peak = 0;
    const runs = gates.map((gate, index) =>
      limiter.run('background', async () => {
        started.push(index);
        peak = Math.max(peak, limiter.activeCount());
        await gate.promise;
      }),
    );

    expect(limiter.activeCount()).toBe(2);
    expect(limiter.pendingCount()).toBe(4);
    expect(started).toEqual([0, 1]);

    for (const gate of gates) gate.resolve();
    await Promise.all(runs);

    expect(peak).toBe(2);
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.pendingCount()).toBe(0);
  });

  it('lets foreground tasks jump ahead of queued background tasks', async () => {
    const limiter = createGitConcurrencyLimiter({ background: 2, total: 4 });
    const started: string[] = [];

    const bgGates = [deferred(), deferred()];
    const bgRuns = bgGates.map((gate, index) =>
      limiter.run('background', async () => {
        started.push(`bg${index}`);
        await gate.promise;
      }),
    );
    const queuedGates = [deferred(), deferred()];
    const queuedRuns = queuedGates.map((gate, index) =>
      limiter.run('background', async () => {
        started.push(`queued-bg${index}`);
        await gate.promise;
      }),
    );
    expect(limiter.activeCount()).toBe(2);
    expect(limiter.pendingCount()).toBe(2);

    const fgGates = [deferred(), deferred()];
    const fgRuns = fgGates.map((gate, index) =>
      limiter.run('foreground', async () => {
        started.push(`fg${index}`);
        await gate.promise;
      }),
    );
    // Foreground uses the remaining total slots while both background slots are busy.
    expect(limiter.activeCount()).toBe(4);
    expect(started).toEqual(['bg0', 'bg1', 'fg0', 'fg1']);

    for (const gate of fgGates) gate.resolve();
    await Promise.all(fgRuns);
    expect(limiter.activeCount()).toBe(2);
    expect(limiter.pendingCount()).toBe(2);
    expect(started).toEqual(['bg0', 'bg1', 'fg0', 'fg1']);

    for (const gate of bgGates) gate.resolve();
    await Promise.all(bgRuns);
    expect(started).toEqual(['bg0', 'bg1', 'fg0', 'fg1', 'queued-bg0', 'queued-bg1']);

    for (const gate of queuedGates) gate.resolve();
    await Promise.all(queuedRuns);
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.pendingCount()).toBe(0);
  });

  it('releases the slot when a task rejects', async () => {
    const limiter = createGitConcurrencyLimiter({ background: 1, total: 2 });
    const gate = deferred();
    const order: string[] = [];

    const failing = limiter.run('background', async () => {
      order.push('first');
      await gate.promise;
    });
    const next = limiter.run('background', async () => {
      order.push('second');
      return 'ok';
    });
    expect(limiter.pendingCount()).toBe(1);

    gate.reject(new Error('boom'));
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
    expect(order).toEqual(['first', 'second']);
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.pendingCount()).toBe(0);
  });

  it('releases the slot when a task throws synchronously', async () => {
    const limiter = createGitConcurrencyLimiter({ background: 1, total: 2 });
    const throwing = limiter.run('background', () => {
      throw new Error('sync boom');
    });
    const next = limiter.run('background', async () => 'ok');

    await expect(throwing).rejects.toThrow('sync boom');
    await expect(next).resolves.toBe('ok');
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.pendingCount()).toBe(0);
  });

  it('uses the default limits when none are given', async () => {
    const limiter = createGitConcurrencyLimiter();
    const gates = Array.from({ length: 10 }, () => deferred());
    const runs = gates.map((gate) =>
      limiter.run('background', async () => {
        await gate.promise;
      }),
    );
    expect(limiter.activeCount()).toBe(DEFAULT_BACKGROUND_GIT_CONCURRENCY);
    expect(limiter.pendingCount()).toBe(10 - DEFAULT_BACKGROUND_GIT_CONCURRENCY);

    const fgGates = Array.from({ length: DEFAULT_TOTAL_GIT_CONCURRENCY }, () => deferred());
    const fgRuns = fgGates.map((gate) =>
      limiter.run('foreground', async () => {
        await gate.promise;
      }),
    );
    // Background slots are full, so only `total - background` foreground tasks start.
    const extraForeground = DEFAULT_TOTAL_GIT_CONCURRENCY - DEFAULT_BACKGROUND_GIT_CONCURRENCY;
    expect(limiter.activeCount()).toBe(DEFAULT_TOTAL_GIT_CONCURRENCY);
    expect(limiter.pendingCount()).toBe(
      10 - DEFAULT_BACKGROUND_GIT_CONCURRENCY + (DEFAULT_TOTAL_GIT_CONCURRENCY - extraForeground),
    );

    for (const gate of gates) gate.resolve();
    for (const gate of fgGates) gate.resolve();
    await Promise.all([...runs, ...fgRuns]);
    expect(limiter.activeCount()).toBe(0);
    expect(limiter.pendingCount()).toBe(0);
  });
});

describe('git concurrency wiring', () => {
  it('fails fast when the workspace is missing', async () => {
    const missing = path.join(os.tmpdir(), 'nest-missing-workspace-for-limit-test');
    await expect(git(missing, ['--version'])).rejects.toMatchObject({
      code: 'workspace_missing',
    });
  });

  it('runs git through the module limiter and restores defaults', async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'nest-git-exec-'));
    try {
      setGitConcurrencyLimits({ background: 1, total: 2 });
      const foreground = await git(cwd, ['--version']);
      expect(foreground.stdout).toContain('git version');
      const background = await git(cwd, ['--version'], { priority: 'background' });
      expect(background.stdout).toContain('git version');
      setGitConcurrencyLimits(undefined);
      const restored = await git(cwd, ['--version']);
      expect(restored.stdout).toContain('git version');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
