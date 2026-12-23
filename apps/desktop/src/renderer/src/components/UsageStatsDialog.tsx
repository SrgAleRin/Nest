import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatCompactTokens,
  USAGE_SOURCE_LABELS,
  type NestClient,
  type UsageSnapshot,
  type UsageSourceId,
  type UsageWindow,
} from '@nest/shared';
import { CloseIcon } from './Icons';
import { formatWindowValue } from './StatusBar';
import { useUsageHistory } from '../hooks/useUsageHistory';
import { useUsageQuotaHistory } from '../hooks/useUsageQuotaHistory';
import {
  aggregateQuotaRows,
  dailySeries,
  detailedRowsForDay,
  filterDetailedRows,
  filterQuotaRows,
  forceUsageRefresh,
  formatDelta,
  formatQuotaSpent,
  previousRange,
  projectLabel,
  quotaUnitLabel,
  rangeFor,
  sortQuotaRows,
  sumRows,
  toCsv,
  toModelCsv,
  toQuotaCsv,
  topRows,
  USAGE_RANGE_LABELS,
  USAGE_RANGE_PRESETS,
  type QuotaSeries,
  type UsageRangePreset,
} from '../usageStats';
import './UsageStatsDialog.css';

export interface UsageStatsDialogProps {
  client: NestClient;
  usage: UsageSnapshot | null;
  onClose: () => void;
}

const SOURCE_ORDER = Object.keys(USAGE_SOURCE_LABELS) as UsageSourceId[];
const PARTIAL_QUOTA_TITLE =
  'Partial coverage: some intervals were not sampled, changed basis or crossed a reset';

function currentQuotaWindow(
  usage: UsageSnapshot | null,
  series: QuotaSeries,
): UsageWindow | null {
  if (!usage) return null;
  const provider = usage.providers.find((entry) => entry.provider === series.provider);
  if (!provider) return null;
  return (
    provider.windows.find(
      (candidate) =>
        candidate.id === series.windowId &&
        candidate.model === series.model &&
        candidate.unit === series.unit,
    ) ?? null
  );
}

