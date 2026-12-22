import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startUsageSchedule } from './useUsage';

/**
 * The schedule helper owns the deferral rules: no provider work during startup,
 * no polls while the window is hidden, and nothing after cleanup. It runs in
 * the node test environment because it takes its timers from the caller.
 */
describe('startUsageSchedule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the initial delay before the first poll', () => {
    const onPoll = vi.fn();
    const dispose = startUsageSchedule({
      initialDelayMs: 8_000,
      pollIntervalMs: 300_000,
      isHidden: () => false,
      onPoll,
    });

    expect(onPoll).not.toHaveBeenCalled();
    vi.advanceTimersByTime(7_999);
    expect(onPoll).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onPoll).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('polls every pollIntervalMs after the first read and skips hidden windows', () => {
    const onPoll = vi.fn();
    let hidden = false;
    const dispose = startUsageSchedule({
      initialDelayMs: 8_000,
      pollIntervalMs: 5_000,
      isHidden: () => hidden,
      onPoll,
    });

    vi.advanceTimersByTime(8_000);
    expect(onPoll).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5_000);
    expect(onPoll).toHaveBeenCalledTimes(2);

    hidden = true;
    vi.advanceTimersByTime(5_000);
    expect(onPoll).toHaveBeenCalledTimes(2);

    hidden = false;
    vi.advanceTimersByTime(5_000);
    expect(onPoll).toHaveBeenCalledTimes(3);
    dispose();
  });

  it('fires nothing after disposal, including the initial read', () => {
    const onPoll = vi.fn();
    const dispose = startUsageSchedule({
      initialDelayMs: 8_000,
      pollIntervalMs: 5_000,
      isHidden: () => false,
      onPoll,
    });

    vi.advanceTimersByTime(1_000);
    dispose();
    vi.advanceTimersByTime(60_000);
    expect(onPoll).not.toHaveBeenCalled();
  });

  it('reads immediately with a zero initial delay, then on the interval', () => {
    const onPoll = vi.fn();
    const dispose = startUsageSchedule({
      initialDelayMs: 0,
      pollIntervalMs: 5_000,
      isHidden: () => false,
      onPoll,
    });

    expect(onPoll).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    expect(onPoll).toHaveBeenCalledTimes(2);
    dispose();
  });
});
