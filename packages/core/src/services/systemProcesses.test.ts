import { describe, expect, it, vi } from 'vitest';
import {
  SYSTEM_PROCESS_MAX_ROWS,
  SystemProcessSampler,
  type SystemProcessRawRow,
} from './systemProcesses.js';

const START = Date.parse('2026-02-01T10:00:00.000Z');

/** A row with counters that the test then advances between samples. */
function row(pid: number, name: string, counters: Partial<SystemProcessRawRow> = {}) {
  return {
    ProcessId: pid,
    Name: name,
    WorkingSetSize: 100 * 1024 * 1024,
    ReadTransferCount: 0,
    WriteTransferCount: 0,
    KernelModeTime: 0,
    UserModeTime: 0,
    ...counters,
  };
}

describe('SystemProcessSampler', () => {
  it('reports zero rates on the first reading and deltas on the second', async () => {
    let clock = START;
    const query = vi
      .fn<() => Promise<SystemProcessRawRow[]>>()
      .mockResolvedValueOnce([row(10, 'a.exe', { KernelModeTime: 0, ReadTransferCount: 0 })])
      .mockResolvedValueOnce([
        row(10, 'a.exe', {
          // 1 s of CPU on one core of four: 25% of the machine.
          KernelModeTime: 10_000 * 1000,
          ReadTransferCount: 2_000_000,
          WriteTransferCount: 500_000,
        }),
      ]);
    const sampler = new SystemProcessSampler({
      now: () => clock,
      platform: () => 'win32',
      logicalCores: () => 4,
      query,
    });

    const first = await sampler.sample();
    clock += 1000;
    const second = await sampler.sample();

    expect(first?.processes[0]).toMatchObject({ cpuPercent: 0, diskReadBytesPerSec: 0 });
    expect(second?.processes[0]).toMatchObject({
      pid: 10,
      name: 'a.exe',
      cpuPercent: 25,
      diskReadBytesPerSec: 2_000_000,
      diskWriteBytesPerSec: 500_000,
    });
    expect(second?.diskReadBytesPerSec).toBe(2_000_000);
    expect(second?.diskWriteBytesPerSec).toBe(500_000);
  });

  it('clamps CPU to 100 and never reports NaN', async () => {
    let clock = START;
    const query = vi
      .fn<() => Promise<SystemProcessRawRow[]>>()
      .mockResolvedValueOnce([row(10, 'a.exe')])
      .mockResolvedValueOnce([row(10, 'a.exe', { UserModeTime: 10_000 * 10_000 })]);
    const sampler = new SystemProcessSampler({
      now: () => clock,
      platform: () => 'win32',
      logicalCores: () => 4,
      query,
    });

    await sampler.sample();
    clock += 1000;
    const sample = await sampler.sample();

    expect(sample?.processes[0]?.cpuPercent).toBe(100);
  });

  it('treats a reused pid as a new process and drops the idle pseudo process', async () => {
    let clock = START;
    const query = vi
      .fn<() => Promise<SystemProcessRawRow[]>>()
      .mockResolvedValueOnce([
        row(0, 'System Idle Process'),
        row(10, 'a.exe', { ReadTransferCount: 5_000_000 }),
      ])
      .mockResolvedValueOnce([
        row(0, 'System Idle Process'),
        row(10, 'b.exe', { ReadTransferCount: 10 }),
      ]);
    const sampler = new SystemProcessSampler({
      now: () => clock,
      platform: () => 'win32',
      logicalCores: () => 4,
      query,
    });

    await sampler.sample();
    clock += 1000;
    const sample = await sampler.sample();

    expect(sample?.processes).toHaveLength(1);
    expect(sample?.processes[0]).toMatchObject({
      name: 'b.exe',
      cpuPercent: 0,
      diskReadBytesPerSec: 0,
    });
  });

  it('reads the parent pid and reports 0 when the row has none', async () => {
    const sampler = new SystemProcessSampler({
      now: () => START,
      platform: () => 'win32',
      logicalCores: () => 4,
      query: async () => [
        row(10, 'nest.exe', { ParentProcessId: 4242 }),
        row(11, 'orphan.exe'),
        row(12, 'bad.exe', { ParentProcessId: -5 }),
      ],
    });
    const sample = await sampler.sample();

    expect(sample?.processes[0]).toMatchObject({ pid: 10, parentPid: 4242 });
    expect(sample?.processes[1]?.parentPid).toBe(0);
    expect(sample?.processes[2]?.parentPid).toBe(0);
  });

  it('returns null off Windows and when the query fails', async () => {
    const unsupported = new SystemProcessSampler({
      platform: () => 'linux',
      query: async () => [row(10, 'a.exe')],
    });
    expect(await unsupported.sample()).toBeNull();

    const failing = new SystemProcessSampler({
      platform: () => 'win32',
      query: async () => {
        throw new Error('powershell missing');
      },
    });
    expect(await failing.sample()).toBeNull();
  });

  it('keeps reading after a failed query and cuts overlong names', async () => {
    let clock = START;
    const query = vi
      .fn<() => Promise<SystemProcessRawRow[]>>()
      .mockResolvedValueOnce([row(10, 'x'.repeat(300))])
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce([row(10, 'x'.repeat(300), { ReadTransferCount: 1_000_000 })]);
    const sampler = new SystemProcessSampler({
      now: () => clock,
      platform: () => 'win32',
      logicalCores: () => 4,
      query,
    });

    await sampler.sample();
    clock += 1000;
    expect(await sampler.sample()).toBeNull();
    clock += 1000;
    const sample = await sampler.sample();

    expect(sample?.processes[0]?.name).toHaveLength(120);
    // The interval spans both seconds, so the rate is half of the transfer.
    expect(sample?.processes[0]?.diskReadBytesPerSec).toBe(500_000);
  });

  it('stop() is safe when the sampler owns no helper', async () => {
    const sampler = new SystemProcessSampler({
      now: () => START,
      platform: () => 'win32',
      logicalCores: () => 4,
      query: async () => [row(10, 'a.exe')],
    });
    sampler.stop();
    const sample = await sampler.sample();
    expect(sample?.processes).toHaveLength(1);
  });

  it('caps the number of rows', async () => {
    const rows = Array.from({ length: SYSTEM_PROCESS_MAX_ROWS + 50 }, (_entry, index) =>
      row(index + 1, `p${index}.exe`),
    );
    const sampler = new SystemProcessSampler({
      now: () => START,
      platform: () => 'win32',
      logicalCores: () => 4,
      query: async () => rows,
    });
    const sample = await sampler.sample();
    expect(sample?.processes).toHaveLength(SYSTEM_PROCESS_MAX_ROWS);
  });
});
