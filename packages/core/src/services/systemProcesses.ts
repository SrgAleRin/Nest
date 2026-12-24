/**
 * Pure Node sampler for system-wide process usage and disk throughput.
 *
 * `SystemMetricsSampler` answers "how loaded is the machine"; this one answers
 * "who is loading it". It lists every process with its working set, its CPU
 * time and its disk transfer counters, and turns two readings into per-second
 * rates, exactly as Task Manager does. The machine-wide disk throughput comes
 * from the physical disk performance counters, which exclude cache-served reads;
 * the per-process disk rates stay process I/O counters and include cache hits.
 *
 * Windows is the only supported platform: the readings come from
 * `Get-CimInstance Win32_Process`, whose class and property names are locale
 * independent (performance counters are not, which is why they are not used).
 * Everywhere else `sample()` resolves to `null` and callers show the feature as
 * unavailable. The command line of a process is never read, so no user paths
 * or arguments leave the machine; the parent pid is read, which is how callers
 * attribute processes to the app that launched them.
 *
 * Starting PowerShell costs about 300 ms, so the query runs inside one
 * long-lived helper instead of one process per reading: a warm query answers in
 * roughly 30 ms. The helper is started on the first reading and stopped after
 * `idleTimeoutMs` without one, so a plugin that stops asking (a hidden panel)
 * leaves no PowerShell behind. */

import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';

/** One process, with rates per second as of the sample. */
export interface SystemProcessSample {
  pid: number;
  /** Pid of the parent process, or `0` when the row did not report one. */
  parentPid: number;
  name: string;
  /** Share of the whole machine's CPU, `0..100`, as Task Manager reports it. */
  cpuPercent: number;
  workingSetBytes: number;
  /** Process I/O counter, in bytes per second; includes reads served from the file cache. */
  diskReadBytesPerSec: number;
  /** Process I/O counter, in bytes per second; includes writes served from the file cache. */
  diskWriteBytesPerSec: number;
}

export interface SystemProcessesSample {
  sampledAt: string;
  /** Physical disk read throughput, in bytes per second, summed over physical disks. */
  diskReadBytesPerSec: number;
  /** Physical disk write throughput, in bytes per second, summed over physical disks. */
  diskWriteBytesPerSec: number;
  /** Per-process rows; their disk counters are process I/O counters and include cache hits. */
  processes: SystemProcessSample[];
}

/** One row of the CIM query; every field is untrusted, hence `unknown`. */
export interface SystemProcessRawRow {
  ProcessId?: unknown;
  ParentProcessId?: unknown;
  Name?: unknown;
  WorkingSetSize?: unknown;
  ReadTransferCount?: unknown;
  WriteTransferCount?: unknown;
  KernelModeTime?: unknown;
  UserModeTime?: unknown;
}

/** One row of the `Win32_PerfRawData_PerfDisk_PhysicalDisk` query. */
export interface SystemPhysicalDiskRawRow {
  Name?: unknown;
  DiskReadBytesPersec?: unknown;
  DiskWriteBytesPersec?: unknown;
}

/** A reading with the moment its counters were taken, or the bare rows of a query that reports none. */
export type SystemProcessQueryResult =
  | readonly SystemProcessRawRow[]
  | {
      at: number;
      rows: readonly SystemProcessRawRow[];
      disks?: readonly SystemPhysicalDiskRawRow[];
    };

export type SystemProcessQuery = () => Promise<SystemProcessQueryResult>;

export interface SystemProcessSamplerOptions {
  /** Clock in milliseconds since the epoch; defaults to `Date.now`. */
  now?: () => number;
  /** Platform id; defaults to `os.platform()`. Only `win32` is sampled. */
  platform?: () => string;
  /** Logical core count used to normalise CPU; defaults to `os.cpus().length`. */
  logicalCores?: () => number;
  /** Row reader; defaults to the shared PowerShell helper. */
  query?: SystemProcessQuery;
  /** Milliseconds before one reading is abandoned; defaults to 10 000. */
  requestTimeoutMs?: number;
  /** Milliseconds an idle helper is kept alive; defaults to 60 000. */
  idleTimeoutMs?: number;
}

