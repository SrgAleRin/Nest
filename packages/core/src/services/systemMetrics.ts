/**
 * Pure Node system metrics sampler.
 *
 * This module is the data source for plugins that report machine load: it reads
 * CPU times, memory and disk usage through `node:os` and `node:fs/promises`
 * only. It never imports Electron, never spawns a child process and keeps the
 * shapes structural, so the core package stays free of the plugin contract and
 * the desktop main process can hand the sample to any schema that matches it.
 *
 * CPU usage is a delta between two snapshots of the kernel tick counters, so a
 * real reading needs the sampler to exist for a moment before the first call.
 * The constructor takes that baseline; a sample on the very same tick reports
 * 0 and never NaN.
 */

import { statfs as fsStatfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface SystemCpuCoreSample {
  core: number;
  usagePercent: number;
}

export interface SystemDiskSample {
  mount: string;
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  usedPercent: number;
}

export interface SystemMetricsBaseSample {
  sampledAt: string;
  uptimeSeconds: number;
  cpu: {
    model: string;
    logicalCores: number;
    usagePercent: number;
    cores: SystemCpuCoreSample[];
  };
  memory: {
    totalBytes: number;
    freeBytes: number;
    usedBytes: number;
    usedPercent: number;
  };
  disk: SystemDiskSample | null;
}

/** Structural mirror of `os.CpuInfo`, so tests can inject plain objects. */
export interface SystemMetricsCpuTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

export interface SystemMetricsCpuInfo {
  model: string;
  speed?: number;
  times: SystemMetricsCpuTimes;
}

/**
 * Structural mirror of `fs.StatsFs`: only the block counters the sampler needs.
 * Some platforms report `frsize` instead of `bsize`, hence the optional fields.
 */
export interface SystemMetricsFsStats {
  bsize?: number;
  frsize?: number;
  blocks?: number;
  bavail?: number;
  bfree?: number;
}

export interface SystemMetricsSamplerOptions {
  /** Path used for the disk reading; defaults to the process working directory. */
  diskPath?: string;
  /** Clock in milliseconds since the epoch; defaults to `Date.now`. */
  now?: () => number;
  /** Test seams for the `node:os` readers; each defaults to the real one. */
  cpus?: () => SystemMetricsCpuInfo[];
  totalmem?: () => number;
  freemem?: () => number;
  uptime?: () => number;
  platform?: () => string;
  /** Disk reader; defaults to `fs.promises.statfs`. */
  statfs?: (diskPath: string) => Promise<SystemMetricsFsStats>;
}

interface CpuTimesSnapshot {
  idle: number;
  total: number;
}

const UNKNOWN_CPU = 'Unknown CPU';

/** Clamp to `[0, 100]` and round to one decimal, never NaN or Infinity. */
function percent(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
  const raw = (part / whole) * 100;
  const clamped = Math.min(100, Math.max(0, raw));
  return Math.round(clamped * 10) / 10;
}

function bytes(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.round(value));
}

function cpuTimesSnapshot(cpus: readonly SystemMetricsCpuInfo[]): CpuTimesSnapshot[] {
  return cpus.map((cpu) => {
    const times = cpu.times;
    const total = times.user + times.nice + times.sys + times.idle + times.irq;
    return { idle: times.idle, total };
  });
}

/**
 * Drive root on Windows (`D:`), filesystem root on POSIX (`/`). Deliberately
 * never the full working directory: plugin data must not leak user paths.
 */
function mountLabel(diskPath: string, platform: string): string {
  if (platform === 'win32') {
    const root = path.win32.parse(path.win32.resolve(diskPath)).root;
    const drive = root.replace(/[\\/]+$/, '');
    return drive.length > 0 ? drive : root;
  }
  const root = path.posix.parse(path.posix.resolve(diskPath)).root;
  return root.length > 0 ? root : '/';
}

