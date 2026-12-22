import type { UsageHistoryRow, UsageSourceId } from '@nest/shared';
import { errorMessage } from './utils';

export type UsageRangePreset = '7d' | '30d' | '60d' | '90d' | 'thisMonth' | 'lastMonth';

export const USAGE_RANGE_PRESETS: readonly UsageRangePreset[] = [
  '7d',
  '30d',
  '60d',
  '90d',
  'thisMonth',
  'lastMonth',
];

export const USAGE_RANGE_LABELS: Record<UsageRangePreset, string> = {
  '7d': '7 days',
  '30d': '30 days',
  '60d': '60 days',
  '90d': '90 days',
  thisMonth: 'This month',
  lastMonth: 'Last month',
};

/** Local calendar days, `YYYY-MM-DD`, both ends inclusive. */
export interface UsageRange {
  from: string;
  to: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function parseDay(day: string): [number, number, number] {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return [year, month, date];
}

/** Formats a Date as a local `YYYY-MM-DD` day. */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Local calendar day `delta` days away from `day`; day overflow rolls the month. */
function addDays(day: string, delta: number): string {
  const [year, month, date] = parseDay(day);
  return localDay(new Date(year, month - 1, date + delta));
}

export function rangeFor(preset: UsageRangePreset, today: Date): UsageRange {
  const end = localDay(today);
  switch (preset) {
    case '7d':
      return { from: addDays(end, -6), to: end };
    case '30d':
      return { from: addDays(end, -29), to: end };
    case '60d':
      return { from: addDays(end, -59), to: end };
    case '90d':
      return { from: addDays(end, -89), to: end };
    case 'thisMonth': {
      const start = localDay(new Date(today.getFullYear(), today.getMonth(), 1));
      return { from: start, to: end };
    }
    case 'lastMonth': {
      const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const last = new Date(today.getFullYear(), today.getMonth(), 0);
      return { from: localDay(first), to: localDay(last) };
    }
  }
}

export function previousRange(range: UsageRange): UsageRange {
  const count = listDays(range).length;
  const to = addDays(range.from, -1);
  if (count <= 0) return { from: to, to };
  return { from: addDays(to, -(count - 1)), to };
}

export function listDays(range: UsageRange): string[] {
  const days: string[] = [];
  const [year, month, date] = parseDay(range.from);
  for (let offset = 0; ; offset += 1) {
    const day = localDay(new Date(year, month - 1, date + offset));
    if (day > range.to) break;
    days.push(day);
  }
  return days;
}

export interface DailyPoint {
  day: string;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  sessions: number;
}

export function dailySeries(
  rows: readonly UsageHistoryRow[],
  range: UsageRange,
  source: UsageSourceId | null,
): DailyPoint[] {
  const byDay = new Map<string, DailyPoint>();
  for (const day of listDays(range)) {
    byDay.set(day, {
      day,
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      sessions: 0,
    });
  }
  for (const row of rows) {
    if (row.day === null) continue;
    const point = byDay.get(row.day);
    if (!point) continue;
    if (source !== null && row.source !== source) continue;
    point.inputTokens += row.inputTokens;
    point.cachedInputTokens += row.cachedInputTokens;
    point.cacheWriteTokens += row.cacheWriteTokens;
    point.outputTokens += row.outputTokens;
    point.sessions += row.sessions;
  }
  for (const point of byDay.values()) {
    point.totalTokens =
      point.inputTokens + point.cachedInputTokens + point.cacheWriteTokens + point.outputTokens;
  }
  return [...byDay.values()];
}

export interface UsageSum {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export function sumRows(rows: readonly UsageHistoryRow[]): UsageSum {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  for (const row of rows) {
    inputTokens += row.inputTokens;
    cachedInputTokens += row.cachedInputTokens;
    cacheWriteTokens += row.cacheWriteTokens;
    outputTokens += row.outputTokens;
  }
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens: inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens,
  };
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function topRows(rows: readonly UsageHistoryRow[], limit: number): UsageHistoryRow[] {
  return [...rows]
    .sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      const byModel = compareText(a.model ?? '', b.model ?? '');
      if (byModel !== 0) return byModel;
      return compareText(a.project ?? '', b.project ?? '');
    })
    .slice(0, Math.max(0, limit));
}

export function toCsv(points: readonly DailyPoint[]): string {
  const lines = ['day,input,cache_read,cache_write,output,total,sessions'];
  for (const point of points) {
    lines.push(
      [
        point.day,
        point.inputTokens,
        point.cachedInputTokens,
        point.cacheWriteTokens,
        point.outputTokens,
        point.totalTokens,
        point.sessions,
      ].join(','),
    );
  }
  return lines.join('\n');
}

export function projectLabel(project: string | null): string {
  if (!project) return 'Unknown';
  const segments = project.split(/[\\/]/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? 'Unknown';
}

export function formatDelta(current: number, previous: number): string {
  if (previous === 0) return current === 0 ? '0%' : 'new';
  const change = Math.round(((current - previous) / previous) * 100);
  if (change > 0) return `+${change}%`;
  return `${change}%`;
}

/**
 * Forces one scan of the local usage index and then re-reads every query of the
 * statistics dialog. Returns `null` on success, or the message to show when the
 * scan failed (the reads are then left alone).
 */
export async function forceUsageRefresh(
  refresh: () => Promise<{ pending: number }>,
  reloads: readonly (() => void)[],
): Promise<string | null> {
  try {
    await refresh();
  } catch (error) {
    return errorMessage(error);
  }
  for (const reload of reloads) reload();
  return null;
}
