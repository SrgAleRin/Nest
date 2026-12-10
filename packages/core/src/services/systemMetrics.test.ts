import { describe, expect, it, vi } from 'vitest';
import {
  SystemMetricsSampler,
  type SystemMetricsCpuInfo,
  type SystemMetricsFsStats,
  type SystemMetricsSamplerOptions,
} from './systemMetrics.js';

const FIXED_NOW = Date.parse('2026-02-01T10:00:00.000Z');

function cpu(idle: number, busy: number, model = 'Test CPU'): SystemMetricsCpuInfo {
  // Ticks split evenly across the busy buckets: only idle and the total matter.
  return {
    model,
    times: { user: busy / 2, nice: 0, sys: busy / 2, idle, irq: 0 },
  };
}

/** A sampler whose every `cpus()` call returns the next queued snapshot. */
function samplerWithCpuSnapshots(
  snapshots: SystemMetricsCpuInfo[][],
  overrides: SystemMetricsSamplerOptions = {},
): SystemMetricsSampler {
  const cpus = vi.fn<() => SystemMetricsCpuInfo[]>();
  for (const snapshot of snapshots) cpus.mockReturnValueOnce(snapshot);
  cpus.mockReturnValue(snapshots[snapshots.length - 1] ?? []);
  return new SystemMetricsSampler({
    now: () => FIXED_NOW,
    uptime: () => 12_345.6,
    totalmem: () => 8_000_000_000,
    freemem: () => 2_000_000_000,
    platform: () => 'win32',
    statfs: async () => ({ bsize: 4096, blocks: 1000, bavail: 400 }),
    ...overrides,
    cpus,
  });
}

describe('SystemMetricsSampler CPU deltas', () => {
  it('computes per-core and overall usage from two snapshots', async () => {
    const sampler = samplerWithCpuSnapshots([
      // Baseline: core 0 half busy, core 1 fully idle.
      [cpu(50, 50), cpu(100, 0)],
      // +100 ticks on core 0 with 50 idle, +60 ticks on core 1 all idle.
      [cpu(100, 100), cpu(160, 0)],
    ]);

    const sample = await sampler.sample();

    expect(sample.cpu.cores).toEqual([
      { core: 0, usagePercent: 50 },
      { core: 1, usagePercent: 0 },
    ]);
    // (160 total delta - 110 idle delta) / 160 = 31.25% -> 31.3 after rounding.
    expect(sample.cpu.usagePercent).toBe(31.3);
    expect(sample.cpu.logicalCores).toBe(2);
    expect(sample.cpu.model).toBe('Test CPU');
  });

  it('reports 100 percent when no idle ticks elapse', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(100, 100)], [cpu(100, 200)]]);
    const sample = await sampler.sample();

    expect(sample.cpu.usagePercent).toBe(100);
    expect(sample.cpu.cores[0]?.usagePercent).toBe(100);
  });

  it('reports 0 and never NaN when no ticks elapse between samples', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(100, 100)], [cpu(100, 100)]]);
    const sample = await sampler.sample();

    expect(sample.cpu.usagePercent).toBe(0);
    expect(sample.cpu.cores[0]?.usagePercent).toBe(0);
    expect(Number.isNaN(sample.cpu.usagePercent)).toBe(false);
  });

  it('rounds a fractional delta to one decimal place', async () => {
    // 2 busy of 3 total ticks -> 66.666...% -> 66.7.
    const sampler = samplerWithCpuSnapshots([[cpu(10, 10)], [cpu(11, 12)]]);
    const sample = await sampler.sample();

    expect(sample.cpu.usagePercent).toBe(66.7);
  });

  it('clamps a negative busy delta (idle counted beyond total) to 0', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(100, 100)], [cpu(400, 0)]]);
    const sample = await sampler.sample();

    expect(sample.cpu.usagePercent).toBe(0);
    expect(sample.cpu.cores[0]?.usagePercent).toBe(0);
  });

  it('rebaselines and reports 0 when the core count changes', async () => {
    const sampler = samplerWithCpuSnapshots([
      [cpu(50, 50), cpu(100, 0)],
      // A third core appears: the old baseline cannot be compared.
      [cpu(200, 200), cpu(200, 200), cpu(200, 200)],
      // Next call compares against the new baseline: core 0 fully busy.
      [cpu(200, 400), cpu(300, 200), cpu(300, 200)],
    ]);

    const hotplug = await sampler.sample();
    expect(hotplug.cpu.cores).toEqual([
      { core: 0, usagePercent: 0 },
      { core: 1, usagePercent: 0 },
      { core: 2, usagePercent: 0 },
    ]);
    expect(hotplug.cpu.logicalCores).toBe(3);
    expect(hotplug.cpu.usagePercent).toBe(0);

    const after = await sampler.sample();
    expect(after.cpu.cores).toEqual([
      { core: 0, usagePercent: 100 },
      { core: 1, usagePercent: 0 },
      { core: 2, usagePercent: 0 },
    ]);
  });

  it('falls back to Unknown CPU and one logical core when os.cpus() is empty', async () => {
    const sampler = samplerWithCpuSnapshots([[], []]);
    const sample = await sampler.sample();

    expect(sample.cpu.model).toBe('Unknown CPU');
    expect(sample.cpu.logicalCores).toBe(1);
    expect(sample.cpu.cores).toEqual([]);
    expect(sample.cpu.usagePercent).toBe(0);
  });

  it('trims the model name and pads a blank one', async () => {
    const sampler = samplerWithCpuSnapshots([
      [cpu(10, 10, '  Apple M3 Pro  ')],
      [cpu(20, 20, '  Apple M3 Pro  ')],
    ]);
    const sample = await sampler.sample();
    expect(sample.cpu.model).toBe('Apple M3 Pro');

    const blank = samplerWithCpuSnapshots([[cpu(10, 10, '   ')], [cpu(20, 20, '   ')]]);
    expect((await blank.sample()).cpu.model).toBe('Unknown CPU');
  });
});

