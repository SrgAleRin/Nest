export interface ServedValue<T> {
  value: T;
  fetchedAt: string;
  fromCache: boolean;
  refreshing: boolean;
  error: string | null;
}

export interface MetadataCacheOptions {
  ttlMs?: number;
  now?: () => number;
}

interface CacheEntry {
  value: unknown;
  fetchedAt: string;
  error: string | null;
}

/** One in-flight load per key: a cold miss that waiters share, or a background refresh. */
type InFlightLoad =
  { kind: 'refresh'; promise: Promise<void> } | { kind: 'cold'; promise: Promise<CacheEntry> };

const DEFAULT_TTL_MS = 5 * 60_000;

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return String(error);
}

/**
 * Short-lived per-key metadata cache with a single background refresh per key.
 * Serves the last known value while a refresh is running; a failed refresh keeps
 * the old value and reports the error next to it.
 */
export class MetadataCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, InFlightLoad>();
  private readonly epochs = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: MetadataCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  peek<T>(key: string): { value: T; fetchedAt: string } | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    return { value: entry.value as T, fetchedAt: entry.fetchedAt };
  }

  set<T>(key: string, value: T, fetchedAt?: string): void {
    this.bumpEpoch(key);
    this.entries.set(key, {
      value,
      fetchedAt: fetchedAt ?? new Date(this.now()).toISOString(),
      error: null,
    });
  }

  /** True when the key has no entry or its entry is at or past the TTL. */
  isStale(key: string): boolean {
    const entry = this.entries.get(key);
    if (entry === undefined) return true;
    return this.now() - Date.parse(entry.fetchedAt) >= this.ttlMs;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
    this.bumpEpoch(key);
  }

  invalidatePrefix(prefix: string): void {
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.bumpEpoch(key);
        this.entries.delete(key);
      }
    }
    for (const key of [...this.inFlight.keys()]) {
      if (key.startsWith(prefix)) this.bumpEpoch(key);
    }
  }

  private bumpEpoch(key: string): void {
    this.epochs.set(key, this.epochOf(key) + 1);
  }

  private epochOf(key: string): number {
    return this.epochs.get(key) ?? 0;
  }

  isRefreshing(key: string): boolean {
    return this.inFlight.get(key)?.kind === 'refresh';
  }

  /** Resolves when the in-flight load for `key` (if any) has settled. */
  waitForIdle(key: string): Promise<void> {
    const running = this.inFlight.get(key);
    if (running === undefined) return Promise.resolve();
    return running.promise.then(
      () => undefined,
      () => undefined,
    );
  }

  async serve<T>(
    key: string,
    loader: (fetchedAt: string) => Promise<T>,
    options: { refresh?: boolean } = {},
  ): Promise<ServedValue<T>> {
    const entry = this.entries.get(key) as CacheEntry | undefined;

    if (entry === undefined) {
      const running = this.inFlight.get(key);
      const loaded =
        running !== undefined && running.kind === 'cold'
          ? await running.promise
          : await this.startColdLoad(key, loader);
      return {
        value: loaded.value as T,
        fetchedAt: loaded.fetchedAt,
        fromCache: false,
        refreshing: false,
        error: null,
      };
    }

    const value = entry.value as T;
    const age = this.now() - Date.parse(entry.fetchedAt);
    if (age < this.ttlMs && options.refresh !== true) {
      return {
        value,
        fetchedAt: entry.fetchedAt,
        fromCache: true,
        refreshing: this.isRefreshing(key),
        error: entry.error,
      };
    }

    if (!this.isRefreshing(key)) {
      this.startRefresh(key, loader);
    }
    return {
      value,
      fetchedAt: entry.fetchedAt,
      fromCache: true,
      refreshing: true,
      error: entry.error,
    };
  }

  /**
   * Starts the single load for a missing key. Waiters share its promise: a
   * rejection reaches all of them and leaves no entry behind.
   */
  private startColdLoad<T>(
    key: string,
    loader: (fetchedAt: string) => Promise<T>,
  ): Promise<CacheEntry> {
    const fetchedAt = new Date(this.now()).toISOString();
    const epoch = this.epochOf(key);
    const promise = Promise.resolve()
      .then(() => loader(fetchedAt))
      .then((value) => {
        const loaded: CacheEntry = { value, fetchedAt, error: null };
        if (this.epochOf(key) === epoch) this.entries.set(key, loaded);
        return loaded;
      })
      .finally(() => {
        if (this.inFlight.get(key) === running) this.inFlight.delete(key);
      });
    const running: InFlightLoad = { kind: 'cold', promise };
    this.inFlight.set(key, running);
    return promise;
  }

  /** Starts one background refresh for `key`; the promise never rejects. */
  private startRefresh<T>(key: string, loader: (fetchedAt: string) => Promise<T>): void {
    const fetchedAt = new Date(this.now()).toISOString();
    const epoch = this.epochOf(key);
    const promise = Promise.resolve()
      .then(() => loader(fetchedAt))
      .then(
        (value) => {
          if (this.epochOf(key) === epoch) {
            this.entries.set(key, { value, fetchedAt, error: null });
          }
        },
        (error: unknown) => {
          if (this.epochOf(key) !== epoch) return;
          const existing = this.entries.get(key);
          if (existing !== undefined) {
            this.entries.set(key, { ...existing, error: messageOf(error) });
          }
        },
      )
      .finally(() => {
        if (this.inFlight.get(key) === running) this.inFlight.delete(key);
      });
    const running: InFlightLoad = { kind: 'refresh', promise };
    this.inFlight.set(key, running);
  }
}
