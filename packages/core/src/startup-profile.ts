import { performance } from 'node:perf_hooks';

/**
 * Lightweight opt-in profiler for startup work. Everything here is a no-op
 * unless `NEST_PROFILE_STARTUP=1` is set, so the hot paths pay one env check.
 */
export type StartupSpawnKind = 'git' | 'pty' | 'watcher' | 'plugin' | 'cli';

export interface StartupSpawnStats {
  total: number;
  inFlight: number;
  peakConcurrent: number;
  totalDurationMs: number;
}

export interface StartupPhaseMark {
  name: string;
  atMs: number;
}

export interface StartupProfileSummary {
  enabled: boolean;
  uptimeMs: number;
  phases: StartupPhaseMark[];
  spawns: Record<StartupSpawnKind, StartupSpawnStats>;
}

const SPAWN_KINDS: readonly StartupSpawnKind[] = ['git', 'pty', 'watcher', 'plugin', 'cli'];
const SUMMARY_DELAY_MS = 15_000;

/** Receives the profile lines in addition to the console; null writes nothing. */
export type StartupProfileSink = (line: string) => void;

let sink: StartupProfileSink | null = null;
let spawnCounting = false;
/** Phases marked before anything was listening; replayed when a sink is attached. */
const MAX_PENDING_PHASES = 200;
let pendingPhases: { name: string; atMs: number }[] = [];

/** Where the startup profile lines go besides the console; null turns the sink off. */
export function setStartupProfileSink(next: StartupProfileSink | null): void {
  sink = next;
  if (next === null) return;
  // Phases marked before this moment were dropped by the early return below;
  // a log that is switched on at runtime still wants them.
  for (const phase of pendingPhases) next(`+${phase.atMs}ms phase=${phase.name}`);
  pendingPhases = [];
}

/** Collects spawn counters without an environment variable; used when file logging is on. */
export function setSpawnCounting(enabled: boolean): void {
  spawnCounting = enabled;
}

/** Shared no-op returned while profiling is off: no allocation per spawn. */
const noop = (): void => {};

function emptyKindStats(): StartupSpawnStats {
  return { total: 0, inFlight: 0, peakConcurrent: 0, totalDurationMs: 0 };
}

function emptySpawnStats(): Record<StartupSpawnKind, StartupSpawnStats> {
  return {
    git: emptyKindStats(),
    pty: emptyKindStats(),
    watcher: emptyKindStats(),
    plugin: emptyKindStats(),
    cli: emptyKindStats(),
  };
}

let originMs = performance.now();
let phases: StartupPhaseMark[] = [];
let spawns = emptySpawnStats();
let lastDetail = new Map<StartupSpawnKind, string>();
let summaryTimer: NodeJS.Timeout | undefined;

function elapsedMs(): number {
  return Math.round(performance.now() - originMs);
}

function logSummary(): void {
  summaryTimer = undefined;
  const summary = getStartupProfileSummary();
  const parts = SPAWN_KINDS.map((kind) => {
    const stats = summary.spawns[kind];
    const detail = lastDetail.get(kind);
    const suffix = detail === undefined ? '' : `(${detail})`;
    return `${kind}${suffix}: total=${stats.total} peak=${stats.peakConcurrent} ms=${Math.round(
      stats.totalDurationMs,
    )}`;
  });
  const text = `+${summary.uptimeMs}ms summary phases=${summary.phases.length} ${parts.join(' ')}`;
  if (isStartupProfileEnabled()) console.info(`[nest:startup] ${text}`);
  sink?.(text);
}

/** Schedules the one-shot summary log unless it is already pending. */
function ensureSummaryTimer(): void {
  if (summaryTimer !== undefined) return;
  summaryTimer = setTimeout(logSummary, SUMMARY_DELAY_MS);
  summaryTimer.unref?.();
}

export function isStartupProfileEnabled(): boolean {
  return process.env.NEST_PROFILE_STARTUP === '1';
}

/** The spawn counters feed both profiles: a runtime profile without them cannot say what spawned. */
export function isSpawnCountingEnabled(): boolean {
  return (
    process.env.NEST_PROFILE_STARTUP === '1' ||
    process.env.NEST_PROFILE_RUNTIME === '1' ||
    spawnCounting
  );
}

/** Records a named point in time and logs it. No-op when profiling is off. */
export function markStartupPhase(name: string): void {
  if (!isStartupProfileEnabled() && sink === null) {
    if (pendingPhases.length < MAX_PENDING_PHASES) pendingPhases.push({ name, atMs: elapsedMs() });
    return;
  }
  const atMs = elapsedMs();
  phases.push({ name, atMs });
  const line = `+${atMs}ms phase=${name}`;
  if (isStartupProfileEnabled()) console.info(`[nest:startup] ${line}`);
  sink?.(line);
  ensureSummaryTimer();
}

/**
 * Tracks one spawned process. The returned callback reports its end and is
 * idempotent. While profiling is off it returns a shared no-op without
 * allocating anything.
 */
export function recordStartupSpawn(kind: StartupSpawnKind, detail?: string): () => void {
  if (!isSpawnCountingEnabled()) return noop;
  const stats = spawns[kind];
  stats.total += 1;
  stats.inFlight += 1;
  if (stats.inFlight > stats.peakConcurrent) stats.peakConcurrent = stats.inFlight;
  if (detail !== undefined) lastDetail.set(kind, detail);
  // A runtime-only run must not print a startup summary 15 seconds after boot.
  if (isStartupProfileEnabled()) ensureSummaryTimer();
  const startedAt = performance.now();
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    stats.inFlight -= 1;
    stats.totalDurationMs += performance.now() - startedAt;
  };
}

export function getStartupProfileSummary(): StartupProfileSummary {
  return {
    enabled: isStartupProfileEnabled(),
    uptimeMs: elapsedMs(),
    phases: phases.map((mark) => ({ ...mark })),
    spawns: {
      git: { ...spawns.git },
      pty: { ...spawns.pty },
      watcher: { ...spawns.watcher },
      plugin: { ...spawns.plugin },
      cli: { ...spawns.cli },
    },
  };
}

/** Clears all collected state and timers. Intended for tests. */
export function resetStartupProfile(): void {
  if (summaryTimer !== undefined) {
    clearTimeout(summaryTimer);
    summaryTimer = undefined;
  }
  phases = [];
  pendingPhases = [];
  spawns = emptySpawnStats();
  lastDetail = new Map<StartupSpawnKind, string>();
  originMs = performance.now();
}
