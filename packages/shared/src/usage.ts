import { z } from 'zod';

/** Providers the usage monitor knows how to read. */
export const UsageProviderIdSchema = z.enum(['codex', 'copilot', 'claude']);
export type UsageProviderId = z.infer<typeof UsageProviderIdSchema>;

/** Overall availability of a provider reading. */
export const UsageStatusSchema = z.enum(['ok', 'unavailable', 'error']);
export type UsageStatus = z.infer<typeof UsageStatusSchema>;

/** Severity colour used by the status bar pill. */
export const UsageToneSchema = z.enum(['ok', 'warn', 'critical', 'neutral']);
export type UsageTone = z.infer<typeof UsageToneSchema>;

/** Unit of a quota window counter. */
export const UsageQuotaUnitSchema = z.enum([
  'percent',
  'requests',
  'tokens',
  'credits',
  'currency',
]);
export type UsageQuotaUnit = z.infer<typeof UsageQuotaUnitSchema>;

/** One quota window of a provider, e.g. the 5h window or the weekly budget. */
export const UsageWindowSchema = z.object({
  /** Stable machine id: `primary`, `secondary`, `premium`, `chat`, `completions`, ... */
  id: z.string().min(1),
  /** Human label: `5h window`, `Weekly`, `Premium`, `Today`, ... */
  label: z.string().min(1),
  /** Provider-reported model scope of this window, otherwise null. */
  model: z.string().min(1).nullable(),
  /** Remaining percentage (0..100); null when unlimited or count-only. */
  percentRemaining: z.number().min(0).max(100).nullable(),
  /** Used count, tokens or credits when known. */
  used: z.number().min(0).nullable(),
  /** Remaining count when known. */
  remaining: z.number().min(0).nullable(),
  /** Total limit or entitlement when known. */
  limit: z.number().min(0).nullable(),
  unit: UsageQuotaUnitSchema,
  /** ISO timestamp or `YYYY-MM-DD` when the window resets, when known. */
  resetsAt: z.string().nullable(),
  unlimited: z.boolean().default(false),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

/** Local token totals aggregated from rollout or session files. */
export const UsageTokenTotalsSchema = z.object({
  inputTokens: z.number().int().min(0),
  cachedInputTokens: z.number().int().min(0),
  cacheWriteTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  reasoningTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  /** Number of local sessions aggregated. */
  sessions: z.number().int().min(0),
});
export type UsageTokenTotals = z.infer<typeof UsageTokenTotalsSchema>;

/** Agents whose local session files carry token usage. */
export const UsageSourceIdSchema = z.enum(['codex', 'pi', 'claude', 'opencode', 'copilot']);
export type UsageSourceId = z.infer<typeof UsageSourceIdSchema>;

/** Short display names of the local sources. */
export const USAGE_SOURCE_LABELS: Record<UsageSourceId, string> = {
  codex: 'Codex',
  pi: 'pi',
  claude: 'Claude',
  opencode: 'OpenCode',
  copilot: 'Copilot',
};

/** Planes a history query can group by; any combination is allowed. */
export const UsageDimensionSchema = z.enum(['day', 'source', 'model', 'project']);
export type UsageDimension = z.infer<typeof UsageDimensionSchema>;

/** A local calendar day, `YYYY-MM-DD`. */
export const UsageDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** One aggregate of a history query. A dimension that was not grouped by is `null`. */
export const UsageHistoryRowSchema = z.object({
  day: UsageDaySchema.nullable(),
  source: UsageSourceIdSchema.nullable(),
  model: z.string().nullable(),
  project: z.string().nullable(),
  inputTokens: z.number().int().min(0),
  cachedInputTokens: z.number().int().min(0),
  cacheWriteTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  reasoningTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  sessions: z.number().int().min(0),
});
export type UsageHistoryRow = z.infer<typeof UsageHistoryRowSchema>;

/** Everything one `usage.history` call returns. */
export const UsageHistorySchema = z.object({
  from: UsageDaySchema,
  to: UsageDaySchema,
  groupBy: z.array(UsageDimensionSchema).min(1).max(4),
  totals: UsageTokenTotalsSchema,
  rows: z.array(UsageHistoryRowSchema),
  /** True while files are still being indexed; ask again in a second. */
  indexing: z.boolean(),
  /** ISO time of the last finished scan, or null before the first one. */
  scannedAt: z.string().nullable(),
});
export type UsageHistory = z.infer<typeof UsageHistorySchema>;

/** One observed day of quota consumption for a provider window. */
export const UsageQuotaHistoryRowSchema = z.object({
  day: UsageDaySchema,
  provider: UsageProviderIdSchema,
  windowId: z.string().min(1),
  label: z.string().min(1),
  model: z.string().min(1).nullable(),
  unit: UsageQuotaUnitSchema,
  spent: z.number().min(0),
  samples: z.number().int().positive(),
  partial: z.boolean(),
});
export type UsageQuotaHistoryRow = z.infer<typeof UsageQuotaHistoryRowSchema>;

/** Everything one quota history query returns. */
export const UsageQuotaHistorySchema = z.object({
  from: UsageDaySchema,
  to: UsageDaySchema,
  rows: z.array(UsageQuotaHistoryRowSchema),
  recordingStartedAt: z.string().nullable(),
  lastSampleAt: z.string().nullable(),
});
export type UsageQuotaHistory = z.infer<typeof UsageQuotaHistorySchema>;

/** Local token totals of an agent that has no quota provider card. */
export const UsageLocalSchema = z.object({
  source: UsageSourceIdSchema,
  label: z.string().min(1),
  todayTokens: UsageTokenTotalsSchema,
  fetchedAt: z.string(),
});
export type UsageLocal = z.infer<typeof UsageLocalSchema>;

/** A single provider card in the usage popover. */
export const ProviderUsageSchema = z.object({
  provider: UsageProviderIdSchema,
  /** Display name: `Codex`, `Copilot`. */
  label: z.string().min(1),
  status: UsageStatusSchema,
  tone: UsageToneSchema,
  /**
   * `official` when provider-reported rate limits exist, `custom` for a Codex
   * custom model_provider (local token stats plus the provider name), `local`
   * when only local stats exist, `none` when nothing is available.
   */
  mode: z.enum(['official', 'custom', 'local', 'none']),
  /** `Plus`, `Pro`, `individual`, or a custom provider name such as `Tokenator`. */
  plan: z.string().nullable(),
  /** GitHub login or provider endpoint host; never secrets or tokens. */
  account: z.string().nullable(),
  /** Short status bar value: `74%`, `200/200`, `1.2M tok`, `n/a`. */
  summaryText: z.string(),
  /** Drives the compact progress bar of the status bar pill. */
  primaryPercent: z.number().min(0).max(100).nullable(),
  windows: z.array(UsageWindowSchema),
  /** Local token usage for today (Codex rollouts, etc.). */
  todayTokens: UsageTokenTotalsSchema.nullable(),
  /** Most recent session context utilization, when known. */
  lastContextWindow: z
    .object({
      usedTokens: z.number().int().min(0),
      maxTokens: z.number().int().positive(),
    })
    .nullable(),
  /** Earliest or primary reset timestamp. */
  resetsAt: z.string().nullable(),
  /** ISO timestamp of the reading. */
  fetchedAt: z.string(),
  /** Human-readable diagnostic when the status is `error` or `unavailable`. */
  error: z.string().nullable(),
});
export type ProviderUsage = z.infer<typeof ProviderUsageSchema>;

/** Everything the usage monitor returns in one reading. */
export const UsageSnapshotSchema = z.object({
  providers: z.array(ProviderUsageSchema),
  locals: z.array(UsageLocalSchema),
  fetchedAt: z.string(),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

/** Maps a remaining percentage onto the status bar tone. */
export function toneForPercentRemaining(percent: number | null): UsageTone {
  if (percent === null) return 'neutral';
  if (percent <= 10) return 'critical';
  if (percent <= 25) return 'warn';
  return 'ok';
}

/** Formats a token count as `512`, `1.2K`, `1.5M`, `1.2B`. */
export function formatCompactTokens(count: number): string {
  if (count < 1_000) return `${Math.round(count)}`;
  if (count < 1_000_000) {
    const value = (count / 1_000).toFixed(count >= 100_000 ? 0 : 1).replace(/\.0$/, '');
    return `${value}K`;
  }
  if (count < 1_000_000_000) {
    const value = (count / 1_000_000).toFixed(count >= 100_000_000 ? 0 : 1).replace(/\.0$/, '');
    return `${value}M`;
  }
  return `${(count / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
}
