import { performance } from 'node:perf_hooks';
import {
  getStartupProfileSummary,
  setSpawnCounting,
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

export interface GitQueueStat {
  calls: number;
  totalMs: number;
  maxMs: number;
}

/** Receives the runtime profile lines besides the console; null writes nothing. */
export type RuntimeProfileSink = (level: 'info' | 'warn', line: string) => void;

let sink: RuntimeProfileSink | null = null;
let enabledByHost = false;

/** Turns the profile on or off without an environment variable (file logging). */
export function setRuntimeProfileEnabled(enabled: boolean): void {
  enabledByHost = enabled;
  setSpawnCounting(enabled);
  if (enabled) ensureSummaryTimer();
}

/** Where the runtime profile lines go besides the console; null turns the sink off. */
export function setRuntimeProfileSink(next: RuntimeProfileSink | null): void {
  sink = next;
}

export interface RuntimeProfileSummary {
  enabled: boolean;
  uptimeMs: number;
  rpcs: Record<string, RpcStat>;
  spawns: Record<StartupSpawnKind, StartupSpawnStats>;
  gitQueue: GitQueueStat;
}

const MAX_SUMMARY_METHODS = 8;

let originMs = performance.now();
const rpcStats = new Map<string, RpcStat>();
const gitQueue: GitQueueStat = { calls: 0, totalMs: 0, maxMs: 0 };
let summaryTimer: NodeJS.Timeout | undefined;

export function isRuntimeProfileEnabled(): boolean {
  return process.env.NEST_PROFILE_RUNTIME === '1' || enabledByHost;
}

function emit(level: 'info' | 'warn', line: string): void {
  if (process.env.NEST_PROFILE_RUNTIME === '1') {
    if (level === 'warn') console.warn(`[nest:runtime] ${line}`);
    else console.info(`[nest:runtime] ${line}`);
  }
  sink?.(level, line);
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
  const queueAvg =
    summary.gitQueue.calls === 0
      ? 0
      : Math.round(summary.gitQueue.totalMs / summary.gitQueue.calls);
  const gitQueue = ` gitQueue:calls=${summary.gitQueue.calls} avg=${queueAvg} max=${Math.round(
    summary.gitQueue.maxMs,
  )}`;
  const text = `summary uptime=${uptime}s${methods.length > 0 ? ` ${methods.join(' ')}` : ''} spawns=${spawns}${gitQueue}`;
  emit('info', text);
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
    emit('warn', `slow rpc method=${method} ms=${Math.round(durationMs)}`);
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
    gitQueue: { ...gitQueue },
  };
}

/** How long one git command waited for a slot of the shared limiter. */
export function recordGitQueueWait(durationMs: number): void {
  if (!isRuntimeProfileEnabled()) return;
  gitQueue.calls += 1;
  gitQueue.totalMs += durationMs;
  if (durationMs > gitQueue.maxMs) gitQueue.maxMs = durationMs;
  ensureSummaryTimer();
}

/** Clears the collected state and timers. Intended for tests. */
export function resetRuntimeProfile(): void {
  if (summaryTimer !== undefined) {
    clearInterval(summaryTimer);
    summaryTimer = undefined;
  }
  rpcStats.clear();
  gitQueue.calls = 0;
  gitQueue.totalMs = 0;
  gitQueue.maxMs = 0;
  originMs = performance.now();
}
