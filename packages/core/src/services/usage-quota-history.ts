import type {
  UsageProviderId,
  UsageQuotaHistory,
  UsageQuotaHistoryRow,
  UsageQuotaUnit,
  UsageSnapshot,
  UsageWindow,
} from '@nest/shared';
import type { Db } from '../db/database.js';

/** Days of quota samples to keep, counted back from today. */
export const DEFAULT_USAGE_QUOTA_HISTORY_RETENTION_DAYS = 100;
/** Delay before the first quota polling read: late enough to miss startup. */
export const DEFAULT_USAGE_QUOTA_HISTORY_INITIAL_DELAY_MS = 8_000;
/** Delay between quota polling reads. */
export const DEFAULT_USAGE_QUOTA_HISTORY_INTERVAL_MS = 300_000;
/** Largest gap between samples that still counts as continuous coverage. */
export const DEFAULT_USAGE_QUOTA_HISTORY_MAX_GAP_MS = 900_000;

export interface UsageQuotaHistoryOptions {
  /** Defaults to `new Date()`; injected so tests get stable retention cutoffs. */
  now?: () => Date;
  /** Days of samples to keep. Defaults to 100. */
  retentionDays?: number;
  /** Delay before the first poll. Defaults to 8 seconds. */
  initialDelayMs?: number;
  /** Delay between polls. Defaults to 5 minutes. */
  intervalMs?: number;
  /** Gaps larger than this mark the later day row partial. Defaults to 15 minutes. */
  maxGapMs?: number;
}

interface StoredSample {
  id: number;
  sampledAt: string;
  day: string;
  provider: UsageProviderId;
  windowId: string;
  label: string;
  model: string | null;
  unit: UsageQuotaUnit;
  used: number | null;
  remaining: number | null;
  limit: number | null;
  percentRemaining: number | null;
  resetsAt: string | null;
}

interface SampleRow {
  id: number | bigint;
  sampled_at: string;
  day: string;
  provider: string;
  window_id: string;
  label: string;
  model: string | null;
  unit: string;
  used: number | bigint | null;
  remaining: number | bigint | null;
  limit: number | bigint | null;
  percent_remaining: number | bigint | null;
  resets_at: string | null;
}

interface MutableDayRow {
  day: string;
  provider: UsageProviderId;
  windowId: string;
  label: string;
  model: string | null;
  unit: UsageQuotaUnit;
  spent: number;
  samples: number;
  partial: boolean;
}

interface PartitionState {
  previous: StoredSample | null;
  rows: Map<string, MutableDayRow>;
}

