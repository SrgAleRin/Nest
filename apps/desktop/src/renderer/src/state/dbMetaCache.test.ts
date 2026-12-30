import { describe, expect, it } from 'vitest';
import { DbMetaCache, fetchedAtMs } from './dbMetaCache';

function clock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

describe('DbMetaCache', () => {
  it('treats a fresh entry as fresh and an expired one as stale', () => {
    const time = clock();
    const cache = new DbMetaCache({ ttlMs: 100, now: time.now });
    expect(cache.isStale('tables')).toBe(true);
    cache.set('tables', ['a']);
    expect(cache.isStale('tables')).toBe(false);
    expect(cache.peek<string[]>('tables')).toEqual({ value: ['a'], fetchedAt: 1_000 });
    time.advance(99);
    expect(cache.isStale('tables')).toBe(false);
    time.advance(1);
    expect(cache.isStale('tables')).toBe(true);
  });

  it('notifies subscribers on set and stops after unsubscribe', () => {
    const cache = new DbMetaCache();
    const seen: string[] = [];
    const unsubscribe = cache.subscribe((key) => seen.push(key));
    cache.set('tables', []);
    cache.set('columns:users', []);
    unsubscribe();
    cache.set('views', []);
    expect(seen).toEqual(['tables', 'columns:users']);
  });

  it('removes only the matching keys for deletePrefix', () => {
    const cache = new DbMetaCache();
    cache.set('tables:app', 1);
    cache.set('tables:app:users', 2);
    cache.set('views:app', 3);
    cache.deletePrefix('tables:app');
    expect(cache.peek('tables:app')).toBeNull();
    expect(cache.peek('tables:app:users')).toBeNull();
    expect(cache.peek<number>('views:app')?.value).toBe(3);
  });

  it('notifies the subscriber with the key it deleted', () => {
    const cache = new DbMetaCache();
    const seen: string[] = [];
    cache.subscribe((key) => seen.push(key));
    cache.set('tables:app', 1);
    seen.length = 0;
    cache.delete('tables:app');
    expect(seen).toEqual(['tables:app']);
    expect(cache.peek('tables:app')).toBeNull();
    // Deleting a missing key removes nothing and notifies nobody.
    cache.delete('tables:app');
    expect(seen).toEqual(['tables:app']);
  });

  it('notifies once per removed key for deletePrefix and not for other keys', () => {
    const cache = new DbMetaCache();
    const seen: string[] = [];
    cache.subscribe((key) => seen.push(key));
    cache.set('tables:app', 1);
    cache.set('tables:app:users', 2);
    cache.set('views:app', 3);
    seen.length = 0;
    cache.deletePrefix('tables:app');
    expect(seen).toEqual(['tables:app', 'tables:app:users']);
    expect(seen).not.toContain('views:app');
  });

  it('keeps notifying other listeners when one throws', () => {
    const cache = new DbMetaCache();
    const seen: string[] = [];
    cache.subscribe(() => {
      throw new Error('broken listener');
    });
    const unsubscribe = cache.subscribe((key) => seen.push(key));
    expect(() => cache.set('tables', [])).not.toThrow();
    expect(seen).toEqual(['tables']);
    unsubscribe();
  });
});

describe('fetchedAtMs', () => {
  it('returns the epoch milliseconds of an ISO stamp', () => {
    expect(fetchedAtMs('2026-01-01T00:00:00.000Z')).toBe(Date.UTC(2026, 0, 1));
  });

  it('returns undefined for text that is not a date', () => {
    expect(fetchedAtMs('not a date')).toBeUndefined();
  });
});
