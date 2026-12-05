import { getCodexUsage } from './usage-codex.js';
import { getCopilotUsage } from './usage-copilot.js';
import { failedProviderUsage, type UsageProviderOptions } from './usage-net.js';
import type { ProviderUsage, UsageProviderId, UsageSnapshot } from './usage-types.js';

const DEFAULT_CACHE_TTL_MS = 60_000;

export interface UsageServiceOptions extends UsageProviderOptions {
  /** How long a snapshot is served from memory. Defaults to one minute. */
  cacheTtlMs?: number;
}

/**
 * One place the panel asks for usage. Providers are independent: a broken
 * Codex install never hides the Copilot quota, and nothing here throws — a
 * failure becomes a provider entry with `status: 'error'`.
 */
export class UsageService {
  private readonly options: UsageServiceOptions;
  private cached: UsageSnapshot | null = null;
  private cachedAt = 0;
  private inflight: Promise<UsageSnapshot> | null = null;
  private controller: AbortController | null = null;
  private closed = false;

  constructor(options: UsageServiceOptions = {}) {
    this.options = { ...options };
  }

  /** Cancels any in-flight refresh so app shutdown never waits on network or `gh`. */
  close(): void {
    this.closed = true;
    this.controller?.abort();
    this.controller = null;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private get ttlMs(): number {
    const ttl = this.options.cacheTtlMs;
    return ttl !== undefined && Number.isFinite(ttl) && ttl >= 0 ? ttl : DEFAULT_CACHE_TTL_MS;
  }

  /**
   * Cached snapshot; concurrent callers share one refresh, and `force` skips a
   * fresh cache entry but still joins a refresh that is already running.
   */
  async getSnapshot(options: { force?: boolean } = {}): Promise<UsageSnapshot> {
    if (this.closed) {
      return this.cached ?? { providers: [], fetchedAt: this.now().toISOString() };
    }
    if (!options.force && this.cached && this.now().getTime() - this.cachedAt < this.ttlMs) {
      return this.cached;
    }
    if (this.inflight) return this.inflight;

    const controller = new AbortController();
    this.controller = controller;
    const pending = this.refresh(controller.signal)
      .then((snapshot) => {
        if (!this.closed) {
          this.cached = snapshot;
          this.cachedAt = this.now().getTime();
        }
        return snapshot;
      })
      .finally(() => {
        if (this.controller === controller) this.controller = null;
        this.inflight = null;
      });
    this.inflight = pending;
    return pending;
  }

  private async refresh(signal: AbortSignal): Promise<UsageSnapshot> {
    const fetchedAt = this.now().toISOString();
    const [codex, copilot] = await Promise.all([
      this.collect('codex', signal),
      this.collect('copilot', signal),
    ]);
    return { providers: [codex, copilot], fetchedAt };
  }

  private async collect(provider: UsageProviderId, signal: AbortSignal): Promise<ProviderUsage> {
    const label = provider === 'codex' ? 'Codex' : 'Copilot';
    const providerOptions = { ...this.options, signal };
    try {
      return provider === 'codex'
        ? await getCodexUsage(providerOptions)
        : await getCopilotUsage(providerOptions);
    } catch (error) {
      return failedProviderUsage(provider, label, this.now().toISOString(), error);
    }
  }
}
