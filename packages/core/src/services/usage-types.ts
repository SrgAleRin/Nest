/**
 * Usage/quota contract used by the core services.
 *
 * `@nest/shared` owns the shapes and the small formatting helpers, so the core
 * and the renderer cannot drift; only the token-total factory lives here.
 */

import type { UsageTokenTotals } from '@nest/shared';

export {
  USAGE_SOURCE_LABELS,
  formatCompactTokens,
  toneForPercentRemaining,
  type ProviderUsage,
  type UsageProviderId,
  type UsageSnapshot,
  type UsageSourceId,
  type UsageStatus,
  type UsageTone,
  type UsageWindow,
  type UsageTokenTotals,
} from '@nest/shared';

export function emptyTokenTotals(): UsageTokenTotals {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    sessions: 0,
  };
}