describe('SystemMetricsSampler memory', () => {
  it('derives used bytes and percent from total and free memory', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]]);
    const sample = await sampler.sample();

    expect(sample.memory).toEqual({
      totalBytes: 8_000_000_000,
      freeBytes: 2_000_000_000,
      usedBytes: 6_000_000_000,
      usedPercent: 75,
    });
  });

  it('clamps free memory above the total', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      totalmem: () => 1_000,
      freemem: () => 5_000,
    });
    const sample = await sampler.sample();

    expect(sample.memory).toEqual({
      totalBytes: 1_000,
      freeBytes: 1_000,
      usedBytes: 0,
      usedPercent: 0,
    });
  });

  it('reports zeros when the total is 0', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      totalmem: () => 0,
      freemem: () => 4_096,
    });
    const sample = await sampler.sample();

    expect(sample.memory).toEqual({
      totalBytes: 0,
      freeBytes: 0,
      usedBytes: 0,
      usedPercent: 0,
    });
  });

  it('rounds the used percent to one decimal place', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      totalmem: () => 3,
      freemem: () => 2,
    });
    const sample = await sampler.sample();

    // 1/3 = 33.333...% -> 33.3.
    expect(sample.memory.usedPercent).toBe(33.3);
  });
});

describe('SystemMetricsSampler disk', () => {
  it('computes disk usage from statfs blocks', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]]);
    const sample = await sampler.sample();

    expect(sample.disk).toEqual({
      mount: expect.any(String),
      totalBytes: 4_096_000,
      freeBytes: 1_638_400,
      usedBytes: 2_457_600,
      usedPercent: 60,
    });
  });

  it('labels a Windows disk with the drive only, never the subpath', async () => {
    const statfs = vi.fn(async (_diskPath: string): Promise<SystemMetricsFsStats> => ({
      bsize: 512,
      blocks: 100,
      bavail: 50,
    }));
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      platform: () => 'win32',
      diskPath: 'D:\\GIT\\Nest',
      statfs,
    });
    const sample = await sampler.sample();

    expect(statfs).toHaveBeenCalledWith('D:\\GIT\\Nest');
    expect(sample.disk?.mount).toBe('D:');
    expect(sample.disk?.mount).not.toContain('GIT');
    expect(sample.disk?.usedPercent).toBe(50);
  });

  it('labels a POSIX disk with the filesystem root', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      platform: () => 'linux',
      diskPath: '/var/log/nest',
      statfs: async () => ({ bsize: 1024, blocks: 10, bavail: 2 }),
    });
    const sample = await sampler.sample();

    expect(sample.disk?.mount).toBe('/');
    expect(sample.disk?.totalBytes).toBe(10_240);
    expect(sample.disk?.freeBytes).toBe(2_048);
    expect(sample.disk?.usedPercent).toBe(80);
  });

  it('returns disk: null when statfs throws', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      statfs: async () => {
        throw new Error('ENOENT: no such file or directory');
      },
    });
    const sample = await sampler.sample();

    expect(sample.disk).toBeNull();
    expect(sample.cpu.logicalCores).toBe(1);
  });

  it('falls back to bfree when bavail is missing and clamps free bytes', async () => {
    const withBfree = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      statfs: async () => ({ bsize: 100, blocks: 10, bfree: 3 }),
    });
    expect((await withBfree.sample()).disk).toMatchObject({
      totalBytes: 1_000,
      freeBytes: 300,
      usedBytes: 700,
      usedPercent: 70,
    });

    const oversized = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      statfs: async () => ({ bsize: 100, blocks: 10, bavail: 40 }),
    });
    expect((await oversized.sample()).disk).toMatchObject({
      totalBytes: 1_000,
      freeBytes: 1_000,
      usedBytes: 0,
      usedPercent: 0,
    });
  });

  it('uses frsize when bsize is absent', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]], {
      statfs: async () => ({ frsize: 2048, blocks: 5, bavail: 5 }),
    });
    expect((await sampler.sample()).disk).toMatchObject({
      totalBytes: 10_240,
      freeBytes: 10_240,
      usedPercent: 0,
    });
  });
});

