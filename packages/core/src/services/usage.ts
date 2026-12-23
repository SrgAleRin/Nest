import { getClaudeUsage } from './usage-claude.js';
import { getCodexUsage } from './usage-codex.js';
import { getCopilotUsage } from './usage-copilot.js';
import { failedProviderUsage, type UsageProviderOptions } from './usage-net.js';
import {
  USAGE_SOURCE_LABELS,
  type ProviderUsage,
  type UsageProviderId,
  type UsageSnapshot,
  type UsageSourceId,
  type UsageTokenTotals,
} from './usage-types.js';

const DEFAULT_CACHE_TTL_MS = 60_000;

/** Agents with local token totals and no quota provider. */
const LOCAL_ONLY_SOURCES: readonly UsageSourceId[] = ['pi'];

export interface UsageServiceOptions extends UsageProviderOptions {
  /** How long a snapshot is served from memory. Defaults to one minute. */
  cacheTtlMs?: number;
  /** Today's token totals of a local source from the history index. */
  localTokens?: (source: UsageSourceId) => UsageTokenTotals | null;
  /** Whether Settings shows the harness as found and enabled. Absent means "always". */
  isHarnessActive?: (id: string) => boolean;
  /** Called after a real refresh produced a complete snapshot, never on a cache hit. */
  onSnapshot?: (snapshot: UsageSnapshot) => void;
}

const PROVIDER_LABELS: Record<UsageProviderId, string> = {
  codex: 'Codex',
  copilot: 'Copilot',
  claude: 'Claude',
};

/**
 * One place the panel asks for usage. Providers are independent: a broken
 * Codex install never hides the Copilot or Claude quota, and nothing here
 * throws — a failure becomes a provider entry with `status: 'error'`.
 *
 * Unconfigured (`unavailable` with no local data) providers are omitted from
 * the snapshot so the status bar and popover only show agents actually present
 * on this machine.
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
      return this.cached ?? { providers: [], locals: [], fetchedAt: this.now().toISOString() };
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
          this.notifySnapshot(snapshot);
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
    const collected = await Promise.all([
      this.collect('codex', signal),
      this.collect('copilot', signal),
      this.collect('claude', signal),
    ]);
    const providers = collected.filter(isPresentProvider);
    const locals = this.options.localTokens
      ? LOCAL_ONLY_SOURCES.filter(
          (source) => this.options.isHarnessActive?.(source) !== false,
        ).flatMap((source) => {
          const todayTokens = this.options.localTokens?.(source) ?? null;
          return todayTokens
            ? [{ source, label: USAGE_SOURCE_LABELS[source], todayTokens, fetchedAt }]
            : [];
        })
      : [];
    return { providers, locals, fetchedAt };
  }

  private notifySnapshot(snapshot: UsageSnapshot): void {
    try {
      this.options.onSnapshot?.(snapshot);
    } catch {
      // Recording is best effort; a failing listener must not break usage reads.
    }
  }

  private async collect(provider: UsageProviderId, signal: AbortSignal): Promise<ProviderUsage> {
    const label = PROVIDER_LABELS[provider];
    const providerOptions = { ...this.options, signal };
    try {
      if (provider === 'codex') return await getCodexUsage(providerOptions);
      if (provider === 'copilot') return await getCopilotUsage(providerOptions);
      return await getClaudeUsage(providerOptions);
    } catch (error) {
      return failedProviderUsage(provider, label, this.now().toISOString(), error);
    }
  }
}

/**
 * Only show providers that are actually present: working, errored after an
 * authenticated attempt, or carrying local token metrics. Unconfigured tools
 * (`status: 'unavailable'`, no windows, no local tokens) stay hidden.
 */
function isPresentProvider(entry: ProviderUsage): boolean {
  if (entry.status !== 'unavailable') return true;
  return entry.windows.length > 0 || entry.todayTokens !== null;
}
