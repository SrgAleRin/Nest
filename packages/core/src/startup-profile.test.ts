import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getStartupProfileSummary,
  isSpawnCountingEnabled,
  isStartupProfileEnabled,
  markStartupPhase,
  recordStartupSpawn,
  resetStartupProfile,
  setSpawnCounting,
  setStartupProfileSink,
} from './startup-profile.js';

const originalEnv = process.env.NEST_PROFILE_STARTUP;
const originalRuntime = process.env.NEST_PROFILE_RUNTIME;

afterEach(() => {
  if (originalEnv === undefined) delete process.env.NEST_PROFILE_STARTUP;
  else process.env.NEST_PROFILE_STARTUP = originalEnv;
  if (originalRuntime === undefined) delete process.env.NEST_PROFILE_RUNTIME;
  else process.env.NEST_PROFILE_RUNTIME = originalRuntime;
  setStartupProfileSink(null);
  setSpawnCounting(false);
  vi.restoreAllMocks();
  resetStartupProfile();
});

describe('startup profile', () => {
  it('stays off when NEST_PROFILE_STARTUP is unset', () => {
    delete process.env.NEST_PROFILE_STARTUP;
    resetStartupProfile();
    expect(isStartupProfileEnabled()).toBe(false);

    const end = recordStartupSpawn('git', 'status');
    end();
    end();
    markStartupPhase('boot');

    const summary = getStartupProfileSummary();
    expect(summary.enabled).toBe(false);
    expect(summary.phases).toEqual([]);
    expect(summary.spawns.git).toEqual({
      total: 0,
      inFlight: 0,
      peakConcurrent: 0,
      totalDurationMs: 0,
    });
    expect(summary.spawns.pty.total).toBe(0);
  });

  it('records phases and spawn stats when NEST_PROFILE_STARTUP is 1', () => {
    process.env.NEST_PROFILE_STARTUP = '1';
    resetStartupProfile();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    expect(isStartupProfileEnabled()).toBe(true);

    markStartupPhase('boot');
    markStartupPhase('db');

    const summary = getStartupProfileSummary();
    expect(summary.enabled).toBe(true);
    expect(summary.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(summary.phases.map((mark) => mark.name)).toEqual(['boot', 'db']);
    for (const mark of summary.phases) {
      expect(typeof mark.atMs).toBe('number');
      expect(mark.atMs).toBeGreaterThanOrEqual(0);
    }
    expect(info).toHaveBeenCalledWith(expect.stringContaining('phase=boot'));
    expect(info).toHaveBeenCalledWith(expect.stringContaining('phase=db'));

    const endFirst = recordStartupSpawn('git', 'status');
    const endSecond = recordStartupSpawn('git', 'diff');
    expect(getStartupProfileSummary().spawns.git).toMatchObject({
      total: 2,
      inFlight: 2,
      peakConcurrent: 2,
    });

    endFirst();
    expect(getStartupProfileSummary().spawns.git).toMatchObject({ total: 2, inFlight: 1 });
    // Calling end twice must be idempotent.
    endFirst();
    endFirst();
    expect(getStartupProfileSummary().spawns.git).toMatchObject({
      total: 2,
      inFlight: 1,
      peakConcurrent: 2,
    });

    endSecond();
    endSecond();
    const afterBoth = getStartupProfileSummary().spawns.git;
    expect(afterBoth.inFlight).toBe(0);
    expect(afterBoth.peakConcurrent).toBe(2);
    expect(afterBoth.totalDurationMs).toBeGreaterThanOrEqual(0);

    const endThird = recordStartupSpawn('git');
    const afterThird = getStartupProfileSummary().spawns.git;
    expect(afterThird.total).toBe(3);
    expect(afterThird.inFlight).toBe(1);
    expect(afterThird.peakConcurrent).toBe(2);
    endThird();

    const ptyEnd = recordStartupSpawn('pty', 'shell');
    expect(getStartupProfileSummary().spawns.pty.total).toBe(1);
    expect(getStartupProfileSummary().spawns.pty.inFlight).toBe(1);
    ptyEnd();
    expect(getStartupProfileSummary().spawns.pty.inFlight).toBe(0);
  });

  it('counts spawns while only NEST_PROFILE_RUNTIME is 1', () => {
    const originalRuntime = process.env.NEST_PROFILE_RUNTIME;
    try {
      delete process.env.NEST_PROFILE_STARTUP;
      process.env.NEST_PROFILE_RUNTIME = '1';
      resetStartupProfile();
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});

      expect(isStartupProfileEnabled()).toBe(false);
      expect(isSpawnCountingEnabled()).toBe(true);

      const end = recordStartupSpawn('git', 'status');
      expect(getStartupProfileSummary().spawns.git).toMatchObject({ total: 1, inFlight: 1 });
      end();
      expect(getStartupProfileSummary().spawns.git.inFlight).toBe(0);

      // Startup-only work stays off: no phases and no startup summary line.
      markStartupPhase('boot');
      expect(getStartupProfileSummary().phases).toEqual([]);
      expect(info).not.toHaveBeenCalled();
    } finally {
      if (originalRuntime === undefined) delete process.env.NEST_PROFILE_RUNTIME;
      else process.env.NEST_PROFILE_RUNTIME = originalRuntime;
    }
  });

  it('resets phases and counters', () => {
    process.env.NEST_PROFILE_STARTUP = '1';
    resetStartupProfile();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    markStartupPhase('boot');
    recordStartupSpawn('watcher')();
    expect(getStartupProfileSummary().phases).toHaveLength(1);

    resetStartupProfile();
    const summary = getStartupProfileSummary();
    expect(summary.phases).toEqual([]);
    expect(summary.spawns.watcher.total).toBe(0);
    expect(summary.spawns.watcher.peakConcurrent).toBe(0);
  });

  it('sends phase lines to the sink without the environment variable', () => {
    delete process.env.NEST_PROFILE_STARTUP;
    resetStartupProfile();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const lines: string[] = [];
    setStartupProfileSink((line) => lines.push(line));
    markStartupPhase('core-created');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\+\d+ms phase=core-created$/);
    expect(info).not.toHaveBeenCalled();
    setStartupProfileSink(null);
  });

  it('replays phases marked before the sink was attached', () => {
    delete process.env.NEST_PROFILE_STARTUP;
    resetStartupProfile();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    markStartupPhase('first');
    markStartupPhase('second');
    expect(getStartupProfileSummary().phases).toEqual([]);
    expect(info).not.toHaveBeenCalled();

    const lines: string[] = [];
    setStartupProfileSink((line) => lines.push(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\+\d+ms phase=first$/);
    expect(lines[1]).toMatch(/^\+\d+ms phase=second$/);

    markStartupPhase('third');
    const thirdLines = lines.filter((line) => line.endsWith('phase=third'));
    expect(thirdLines).toHaveLength(1);
    expect(thirdLines[0]).toMatch(/^\+\d+ms phase=third$/);
    expect(info).not.toHaveBeenCalled();
  });

  it('does not replay twice', () => {
    delete process.env.NEST_PROFILE_STARTUP;
    resetStartupProfile();
    markStartupPhase('first');

    const lines: string[] = [];
    setStartupProfileSink((line) => lines.push(line));
    expect(lines).toHaveLength(1);
    setStartupProfileSink(null);

    const laterLines: string[] = [];
    setStartupProfileSink((line) => laterLines.push(line));
    expect(laterLines).toEqual([]);
  });

  it('forgets pending phases on reset', () => {
    delete process.env.NEST_PROFILE_STARTUP;
    resetStartupProfile();
    markStartupPhase('first');
    resetStartupProfile();

    const lines: string[] = [];
    setStartupProfileSink((line) => lines.push(line));
    expect(lines).toEqual([]);
  });

  it('counts spawns when setSpawnCounting is on', () => {
    delete process.env.NEST_PROFILE_STARTUP;
    delete process.env.NEST_PROFILE_RUNTIME;
    resetStartupProfile();
    setSpawnCounting(true);
    expect(isSpawnCountingEnabled()).toBe(true);
    setSpawnCounting(false);
  });
});