describe('SystemMetricsSampler sample envelope', () => {
  it('stamps the injected clock and rounds uptime', async () => {
    const sampler = samplerWithCpuSnapshots([[cpu(0, 0)], [cpu(0, 0)]]);
    const sample = await sampler.sample();

    expect(sample.sampledAt).toBe('2026-02-01T10:00:00.000Z');
    expect(sample.uptimeSeconds).toBe(12_346);
  });

  it('samples the real machine with every field finite and in range', async () => {
    const sampler = new SystemMetricsSampler();
    await new Promise((resolve) => setTimeout(resolve, 120));
    const sample = await sampler.sample();

    expect(Number.isNaN(Date.parse(sample.sampledAt))).toBe(false);
    expect(sample.uptimeSeconds).toBeGreaterThan(0);

    expect(sample.cpu.model.length).toBeGreaterThan(0);
    expect(sample.cpu.logicalCores).toBeGreaterThanOrEqual(1);
    expect(sample.cpu.cores.length).toBe(sample.cpu.logicalCores);
    expect(sample.cpu.usagePercent).toBeGreaterThanOrEqual(0);
    expect(sample.cpu.usagePercent).toBeLessThanOrEqual(100);
    for (const core of sample.cpu.cores) {
      expect(Number.isFinite(core.usagePercent)).toBe(true);
      expect(core.usagePercent).toBeGreaterThanOrEqual(0);
      expect(core.usagePercent).toBeLessThanOrEqual(100);
    }

    expect(sample.memory.totalBytes).toBeGreaterThan(0);
    expect(sample.memory.freeBytes).toBeGreaterThanOrEqual(0);
    expect(sample.memory.freeBytes).toBeLessThanOrEqual(sample.memory.totalBytes);
    expect(sample.memory.usedBytes).toBe(sample.memory.totalBytes - sample.memory.freeBytes);
    expect(sample.memory.usedPercent).toBeGreaterThanOrEqual(0);
    expect(sample.memory.usedPercent).toBeLessThanOrEqual(100);

    if (sample.disk) {
      expect(sample.disk.mount.length).toBeGreaterThan(0);
      expect(sample.disk.totalBytes).toBeGreaterThan(0);
      expect(sample.disk.freeBytes).toBeGreaterThanOrEqual(0);
      expect(sample.disk.freeBytes).toBeLessThanOrEqual(sample.disk.totalBytes);
      expect(sample.disk.usedBytes).toBe(sample.disk.totalBytes - sample.disk.freeBytes);
      expect(sample.disk.usedPercent).toBeGreaterThanOrEqual(0);
      expect(sample.disk.usedPercent).toBeLessThanOrEqual(100);
      if (process.platform === 'win32') expect(sample.disk.mount).toMatch(/^[A-Za-z]:$/);
    }
  });
});