/** Most rows one sample keeps; a machine with more processes is truncated. */
export const SYSTEM_PROCESS_MAX_ROWS = 1000;
/**
 * Shortest interval two readings may be divided by. Closer readings report no
 * rate and keep the previous baseline, so the next reading spans both.
 */
export const SYSTEM_PROCESS_MIN_INTERVAL_MS = 250;
/** Longest process name kept; longer ones are cut. */
const NAME_MAX = 120;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
/** `Win32_Process` counts CPU time in 100 ns units. */
const UNITS_PER_MS = 10_000;

/**
 * The helper's body: read a command from stdin, answer one JSON line, repeat.
 * `-Property` keeps the query to the seven counters it needs, which is what
 * makes a warm reading cheap.
 */
const WORKER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'while ($true) {',
  '  $line = [Console]::In.ReadLine()',
  '  if ($null -eq $line -or $line -eq "exit") { break }',
  '  if ($line -ne "sample") { continue }',
  '  $properties = @("ProcessId","ParentProcessId","Name","WorkingSetSize","ReadTransferCount",' +
    '"WriteTransferCount","KernelModeTime","UserModeTime")',
  // `-Property` keeps the query to the counters it needs, and the projection
  // keeps `ConvertTo-Json` from serialising the whole CIM instance.
  '  $rows = Get-CimInstance Win32_Process -Property $properties | Select-Object $properties',
  '  $disks = Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -Property Name,DiskReadBytesPersec,DiskWriteBytesPersec | Select-Object Name,DiskReadBytesPersec,DiskWriteBytesPersec',
  '  $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()',
  '  [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ at = $at; rows = @($rows); disks = @($disks) } -Compress -Depth 4))',
  '  [Console]::Out.Flush()',
  '}',
].join('\n');

interface PendingRequest {
  resolve: (result: SystemProcessQueryResult) => void;
  reject: (error: Error) => void;
}

/**
 * One long-lived PowerShell helper answering `sample` requests over stdin.
 *
 * Arguments travel as an array, never as one string, so a path or a locale can
 * never change what PowerShell executes. A helper that dies, hangs or answers
 * garbage is killed and replaced by the next request.
 */
class ProcessQueryWorker {
  private readonly requestTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private child: ChildProcess | null = null;
  private pending: PendingRequest | null = null;
  private buffer = '';
  private idleTimer: NodeJS.Timeout | null = null;
  /** Requests queue behind each other, so one line is read by one reader. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(requestTimeoutMs: number, idleTimeoutMs: number) {
    this.requestTimeoutMs = requestTimeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;
  }

  request(): Promise<SystemProcessQueryResult> {
    const next = this.queue.then(
      () => this.ask(),
      () => this.ask(),
    );
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Stops the helper; a pending request fails with it. */
  stop(): void {
    this.clearIdleTimer();
    this.fail(new Error('The process query helper stopped'));
    const child = this.child;
    this.child = null;
    child?.kill();
  }