function localDay(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function numberOrNull(value: number | bigint | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

type MeasurementBasis = 'used' | 'derived' | 'percent' | 'balance';

interface Measurement {
  basis: MeasurementBasis;
  value: number;
  limit: number | null;
}

/**
 * Picks one measurement basis per sample, in preference order: `used`, then
 * `limit - remaining`, then `100 - percentRemaining`, then balance-only
 * `remaining`. Values increase as the quota is consumed.
 */
function measurementFor(sample: StoredSample): Measurement | null {
  if (sample.used !== null) {
    return { basis: 'used', value: sample.used, limit: sample.limit };
  }
  if (sample.limit !== null && sample.remaining !== null) {
    return { basis: 'derived', value: sample.limit - sample.remaining, limit: sample.limit };
  }
  if (sample.percentRemaining !== null) {
    return { basis: 'percent', value: 100 - sample.percentRemaining, limit: sample.limit };
  }
  if (sample.remaining !== null) {
    return { basis: 'balance', value: -sample.remaining, limit: sample.limit };
  }
  return null;
}

interface Transition {
  spend: number;
  partial: boolean;
}

/**
 * Compares two samples only when they share a comparable basis. A changed
 * basis, a changed derived limit, wrong-direction movement or an unavailable
 * delta contributes no spend and marks the later day row partial.
 */
function transitionBetween(previous: StoredSample, current: StoredSample): Transition {
  const before = measurementFor(previous);
  const after = measurementFor(current);
  if (!before || !after) return { spend: 0, partial: true };
  if (before.basis !== after.basis) return { spend: 0, partial: true };
  if (before.basis === 'derived' && before.limit !== after.limit) {
    return { spend: 0, partial: true };
  }
  const delta = after.value - before.value;
  if (!Number.isFinite(delta)) return { spend: 0, partial: true };
  if (delta < 0) return { spend: 0, partial: true };
  return { spend: delta, partial: false };
}

function resetChanged(previous: string | null, current: string | null): boolean {
  if (previous === current) return false;
  return previous !== null || current !== null;
}

function collectEligible(snapshot: UsageSnapshot): Array<{
  provider: UsageProviderId;
  window: UsageWindow;
}> {
  const eligible: Array<{ provider: UsageProviderId; window: UsageWindow }> = [];
  for (const provider of snapshot.providers) {
    if (provider.status !== 'ok') continue;
    for (const window of provider.windows) {
      if (window.unlimited !== false) continue;
      if (window.used === null && window.remaining === null && window.percentRemaining === null) {
        continue;
      }
      eligible.push({ provider: provider.provider, window });
    }
  }
  return eligible;
}

function compareRows(left: UsageQuotaHistoryRow, right: UsageQuotaHistoryRow): number {
  return (
    left.day.localeCompare(right.day) ||
    left.provider.localeCompare(right.provider) ||
    left.windowId.localeCompare(right.windowId) ||
    (left.model ?? '').localeCompare(right.model ?? '') ||
    left.unit.localeCompare(right.unit)
  );
}

/**
 * Stores successful provider quota readings and aggregates observed consumption
 * per local day. Recording is best effort: a failure never reaches the caller.
 */
export class UsageQuotaHistoryService {
  private readonly db: Db;
  private readonly options: UsageQuotaHistoryOptions;
  private readonly retentionDays: number;
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;
  private readonly maxGapMs: number;
  private read: (() => Promise<UsageSnapshot>) | null = null;
  private started = false;
  private closed = false;
  private inflight: Promise<void> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;

  constructor(db: Db, options: UsageQuotaHistoryOptions = {}) {
    this.db = db;
    this.options = { ...options };
    this.retentionDays = options.retentionDays ?? DEFAULT_USAGE_QUOTA_HISTORY_RETENTION_DAYS;
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_USAGE_QUOTA_HISTORY_INITIAL_DELAY_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_USAGE_QUOTA_HISTORY_INTERVAL_MS;
    this.maxGapMs = options.maxGapMs ?? DEFAULT_USAGE_QUOTA_HISTORY_MAX_GAP_MS;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Stores one row per eligible window of a successful snapshot. */
  record(snapshot: UsageSnapshot): void {
    try {
      const sampledDate = new Date(snapshot.fetchedAt);
      if (Number.isNaN(sampledDate.getTime())) return;
      const sampledAt = snapshot.fetchedAt;
      const day = localDay(sampledDate);
      const eligible = collectEligible(snapshot);
      let began = false;
      try {
        this.db.exec('BEGIN');
        began = true;
        const insert = this.db.prepare(
          `INSERT INTO usage_quota_samples (
             sampled_at, day, provider, window_id, label, model, unit,
             used, remaining, "limit", percent_remaining, resets_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const entry of eligible) {
          const window = entry.window;
          insert.run(
            sampledAt,
            day,
            entry.provider,
            window.id,
            window.label,
            window.model,
            window.unit,
            window.used,
            window.remaining,
            window.limit,
            window.percentRemaining,
            window.resetsAt,
          );
        }
        const cutoff = new Date(this.now().getTime() - this.retentionDays * 86_400_000);
        this.db.prepare('DELETE FROM usage_quota_samples WHERE day < ?').run(localDay(cutoff));
        this.db.exec('COMMIT');
        began = false;
      } catch {
        if (began) {
          try {
            this.db.exec('ROLLBACK');
          } catch {
            // Nothing left to roll back.
          }
        }
      }
    } catch {
      // Recording is best effort and must never break usage reads.
    }
  }

  /** Starts polling: one read after `initialDelayMs`, then every `intervalMs`. */
  start(read: () => Promise<UsageSnapshot>): void {
    if (this.closed || this.started) return;
    this.read = read;
    this.started = true;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      this.tick();
      if (this.closed) return;
      this.intervalTimer = setInterval(() => this.tick(), this.intervalMs);
      this.intervalTimer.unref();
    }, this.initialDelayMs);
    this.initialTimer.unref();
  }

  private tick(): void {
    if (this.closed || this.inflight !== null) return;
    const read = this.read;
    if (!read) return;
    const pending = this.runRead(read);
    this.inflight = pending;
    void pending.finally(() => {
      if (this.inflight === pending) this.inflight = null;
    });
  }

  private async runRead(read: () => Promise<UsageSnapshot>): Promise<void> {
    try {
      await read();
    } catch {
      // Failed reads are skipped; the next interval tries again.
    }
  }

  query(input: { from: string; to: string }): UsageQuotaHistory {
    const rawSamples = this.db
      .prepare(
        `SELECT id, sampled_at, day, provider, window_id, label, model, unit,
                used, remaining, "limit", percent_remaining, resets_at
         FROM usage_quota_samples
         ORDER BY sampled_at ASC, id ASC`,
      )
      .all() as unknown as SampleRow[];
    const samples: StoredSample[] = rawSamples.map((row) => ({
      id: Number(row.id),
      sampledAt: row.sampled_at,
      day: row.day,
      provider: row.provider as UsageProviderId,
      windowId: row.window_id,
      label: row.label,
      model: row.model,
      unit: row.unit as UsageQuotaUnit,
      used: numberOrNull(row.used),
      remaining: numberOrNull(row.remaining),
      limit: numberOrNull(row.limit),
      percentRemaining: numberOrNull(row.percent_remaining),
      resetsAt: row.resets_at,
    }));

    const partitions = new Map<string, PartitionState>();
    for (const sample of samples) {
      const key = JSON.stringify([sample.provider, sample.windowId, sample.model, sample.unit]);
      let state = partitions.get(key);
      if (!state) {
        state = { previous: null, rows: new Map() };
        partitions.set(key, state);
      }
      let dayRow = state.rows.get(sample.day);
      if (!dayRow) {
        dayRow = {
          day: sample.day,
          provider: sample.provider,
          windowId: sample.windowId,
          label: sample.label,
          model: sample.model,
          unit: sample.unit,
          spent: 0,
          samples: 0,
          partial: false,
        };
        state.rows.set(sample.day, dayRow);
      }
      dayRow.label = sample.label;
      dayRow.samples += 1;

      if (state.previous !== null) {
        const previous = state.previous;
        const transition = transitionBetween(previous, sample);
        dayRow.spent += transition.spend;
        if (transition.partial) dayRow.partial = true;
        if (resetChanged(previous.resetsAt, sample.resetsAt)) {
          dayRow.partial = true;
        }
        const gap = Date.parse(sample.sampledAt) - Date.parse(previous.sampledAt);
        if (Number.isFinite(gap) && gap > this.maxGapMs) {
          dayRow.partial = true;
        }
      }
      state.previous = sample;
    }

    const rows: UsageQuotaHistoryRow[] = [];
    for (const state of partitions.values()) {
      for (const row of state.rows.values()) {
        if (row.day < input.from || row.day > input.to) continue;
        rows.push(row);
      }
    }
    rows.sort(compareRows);

    return {
      from: input.from,
      to: input.to,
      rows,
      recordingStartedAt: samples[0]?.sampledAt ?? null,
      lastSampleAt: samples[samples.length - 1]?.sampledAt ?? null,
    };
  }

  close(): void {
    this.closed = true;
    this.read = null;
    if (this.initialTimer !== null) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer !== null) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }
}
