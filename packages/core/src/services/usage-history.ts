import os from 'node:os';
import type { UsageDimension, UsageHistory, UsageSourceId, UsageTokenTotals } from '@nest/shared';
import type { Db } from '../db/database.js';
import type {
  UsageFileUsage,
  UsageSource,
  UsageSourceFile,
  UsageSourceOptions,
} from './usage-history-types.js';

/** Delay before the first background scan: late enough to miss startup. */
export const DEFAULT_USAGE_HISTORY_INITIAL_DELAY_MS = 25_000;
/** How long one background pass may keep parsing before it yields. */
export const DEFAULT_USAGE_HISTORY_BACKGROUND_BUDGET_MS = 400;
/** Pause between background passes while files are still pending. */
export const DEFAULT_USAGE_HISTORY_CONTINUE_DELAY_MS = 2_000;
/** Delay between background scans: hourly is plenty for local token history. */
export const DEFAULT_USAGE_HISTORY_INTERVAL_MS = 60 * 60_000;

export interface UsageHistoryOptions extends UsageSourceOptions {
  sources: UsageSource[];
  /** Days of aggregates to keep, counted back from today. Defaults to 100. */
  retentionDays?: number;
  /** Files parsed at once. Defaults to 4. */
  batchSize?: number;
  /** Delay before the first background scan. Defaults to 25 seconds. */
  initialDelayMs?: number;
  /** Delay between background scans. Defaults to one hour. */
  intervalMs?: number;
  /** Time budget of one background pass before it yields. Defaults to 400 ms. */
  backgroundBudgetMs?: number;
  /** Pause before a follow-up pass while files are still pending. Defaults to 2 seconds. */
  continueDelayMs?: number;
}

interface DiscoveredFile {
  file: UsageSourceFile;
  source: UsageSource;
}

interface StoredFileRow {
  path: string;
  size: number;
  mtime_ms: number;
}

interface AggregateRow {
  input_tokens?: number | bigint | null;
  cached_input_tokens?: number | bigint | null;
  cache_write_tokens?: number | bigint | null;
  output_tokens?: number | bigint | null;
  reasoning_tokens?: number | bigint | null;
  total_tokens?: number | bigint | null;
  sessions?: number | bigint | null;
}

interface HistoryRow extends AggregateRow {
  day: string | null;
  source: string | null;
  model: string | null;
  project: string | null;
}

const DIMENSION_COLUMNS: Record<UsageDimension, string> = {
  day: 'd.day',
  source: 'f.source',
  model: 'd.model',
  project: 'd.project',
};

const ALL_DIMENSIONS: UsageDimension[] = ['day', 'source', 'model', 'project'];

const AGGREGATE_COLUMNS = `
  SUM(d.input_tokens) AS input_tokens,
  SUM(d.cached_input_tokens) AS cached_input_tokens,
  SUM(d.cache_write_tokens) AS cache_write_tokens,
  SUM(d.output_tokens) AS output_tokens,
  SUM(d.reasoning_tokens) AS reasoning_tokens,
  SUM(
    d.input_tokens + d.cached_input_tokens + d.cache_write_tokens + d.output_tokens
  ) AS total_tokens,
  COUNT(DISTINCT d.path) AS sessions
`;

function toNumber(value: number | bigint | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return Number(value);
}

function totalsFromRow(row: AggregateRow | undefined): UsageTokenTotals {
  const inputTokens = toNumber(row?.input_tokens);
  const cachedInputTokens = toNumber(row?.cached_input_tokens);
  const cacheWriteTokens = toNumber(row?.cache_write_tokens);
  const outputTokens = toNumber(row?.output_tokens);
  const reasoningTokens = toNumber(row?.reasoning_tokens);
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens,
    sessions: toNumber(row?.sessions),
  };
}

function localDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export class UsageHistoryService {
  private readonly db: Db;
  private readonly options: UsageHistoryOptions;
  private readonly sourceOptions: UsageSourceOptions;
  private readonly retentionDays: number;
  private readonly batchSize: number;
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;
  private readonly backgroundBudgetMs: number;
  private readonly continueDelayMs: number;
  private inflight: Promise<{ pending: number }> | null = null;
  private pendingFiles = 0;
  /** Files a budget-limited pass left behind; the next pass continues them. */
  private pendingTodo: DiscoveredFile[] = [];
  /** Paths the last discovery reported, for retention when a resumed pass finishes. */
  private discoveredPaths: Set<string> | null = null;
  private scannedAt: string | null = null;
  private closed = false;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private continueTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(db: Db, options: UsageHistoryOptions) {
    this.db = db;
    this.options = { ...options };
    this.sourceOptions = {
      homeDir: options.homeDir ?? os.homedir(),
      env: options.env ?? process.env,
      now: options.now ?? (() => new Date()),
    };
    this.retentionDays = options.retentionDays ?? 100;
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? 4));
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_USAGE_HISTORY_INITIAL_DELAY_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_USAGE_HISTORY_INTERVAL_MS;
    this.backgroundBudgetMs = Math.max(
      0,
      options.backgroundBudgetMs ?? DEFAULT_USAGE_HISTORY_BACKGROUND_BUDGET_MS,
    );
    this.continueDelayMs = Math.max(
      0,
      options.continueDelayMs ?? DEFAULT_USAGE_HISTORY_CONTINUE_DELAY_MS,
    );
  }

  private now(): Date {
    return this.sourceOptions.now();
  }

  /** Starts the background loop: one scan shortly after boot, then on an interval. */
  start(): void {
    if (this.closed) return;
    if (this.initialTimer === null) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = null;
        void this.runBackgroundPass();
      }, this.initialDelayMs);
      this.initialTimer.unref();
    }
    if (this.intervalTimer === null) {
      this.intervalTimer = setInterval(() => {
        void this.runBackgroundPass();
      }, this.intervalMs);
      this.intervalTimer.unref();
    }
  }

  /**
   * One background pass: bounded by `backgroundBudgetMs` so boot stays smooth.
   * When files are still pending, a follow-up pass runs after `continueDelayMs`.
   */
  private async runBackgroundPass(): Promise<void> {
    const { pending } = await this.refresh({ budgetMs: this.backgroundBudgetMs });
    if (this.closed || pending === 0) return;
    this.scheduleContinue();
  }

  private scheduleContinue(): void {
    if (this.closed || this.continueTimer !== null) return;
    this.continueTimer = setTimeout(() => {
      this.continueTimer = null;
      void this.runBackgroundPass();
    }, this.continueDelayMs);
    this.continueTimer.unref();
  }

  /**
   * Scans new and changed files. Concurrent callers share one scan.
   *
   * A pass that follows a budget-limited one continues the files it left behind
   * instead of walking every session directory again. A caller that needs a
   * fresh look at the sources — the manual refresh — passes `rediscover`, which
   * waits for a running pass and then walks them again.
   */
  async refresh(
    options: { budgetMs?: number; rediscover?: boolean } = {},
  ): Promise<{ pending: number }> {
    if (this.closed) return { pending: 0 };
    if (this.inflight) {
      if (options.rediscover !== true) return this.inflight;
      // The running pass may be continuing an old list, which cannot know about
      // a file that appeared since it was discovered.
      await this.inflight;
      if (this.closed) return { pending: 0 };
    }
    const scan = this.runScan(options.budgetMs, options.rediscover === true).catch(() => ({
      pending: this.pendingFiles,
    }));
    this.inflight = scan;
    try {
      return await scan;
    } finally {
      if (this.inflight === scan) this.inflight = null;
    }
  }

  private async runScan(budgetMs?: number, rediscover = false): Promise<{ pending: number }> {
    const startedAt = this.now().getTime();
    let todo: DiscoveredFile[];

    if (!rediscover && this.pendingTodo.length > 0) {
      // A follow-up pass must not re-walk every session directory: it just resumes the
      // files the budget-limited pass left behind. A manual refresh walks them again.
      todo = this.pendingTodo;
    } else {
      const discovered = new Map<string, DiscoveredFile>();

      for (const source of this.options.sources ?? []) {
        try {
          const files = await source.discover(this.sourceOptions);
          for (const file of files) {
            discovered.set(file.path, { file, source });
          }
        } catch {
          // A broken source contributes no files; the rest of the scan goes on.
        }
      }

      const stored = new Map<string, StoredFileRow>();
      const storedRows = this.db
        .prepare('SELECT path, size, mtime_ms FROM usage_files')
        .all() as unknown as StoredFileRow[];
      for (const row of storedRows) {
        stored.set(row.path, row);
      }

      todo = [];
      for (const entry of discovered.values()) {
        const row = stored.get(entry.file.path);
        if (!row || row.size !== entry.file.size || row.mtime_ms !== entry.file.mtimeMs) {
          todo.push(entry);
        }
      }
      todo.sort((a, b) => b.file.mtimeMs - a.file.mtimeMs);
      this.discoveredPaths = new Set(discovered.keys());
    }

    let processed = 0;
    let index = 0;
    while (index < todo.length) {
      if (this.closed) break;
      const batch = todo.slice(index, index + this.batchSize);
      const results = await Promise.all(batch.map((entry) => this.indexFile(entry)));
      processed += results.filter(Boolean).length;
      // Advance past the finished batch so a budget break leaves the untried tail.
      index += this.batchSize;
      if (this.closed) break;
      if (budgetMs !== undefined && this.now().getTime() - startedAt >= budgetMs) break;
    }

    const remaining = todo.slice(index);
    const pending = todo.length - processed;
    if (this.closed) {
      // A closed service writes nothing more, including pending state.
      return { pending };
    }

    if (pending === 0) {
      try {
        this.applyRetention(this.discoveredPaths ?? new Set<string>());
      } catch {
        // Retention is best effort; the pass itself is still complete.
      }
      this.scannedAt = this.now().toISOString();
      this.pendingFiles = 0;
      this.pendingTodo = [];
    } else {
      this.pendingFiles = pending;
      this.pendingTodo = remaining;
    }
    return { pending };
  }

  private async indexFile(entry: DiscoveredFile): Promise<boolean> {
    if (this.closed) return false;
    const { file, source } = entry;
    let usage: UsageFileUsage;
    try {
      usage = await source.parse(file, this.sourceOptions);
    } catch {
      // Not recorded, so the next scan retries the file.
      return true;
    }
    if (this.closed) return false;

    const parsedAt = this.now().toISOString();
    try {
      this.db.exec('BEGIN');
      this.db.prepare('DELETE FROM usage_daily WHERE path = ?').run(file.path);
      this.db
        .prepare(
          `INSERT INTO usage_files (path, source, size, mtime_ms, parsed_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(path) DO UPDATE SET
             source = excluded.source,
             size = excluded.size,
             mtime_ms = excluded.mtime_ms,
             parsed_at = excluded.parsed_at`,
        )
        .run(file.path, source.id, file.size, file.mtimeMs, parsedAt);
      const insertSlice = this.db.prepare(
        `INSERT OR REPLACE INTO usage_daily (
           path, day, model, project, input_tokens, cached_input_tokens,
           cache_write_tokens, output_tokens, reasoning_tokens
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const slice of usage.slices) {
        const sliceTotal =
          slice.inputTokens + slice.cachedInputTokens + slice.cacheWriteTokens + slice.outputTokens;
        if (sliceTotal === 0) continue;
        insertSlice.run(
          file.path,
          slice.day,
          slice.model ?? '',
          slice.project ?? '',
          slice.inputTokens,
          slice.cachedInputTokens,
          slice.cacheWriteTokens,
          slice.outputTokens,
          slice.reasoningTokens,
        );
      }
      this.db.exec('COMMIT');
      return true;
    } catch {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Nothing to roll back.
      }
      return true;
    }
  }

  private applyRetention(discoveredPaths: Set<string>): void {
    const cutoff = new Date(this.now().getTime() - this.retentionDays * 86_400_000);
    const cutoffDay = localDay(cutoff);
    this.db.prepare('DELETE FROM usage_daily WHERE day < ?').run(cutoffDay);

    const cutoffMidnight = new Date(
      cutoff.getFullYear(),
      cutoff.getMonth(),
      cutoff.getDate(),
    ).toISOString();
    const oldFiles = this.db
      .prepare('SELECT path FROM usage_files WHERE parsed_at < ?')
      .all(cutoffMidnight) as unknown as Array<{ path: string }>;
    const deleteFile = this.db.prepare('DELETE FROM usage_files WHERE path = ?');
    for (const row of oldFiles) {
      if (!discoveredPaths.has(row.path)) {
        deleteFile.run(row.path);
      }
    }
  }

  query(input: { from: string; to: string; groupBy?: UsageDimension[] }): UsageHistory {
    const requested: UsageDimension[] =
      input.groupBy && input.groupBy.length > 0 ? input.groupBy : ['day'];
    const groupBy: UsageDimension[] = [];
    for (const dimension of requested) {
      if (!groupBy.includes(dimension)) groupBy.push(dimension);
    }
    const grouped = new Set(groupBy);

    const selected = ALL_DIMENSIONS.map((dimension) =>
      grouped.has(dimension)
        ? `${DIMENSION_COLUMNS[dimension]} AS ${dimension}`
        : `NULL AS ${dimension}`,
    ).join(', ');
    const groupExpressions = groupBy.map((dimension) => DIMENSION_COLUMNS[dimension]);
    const groupClause = groupExpressions.join(', ');

    const rawRows = this.db
      .prepare(
        `SELECT ${selected}, ${AGGREGATE_COLUMNS}
         FROM usage_daily d
         JOIN usage_files f ON f.path = d.path
         WHERE d.day >= ? AND d.day <= ?
         GROUP BY ${groupClause}
         ORDER BY ${groupClause}`,
      )
      .all(input.from, input.to) as unknown as HistoryRow[];

    const rows = rawRows.map((row) => ({
      day: row.day,
      source: row.source as UsageSourceId | null,
      model: row.model === '' ? null : row.model,
      project: row.project === '' ? null : row.project,
      inputTokens: toNumber(row.input_tokens),
      cachedInputTokens: toNumber(row.cached_input_tokens),
      cacheWriteTokens: toNumber(row.cache_write_tokens),
      outputTokens: toNumber(row.output_tokens),
      reasoningTokens: toNumber(row.reasoning_tokens),
      totalTokens: toNumber(row.total_tokens),
      sessions: toNumber(row.sessions),
    }));

    const totalRow = this.db
      .prepare(
        `SELECT ${AGGREGATE_COLUMNS}
         FROM usage_daily d
         JOIN usage_files f ON f.path = d.path
         WHERE d.day >= ? AND d.day <= ?`,
      )
      .get(input.from, input.to) as unknown as AggregateRow | undefined;

    return {
      from: input.from,
      to: input.to,
      groupBy,
      totals: totalsFromRow(totalRow),
      rows,
      indexing: this.inflight !== null || this.pendingFiles > 0,
      scannedAt: this.scannedAt,
    };
  }

  /** True once a complete scan has finished. */
  hasScanned(): boolean {
    return this.scannedAt !== null;
  }

  /** Today's totals of one source, or null when it has nothing for today. */
  today(source: UsageSourceId): UsageTokenTotals | null {
    const day = localDay(this.now());
    const row = this.db
      .prepare(
        `SELECT ${AGGREGATE_COLUMNS}
         FROM usage_daily d
         JOIN usage_files f ON f.path = d.path
         WHERE d.day = ? AND f.source = ?`,
      )
      .get(day, source) as unknown as AggregateRow | undefined;
    if (!row || toNumber(row.sessions) === 0) return null;
    return totalsFromRow(row);
  }

  close(): void {
    this.closed = true;
    if (this.initialTimer !== null) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.continueTimer !== null) {
      clearTimeout(this.continueTimer);
      this.continueTimer = null;
    }
    this.pendingTodo = [];
    this.discoveredPaths = null;
  }
}