  private ask(): Promise<SystemProcessQueryResult> {
    this.clearIdleTimer();
    return new Promise<SystemProcessQueryResult>((resolve, reject) => {
      const child = this.ensureChild();
      if (!child) {
        reject(new Error('The process query helper did not start'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending = null;
        // A helper that stops answering is restarted by the next request.
        this.stop();
        reject(new Error('The process query helper timed out'));
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending = {
        resolve: (result) => {
          clearTimeout(timer);
          this.scheduleIdleStop();
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      child.stdin?.write('sample\n');
    });
  }

  private ensureChild(): ChildProcess | null {
    if (this.child) return this.child;
    let child: ChildProcess;
    try {
      child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', WORKER_SCRIPT], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      return null;
    }
    this.buffer = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onOutput(chunk));
    child.stdin?.on('error', () => undefined);
    child.on('error', () => {
      if (this.child === child) this.child = null;
      this.fail(new Error('The process query helper failed'));
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      this.fail(new Error('The process query helper exited'));
    });
    this.child = child;
    return child;
  }

  private onOutput(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      this.answer(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private answer(line: string): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    try {
      pending.resolve(parseRows(line));
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private fail(error: Error): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    pending.reject(error);
  }

  private scheduleIdleStop(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const child = this.child;
      this.child = null;
      child?.kill();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

/** A finite non-negative number, or 0 for anything else. */
function counter(value: unknown): number {
  const raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return raw;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function perSecond(delta: number, elapsedMs: number): number {
  if (!Number.isFinite(delta) || delta <= 0 || elapsedMs <= 0) return 0;
  return Math.round(delta / (elapsedMs / 1000));
}

/** A `ConvertTo-Json` payload: the helper's envelope, a bare array or a single row. */
function parseRows(stdout: string): SystemProcessQueryResult {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return [];
  const parsed: unknown = JSON.parse(trimmed);
  if (Array.isArray(parsed)) {
    return parsed.filter(
      (row): row is SystemProcessRawRow => typeof row === 'object' && row !== null,
    );
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const envelope = parsed as { at?: unknown; rows?: unknown; disks?: unknown };
    if (
      typeof envelope.at === 'number' &&
      Number.isFinite(envelope.at) &&
      Array.isArray(envelope.rows)
    ) {
      const rows = envelope.rows.filter(
        (row): row is SystemProcessRawRow => typeof row === 'object' && row !== null,
      );
      if (Array.isArray(envelope.disks)) {
        return {
          at: envelope.at,
          rows,
          disks: envelope.disks.filter(
            (disk): disk is SystemPhysicalDiskRawRow => typeof disk === 'object' && disk !== null,
          ),
        };
      }
      return { at: envelope.at, rows };
    }
  }
  return [parsed as SystemProcessRawRow];
}

interface PreviousRow {
  cpuUnits: number;
  readBytes: number;
  writeBytes: number;
}

/** True for the helper's envelope; `Array.isArray` cannot exclude a readonly array. */
function isEnvelope(result: SystemProcessQueryResult): result is {
  at: number;
  rows: readonly SystemProcessRawRow[];
  disks?: readonly SystemPhysicalDiskRawRow[];
} {
  return !Array.isArray(result);
}

export class SystemProcessSampler {
  private readonly now: () => number;
  private readonly platform: () => string;
  private readonly logicalCores: () => number;
  private readonly query: SystemProcessQuery;
  /** The shared helper, when the sampler owns the query. */
  private readonly worker: ProcessQueryWorker | null;
  /** Counters of the previous reading, by pid, with the time it was taken. */
  private previous: {
    at: number;
    rows: Map<number, PreviousRow>;
    diskReadBytes: number;
    diskWriteBytes: number;
  } | null = null;

  constructor(options: SystemProcessSamplerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.platform = options.platform ?? (() => os.platform());
    this.logicalCores = options.logicalCores ?? (() => Math.max(1, os.cpus().length));
    if (options.query) {
      this.query = options.query;
      this.worker = null;
      return;
    }
    this.worker = new ProcessQueryWorker(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    );
    this.query = () => this.worker!.request();
  }

  /** Stops the helper process; the next reading starts a new one. */
  stop(): void {
    this.worker?.stop();
  }

  /**
   * One reading, or `null` when the platform has no sampler or the query
   * fails. A failed query keeps the previous baseline, so the next reading
   * still spans a real interval instead of a short one.
   */
  async sample(): Promise<SystemProcessesSample | null> {
    if (this.platform() !== 'win32') return null;

    const startedAt = this.now();
    let result: SystemProcessQueryResult;
    try {
      result = await this.query();
    } catch {
      return null;
    }

    // The counters were read inside the query: the helper reports when, and a
    // query that does not is estimated by the middle of its run. The end of the
    // query is not that moment, and dividing by an interval that is too short
    // is what turns a burst into an impossible rate.
    const at = isEnvelope(result) ? result.at : Math.round((startedAt + this.now()) / 2);
    const rows = isEnvelope(result) ? result.rows : result;
    const previous = this.previous;
    const cores = Math.max(1, this.logicalCores());
    const elapsedMs = previous ? at - previous.at : 0;
    // Too close to the previous reading to divide by: report no rate and keep
    // the baseline, so the next reading spans both intervals.
    const measurable = elapsedMs >= SYSTEM_PROCESS_MIN_INTERVAL_MS;
    const next = new Map<number, PreviousRow>();
    const processes: SystemProcessSample[] = [];
    let processDiskRead = 0;
    let processDiskWrite = 0;
    let diskReadBytesPerSec = 0;
    let diskWriteBytesPerSec = 0;

    const diskRows = isEnvelope(result) ? result.disks : undefined;
    const hasDisks = Array.isArray(diskRows) && diskRows.length > 0;
    let diskReadBytes = 0;
    let diskWriteBytes = 0;
    if (hasDisks) {
      for (const disk of diskRows) {
        const name = (typeof disk.Name === 'string' ? disk.Name : '').trim().toLowerCase();
        // `_Total` is the sum of every instance and would double the counters.
        if (name.length === 0 || name === '_total') continue;
        diskReadBytes += counter(disk.DiskReadBytesPersec);
        diskWriteBytes += counter(disk.DiskWriteBytesPersec);
      }
    }

    for (const row of rows) {
      const pid = Math.trunc(counter(row.ProcessId));
      // Pid 0 is the idle pseudo process: its "CPU time" is idle time.
      if (pid <= 0) continue;
      const name = (typeof row.Name === 'string' ? row.Name : '').trim() || 'Unknown';
      const cpuUnits = counter(row.KernelModeTime) + counter(row.UserModeTime);
      const readBytes = counter(row.ReadTransferCount);
      const writeBytes = counter(row.WriteTransferCount);

      const before = previous?.rows.get(pid);
      let cpuPercent = 0;
      let diskRead = 0;
      let diskWrite = 0;
      // A pid whose counters went backwards was reused by a new process: it
      // has no history, so it only becomes the baseline for the next reading.
      if (before && measurable) {
        const cpuDelta = cpuUnits - before.cpuUnits;
        if (cpuDelta >= 0) {
          cpuPercent = clampPercent((cpuDelta / (elapsedMs * UNITS_PER_MS)) * (100 / cores));
          diskRead = perSecond(readBytes - before.readBytes, elapsedMs);
          diskWrite = perSecond(writeBytes - before.writeBytes, elapsedMs);
        }
      }

      next.set(pid, { cpuUnits, readBytes, writeBytes });
      processDiskRead += diskRead;
      processDiskWrite += diskWrite;
      processes.push({
        pid,
        parentPid: Math.max(0, Math.trunc(counter(row.ParentProcessId))),
        name: name.slice(0, NAME_MAX),
        cpuPercent,
        workingSetBytes: Math.round(counter(row.WorkingSetSize)),
        diskReadBytesPerSec: diskRead,
        diskWriteBytesPerSec: diskWrite,
      });
      if (processes.length >= SYSTEM_PROCESS_MAX_ROWS) break;
    }

    if (hasDisks) {
      if (measurable && previous) {
        diskReadBytesPerSec = perSecond(diskReadBytes - previous.diskReadBytes, elapsedMs);
        diskWriteBytesPerSec = perSecond(diskWriteBytes - previous.diskWriteBytes, elapsedMs);
      }
    } else {
      diskReadBytesPerSec = processDiskRead;
      diskWriteBytesPerSec = processDiskWrite;
    }

    if (measurable || previous === null) {
      this.previous = { at, rows: next, diskReadBytes, diskWriteBytes };
    }
    return {
      sampledAt: new Date(at).toISOString(),
      diskReadBytesPerSec,
      diskWriteBytesPerSec,
      processes,
    };
  }
}
