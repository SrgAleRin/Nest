import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RUNTIME_SUMMARY_INTERVAL_MS,
  getRuntimeProfileSummary,
  isRuntimeProfileEnabled,
  recordRpcCall,
  recordGitQueueWait,
  resetRuntimeProfile,
  setRuntimeProfileEnabled,
  setRuntimeProfileSink,
} from './runtime-profile.js';
import { recordStartupSpawn, resetStartupProfile } from './startup-profile.js';

const originalRuntime = process.env.NEST_PROFILE_RUNTIME;
const originalStartup = process.env.NEST_PROFILE_STARTUP;

afterEach(() => {
  if (originalRuntime === undefined) delete process.env.NEST_PROFILE_RUNTIME;
  else process.env.NEST_PROFILE_RUNTIME = originalRuntime;
  if (originalStartup === undefined) delete process.env.NEST_PROFILE_STARTUP;
  else process.env.NEST_PROFILE_STARTUP = originalStartup;
  setRuntimeProfileEnabled(false);
  setRuntimeProfileSink(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetRuntimeProfile();
});

describe('runtime profile', () => {
  it('stays off when NEST_PROFILE_RUNTIME is unset', () => {
    delete process.env.NEST_PROFILE_RUNTIME;
    resetRuntimeProfile();
    expect(isRuntimeProfileEnabled()).toBe(false);

    recordRpcCall('git.status', 10);

    const summary = getRuntimeProfileSummary();
    expect(summary.enabled).toBe(false);
    expect(summary.rpcs).toEqual({});
  });

  it('records calls, max, slow count and total per method', () => {
    process.env.NEST_PROFILE_RUNTIME = '1';
    resetRuntimeProfile();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(isRuntimeProfileEnabled()).toBe(true);

    recordRpcCall('git.status', 10);
    recordRpcCall('git.status', 10);
    recordRpcCall('git.status', 600);

    const summary = getRuntimeProfileSummary();
    expect(summary.enabled).toBe(true);
    expect(summary.rpcs['git.status']).toMatchObject({ calls: 3, maxMs: 600, slow: 1 });
    expect(summary.rpcs['git.status']?.totalMs).toBeGreaterThanOrEqual(620);

    recordRpcCall('app.info', 5);
    const next = getRuntimeProfileSummary();
    expect(next.rpcs['app.info']).toMatchObject({ calls: 1, maxMs: 5, slow: 0 });
    expect(next.rpcs['git.status']).toMatchObject({ calls: 3, maxMs: 600, slow: 1 });
  });

  it('returns a copy of the collected state', () => {
    process.env.NEST_PROFILE_RUNTIME = '1';
    resetRuntimeProfile();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    recordRpcCall('git.status', 10);

    const first = getRuntimeProfileSummary();
    expect(first.rpcs['git.status']).toBeDefined();
    const stat = first.rpcs['git.status'];
    if (stat !== undefined) {
      stat.calls = 99;
      stat.totalMs = 9999;
    }
    first.spawns.git.total = 42;

    const second = getRuntimeProfileSummary();
    expect(second.rpcs['git.status']).toMatchObject({ calls: 1, totalMs: 10 });
    expect(second.spawns.git.total).toBe(0);
  });

  it('clears the stats and stops the summary timer on reset', () => {
    vi.useFakeTimers();
    process.env.NEST_PROFILE_RUNTIME = '1';
    resetRuntimeProfile();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    recordRpcCall('git.status', 10);
    vi.advanceTimersByTime(RUNTIME_SUMMARY_INTERVAL_MS);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('[nest:runtime] summary'));

    resetRuntimeProfile();
    expect(getRuntimeProfileSummary().rpcs).toEqual({});

    const summaryLinesBefore = info.mock.calls.filter((call) =>
      String(call[0]).includes('[nest:runtime] summary'),
    ).length;
    vi.advanceTimersByTime(RUNTIME_SUMMARY_INTERVAL_MS * 3);
    const summaryLinesAfter = info.mock.calls.filter((call) =>
      String(call[0]).includes('[nest:runtime] summary'),
    ).length;
    expect(summaryLinesAfter).toBe(summaryLinesBefore);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns on a slow call and stays quiet on a fast one', () => {
    process.env.NEST_PROFILE_RUNTIME = '1';
    resetRuntimeProfile();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});

    recordRpcCall('app.info', 12);
    expect(warn).not.toHaveBeenCalled();

    recordRpcCall('git.status', 620);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[nest:runtime] slow rpc method=git.status ms=620');
  });

  it('records how long git commands waited for a limiter slot', () => {
    process.env.NEST_PROFILE_RUNTIME = '1';
    resetRuntimeProfile();
    vi.spyOn(console, 'info').mockImplementation(() => {});

    recordGitQueueWait(5);
    recordGitQueueWait(25);
    recordGitQueueWait(10);

    expect(getRuntimeProfileSummary().gitQueue).toEqual({ calls: 3, totalMs: 40, maxMs: 25 });
  });

  it('returns a copy of the git queue stat', () => {
    process.env.NEST_PROFILE_RUNTIME = '1';
    resetRuntimeProfile();
    vi.spyOn(console, 'info').mockImplementation(() => {});

    recordGitQueueWait(7);
    const first = getRuntimeProfileSummary();
    first.gitQueue.calls = 99;
    first.gitQueue.totalMs = 9999;
    first.gitQueue.maxMs = 999;

    expect(getRuntimeProfileSummary().gitQueue).toEqual({ calls: 1, totalMs: 7, maxMs: 7 });
  });

  it('keeps the git queue stat off while profiling is off', () => {
    delete process.env.NEST_PROFILE_RUNTIME;
    resetRuntimeProfile();

    recordGitQueueWait(100);

    expect(getRuntimeProfileSummary().gitQueue).toEqual({ calls: 0, totalMs: 0, maxMs: 0 });
  });

  it('writes slow calls and summaries to the sink when the host enables the profile', () => {
    delete process.env.NEST_PROFILE_RUNTIME;
    resetRuntimeProfile();
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const lines: string[] = [];
    setRuntimeProfileSink((level, line) => lines.push(`${level} ${line}`));
    setRuntimeProfileEnabled(true);
    expect(isRuntimeProfileEnabled()).toBe(true);

    recordRpcCall('git.diff', 700);
    expect(lines).toContain('warn slow rpc method=git.diff ms=700');
    expect(warn).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();

    vi.advanceTimersByTime(RUNTIME_SUMMARY_INTERVAL_MS);
    expect(
      lines.some(
        (line) => line.startsWith('info summary uptime=') && line.includes('git.diff:calls=1'),
      ),
    ).toBe(true);

    setRuntimeProfileEnabled(false);
    setRuntimeProfileSink(null);
  });

  it('stays off when neither the variable nor the host enables it', () => {
    delete process.env.NEST_PROFILE_RUNTIME;
    resetRuntimeProfile();
    setRuntimeProfileEnabled(false);
    expect(isRuntimeProfileEnabled()).toBe(false);
    recordRpcCall('git.status', 10);
    expect(getRuntimeProfileSummary().rpcs).toEqual({});
  });

  it('counts spawns while the host enables the profile', () => {
    delete process.env.NEST_PROFILE_RUNTIME;
    delete process.env.NEST_PROFILE_STARTUP;
    resetStartupProfile();
    setRuntimeProfileEnabled(true);
    recordStartupSpawn('git', 'diff')();
    expect(getRuntimeProfileSummary().spawns.git.total).toBe(1);
    setRuntimeProfileEnabled(false);
    resetStartupProfile();
  });
});
