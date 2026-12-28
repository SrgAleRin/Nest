import { describe, expect, it } from 'vitest';
import { createLruCache } from './lruCache';

describe('createLruCache', () => {
  it('evicts the least recently used entry when over the limit', () => {
    const cache = createLruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.has('a')).toBe(false);
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
    expect(cache.size).toBe(2);
  });

  it('makes a get refresh recency so the other entry is evicted next', () => {
    const cache = createLruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.has('a')).toBe(true);
    expect(cache.has('b')).toBe(false);
  });

  it('updates an existing key without growing the cache', () => {
    const cache = createLruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('a', 10);
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBe(10);
  });

  it('deletes an entry, freeing its slot for a new one', () => {
    const cache = createLruCache<string, number>(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.delete('a');
    expect(cache.has('a')).toBe(false);
    expect(cache.size).toBe(1);
    cache.set('c', 3);
    expect(cache.has('b')).toBe(true);
    expect(cache.has('c')).toBe(true);

    cache.delete('missing');
    expect(cache.size).toBe(2);
  });

  it('supports has, clear and size and keeps one entry for limits below one', () => {
    const cache = createLruCache<string, number>(0);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.size).toBe(1);
    expect(cache.has('a')).toBe(false);
    expect(cache.has('b')).toBe(true);

    const other = createLruCache<string, number>(4);
    other.set('a', 1);
    other.set('b', 2);
    expect(other.size).toBe(2);
    expect(other.has('a')).toBe(true);
    other.clear();
    expect(other.size).toBe(0);
    expect(other.has('a')).toBe(false);
  });
});
