/**
 * Bounded LRU cache. `get` refreshes the entry's recency, `set` evicts the least
 * recently used entry once the cache is over its limit.
 */
export interface LruCache<K, V> {
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  delete(key: K): void;
  has(key: K): boolean;
  clear(): void;
  readonly size: number;
}

export function createLruCache<K, V>(limit: number): LruCache<K, V> {
  const max = Math.max(1, Math.floor(limit));
  const map = new Map<K, V>();

  const evict = (): void => {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  return {
    get(key) {
      const value = map.get(key);
      if (value === undefined) return undefined;
      // Re-inserting refreshes the entry's position in the insertion order.
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      evict();
    },
    delete(key) {
      map.delete(key);
    },
    has(key) {
      return map.has(key);
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}