function updatedTime(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export function UsageStatsDialog({ client, usage, onClose }: UsageStatsDialogProps) {
  const [preset, setPreset] = useState<UsageRangePreset>('30d');
  const [source, setSource] = useState<UsageSourceId | null>(null);
  const [showAllModels, setShowAllModels] = useState(false);
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [modelFilter, setModelFilter] = useState<string | null>(null);
  const [expandedDays, setExpandedDays] = useState<readonly string[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [copied, setCopied] = useState<'daily' | 'model' | 'quota' | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  const range = useMemo(() => rangeFor(preset, new Date()), [preset]);
  const previous = useMemo(() => previousRange(range), [range]);

  const daily = useUsageHistory(client, {
    from: range.from,
    to: range.to,
    groupBy: ['day', 'source'],
  });
  const models = useUsageHistory(client, {
    from: range.from,
    to: range.to,
    groupBy: ['source', 'model'],
  });
  const details = useUsageHistory(client, {
    from: range.from,
    to: range.to,
    groupBy: ['day', 'source', 'model'],
  });
  const projects = useUsageHistory(
    client,
    {
      from: range.from,
      to: range.to,
      groupBy: ['source', 'project'],
    },
    advancedOpen,
  );
  const previousUsage = useUsageHistory(client, {
    from: previous.from,
    to: previous.to,
    groupBy: ['day', 'source'],
  });
  const quota = useUsageQuotaHistory(client, { from: range.from, to: range.to });

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const dailyRows = daily.data?.rows ?? [];
  const filteredDailyRows =
    source === null ? dailyRows : dailyRows.filter((row) => row.source === source);
  const previousRowsAll = previousUsage.data?.rows ?? [];
  const filteredPreviousRows =
    source === null ? previousRowsAll : previousRowsAll.filter((row) => row.source === source);
  const totals = sumRows(filteredDailyRows);
  const previousTotals = sumRows(filteredPreviousRows);
  const points = dailySeries(dailyRows, range, source);
  const quotaRowsAll = quota.data?.rows ?? [];
  const availableSources = SOURCE_ORDER.filter(
    (id) =>
      dailyRows.some((row) => row.source === id) ||
      quotaRowsAll.some((row) => row.provider === id),
  );
  const filteredQuotaRows = filterQuotaRows(quotaRowsAll, source);
  const quotaSeries = aggregateQuotaRows(filteredQuotaRows);
  const quotaByDay = sortQuotaRows(filteredQuotaRows).reverse();

  const detailedRows = details.data?.rows ?? [];
  const availableModels = [
    ...new Set(
      filterDetailedRows(detailedRows, source, null)
        .map((row) => row.model)
        .filter((model): model is string => model !== null && model.length > 0),
    ),
  ].sort();
  const activeModel =
    modelFilter !== null && availableModels.includes(modelFilter) ? modelFilter : null;

  const modelRows = models.data?.rows ?? [];
  const filteredModelRows = modelRows.filter(
    (row) =>
      (source === null || row.source === source) &&
      (activeModel === null || row.model === activeModel),
  );
  const visibleModels = topRows(filteredModelRows, showAllModels ? filteredModelRows.length : 10);
  const projectRows = projects.data?.rows ?? [];
  const filteredProjectRows =
    source === null ? projectRows : projectRows.filter((row) => row.source === source);
  const visibleProjects = topRows(
    filteredProjectRows,
    showAllProjects ? filteredProjectRows.length : 10,
  );

  const tiles = [
    { label: 'In', value: totals.inputTokens, previousValue: previousTotals.inputTokens },
    { label: 'Out', value: totals.outputTokens, previousValue: previousTotals.outputTokens },
    {
      label: 'Cache',
      value: totals.cachedInputTokens + totals.cacheWriteTokens,
      previousValue: previousTotals.cachedInputTokens + previousTotals.cacheWriteTokens,
    },
    { label: 'Total', value: totals.totalTokens, previousValue: previousTotals.totalTokens },
  ];

  const activeQueries = advancedOpen
    ? [daily, models, details, projects, previousUsage]
    : [daily, models, details, previousUsage];
  const indexing = activeQueries.some((state) => state.data?.indexing === true);
  const scannedAt =
    daily.data?.scannedAt ??
    models.data?.scannedAt ??
    details.data?.scannedAt ??
    (advancedOpen ? (projects.data?.scannedAt ?? null) : null) ??
    previousUsage.data?.scannedAt ??
    null;
  const updated = !indexing && scannedAt ? updatedTime(scannedAt) : null;

  const copyWithFeedback = async (
    text: string,
    target: 'daily' | 'model' | 'quota',
  ): Promise<void> => {
    try {
      await client.invoke('clipboard.write', { text });
      if (!aliveRef.current) return;
      setCopied(target);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (aliveRef.current) setCopied(null);
      }, 1500);
    } catch {
      // Clipboard access is optional; the button stays quiet on failure.
    }
  };

  const copyCsv = (): Promise<void> => copyWithFeedback(toCsv(points), 'daily');
  const copyModelCsv = (): Promise<void> =>
    copyWithFeedback(toModelCsv(filterDetailedRows(detailedRows, source, activeModel)), 'model');
  const copyQuotaCsv = (): Promise<void> => copyWithFeedback(toQuotaCsv(filteredQuotaRows), 'quota');

  const toggleDay = (day: string): void => {
    setExpandedDays((days) =>
      days.includes(day) ? days.filter((item) => item !== day) : [...days, day],
    );
  };

  const refresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    const reloads = [daily.reload, models.reload, details.reload, previousUsage.reload, quota.reload];
    if (advancedOpen) reloads.push(projects.reload);
    const error = await forceUsageRefresh(() => client.invoke('usage.refresh', {}), reloads);
    if (!aliveRef.current) return;
    setRefreshing(false);
    setRefreshError(error);
  };

  const chartWidth = 600;
  const chartHeight = 140;
  const maxTotal = points.reduce((max, point) => Math.max(max, point.totalTokens), 0);
  const slot = points.length > 0 ? chartWidth / points.length : chartWidth;
  const gap = Math.min(4, slot * 0.2);
  const barWidth = Math.max(1, slot - gap);

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div
        className="modal usage-stats-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Usage statistics"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="usage-stats-head">
          <div className="usage-stats-head-row">
            <h2 className="usage-stats-title">Usage statistics</h2>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close usage">
              <CloseIcon />
            </button>
          </div>
          <div className="usage-stats-presets" role="group" aria-label="Date range">
            {USAGE_RANGE_PRESETS.map((item) => (
              <button
                key={item}
                type="button"
                className="usage-stats-preset"
                aria-pressed={preset === item}
                onClick={() => setPreset(item)}
              >
                {USAGE_RANGE_LABELS[item]}
              </button>
            ))}
          </div>
        </header>

        <div className="usage-stats-body">
          <div className="usage-stats-filters" role="group" aria-label="Source filter">
            <button
              type="button"
              className="usage-stats-chip"
              aria-pressed={source === null}
              onClick={() => setSource(null)}
            >
              All
            </button>
            {availableSources.map((id) => (
              <button
                key={id}
                type="button"
                className="usage-stats-chip"
                aria-pressed={source === id}
                onClick={() => setSource(id)}
              >
                {USAGE_SOURCE_LABELS[id]}
              </button>
            ))}
          </div>

          <section className="usage-stats-section usage-stats-quota" aria-label="Quota spent">
            <div className="usage-stats-section-head">
              <h3>Quota spent</h3>
              {quota.data?.recordingStartedAt ? (
                <span className="usage-stats-quota-meta" title={quota.data.recordingStartedAt}>
                  Recording since {quota.data.recordingStartedAt}
                </span>
              ) : null}
            </div>
            {quota.error ? (
              <div className="usage-stats-detail-state usage-stats-error" role="alert">
                {quota.error}
              </div>
            ) : quota.data === null ? (
              <div className="usage-stats-detail-state">Loading quota history…</div>
            ) : filteredQuotaRows.length === 0 ? (
              <div className="usage-stats-detail-state">
                No quota history recorded for this range
              </div>
            ) : (
              <>
                <table className="usage-stats-table">
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Window</th>
                      <th>Model</th>
                      <th className="usage-stats-num">Spent</th>
                      <th className="usage-stats-num">Current</th>
                      <th>Coverage</th>
                    </tr>
                  </thead>
                  <tbody>
                    {quotaSeries.map((series) => {
                      const current = currentQuotaWindow(usage, series);
                      return (
                        <tr
                          key={`${series.provider}|${series.windowId}|${series.model ?? ''}|${
                            series.unit
                          }`}
                        >
                          <td>{USAGE_SOURCE_LABELS[series.provider]}</td>
                          <td title={series.windowId}>{series.label}</td>
                          <td title={series.model ?? undefined}>{series.model ?? '—'}</td>
                          <td
                            className="usage-stats-num"
                            title={series.partial ? PARTIAL_QUOTA_TITLE : undefined}
                          >
                            {series.partial ? '≈ ' : ''}
                            {formatQuotaSpent(series.spent, series.unit)}
                            {series.unit === 'currency' ? (
                              <span className="usage-stats-quota-unit">
                                {' '}
                                {quotaUnitLabel(series.unit)}
                              </span>
                            ) : null}
                          </td>
                          <td className="usage-stats-num">
                            {current ? formatWindowValue(current) : '—'}
                          </td>
                          <td>
                            {series.samples} {series.samples === 1 ? 'sample' : 'samples'}
                            {series.partial ? ' · partial' : ''}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <details className="usage-stats-advanced">
                  <summary className="usage-stats-advanced-summary">Quota by day</summary>
                  <table className="usage-stats-table">
                    <thead>
                      <tr>
                        <th>Day</th>
                        <th>Provider</th>
                        <th>Window</th>
                        <th>Model</th>
                        <th className="usage-stats-num">Spent</th>
                        <th>Coverage</th>
                      </tr>
                    </thead>
                    <tbody>
                      {quotaByDay.map((row, index) => (
                        <tr
                          key={`${row.day}|${row.provider}|${row.windowId}|${
                            row.model ?? ''
                          }|${row.unit}|${index}`}
                        >
                          <td>{row.day}</td>
                          <td>{USAGE_SOURCE_LABELS[row.provider]}</td>
                          <td title={row.windowId}>{row.label}</td>
                          <td title={row.model ?? undefined}>{row.model ?? '—'}</td>
                          <td
                            className="usage-stats-num"
                            title={row.partial ? PARTIAL_QUOTA_TITLE : undefined}
                          >
                            {row.partial ? '≈ ' : ''}
                            {formatQuotaSpent(row.spent, row.unit)}
                            {row.unit === 'currency' ? (
                              <span className="usage-stats-quota-unit">
                                {' '}
                                {quotaUnitLabel(row.unit)}
                              </span>
                            ) : null}
                          </td>
                          <td>
                            {row.samples} {row.samples === 1 ? 'sample' : 'samples'}
                            {row.partial ? ' · partial' : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              </>
            )}
            <p className="usage-stats-quota-note">
              Quota history starts with this feature, is recorded only while Nest runs, and rolling or
              partial windows may undercount.
            </p>
          </section>

          {daily.error ? (
            <div className="usage-stats-state usage-stats-error" role="alert">
              {daily.error}
            </div>
          ) : daily.data === null ? (
            <div className="usage-stats-state">Loading…</div>
          ) : dailyRows.length === 0 ? (
            <div className="usage-stats-state">No local usage recorded for this range</div>
          ) : (
            <>
              <div className="usage-stats-tiles">
                {tiles.map((tile) => (
                  <div
                    key={tile.label}
                    className="usage-stats-tile"
                    title={tile.value.toLocaleString('en-US')}
                  >
                    <span className="usage-stats-tile-label">{tile.label}</span>
                    <span className="usage-stats-tile-value">
                      {formatCompactTokens(tile.value)}
                    </span>
                    <span className="usage-stats-tile-delta">
                      {formatDelta(tile.value, tile.previousValue)}
                    </span>
                  </div>
                ))}
              </div>

              <svg
                className="usage-stats-chart"
                viewBox={`0 0 ${chartWidth} ${chartHeight}`}
                preserveAspectRatio="none"
                role="img"
                aria-label="Daily token usage"
              >
                {points.map((point, index) => {
                  const cache = point.cachedInputTokens + point.cacheWriteTokens;
                  const inHeight = maxTotal > 0 ? (point.inputTokens / maxTotal) * chartHeight : 0;
                  const outHeight =
                    maxTotal > 0 ? (point.outputTokens / maxTotal) * chartHeight : 0;
                  const cacheHeight = maxTotal > 0 ? (cache / maxTotal) * chartHeight : 0;
                  const x = index * slot + gap / 2;
                  const inY = chartHeight - inHeight;
                  const outY = inY - outHeight;
                  const cacheY = outY - cacheHeight;
                  return (
                    <g key={point.day} className="usage-stats-bar">
                      <title>
                        {`${point.day}: in ${formatCompactTokens(
                          point.inputTokens,
                        )} out ${formatCompactTokens(
                          point.outputTokens,
                        )} cache ${formatCompactTokens(
                          cache,
                        )} total ${formatCompactTokens(point.totalTokens)}`}
                      </title>
                      {inHeight > 0 ? (
                        <rect x={x} y={inY} width={barWidth} height={inHeight} fill="var(--blue)" />
                      ) : null}
                      {outHeight > 0 ? (
                        <rect
                          x={x}
                          y={outY}
                          width={barWidth}
                          height={outHeight}
                          fill="var(--green)"
                        />
                      ) : null}
                      {cacheHeight > 0 ? (
                        <rect
                          x={x}
                          y={cacheY}
                          width={barWidth}
                          height={cacheHeight}
                          fill="var(--purple)"
                        />
                      ) : null}
                    </g>
                  );
                })}
              </svg>

              <section className="usage-stats-section">
                <div className="usage-stats-section-head">
                  <h3>By day</h3>
                  <label className="usage-stats-model-filter" htmlFor="usage-stats-model-filter">
                    <span>Model</span>
                    <select
                      id="usage-stats-model-filter"
                      className="usage-stats-select"
                      value={activeModel ?? ''}
                      onChange={(event) =>
                        setModelFilter(event.target.value === '' ? null : event.target.value)
                      }
                    >
                      <option value="">All models</option>
                      {availableModels.map((model) => (
                        <option key={model} value={model}>
                          {model}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <table className="usage-stats-table">
                  <thead>
                    <tr>
                      <th>Day</th>
                      <th className="usage-stats-num">In</th>
                      <th className="usage-stats-num">Out</th>
                      <th className="usage-stats-num">Cache</th>
                      <th className="usage-stats-num">Total</th>
                      <th className="usage-stats-num">Sessions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...points].reverse().map((point) => {
                      const open = expandedDays.includes(point.day);
                      const dayModels = open
                        ? detailedRowsForDay(detailedRows, point.day, source, activeModel)
                        : [];
                      return (
                        <Fragment key={point.day}>
                          <tr className="usage-stats-day-row">
                            <td>
                              <div className="usage-stats-day-cell">
                                <button
                                  type="button"
                                  className="usage-stats-expand"
                                  aria-expanded={open}
                                  aria-label={
                                    open
                                      ? `Hide models for ${point.day}`
                                      : `Show models for ${point.day}`
                                  }
                                  onClick={() => toggleDay(point.day)}
                                >
                                  <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                                </button>
                                <span>{point.day}</span>
                              </div>
                            </td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(point.inputTokens)}
                            </td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(point.outputTokens)}
                            </td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(
                                point.cachedInputTokens + point.cacheWriteTokens,
                              )}
                            </td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(point.totalTokens)}
                            </td>
                            <td className="usage-stats-num">
                              {point.sessions.toLocaleString('en-US')}
                            </td>
                          </tr>
                          {open ? (
                            <tr className="usage-stats-detail-row">
                              <td colSpan={6}>
                                {details.error ? (
                                  <div
                                    className="usage-stats-detail-state usage-stats-error"
                                    role="alert"
                                  >
                                    {details.error}
                                  </div>
                                ) : details.data === null ? (
                                  <div className="usage-stats-detail-state">Loading…</div>
                                ) : dayModels.length === 0 ? (
                                  <div className="usage-stats-detail-state">
                                    No model usage for this day
                                  </div>
                                ) : (
                                  <table className="usage-stats-table usage-stats-detail-table">
                                    <thead>
                                      <tr>
                                        <th>Model</th>
                                        <th className="usage-stats-num">In</th>
                                        <th className="usage-stats-num">Out</th>
                                        <th className="usage-stats-num">Cache</th>
                                        <th className="usage-stats-num">Total</th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {dayModels.map((item, index) => (
                                        <tr
                                          key={`${item.source ?? ''}|${item.model ?? ''}|${index}`}
                                        >
                                          <td>{item.model ?? 'Unknown'}</td>
                                          <td className="usage-stats-num">
                                            {formatCompactTokens(item.inputTokens)}
                                          </td>
                                          <td className="usage-stats-num">
                                            {formatCompactTokens(item.outputTokens)}
                                          </td>
                                          <td className="usage-stats-num">
                                            {formatCompactTokens(
                                              item.cachedInputTokens + item.cacheWriteTokens,
                                            )}
                                          </td>
                                          <td className="usage-stats-num">
                                            {formatCompactTokens(item.totalTokens)}
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                )}
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </section>

              <section className="usage-stats-section">
                <div className="usage-stats-section-head">
                  <h3>By model</h3>
                  {filteredModelRows.length > 10 ? (
                    <button
                      type="button"
                      className="usage-stats-toggle"
                      onClick={() => setShowAllModels((value) => !value)}
                    >
                      {showAllModels ? 'Show top 10' : 'Show all'}
                    </button>
                  ) : null}
                </div>
                <table className="usage-stats-table">
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th>Source</th>
                      <th className="usage-stats-num">In</th>
                      <th className="usage-stats-num">Out</th>
                      <th className="usage-stats-num">Cache</th>
                      <th className="usage-stats-num">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleModels.map((item, index) => (
                      <tr key={`${item.source ?? ''}|${item.model ?? ''}|${index}`}>
                        <td>{item.model ?? 'Unknown'}</td>
                        <td>{item.source ? USAGE_SOURCE_LABELS[item.source] : 'Unknown'}</td>
                        <td className="usage-stats-num">{formatCompactTokens(item.inputTokens)}</td>
                        <td className="usage-stats-num">
                          {formatCompactTokens(item.outputTokens)}
                        </td>
                        <td className="usage-stats-num">
                          {formatCompactTokens(item.cachedInputTokens + item.cacheWriteTokens)}
                        </td>
                        <td className="usage-stats-num">{formatCompactTokens(item.totalTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              <details
                className="usage-stats-advanced"
                open={advancedOpen}
                onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
              >
                <summary className="usage-stats-advanced-summary">Advanced</summary>
                <section className="usage-stats-section">
                  <div className="usage-stats-section-head">
                    <h3>By project</h3>
                    {filteredProjectRows.length > 10 ? (
                      <button
                        type="button"
                        className="usage-stats-toggle"
                        onClick={() => setShowAllProjects((value) => !value)}
                      >
                        {showAllProjects ? 'Show top 10' : 'Show all'}
                      </button>
                    ) : null}
                  </div>
                  {projects.error ? (
                    <div className="usage-stats-state usage-stats-error" role="alert">
                      {projects.error}
                    </div>
                  ) : projects.data === null ? (
                    <div className="usage-stats-state">Loading…</div>
                  ) : filteredProjectRows.length === 0 ? (
                    <div className="usage-stats-state">No project usage for this range</div>
                  ) : (
                    <table className="usage-stats-table">
                      <thead>
                        <tr>
                          <th>Project</th>
                          <th>Source</th>
                          <th className="usage-stats-num">In</th>
                          <th className="usage-stats-num">Out</th>
                          <th className="usage-stats-num">Cache</th>
                          <th className="usage-stats-num">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleProjects.map((item, index) => (
                          <tr key={`${item.source ?? ''}|${item.project ?? ''}|${index}`}>
                            <td title={item.project ?? undefined}>{projectLabel(item.project)}</td>
                            <td>{item.source ? USAGE_SOURCE_LABELS[item.source] : 'Unknown'}</td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(item.inputTokens)}
                            </td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(item.outputTokens)}
                            </td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(item.cachedInputTokens + item.cacheWriteTokens)}
                            </td>
                            <td className="usage-stats-num">
                              {formatCompactTokens(item.totalTokens)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </section>
              </details>
            </>
          )}
        </div>

        <footer className="usage-stats-foot">
          {refreshError ? (
            <span className="usage-stats-foot-status usage-stats-error" role="alert">
              {refreshError}
            </span>
          ) : null}
          <span className="usage-stats-foot-status" role="status">
            {refreshing
              ? 'Refreshing…'
              : indexing
                ? 'Indexing local sessions… Refresh to update'
                : updated
                  ? `Updated ${updated}`
                  : ''}
          </span>
          <div className="usage-stats-foot-actions">
            <button
              type="button"
              className="usage-stats-refresh"
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            <button
              type="button"
              className="usage-stats-copy"
              disabled={daily.data === null}
              onClick={() => void copyCsv()}
            >
              {copied === 'daily' ? 'Copied' : 'Copy CSV'}
            </button>
            <button
              type="button"
              className="usage-stats-copy usage-stats-copy-secondary"
              disabled={details.data === null}
              onClick={() => void copyModelCsv()}
            >
              {copied === 'model' ? 'Copied' : 'Copy model CSV'}
            </button>
            <button
              type="button"
              className="usage-stats-copy usage-stats-copy-secondary"
              disabled={quota.data === null}
              onClick={() => void copyQuotaCsv()}
            >
              {copied === 'quota' ? 'Copied' : 'Copy quota CSV'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
