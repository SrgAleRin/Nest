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

/** One quota window of a provider, e.g. the 5h window or the weekly budget. */
export const UsageWindowSchema = z.object({
  /** Stable machine id: `primary`, `secondary`, `premium`, `chat`, `completions`, ... */
  id: z.string().min(1),
  /** Human label: `5h window`, `Weekly`, `Premium`, `Today`, ... */
  label: z.string().min(1),
  /** Remaining percentage (0..100); null when unlimited or count-only. */
  percentRemaining: z.number().min(0).max(100).nullable(),
  /** Used count, tokens or credits when known. */
  used: z.number().min(0).nullable(),
  /** Remaining count when known. */
  remaining: z.number().min(0).nullable(),
  /** Total limit or entitlement when known. */
  limit: z.number().min(0).nullable(),
  unit: z.enum(['percent', 'requests', 'tokens', 'credits', 'currency']),
  /** ISO timestamp or `YYYY-MM-DD` when the window resets, when known. */
  resetsAt: z.string().nullable(),
  unlimited: z.boolean().default(false),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

/** Local token totals aggregated from rollout or session files. */
export const UsageTokenTotalsSchema = z.object({
  inputTokens: z.number().int().min(0),
  cachedInputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  reasoningTokens: z.number().int().min(0),
  totalTokens: z.number().int().min(0),
  /** Number of local sessions aggregated. */
  sessions: z.number().int().min(0),
});
export type UsageTokenTotals = z.infer<typeof UsageTokenTotalsSchema>;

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
