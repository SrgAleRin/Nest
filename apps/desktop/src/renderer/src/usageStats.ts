import {
  formatCompactTokens,
  type UsageHistoryRow,
  type UsageProviderId,
  type UsageQuotaHistoryRow,
  type UsageQuotaUnit,
  type UsageSourceId,
} from '@nest/shared';
import { errorMessage } from './utils';

export type UsageRangePreset = 'today' | '7d' | '30d' | '60d' | '90d' | 'thisMonth' | 'lastMonth';

export const USAGE_RANGE_PRESETS: readonly UsageRangePreset[] = [
  'today',
  '7d',
  '30d',
  '60d',
  '90d',
  'thisMonth',
  'lastMonth',
];

export const USAGE_RANGE_LABELS: Record<UsageRangePreset, string> = {
  today: 'Today',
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
    case 'today':
      return { from: end, to: end };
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

export function sortDetailedRows(rows: readonly UsageHistoryRow[]): UsageHistoryRow[] {
  return [...rows].sort((a, b) => {
    const byDay = compareText(b.day ?? '', a.day ?? '');
    if (byDay !== 0) return byDay;
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    const bySource = compareText(a.source ?? '', b.source ?? '');
    if (bySource !== 0) return bySource;
    return compareText(a.model ?? '', b.model ?? '');
  });
}

/** Detailed `day + source + model` rows filtered by source and model, in any order. */
export function filterDetailedRows(
  rows: readonly UsageHistoryRow[],
  source: UsageSourceId | null,
  model: string | null,
): UsageHistoryRow[] {
  return rows.filter(
    (row) => (source === null || row.source === source) && (model === null || row.model === model),
  );
}

/** Detailed rows of one day for the current source/model filter, deterministically sorted. */
export function detailedRowsForDay(
  rows: readonly UsageHistoryRow[],
  day: string,
  source: UsageSourceId | null = null,
  model: string | null = null,
): UsageHistoryRow[] {
  return sortDetailedRows(filterDetailedRows(rows, source, model).filter((row) => row.day === day));
}

function csvField(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

export function toModelCsv(rows: readonly UsageHistoryRow[]): string {
  const lines = ['day,source,model,input,cache_read,cache_write,output,total'];
  for (const row of sortDetailedRows(rows)) {
    lines.push(
      [
        row.day ?? '',
        csvField(row.source ?? ''),
        csvField(row.model ?? ''),
        row.inputTokens,
        row.cachedInputTokens,
        row.cacheWriteTokens,
        row.outputTokens,
        row.totalTokens,
      ].join(','),
    );
  }
  return lines.join('\n');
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

/** One provider/window/model/unit series aggregated across the selected days. */
export interface QuotaSeries {
  provider: UsageProviderId;
  windowId: string;
  label: string;
  model: string | null;
  unit: UsageQuotaUnit;
  spent: number;
  samples: number;
  partial: boolean;
}

function compareQuotaRows(a: UsageQuotaHistoryRow, b: UsageQuotaHistoryRow): number {
  return (
    compareText(a.day, b.day) ||
    compareText(a.provider, b.provider) ||
    compareText(a.windowId, b.windowId) ||
    compareText(a.model ?? '', b.model ?? '') ||
    compareText(a.unit, b.unit)
  );
}

/** Aggregates daily quota rows into one series per provider/window/model/unit. */
export function aggregateQuotaRows(rows: readonly UsageQuotaHistoryRow[]): QuotaSeries[] {
  const byKey = new Map<string, QuotaSeries>();
  for (const row of rows) {
    const key = JSON.stringify([row.provider, row.windowId, row.model, row.unit]);
    const existing = byKey.get(key);
    if (existing) {
      existing.label = row.label;
      existing.spent += row.spent;
      existing.samples += row.samples;
      existing.partial = existing.partial || row.partial;
      continue;
    }
    byKey.set(key, {
      provider: row.provider,
      windowId: row.windowId,
      label: row.label,
      model: row.model,
      unit: row.unit,
      spent: row.spent,
      samples: row.samples,
      partial: row.partial,
    });
  }
  return [...byKey.values()].sort(
    (a, b) =>
      compareText(a.provider, b.provider) ||
      compareText(a.windowId, b.windowId) ||
      compareText(a.model ?? '', b.model ?? '') ||
      compareText(a.unit, b.unit),
  );
}

/** Keeps quota rows of the selected source; quota providers are a subset of sources. */
export function filterQuotaRows(
  rows: readonly UsageQuotaHistoryRow[],
  source: UsageSourceId | null,
): UsageQuotaHistoryRow[] {
  return rows.filter((row) => source === null || row.provider === source);
}

export function sortQuotaRows(rows: readonly UsageQuotaHistoryRow[]): UsageQuotaHistoryRow[] {
  return [...rows].sort(compareQuotaRows);
}

export function quotaUnitLabel(unit: UsageQuotaUnit): string {
  switch (unit) {
    case 'percent':
      return 'pp';
    case 'requests':
      return 'requests';
    case 'credits':
      return 'credits';
    case 'tokens':
      return 'tokens';
    case 'currency':
      return 'currency';
  }
}

function plainQuotaNumber(value: number): string {
  if (!Number.isFinite(value)) return '\u2014';
  return String(Math.round(value * 100) / 100);
}

function compactQuotaCount(value: number): string {
  if (!Number.isFinite(value)) return '\u2014';
  if (Math.abs(value) < 1_000) return plainQuotaNumber(value);
  return formatCompactTokens(value);
}

/**
 * Formats a spent amount for its own unit, never adding a currency symbol:
 * currency keeps a fixed decimal value so the UI can show its unit separately.
 */
export function formatQuotaSpent(spent: number, unit: UsageQuotaUnit): string {
  if (!Number.isFinite(spent)) return '\u2014';
  switch (unit) {
    case 'percent':
      return `${plainQuotaNumber(spent)} pp`;
    case 'requests':
    case 'credits':
      return `${compactQuotaCount(spent)} ${unit}`;
    case 'tokens':
      return formatCompactTokens(spent);
    case 'currency':
      return spent.toFixed(2);
  }
}

export function toQuotaCsv(rows: readonly UsageQuotaHistoryRow[]): string {
  const lines = ['day,provider,window_id,label,model,unit,spent,samples,partial'];
  for (const row of sortQuotaRows(rows)) {
    lines.push(
      [
        row.day,
        csvField(row.provider),
        csvField(row.windowId),
        csvField(row.label),
        csvField(row.model ?? ''),
        csvField(row.unit),
        String(row.spent),
        String(row.samples),
        row.partial ? 'true' : 'false',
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
