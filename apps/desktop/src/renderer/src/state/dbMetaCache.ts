export interface CachedMeta<T> {
  value: T;
  /** Epoch milliseconds when the value was fetched. */
  fetchedAt: number;
}

export interface MetaStoreOptions {
  ttlMs?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 5 * 60_000;

export class DbMetaCache {
  private readonly entries = new Map<string, CachedMeta<unknown>>();
  private readonly listeners = new Set<(key: string) => void>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: MetaStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  peek<T>(key: string): CachedMeta<T> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    return { value: entry.value as T, fetchedAt: entry.fetchedAt };
  }

  /** True when the entry exists and is older than the TTL. */
  isStale(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return true;
    return this.now() - entry.fetchedAt >= this.ttlMs;
  }

  set<T>(key: string, value: T, fetchedAt?: number): void {
    this.entries.set(key, { value, fetchedAt: fetchedAt ?? this.now() });
    this.notify(key);
  }

  delete(key: string): void {
    if (!this.entries.delete(key)) return;
    this.notify(key);
  }

  deletePrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) {
      if (!key.startsWith(prefix)) continue;
      if (this.entries.delete(key)) this.notify(key);
    }
  }

  /** Called after every successful `set`; returns an unsubscribe. */
  subscribe(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(key: string): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(key);
      } catch {
        // A broken subscriber must not stop the others.
      }
    }
  }
}

/** Epoch milliseconds of a server `fetchedAt` stamp; `undefined` when it does not parse. */
export function fetchedAtMs(iso: string): number | undefined {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The cache shared by all Database tabs of the window. */
export const dbMetaCache = new DbMetaCache();
