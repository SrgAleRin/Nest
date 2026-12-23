import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsageQuotaHistorySchema } from '@nest/shared';
import type { ProviderUsage, UsageProviderId, UsageSnapshot, UsageWindow } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../db/database.js';
import { UsageQuotaHistoryService, type UsageQuotaHistoryOptions } from './usage-quota-history.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()?.();
  }
  vi.useRealTimers();
});

function iso(day: number, hour = 12, minute = 0, second = 0): string {
  return new Date(2026, 5, day, hour, minute, second, 0).toISOString();
}

function localDay(day: number): string {
  return `2026-06-${String(day).padStart(2, '0')}`;
}

function makeDb(options: UsageQuotaHistoryOptions = {}) {
  const db = openDatabase(':memory:');
  migrate(db);
  const service = new UsageQuotaHistoryService(db, {
    now: () => new Date(2026, 5, 25, 12, 0, 0),
    ...options,
  });
  cleanups.push(() => {
    service.close();
    try {
      db.close();
    } catch {
      // Already closed by the test.
    }
  });
  return { db, service };
}

function usageWindow(overrides: Partial<UsageWindow> = {}): UsageWindow {
  return {
    id: 'primary',
    label: '5h window',
    model: null,
    percentRemaining: 80,
    used: null,
    remaining: null,
    limit: null,
    unit: 'percent',
    resetsAt: null,
    unlimited: false,
    ...overrides,
  };
}

function providerUsage(
  provider: UsageProviderId,
  windows: UsageWindow[],
  overrides: Partial<ProviderUsage> = {},
): ProviderUsage {
  return {
    provider,
    label: provider,
    status: 'ok',
    tone: 'ok',
    mode: 'official',
    plan: null,
    account: null,
    summaryText: 'ok',
    primaryPercent: null,
    windows,
    todayTokens: null,
    lastContextWindow: null,
    resetsAt: null,
    fetchedAt: iso(5),
    error: null,
    ...overrides,
  };
}

function snapshot(fetchedAt: string, providers: ProviderUsage[] = []): UsageSnapshot {
  return { providers, locals: [], fetchedAt };
}

function readHistory(service: UsageQuotaHistoryService, from: string, to: string) {
  return UsageQuotaHistorySchema.parse(service.query({ from, to }));
}