export class SystemMetricsSampler {
  private readonly diskPath: string;
  private readonly now: () => number;
  private readonly readCpus: () => SystemMetricsCpuInfo[];
  private readonly readTotalMem: () => number;
  private readonly readFreeMem: () => number;
  private readonly readUptime: () => number;
  private readonly readPlatform: () => string;
  private readonly readStatfs: (diskPath: string) => Promise<SystemMetricsFsStats>;
  private previousCpuTimes: CpuTimesSnapshot[] | null;

  constructor(options: SystemMetricsSamplerOptions = {}) {
    this.diskPath = options.diskPath ?? process.cwd();
    this.now = options.now ?? (() => Date.now());
    this.readCpus = options.cpus ?? (() => os.cpus());
    this.readTotalMem = options.totalmem ?? (() => os.totalmem());
    this.readFreeMem = options.freemem ?? (() => os.freemem());
    this.readUptime = options.uptime ?? (() => os.uptime());
    this.readPlatform = options.platform ?? (() => os.platform());
    this.readStatfs = options.statfs ?? ((diskPath) => fsStatfs(diskPath));
    // Baseline now, so the first sample after a real delay already has a delta.
    this.previousCpuTimes = cpuTimesSnapshot(this.readCpus());
  }

  async sample(): Promise<SystemMetricsBaseSample> {
    const cpu = this.sampleCpu(this.readCpus());
    const sampledAt = new Date(this.now()).toISOString();
    const uptimeSeconds = Math.round(bytes(this.readUptime()));
    const memory = this.sampleMemory();
    const disk = await this.sampleDisk();
    return { sampledAt, uptimeSeconds, cpu, memory, disk };
  }

  private sampleCpu(cpus: readonly SystemMetricsCpuInfo[]): SystemMetricsBaseSample['cpu'] {
    const current = cpuTimesSnapshot(cpus);
    const previous = this.previousCpuTimes;
    const model = (cpus[0]?.model ?? '').trim() || UNKNOWN_CPU;
    const logicalCores = Math.max(1, cpus.length);
    // Cores appearing or vanishing (hotplug, VM resize) make the old baseline
    // meaningless: rebaseline and report an unknown 0 for this turn.
    if (!previous || previous.length !== current.length) {
      this.previousCpuTimes = current;
      return {
        model,
        logicalCores,
        usagePercent: 0,
        cores: current.map((_entry, index) => ({ core: index, usagePercent: 0 })),
      };
    }

    let idleDelta = 0;
    let totalDelta = 0;
    const cores: SystemCpuCoreSample[] = [];
    current.forEach((entry, index) => {
      const before = previous[index];
      const coreTotalDelta = entry.total - (before?.total ?? entry.total);
      const coreIdleDelta = entry.idle - (before?.idle ?? entry.idle);
      totalDelta += coreTotalDelta;
      idleDelta += coreIdleDelta;
      cores.push({
        core: index,
        usagePercent: percent(coreTotalDelta - coreIdleDelta, coreTotalDelta),
      });
    });
    this.previousCpuTimes = current;

    return {
      model,
      logicalCores,
      usagePercent: percent(totalDelta - idleDelta, totalDelta),
      cores,
    };
  }

  private sampleMemory(): SystemMetricsBaseSample['memory'] {
    const totalBytes = bytes(this.readTotalMem());
    const freeBytes = Math.min(totalBytes, bytes(this.readFreeMem()));
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    return {
      totalBytes,
      freeBytes,
      usedBytes,
      usedPercent: percent(usedBytes, totalBytes),
    };
  }

  private async sampleDisk(): Promise<SystemDiskSample | null> {
    try {
      const stats = await this.readStatfs(this.diskPath);
      const blockSize = bytes(stats.bsize || stats.frsize || 0);
      const totalBytes = bytes(Number(stats.blocks ?? 0) * blockSize);
      const freeBytes = Math.min(
        totalBytes,
        bytes(Number(stats.bavail ?? stats.bfree ?? 0) * blockSize),
      );
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      return {
        mount: mountLabel(this.diskPath, this.readPlatform()),
        totalBytes,
        freeBytes,
        usedBytes,
        usedPercent: percent(usedBytes, totalBytes),
      };
    } catch {
      // A missing or unsupported filesystem must never break the sample.
      return null;
    }
  }
}
