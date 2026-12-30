import { describe, expect, it } from 'vitest';
import { loadMetadata } from './metaPolling';

interface Answer {
  fetchedAt: string;
  refreshing: boolean;
}

describe('loadMetadata', () => {
  it('stores a settled answer once and asks for a refresh on the first call only', async () => {
    const calls: boolean[] = [];
    const stored: Array<{ value: Answer; fetchedAt: number | undefined }> = [];
    const waits: number[] = [];
    const answer: Answer = { fetchedAt: '2025-01-02T03:04:05.000Z', refreshing: false };
    await loadMetadata(
      async (refresh) => {
        calls.push(refresh);
        return answer;
      },
      (value, fetchedAt) => stored.push({ value, fetchedAt }),
      {
        wait: async (ms) => {
          waits.push(ms);
        },
      },
    );
    expect(calls).toEqual([true]);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.value).toEqual(answer);
    expect(stored[0]?.fetchedAt).toBe(Date.parse('2025-01-02T03:04:05.000Z'));
    expect(waits).toEqual([]);
  });

  it('polls again with false while refreshing and stores the final answer fetchedAt', async () => {
    const calls: boolean[] = [];
    const stored: Array<{ value: Answer; fetchedAt: number | undefined }> = [];
    const answers: Answer[] = [
      { fetchedAt: '2025-01-02T03:04:05.000Z', refreshing: true },
      { fetchedAt: '2025-01-02T03:04:06.000Z', refreshing: false },
    ];
    await loadMetadata(
      async (refresh) => {
        calls.push(refresh);
        const next = answers.shift();
        if (next === undefined) throw new Error('unexpected extra poll');
        return next;
      },
      (value, fetchedAt) => stored.push({ value, fetchedAt }),
      { wait: async () => undefined },
    );
    expect(calls).toEqual([true, false]);
    expect(stored).toHaveLength(2);
    expect(stored[0]?.value.refreshing).toBe(true);
    expect(stored[1]?.value).toEqual({
      fetchedAt: '2025-01-02T03:04:06.000Z',
      refreshing: false,
    });
    expect(stored[1]?.fetchedAt).toBe(Date.parse('2025-01-02T03:04:06.000Z'));
  });

  it('stops after maxAttempts extra polls and clears refreshing on the last store', async () => {
    const calls: boolean[] = [];
    const stored: Array<{ value: Answer; fetchedAt: number | undefined }> = [];
    let tick = 0;
    await loadMetadata(
      async (refresh) => {
        calls.push(refresh);
        tick += 1;
        return {
          fetchedAt: new Date(Date.UTC(2025, 0, 2, 3, 4, tick)).toISOString(),
          refreshing: true,
        };
      },
      (value, fetchedAt) => stored.push({ value, fetchedAt }),
      { maxAttempts: 2, wait: async () => undefined },
    );
    expect(calls).toEqual([true, false, false]);
    expect(stored).toHaveLength(3);
    expect(stored[0]?.value.refreshing).toBe(true);
    expect(stored[1]?.value.refreshing).toBe(true);
    expect(stored[2]?.value.refreshing).toBe(false);
  });

  it('waits delayMs between polls', async () => {
    const waits: number[] = [];
    let polls = 0;
    await loadMetadata(
      async () => {
        polls += 1;
        return {
          fetchedAt: '2025-01-02T03:04:05.000Z',
          refreshing: polls < 3,
        };
      },
      () => undefined,
      {
        delayMs: 25,
        wait: async (ms) => {
          waits.push(ms);
        },
      },
    );
    expect(polls).toBe(3);
    expect(waits).toEqual([25, 25]);
  });

  it('rejects and stores nothing for a call whose load rejects', async () => {
    const stored: Array<{ value: Answer; fetchedAt: number | undefined }> = [];
    let polls = 0;
    await expect(
      loadMetadata(
        async () => {
          polls += 1;
          if (polls === 1) return { fetchedAt: '2025-01-02T03:04:05.000Z', refreshing: true };
          throw new Error('metadata failed');
        },
        (value, fetchedAt) => stored.push({ value, fetchedAt }),
        { wait: async () => undefined },
      ),
    ).rejects.toThrow('metadata failed');
    expect(polls).toBe(2);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.value.refreshing).toBe(true);
  });
});