describe('UsageQuotaHistoryService.record', () => {
  it('treats the first sample as a zero-spend baseline', () => {
    const { service } = makeDb();
    const at = iso(5, 12);
    service.record(
      snapshot(at, [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            label: 'Daily',
            unit: 'requests',
            percentRemaining: null,
            used: 42,
          }),
        ]),
      ]),
    );

    expect(readHistory(service, localDay(5), localDay(5))).toEqual({
      from: localDay(5),
      to: localDay(5),
      rows: [
        {
          day: localDay(5),
          provider: 'codex',
          windowId: 'primary',
          label: 'Daily',
          model: null,
          unit: 'requests',
          spent: 0,
          samples: 1,
          partial: false,
        },
      ],
      recordingStartedAt: at,
      lastSampleAt: at,
    });
  });

  it('adds positive deltas for used, derived, percent-only and balance-only windows', () => {
    const { service } = makeDb();
    const first = iso(5, 12, 0);
    const second = iso(5, 12, 5);
    service.record(
      snapshot(first, [
        providerUsage('codex', [
          usageWindow({
            id: 'used',
            label: 'Used',
            unit: 'requests',
            percentRemaining: null,
            used: 10,
          }),
          usageWindow({
            id: 'derived',
            label: 'Derived',
            unit: 'requests',
            percentRemaining: null,
            limit: 200,
            remaining: 150,
          }),
          usageWindow({
            id: 'percent',
            label: 'Percent',
            unit: 'percent',
            percentRemaining: 80,
          }),
          usageWindow({
            id: 'balance',
            label: 'Balance',
            unit: 'currency',
            percentRemaining: null,
            remaining: 100,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(second, [
        providerUsage('codex', [
          usageWindow({
            id: 'used',
            label: 'Used',
            unit: 'requests',
            percentRemaining: null,
            used: 25,
          }),
          usageWindow({
            id: 'derived',
            label: 'Derived',
            unit: 'requests',
            percentRemaining: null,
            limit: 200,
            remaining: 120,
          }),
          usageWindow({
            id: 'percent',
            label: 'Percent',
            unit: 'percent',
            percentRemaining: 60,
          }),
          usageWindow({
            id: 'balance',
            label: 'Balance',
            unit: 'currency',
            percentRemaining: null,
            remaining: 75,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows.map((row) => row.windowId)).toEqual([
      'balance',
      'derived',
      'percent',
      'used',
    ]);
    const spent = Object.fromEntries(result.rows.map((row) => [row.windowId, row.spent]));
    expect(spent).toEqual({
      used: 15,
      derived: 30,
      percent: 20,
      balance: 25,
    });
    for (const row of result.rows) {
      expect(row.samples).toBe(2);
      expect(row.partial).toBe(false);
      expect(row.day).toBe(localDay(5));
    }
  });

  it('marks the later day partial and adds no spend when the measurement basis changes', () => {
    const { service } = makeDb();
    service.record(
      snapshot(iso(5, 12, 0), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 10,
            limit: 200,
            remaining: 190,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(iso(5, 12, 5), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: null,
            limit: 200,
            remaining: 150,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows[0]).toMatchObject({
      day: localDay(5),
      spent: 0,
      samples: 2,
      partial: true,
    });
  });

  it('marks the later day partial and adds no spend when the derived limit changes', () => {
    const { service } = makeDb();
    service.record(
      snapshot(iso(5, 12, 0), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: null,
            limit: 200,
            remaining: 150,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(iso(5, 12, 5), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: null,
            limit: 300,
            remaining: 220,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows[0]).toMatchObject({
      day: localDay(5),
      spent: 0,
      samples: 2,
      partial: true,
    });
  });

  it('marks the later day partial when no comparable delta exists', () => {
    const { service } = makeDb();
    service.record(
      snapshot(iso(5, 12, 0), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'currency',
            percentRemaining: 80,
            used: null,
            remaining: null,
            limit: null,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(iso(5, 12, 5), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'currency',
            percentRemaining: null,
            used: null,
            remaining: 90,
            limit: null,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows[0]).toMatchObject({
      day: localDay(5),
      spent: 0,
      samples: 2,
      partial: true,
    });
  });

  it('never adds negative spend on decreases and marks the day row partial', () => {
    const { service } = makeDb();
    const first = iso(5, 12, 0);
    const second = iso(5, 12, 5);
    service.record(
      snapshot(first, [
        providerUsage('codex', [
          usageWindow({
            id: 'used_down',
            label: 'Used',
            unit: 'requests',
            percentRemaining: null,
            used: 50,
          }),
          usageWindow({
            id: 'balance_up',
            label: 'Balance',
            unit: 'currency',
            percentRemaining: null,
            remaining: 100,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(second, [
        providerUsage('codex', [
          usageWindow({
            id: 'used_down',
            label: 'Used',
            unit: 'requests',
            percentRemaining: null,
            used: 40,
          }),
          usageWindow({
            id: 'balance_up',
            label: 'Balance',
            unit: 'currency',
            percentRemaining: null,
            remaining: 130,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      expect(row.spent).toBe(0);
      expect(row.partial).toBe(true);
      expect(row.samples).toBe(2);
    }
  });

  it('marks a changed reset timestamp partial and still adds a valid positive delta', () => {
    const { service } = makeDb();
    service.record(
      snapshot(iso(5, 12, 0), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 10,
            resetsAt: '2026-06-05T15:00:00.000Z',
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(iso(5, 12, 5), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 18,
            resetsAt: '2026-06-05T18:00:00.000Z',
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows[0]).toMatchObject({
      day: localDay(5),
      spent: 8,
      samples: 2,
      partial: true,
    });
  });

  it('marks a gap over maxGapMs partial and still adds a valid positive delta', () => {
    const { service } = makeDb({ maxGapMs: 60_000 });
    service.record(
      snapshot(iso(5, 12, 0), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 10,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(iso(5, 12, 5), [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 18,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows[0]).toMatchObject({
      day: localDay(5),
      spent: 8,
      samples: 2,
      partial: true,
    });
  });

  it('keeps rows separate across provider, window, model and unit', () => {
    const { service } = makeDb();
    const windows = (base: {
      a: number;
      b: number;
      requests: number;
      secondary: number;
    }): UsageWindow[] => [
      usageWindow({
        id: 'primary',
        label: 'A',
        model: 'model-a',
        unit: 'tokens',
        percentRemaining: null,
        used: base.a,
      }),
      usageWindow({
        id: 'primary',
        label: 'B',
        model: 'model-b',
        unit: 'tokens',
        percentRemaining: null,
        used: base.b,
      }),
      usageWindow({
        id: 'primary',
        label: 'Requests',
        model: null,
        unit: 'requests',
        percentRemaining: null,
        used: base.requests,
      }),
      usageWindow({
        id: 'secondary',
        label: 'Secondary',
        model: 'model-a',
        unit: 'tokens',
        percentRemaining: null,
        used: base.secondary,
      }),
    ];

    service.record(
      snapshot(iso(5, 12, 0), [
        providerUsage('codex', windows({ a: 10, b: 100, requests: 1, secondary: 50 })),
        providerUsage('copilot', [
          usageWindow({
            id: 'primary',
            label: 'Copilot',
            model: null,
            unit: 'tokens',
            percentRemaining: null,
            used: 200,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(iso(5, 12, 5), [
        providerUsage('codex', windows({ a: 16, b: 130, requests: 5, secondary: 60 })),
        providerUsage('copilot', [
          usageWindow({
            id: 'primary',
            label: 'Copilot',
            model: null,
            unit: 'tokens',
            percentRemaining: null,
            used: 240,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows).toHaveLength(5);
    expect(
      result.rows.map((row) => [row.provider, row.windowId, row.model, row.unit, row.spent]),
    ).toEqual([
      ['codex', 'primary', null, 'requests', 4],
      ['codex', 'primary', 'model-a', 'tokens', 6],
      ['codex', 'primary', 'model-b', 'tokens', 30],
      ['codex', 'secondary', 'model-a', 'tokens', 10],
      ['copilot', 'primary', null, 'tokens', 40],
    ]);
  });

  it('skips provider errors and unlimited or unmeasurable windows', () => {
    const { service } = makeDb();
    const at = iso(5, 12);
    service.record(
      snapshot(at, [
        providerUsage(
          'codex',
          [
            usageWindow({
              id: 'from_error',
              unit: 'requests',
              percentRemaining: null,
              used: 10,
            }),
          ],
          { status: 'error', error: 'boom' },
        ),
        providerUsage(
          'copilot',
          [
            usageWindow({
              id: 'from_unavailable',
              unit: 'requests',
              percentRemaining: null,
              used: 10,
            }),
          ],
          { status: 'unavailable' },
        ),
        providerUsage('claude', [
          usageWindow({
            id: 'unlimited',
            percentRemaining: 100,
            unlimited: true,
          }),
          usageWindow({
            id: 'limit_only',
            percentRemaining: null,
            used: null,
            remaining: null,
            limit: 100,
          }),
          usageWindow({
            id: 'empty',
            percentRemaining: null,
            used: null,
            remaining: null,
            limit: null,
          }),
          usageWindow({
            id: 'eligible',
            unit: 'requests',
            percentRemaining: null,
            used: 0,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(5), localDay(5));
    expect(result.rows.map((row) => row.windowId)).toEqual(['eligible']);
    expect(result.recordingStartedAt).toBe(at);
    expect(result.lastSampleAt).toBe(at);
  });

  it('swallows recorder errors instead of throwing into the usage service', () => {
    const broken: Db = {
      prepare() {
        throw new Error('prepare failed');
      },
      exec() {
        throw new Error('exec failed');
      },
      close() {},
    };
    const brokenService = new UsageQuotaHistoryService(broken);
    expect(() =>
      brokenService.record(
        snapshot(iso(5), [
          providerUsage('codex', [
            usageWindow({ unit: 'requests', percentRemaining: null, used: 5 }),
          ]),
        ]),
      ),
    ).not.toThrow();
    brokenService.close();

    const { db } = makeDb();
    const closedDbService = new UsageQuotaHistoryService(db);
    db.close();
    expect(() =>
      closedDbService.record(
        snapshot(iso(5), [
          providerUsage('codex', [
            usageWindow({ unit: 'requests', percentRemaining: null, used: 5 }),
          ]),
        ]),
      ),
    ).not.toThrow();
    closedDbService.close();
  });
});

describe('UsageQuotaHistoryService.query', () => {
  it('uses a baseline predecessor before from for the first in-range sample', () => {
    const { service } = makeDb({ maxGapMs: 2 * 86_400_000 });
    const first = iso(5, 12);
    const second = iso(6, 12);
    service.record(
      snapshot(first, [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 10,
          }),
        ]),
      ]),
    );
    service.record(
      snapshot(second, [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 35,
          }),
        ]),
      ]),
    );

    const result = readHistory(service, localDay(6), localDay(6));
    expect(result).toEqual({
      from: localDay(6),
      to: localDay(6),
      rows: [
        {
          day: localDay(6),
          provider: 'codex',
          windowId: 'primary',
          label: '5h window',
          model: null,
          unit: 'requests',
          spent: 25,
          samples: 1,
          partial: false,
        },
      ],
      recordingStartedAt: first,
      lastSampleAt: second,
    });
  });

  it('deletes samples older than the retention cutoff when recording', () => {
    const { db, service } = makeDb({ retentionDays: 10 });
    const oldAt = iso(5, 12);
    const recentAt = iso(20, 12);
    service.record(
      snapshot(oldAt, [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 10,
          }),
        ]),
      ]),
    );

    const count = () =>
      Number(
        (
          db.prepare('SELECT COUNT(*) AS count FROM usage_quota_samples').get() as {
            count: number | bigint;
          }
        ).count,
      );
    expect(count()).toBe(0);

    service.record(
      snapshot(recentAt, [
        providerUsage('codex', [
          usageWindow({
            id: 'primary',
            unit: 'requests',
            percentRemaining: null,
            used: 20,
          }),
        ]),
      ]),
    );
    expect(count()).toBe(1);

    const result = readHistory(service, localDay(1), localDay(30));
    expect(result.rows.map((row) => row.day)).toEqual([localDay(20)]);
    expect(result.recordingStartedAt).toBe(recentAt);
    expect(result.lastSampleAt).toBe(recentAt);
  });

  it('returns null recording timestamps when no samples exist', () => {
    const { service } = makeDb();
    expect(readHistory(service, localDay(1), localDay(30))).toEqual({
      from: localDay(1),
      to: localDay(30),
      rows: [],
      recordingStartedAt: null,
      lastSampleAt: null,
    });
  });
});

describe('UsageQuotaHistoryService polling', () => {
  it('reads after the initial delay, never piles up concurrent reads and stops on close', async () => {
    vi.useFakeTimers();
    const { service } = makeDb({ initialDelayMs: 1_000, intervalMs: 5_000 });
    const snap = snapshot(iso(5, 12), [
      providerUsage('codex', [
        usageWindow({
          id: 'primary',
          unit: 'requests',
          percentRemaining: null,
          used: 10,
        }),
      ]),
    ]);
    const pending: Array<{
      resolve: (value: UsageSnapshot) => void;
      reject: (error: Error) => void;
    }> = [];
    const read = vi.fn(
      () =>
        new Promise<UsageSnapshot>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    );

    service.start(read);
    expect(read).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(1);

    // The first read is still pending; intervals pass without piling up reads.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(read).toHaveBeenCalledTimes(1);

    pending[0]?.resolve(snap);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(2);

    // A failed read is swallowed and the next interval tries again.
    pending[1]?.reject(new Error('read failed'));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(3);

    pending[2]?.resolve(snap);
    await Promise.resolve();
    service.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(3);
  });
});
