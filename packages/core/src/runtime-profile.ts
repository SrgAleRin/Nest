import { performance } from 'node:perf_hooks';
import {
  getStartupProfileSummary,
  type StartupSpawnKind,
  type StartupSpawnStats,
} from './startup-profile.js';

/**
 * Opt-in long-running profiler: per-RPC timings and spawn counters while the
 * app is in use. Everything here is a no-op unless `NEST_PROFILE_RUNTIME=1`
 * is set, so the hot path pays one env check.
 */
export const RUNTIME_SUMMARY_INTERVAL_MS = 60_000;
/** An RPC slower than this is logged as soon as it answers. */
export const RUNTIME_SLOW_RPC_MS = 500;

export interface RpcStat {
  calls: number;
  totalMs: number;
  maxMs: number;
  slow: number;
}

export interface RuntimeProfileSummary {
  enabled: boolean;
  uptimeMs: number;
  rpcs: Record<string, RpcStat>;
  spawns: Record<StartupSpawnKind, StartupSpawnStats>;
}

const MAX_SUMMARY_METHODS = 8;

let originMs = performance.now();
const rpcStats = new Map<string, RpcStat>();
let summaryTimer: NodeJS.Timeout | undefined;

export function isRuntimeProfileEnabled(): boolean {
  return process.env.NEST_PROFILE_RUNTIME === '1';
}

function formatStat(method: string, stat: RpcStat): string {
  const avg = stat.calls === 0 ? 0 : stat.totalMs / stat.calls;
  return `${method}:calls=${stat.calls} avg=${Math.round(avg)} max=${Math.round(
    stat.maxMs,
  )} slow=${stat.slow}`;
}

function logSummary(): void {
  const summary = getRuntimeProfileSummary();
  const methods = Object.entries(summary.rpcs)
    .sort((a, b) => b[1].totalMs - a[1].totalMs)
    .slice(0, MAX_SUMMARY_METHODS)
    .map(([method, stat]) => formatStat(method, stat));
  const spawns = Object.entries(summary.spawns)
    .map(([kind, stats]) => `${kind}:${stats.total}`)
    .join('/');
  const uptime = Math.round(summary.uptimeMs / 1000);
  console.info(
    `[nest:runtime] summary uptime=${uptime}s${methods.length > 0 ? ` ${methods.join(' ')}` : ''} spawns=${spawns}`,
  );
}

function ensureSummaryTimer(): void {
  if (summaryTimer !== undefined) return;
  summaryTimer = setInterval(logSummary, RUNTIME_SUMMARY_INTERVAL_MS);
  summaryTimer.unref?.();
}

/** Records one answered RPC call. A no-op while profiling is off. */
export function recordRpcCall(method: string, durationMs: number): void {
  if (!isRuntimeProfileEnabled()) return;
  const stat = rpcStats.get(method);
  if (stat === undefined) {
    rpcStats.set(method, {
      calls: 1,
      totalMs: durationMs,
      maxMs: durationMs,
      slow: durationMs >= RUNTIME_SLOW_RPC_MS ? 1 : 0,
    });
  } else {
    stat.calls += 1;
    stat.totalMs += durationMs;
    if (durationMs > stat.maxMs) stat.maxMs = durationMs;
    if (durationMs >= RUNTIME_SLOW_RPC_MS) stat.slow += 1;
  }
  if (durationMs >= RUNTIME_SLOW_RPC_MS) {
    console.warn(`[nest:runtime] slow rpc method=${method} ms=${Math.round(durationMs)}`);
  }
  ensureSummaryTimer();
}

export function getRuntimeProfileSummary(): RuntimeProfileSummary {
  const rpcs: Record<string, RpcStat> = {};
  for (const [method, stat] of rpcStats) rpcs[method] = { ...stat };
  return {
    enabled: isRuntimeProfileEnabled(),
    uptimeMs: Math.round(performance.now() - originMs),
    rpcs,
    // `getStartupProfileSummary()` already hands out fresh copies of every spawn record.
    spawns: getStartupProfileSummary().spawns,
  };
}

/** Clears the collected state and timers. Intended for tests. */
export function resetRuntimeProfile(): void {
  if (summaryTimer !== undefined) {
    clearInterval(summaryTimer);
    summaryTimer = undefined;
  }
  rpcStats.clear();
  originMs = performance.now();
}
