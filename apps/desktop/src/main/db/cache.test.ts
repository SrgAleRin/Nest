import { describe, expect, it, vi } from 'vitest';
import { MetadataCache } from './cache.js';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('MetadataCache', () => {
  it('awaits the loader once when there is no entry', async () => {
    const now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    const loader = vi.fn(async () => 'first');

    const served = await cache.serve('key', loader);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(served).toEqual({
      value: 'first',
      fetchedAt: new Date(1_000).toISOString(),
      fromCache: false,
      refreshing: false,
      error: null,
    });
  });

  it('passes the entry fetchedAt to the loader and keeps that same stamp', async () => {
    const now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    const loader = vi.fn(async (_fetchedAt: string) => 'first');

    const served = await cache.serve('key', loader);

    const stamped = new Date(1_000).toISOString();
    expect(loader).toHaveBeenCalledWith(stamped);
    expect(served.fetchedAt).toBe(stamped);
    expect(cache.peek('key')).toEqual({ value: 'first', fetchedAt: stamped });
  });

  it('passes the refresh fetchedAt to a background loader and stores it', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('key', async () => 'old');
    now += 5_000;

    const pending = deferred<string>();
    const loader = vi.fn(async (_fetchedAt: string) => pending.promise);
    await cache.serve('key', loader, { refresh: true });
    const stamped = new Date(1_000 + 5_000).toISOString();
    expect(loader).toHaveBeenCalledWith(stamped);

    pending.resolve('new');
    await cache.waitForIdle('key');
    expect(cache.peek('key')).toEqual({ value: 'new', fetchedAt: stamped });
  });

  it('serves a fresh entry from cache without calling the loader again', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    const loader = vi.fn(async () => 'first');
    await cache.serve('key', loader);
    now += 500;

    const served = await cache.serve('key', loader);

    expect(loader).toHaveBeenCalledTimes(1);
    expect(served.value).toBe('first');
    expect(served.fromCache).toBe(true);
    expect(served.refreshing).toBe(false);
    expect(served.error).toBeNull();
  });

  it('refreshes a stale entry once in the background', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('key', async () => 'old');
    now += 5_000;

    const pending = deferred<string>();
    const loader = vi.fn(() => pending.promise);
    const calls = await Promise.all(Array.from({ length: 7 }, () => cache.serve('key', loader)));
    for (const served of calls) {
      expect(served.value).toBe('old');
      expect(served.fromCache).toBe(true);
      expect(served.refreshing).toBe(true);
      expect(served.error).toBeNull();
    }
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.isRefreshing('key')).toBe(true);

    pending.resolve('new');
    await cache.waitForIdle('key');

    expect(cache.isRefreshing('key')).toBe(false);
    const after = await cache.serve('key', loader);
    expect(after.value).toBe('new');
    expect(after.fromCache).toBe(true);
    expect(after.refreshing).toBe(false);
    expect(after.error).toBeNull();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('keeps the old value and records the error when a refresh fails', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('key', async () => 'old');
    now += 5_000;

    const served = await cache.serve('key', async () => {
      throw new Error('offline');
    });
    expect(served.value).toBe('old');
    expect(served.refreshing).toBe(true);
    await cache.waitForIdle('key');

    expect(cache.peek('key')).toEqual({ value: 'old', fetchedAt: new Date(1_000).toISOString() });

    const failing = await cache.serve('key', () => deferred<string>().promise);
    expect(failing.value).toBe('old');
    expect(failing.error).toBe('offline');
    expect(failing.refreshing).toBe(true);
    expect(cache.isRefreshing('key')).toBe(true);

    // A concurrent call gets the same in-flight refresh and the stored error.
    const concurrent = await cache.serve('key', () => deferred<string>().promise);
    expect(concurrent.value).toBe('old');
    expect(concurrent.error).toBe('offline');
  });

  it('shares one loader call between concurrent cold misses', async () => {
    const now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    const pending = deferred<string>();
    const loader = vi.fn(async (_fetchedAt: string) => pending.promise);

    const first = cache.serve('key', loader);
    const second = cache.serve('key', loader);
    expect(cache.isRefreshing('key')).toBe(false);
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(1);

    pending.resolve('first');
    const [a, b] = await Promise.all([first, second]);

    const expected = {
      value: 'first',
      fetchedAt: new Date(1_000).toISOString(),
      fromCache: false,
      refreshing: false,
      error: null,
    };
    expect(a).toEqual(expected);
    expect(b).toEqual(expected);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.peek('key')).toEqual({
      value: 'first',
      fetchedAt: new Date(1_000).toISOString(),
    });
  });

  it('rejects every cold waiter and retries after a failed cold load', async () => {
    const now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    const pending = deferred<string>();
    const loader = vi.fn(async (_fetchedAt: string) => pending.promise);

    const first = cache.serve('key', loader);
    const second = cache.serve('key', loader);
    await Promise.resolve();
    const failure = new Error('offline');
    pending.reject(failure);

    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.peek('key')).toBeNull();
    expect(cache.isRefreshing('key')).toBe(false);

    const retry = vi.fn(async () => 'second');
    const served = await cache.serve('key', retry);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(served).toEqual({
      value: 'second',
      fetchedAt: new Date(1_000).toISOString(),
      fromCache: false,
      refreshing: false,
      error: null,
    });
  });

  it('clears the error after a successful refresh', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('key', async () => 'old');
    now += 5_000;
    await cache.serve('key', async () => {
      throw new Error('offline');
    });
    await cache.waitForIdle('key');
    now += 5_000;

    const pending = deferred<string>();
    const during = await cache.serve('key', () => pending.promise);
    expect(during.error).toBe('offline');
    pending.resolve('fresh');
    await cache.waitForIdle('key');

    const after = await cache.serve('key', async () => 'unused');
    expect(after).toEqual({
      value: 'fresh',
      fetchedAt: new Date(now).toISOString(),
      fromCache: true,
      refreshing: false,
      error: null,
    });
  });

  it('refreshes a fresh entry when refresh is true', async () => {
    const now = 1_000;
    const cache = new MetadataCache({ ttlMs: 5_000, now: () => now });
    await cache.serve('key', async () => 'old');

    const pending = deferred<string>();
    const loader = vi.fn(() => pending.promise);
    const served = await cache.serve('key', loader, { refresh: true });
    expect(served.value).toBe('old');
    expect(served.fromCache).toBe(true);
    expect(served.refreshing).toBe(true);
    expect(loader).toHaveBeenCalledTimes(1);

    pending.resolve('new');
    await cache.waitForIdle('key');
    const after = await cache.serve('key', loader);
    expect(after.value).toBe('new');
    expect(after.refreshing).toBe(false);
    expect(after.error).toBeNull();
  });

  it('drops entries on invalidate and invalidatePrefix', async () => {
    const now = 1_000;
    const cache = new MetadataCache({ ttlMs: 5_000, now: () => now });
    await cache.serve('databases:a', async () => 'a');
    await cache.serve('tables:a:app', async () => 't1');
    await cache.serve('tables:a:other', async () => 't2');
    await cache.serve('describe:a:app:.users', async () => 'd');

    cache.invalidate('databases:a');
    expect(cache.peek('databases:a')).toBeNull();

    cache.invalidatePrefix('tables:a:');
    expect(cache.peek('tables:a:app')).toBeNull();
    expect(cache.peek('tables:a:other')).toBeNull();
    expect(cache.peek('describe:a:app:.users')).not.toBeNull();

    cache.invalidatePrefix('describe:a:app:');
    expect(cache.peek('describe:a:app:.users')).toBeNull();
  });

  it('invalidating a key during an in-flight refresh keeps the key empty', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('key', async () => 'old');
    now += 5_000;

    const pending = deferred<string>();
    const loader = vi.fn(() => pending.promise);
    await cache.serve('key', loader, { refresh: true });
    expect(cache.isRefreshing('key')).toBe(true);

    cache.invalidate('key');
    pending.resolve('new');
    await cache.waitForIdle('key');

    expect(cache.peek('key')).toBeNull();
  });

  it('invalidating a prefix during an in-flight refresh keeps matching keys empty', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('databases:a', async () => 'old');
    now += 5_000;

    const pending = deferred<string>();
    const loader = vi.fn(() => pending.promise);
    await cache.serve('databases:a', loader, { refresh: true });
    expect(cache.isRefreshing('databases:a')).toBe(true);

    cache.invalidatePrefix('databases:');
    pending.resolve('new');
    await cache.waitForIdle('databases:a');

    expect(cache.peek('databases:a')).toBeNull();
  });

  it('invalidating a key during a cold load still resolves the waiter but stores nothing', async () => {
    const now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    const pending = deferred<string>();
    const serving = cache.serve('key', () => pending.promise);

    cache.invalidate('key');
    pending.resolve('loaded');
    const served = await serving;

    expect(served.value).toBe('loaded');
    expect(served.fetchedAt).toBe(new Date(1_000).toISOString());
    expect(cache.peek('key')).toBeNull();
  });

  it('set during an in-flight refresh keeps the manually set value', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('key', async () => 'old');
    now += 5_000;

    const pending = deferred<string>();
    const loader = vi.fn(() => pending.promise);
    await cache.serve('key', loader, { refresh: true });
    expect(cache.isRefreshing('key')).toBe(true);

    const stamped = new Date(now).toISOString();
    cache.set('key', 'manual', stamped);
    pending.resolve('stale');
    await cache.waitForIdle('key');

    expect(cache.peek('key')).toEqual({ value: 'manual', fetchedAt: stamped });
  });

  it('reports missing keys and entries at or past the TTL as stale', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    expect(cache.isStale('key')).toBe(true);

    await cache.serve('key', async () => 'value');
    expect(cache.isStale('key')).toBe(false);

    now = 1_999;
    expect(cache.isStale('key')).toBe(false);

    now = 2_000;
    expect(cache.isStale('key')).toBe(true);

    now = 5_000;
    expect(cache.isStale('key')).toBe(true);
  });

  it('a refresh started after an invalidation stores its value', async () => {
    let now = 1_000;
    const cache = new MetadataCache({ ttlMs: 1_000, now: () => now });
    await cache.serve('key', async () => 'old');
    now += 5_000;

    const stale = deferred<string>();
    await cache.serve('key', () => stale.promise, { refresh: true });
    cache.invalidate('key');
    stale.resolve('stale');
    await cache.waitForIdle('key');

    const loaded = await cache.serve('key', async () => 'fresh');
    expect(loaded.value).toBe('fresh');
    expect(loaded.fromCache).toBe(false);
    expect(cache.peek('key')?.value).toBe('fresh');
  });
});
