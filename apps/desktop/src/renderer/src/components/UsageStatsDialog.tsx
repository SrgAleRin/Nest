import { useEffect, useMemo, useRef, useState } from 'react';
import {
  formatCompactTokens,
  USAGE_SOURCE_LABELS,
  type NestClient,
  type UsageSourceId,
} from '@nest/shared';
import { CloseIcon } from './Icons';
import { useUsageHistory } from '../hooks/useUsageHistory';
import {
  dailySeries,
  forceUsageRefresh,
  formatDelta,
  previousRange,
  projectLabel,
  rangeFor,
  sumRows,
  toCsv,
  topRows,
  USAGE_RANGE_LABELS,
  USAGE_RANGE_PRESETS,
  type UsageRangePreset,
} from '../usageStats';
import './UsageStatsDialog.css';

export interface UsageStatsDialogProps {
  client: NestClient;
  onClose: () => void;
}

const SOURCE_ORDER = Object.keys(USAGE_SOURCE_LABELS) as UsageSourceId[];

function updatedTime(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export function UsageStatsDialog({ client, onClose }: UsageStatsDialogProps) {
  const [preset, setPreset] = useState<UsageRangePreset>('30d');
  const [source, setSource] = useState<UsageSourceId | null>(null);
  const [showAllModels, setShowAllModels] = useState(false);
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [copied, setCopied] = useState(false);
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
  const projects = useUsageHistory(client, {
    from: range.from,
    to: range.to,
    groupBy: ['source', 'project'],
  });
  const previousUsage = useUsageHistory(client, {
    from: previous.from,
    to: previous.to,
    groupBy: ['day', 'source'],
  });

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
  const availableSources = SOURCE_ORDER.filter((id) => dailyRows.some((row) => row.source === id));

  const modelRows = models.data?.rows ?? [];
  const filteredModelRows =
    source === null ? modelRows : modelRows.filter((row) => row.source === source);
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

  const indexing = [daily, models, projects, previousUsage].some(
    (state) => state.data?.indexing === true,
  );
  const scannedAt =
    daily.data?.scannedAt ??
    models.data?.scannedAt ??
    projects.data?.scannedAt ??
    previousUsage.data?.scannedAt ??
    null;
  const updated = !indexing && scannedAt ? updatedTime(scannedAt) : null;

  const copyCsv = async (): Promise<void> => {
    try {
      await client.invoke('clipboard.write', { text: toCsv(points) });
      if (!aliveRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (aliveRef.current) setCopied(false);
      }, 1500);
    } catch {
      // Clipboard access is optional; the button stays quiet on failure.
    }
  };

  const refresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    const error = await forceUsageRefresh(
      () => client.invoke('usage.refresh', {}),
      [daily.reload, models.reload, projects.reload, previousUsage.reload],
    );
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
                    {[...points].reverse().map((point) => (
                      <tr key={point.day}>
                        <td>{point.day}</td>
                        <td className="usage-stats-num">
                          {formatCompactTokens(point.inputTokens)}
                        </td>
                        <td className="usage-stats-num">
                          {formatCompactTokens(point.outputTokens)}
                        </td>
                        <td className="usage-stats-num">
                          {formatCompactTokens(point.cachedInputTokens + point.cacheWriteTokens)}
                        </td>
                        <td className="usage-stats-num">
                          {formatCompactTokens(point.totalTokens)}
                        </td>
                        <td className="usage-stats-num">
                          {point.sessions.toLocaleString('en-US')}
                        </td>
                      </tr>
                    ))}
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
            {copied ? 'Copied' : 'Copy CSV'}
          </button>
        </footer>
      </div>
    </div>
  );
}
