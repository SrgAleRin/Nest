import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsageHistorySchema } from '@nest/shared';
import type { UsageSourceId } from '@nest/shared';
import { migrate, openDatabase, type Db } from '../db/database.js';
import { migrations } from '../db/migrations.js';
import {
  DEFAULT_USAGE_HISTORY_CONTINUE_DELAY_MS,
  DEFAULT_USAGE_HISTORY_INITIAL_DELAY_MS,
  DEFAULT_USAGE_HISTORY_INTERVAL_MS,
  UsageHistoryService,
} from './usage-history.js';
import type { UsageSlice, UsageSource, UsageSourceOptions } from './usage-history-types.js';

interface FakeFile {
  size: number;
  mtimeMs: number;
  slices: UsageSlice[];
}

function createFakeSource(id: UsageSourceId, files: Map<string, FakeFile>) {
  const parseCounts = new Map<string, number>();
  const source: UsageSource = {
    id,
    async discover() {
      return [...files.entries()].map(([path, file]) => ({
        path,
        size: file.size,
        mtimeMs: file.mtimeMs,
      }));
    },
    async parse(file) {
      parseCounts.set(file.path, (parseCounts.get(file.path) ?? 0) + 1);
      const entry = files.get(file.path);
      return { slices: entry ? entry.slices : [] };
    },
  };
  return {
    source,
    parseCounts,
    totalParses: () => [...parseCounts.values()].reduce((sum, count) => sum + count, 0),
  };
}

function makeSlice(overrides: Partial<UsageSlice> & { day: string }): UsageSlice {
  return {
    model: 'gpt-5',
    project: 'alpha',
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  };
}

function makeOptions(now: () => Date): UsageSourceOptions {
  return { homeDir: '/home/test', env: {}, now };
}

function openMemoryDb(): Db {
  const db = openDatabase(':memory:');
  migrate(db);
  return db;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('UsageHistoryService', () => {
  it('parses each discovered file once and skips unchanged files on the next scan', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      [
        '/sessions/a.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [makeSlice({ day: '2026-06-15', inputTokens: 5, outputTokens: 3 })],
        },
      ],
      [
        '/sessions/b.jsonl',
        {
          size: 20,
          mtimeMs: 200,
          slices: [makeSlice({ day: '2026-06-15', inputTokens: 7, outputTokens: 1 })],
        },
      ],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
    });

    try {
      expect(await service.refresh()).toEqual({ pending: 0 });
      expect(fake.totalParses()).toBe(2);
      expect(fake.parseCounts.get('/sessions/a.jsonl')).toBe(1);
      expect(fake.parseCounts.get('/sessions/b.jsonl')).toBe(1);

      expect(await service.refresh()).toEqual({ pending: 0 });
      expect(fake.totalParses()).toBe(2);
    } finally {
      service.close();
      db.close();
    }
  });

  it('re-parses a changed file and replaces its old rows', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      [
        '/sessions/a.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [makeSlice({ day: '2026-06-15', inputTokens: 5, outputTokens: 3 })],
        },
      ],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
    });

    try {
      await service.refresh();
      files.set('/sessions/a.jsonl', {
        size: 25,
        mtimeMs: 300,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 11, outputTokens: 4 })],
      });

      expect(await service.refresh()).toEqual({ pending: 0 });
      expect(fake.parseCounts.get('/sessions/a.jsonl')).toBe(2);

      const history = service.query({ from: '2026-06-01', to: '2026-06-30' });
      expect(history.rows).toHaveLength(1);
      expect(history.rows[0]).toMatchObject({
        day: '2026-06-15',
        inputTokens: 11,
        outputTokens: 4,
        totalTokens: 15,
        sessions: 1,
      });
      expect(history.totals).toMatchObject({ inputTokens: 11, outputTokens: 4, sessions: 1 });
    } finally {
      service.close();
      db.close();
    }
  });

  it('keeps aggregates of a file that disappeared from disk', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      [
        '/sessions/a.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [makeSlice({ day: '2026-06-15', inputTokens: 5 })],
        },
      ],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
    });

    try {
      await service.refresh();
      files.delete('/sessions/a.jsonl');
      expect(await service.refresh()).toEqual({ pending: 0 });

      const history = service.query({ from: '2026-06-01', to: '2026-06-30' });
      expect(history.rows).toHaveLength(1);
      expect(history.rows[0]).toMatchObject({ day: '2026-06-15', inputTokens: 5, sessions: 1 });
    } finally {
      service.close();
      db.close();
    }
  });

  it('records a file with zero slices and does not parse it again', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      ['/sessions/empty.jsonl', { size: 1, mtimeMs: 100, slices: [] }],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
    });

    try {
      await service.refresh();
      const recorded = db
        .prepare('SELECT path, source FROM usage_files WHERE path = ?')
        .get('/sessions/empty.jsonl') as { path: string; source: string } | undefined;
      expect(recorded).toEqual({ path: '/sessions/empty.jsonl', source: 'codex' });

      await service.refresh();
      expect(fake.parseCounts.get('/sessions/empty.jsonl')).toBe(1);

      const history = service.query({ from: '2026-06-01', to: '2026-06-30' });
      expect(history.rows).toEqual([]);
      expect(history.totals).toEqual({
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        sessions: 0,
      });
    } finally {
      service.close();
      db.close();
    }
  });

  it('skips an all-zero slice next to a non-zero slice on the same day', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      [
        '/sessions/mixed.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [
            makeSlice({ day: '2026-06-15', model: 'claude-opus-5.5' }),
            makeSlice({
              day: '2026-06-15',
              model: 'gpt-5',
              inputTokens: 5,
              outputTokens: 3,
            }),
          ],
        },
      ],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
    });

    try {
      await service.refresh();

      const history = UsageHistorySchema.parse(
        service.query({
          from: '2026-06-01',
          to: '2026-06-30',
          groupBy: ['day', 'model'],
        }),
      );
      expect(history.rows).toEqual([
        {
          day: '2026-06-15',
          source: null,
          model: 'gpt-5',
          project: null,
          inputTokens: 5,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 3,
          reasoningTokens: 0,
          totalTokens: 8,
          sessions: 1,
        },
      ]);
    } finally {
      service.close();
      db.close();
    }
  });

  it('records a file whose only slice is all-zero and does not parse it again', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      [
        '/sessions/zero.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [makeSlice({ day: '2026-06-15', model: 'claude-opus-5.5' })],
        },
      ],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
    });

    try {
      await service.refresh();
      const history = UsageHistorySchema.parse(
        service.query({ from: '2026-06-01', to: '2026-06-30' }),
      );
      expect(history.rows).toEqual([]);
      expect(history.totals.sessions).toBe(0);

      await service.refresh();
      expect(fake.parseCounts.get('/sessions/zero.jsonl')).toBe(1);
    } finally {
      service.close();
      db.close();
    }
  });

  it('groups only by the requested dimensions and sums tokens correctly', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const codexFiles = new Map<string, FakeFile>([
      [
        '/codex/a.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [
            makeSlice({
              day: '2026-06-01',
              model: 'gpt-5',
              project: 'alpha',
              inputTokens: 10,
              cachedInputTokens: 5,
              cacheWriteTokens: 2,
              outputTokens: 20,
              reasoningTokens: 4,
            }),
            makeSlice({
              day: '2026-06-01',
              model: '',
              project: '',
              inputTokens: 1,
              outputTokens: 1,
            }),
          ],
        },
      ],
    ]);
    const piFiles = new Map<string, FakeFile>([
      [
        '/pi/a.jsonl',
        {
          size: 20,
          mtimeMs: 200,
          slices: [
            makeSlice({
              day: '2026-06-01',
              model: 'gpt-5',
              project: 'alpha',
              inputTokens: 100,
              cachedInputTokens: 10,
              outputTokens: 50,
              reasoningTokens: 10,
            }),
            makeSlice({
              day: '2026-06-02',
              model: 'other',
              project: 'beta',
              inputTokens: 7,
              outputTokens: 3,
            }),
          ],
        },
      ],
    ]);
    const codex = createFakeSource('codex', codexFiles);
    const pi = createFakeSource('pi', piFiles);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [codex.source, pi.source],
    });

    try {
      await service.refresh();

      const byDay = UsageHistorySchema.parse(
        service.query({ from: '2026-06-01', to: '2026-06-02' }),
      );
      expect(byDay.groupBy).toEqual(['day']);
      expect(byDay.rows).toEqual([
        {
          day: '2026-06-01',
          source: null,
          model: null,
          project: null,
          inputTokens: 111,
          cachedInputTokens: 15,
          cacheWriteTokens: 2,
          outputTokens: 71,
          reasoningTokens: 14,
          totalTokens: 199,
          sessions: 2,
        },
        {
          day: '2026-06-02',
          source: null,
          model: null,
          project: null,
          inputTokens: 7,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 3,
          reasoningTokens: 0,
          totalTokens: 10,
          sessions: 1,
        },
      ]);
      expect(byDay.totals).toEqual({
        inputTokens: 118,
        cachedInputTokens: 15,
        cacheWriteTokens: 2,
        outputTokens: 74,
        reasoningTokens: 14,
        totalTokens: 209,
        sessions: 2,
      });

      const bySourceModel = UsageHistorySchema.parse(
        service.query({
          from: '2026-06-01',
          to: '2026-06-02',
          groupBy: ['source', 'model', 'source'],
        }),
      );
      expect(bySourceModel.groupBy).toEqual(['source', 'model']);
      expect(bySourceModel.rows).toEqual([
        {
          day: null,
          source: 'codex',
          model: null,
          project: null,
          inputTokens: 1,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 1,
          reasoningTokens: 0,
          totalTokens: 2,
          sessions: 1,
        },
        {
          day: null,
          source: 'codex',
          model: 'gpt-5',
          project: null,
          inputTokens: 10,
          cachedInputTokens: 5,
          cacheWriteTokens: 2,
          outputTokens: 20,
          reasoningTokens: 4,
          totalTokens: 37,
          sessions: 1,
        },
        {
          day: null,
          source: 'pi',
          model: 'gpt-5',
          project: null,
          inputTokens: 100,
          cachedInputTokens: 10,
          cacheWriteTokens: 0,
          outputTokens: 50,
          reasoningTokens: 10,
          totalTokens: 160,
          sessions: 1,
        },
        {
          day: null,
          source: 'pi',
          model: 'other',
          project: null,
          inputTokens: 7,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 3,
          reasoningTokens: 0,
          totalTokens: 10,
          sessions: 1,
        },
      ]);

      const byProject = UsageHistorySchema.parse(
        service.query({ from: '2026-06-01', to: '2026-06-02', groupBy: ['project'] }),
      );
      expect(byProject.rows).toEqual([
        {
          day: null,
          source: null,
          model: null,
          project: null,
          inputTokens: 1,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 1,
          reasoningTokens: 0,
          totalTokens: 2,
          sessions: 1,
        },
        {
          day: null,
          source: null,
          model: null,
          project: 'alpha',
          inputTokens: 110,
          cachedInputTokens: 15,
          cacheWriteTokens: 2,
          outputTokens: 70,
          reasoningTokens: 14,
          totalTokens: 197,
          sessions: 2,
        },
        {
          day: null,
          source: null,
          model: null,
          project: 'beta',
          inputTokens: 7,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 3,
          reasoningTokens: 0,
          totalTokens: 10,
          sessions: 1,
        },
      ]);

      const empty = UsageHistorySchema.parse(
        service.query({ from: '2030-01-01', to: '2030-01-02' }),
      );
      expect(empty.rows).toEqual([]);
      expect(empty.totals).toEqual({
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        sessions: 0,
      });
    } finally {
      service.close();
      db.close();
    }
  });

  it('stops on the budget and reports indexing until a complete pass', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>();
    for (let index = 0; index < 20; index += 1) {
      files.set(`/sessions/${String(index).padStart(2, '0')}.jsonl`, {
        size: 10 + index,
        mtimeMs: 100 + index,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 1 })],
      });
    }
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
      batchSize: 5,
    });

    try {
      const partial = await service.refresh({ budgetMs: 0 });
      expect(partial.pending).toBeGreaterThan(0);

      const during = service.query({ from: '2026-06-01', to: '2026-06-30' });
      expect(during.indexing).toBe(true);
      expect(during.scannedAt).toBeNull();

      const complete = await service.refresh();
      expect(complete.pending).toBe(0);

      const after = service.query({ from: '2026-06-01', to: '2026-06-30' });
      expect(after.indexing).toBe(false);
      expect(after.scannedAt).toBe(now.toISOString());
      expect(fake.totalParses()).toBe(20);
    } finally {
      service.close();
      db.close();
    }
  });

  it('reports whether a complete scan has finished', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>();
    for (let index = 0; index < 10; index += 1) {
      files.set(`/sessions/${String(index).padStart(2, '0')}.jsonl`, {
        size: 10 + index,
        mtimeMs: 100 + index,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 1 })],
      });
    }
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
      batchSize: 5,
    });

    try {
      expect(service.hasScanned()).toBe(false);

      const partial = await service.refresh({ budgetMs: 0 });
      expect(partial.pending).toBeGreaterThan(0);
      expect(service.hasScanned()).toBe(false);

      const complete = await service.refresh();
      expect(complete.pending).toBe(0);
      expect(service.hasScanned()).toBe(true);
    } finally {
      service.close();
      db.close();
    }
  });

  it('re-discovers the sources for a manual refresh while a pass is pending', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>();
    for (let index = 0; index < 10; index += 1) {
      files.set(`/sessions/${String(index).padStart(2, '0')}.jsonl`, {
        size: 10 + index,
        mtimeMs: 100 + index,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 1 })],
      });
    }
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
      batchSize: 2,
    });

    try {
      // A budget-limited pass leaves a tail behind.
      const partial = await service.refresh({ budgetMs: 0 });
      expect(partial.pending).toBeGreaterThan(0);

      // A session file appears after that discovery ran.
      files.set('/sessions/new.jsonl', {
        size: 99,
        mtimeMs: 999,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 3 })],
      });

      // A follow-up pass continues the tail, so it cannot know about the file.
      const resumed = await service.refresh({ budgetMs: 0 });
      expect(resumed.pending).toBeGreaterThan(0);
      expect(fake.parseCounts.get('/sessions/new.jsonl')).toBeUndefined();

      // The manual refresh walks the sources again and indexes it.
      await service.refresh({ budgetMs: 0, rediscover: true });
      expect(fake.parseCounts.get('/sessions/new.jsonl')).toBe(1);
    } finally {
      service.close();
      db.close();
    }
  });

  it('applies retention only at the end of a complete pass', async () => {
    const db = openMemoryDb();
    let now = new Date(2026, 0, 1, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      [
        '/sessions/kept.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [makeSlice({ day: '2026-01-01', inputTokens: 5 })],
        },
      ],
      [
        '/sessions/gone.jsonl',
        {
          size: 20,
          mtimeMs: 200,
          slices: [makeSlice({ day: '2026-01-01', inputTokens: 7 })],
        },
      ],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
      retentionDays: 100,
    });

    try {
      await service.refresh();
      files.delete('/sessions/gone.jsonl');
      now = new Date(2026, 0, 1 + 150, 12, 0, 0);
      expect(await service.refresh()).toEqual({ pending: 0 });

      const daily = db.prepare('SELECT COUNT(*) AS count FROM usage_daily').get() as {
        count: number | bigint;
      };
      expect(Number(daily.count)).toBe(0);

      const stored = (
        db.prepare('SELECT path FROM usage_files ORDER BY path').all() as unknown as Array<{
          path: string;
        }>
      ).map((row) => row.path);
      expect(stored).toEqual(['/sessions/kept.jsonl']);
    } finally {
      service.close();
      db.close();
    }
  });

  it('returns today totals for one source and null when there are none', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const codexFiles = new Map<string, FakeFile>([
      [
        '/codex/a.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [
            makeSlice({
              day: '2026-06-15',
              inputTokens: 5,
              cachedInputTokens: 1,
              cacheWriteTokens: 2,
              outputTokens: 3,
              reasoningTokens: 1,
            }),
            makeSlice({ day: '2026-06-14', inputTokens: 100 }),
          ],
        },
      ],
    ]);
    const piFiles = new Map<string, FakeFile>([
      [
        '/pi/a.jsonl',
        {
          size: 20,
          mtimeMs: 200,
          slices: [makeSlice({ day: '2026-06-15', inputTokens: 8, outputTokens: 2 })],
        },
      ],
    ]);
    const claudeFiles = new Map<string, FakeFile>([
      [
        '/claude/a.jsonl',
        {
          size: 30,
          mtimeMs: 300,
          slices: [makeSlice({ day: '2026-06-14', inputTokens: 9 })],
        },
      ],
    ]);
    const codex = createFakeSource('codex', codexFiles);
    const pi = createFakeSource('pi', piFiles);
    const claude = createFakeSource('claude', claudeFiles);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [codex.source, pi.source, claude.source],
    });

    try {
      await service.refresh();

      expect(service.today('codex')).toEqual({
        inputTokens: 5,
        cachedInputTokens: 1,
        cacheWriteTokens: 2,
        outputTokens: 3,
        reasoningTokens: 1,
        totalTokens: 11,
        sessions: 1,
      });
      expect(service.today('pi')).toEqual({
        inputTokens: 8,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 2,
        reasoningTokens: 0,
        totalTokens: 10,
        sessions: 1,
      });
      expect(service.today('claude')).toBeNull();
      expect(service.today('copilot')).toBeNull();
    } finally {
      service.close();
      db.close();
    }
  });

  it('stops the timers on close', async () => {
    vi.useFakeTimers();
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const discover = vi.fn(async () => []);
    const source: UsageSource = {
      id: 'codex',
      discover,
      parse: async () => ({ slices: [] }),
    };
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [source],
      initialDelayMs: 1_000,
      intervalMs: 10_000,
    });

    try {
      service.start();
      service.close();
      await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
      expect(discover).not.toHaveBeenCalled();
    } finally {
      service.close();
      db.close();
    }
  });

  it('waits the default 25 seconds before the first background scan', async () => {
    vi.useFakeTimers();
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const discover = vi.fn(async () => []);
    const source: UsageSource = {
      id: 'codex',
      discover,
      parse: async () => ({ slices: [] }),
    };
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [source],
    });

    try {
      expect(DEFAULT_USAGE_HISTORY_INITIAL_DELAY_MS).toBe(25_000);
      service.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(discover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(discover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(discover).toHaveBeenCalledTimes(1);
    } finally {
      service.close();
      db.close();
    }
  });

  it('waits the default hour before the next background scan', async () => {
    vi.useFakeTimers();
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const discover = vi.fn(async () => []);
    const source: UsageSource = {
      id: 'codex',
      discover,
      parse: async () => ({ slices: [] }),
    };
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [source],
      initialDelayMs: 1_000,
    });

    try {
      service.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(discover).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60 * 60_000 - 1_000 - 1);
      expect(discover).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(discover).toHaveBeenCalledTimes(2);
    } finally {
      service.close();
      db.close();
    }
  });

  it('finds a file that appeared after a complete scan', async () => {
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>([
      [
        '/sessions/a.jsonl',
        {
          size: 10,
          mtimeMs: 100,
          slices: [makeSlice({ day: '2026-06-15', inputTokens: 5 })],
        },
      ],
    ]);
    const fake = createFakeSource('codex', files);
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
    });

    try {
      expect(await service.refresh()).toEqual({ pending: 0 });
      expect(fake.parseCounts.get('/sessions/a.jsonl')).toBe(1);

      files.set('/sessions/b.jsonl', {
        size: 20,
        mtimeMs: 200,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 7 })],
      });

      expect(await service.refresh()).toEqual({ pending: 0 });
      expect(fake.parseCounts.get('/sessions/b.jsonl')).toBe(1);
      expect(fake.parseCounts.get('/sessions/a.jsonl')).toBe(1);
    } finally {
      service.close();
      db.close();
    }
  });

  it('exports the hourly default', () => {
    expect(DEFAULT_USAGE_HISTORY_INTERVAL_MS).toBe(60 * 60_000);
  });

  it('continues background passes until pending reaches zero and stops on close', async () => {
    vi.useFakeTimers();
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>();
    for (let index = 0; index < 3; index += 1) {
      files.set(`/sessions/${String(index).padStart(2, '0')}.jsonl`, {
        size: 10 + index,
        mtimeMs: 100 + index,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 1 })],
      });
    }
    const fake = createFakeSource('codex', files);
    const discover = vi.spyOn(fake.source, 'discover');
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
      initialDelayMs: 1_000,
      intervalMs: 60 * 60_000,
      batchSize: 1,
      backgroundBudgetMs: 0,
      continueDelayMs: DEFAULT_USAGE_HISTORY_CONTINUE_DELAY_MS,
    });

    try {
      service.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake.totalParses()).toBe(1);
      expect(service.query({ from: '2026-06-01', to: '2026-06-30' }).indexing).toBe(true);

      // Nothing happens before the continue delay elapses.
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fake.totalParses()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(fake.totalParses()).toBe(2);

      await vi.advanceTimersByTimeAsync(DEFAULT_USAGE_HISTORY_CONTINUE_DELAY_MS);
      expect(fake.totalParses()).toBe(3);

      const history = service.query({ from: '2026-06-01', to: '2026-06-30' });
      expect(history.indexing).toBe(false);
      expect(history.scannedAt).toBe(now.toISOString());

      // Complete: no further background pass is scheduled.
      await vi.advanceTimersByTimeAsync(60_000);
      // The follow-up passes continue the pending list, so discovery runs once.
      expect(discover).toHaveBeenCalledTimes(1);
    } finally {
      service.close();
      db.close();
    }
  });

  it('cancels a pending continue timer on close', async () => {
    vi.useFakeTimers();
    const db = openMemoryDb();
    const now = new Date(2026, 5, 15, 12, 0, 0);
    const files = new Map<string, FakeFile>();
    for (let index = 0; index < 4; index += 1) {
      files.set(`/sessions/${String(index).padStart(2, '0')}.jsonl`, {
        size: 10 + index,
        mtimeMs: 100 + index,
        slices: [makeSlice({ day: '2026-06-15', inputTokens: 1 })],
      });
    }
    const fake = createFakeSource('codex', files);
    const discover = vi.spyOn(fake.source, 'discover');
    const service = new UsageHistoryService(db, {
      ...makeOptions(() => now),
      sources: [fake.source],
      initialDelayMs: 1_000,
      intervalMs: 60 * 60_000,
      batchSize: 1,
      backgroundBudgetMs: 0,
      continueDelayMs: DEFAULT_USAGE_HISTORY_CONTINUE_DELAY_MS,
    });

    try {
      service.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fake.totalParses()).toBe(1);

      service.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(discover).toHaveBeenCalledTimes(1);
      expect(fake.totalParses()).toBe(1);
    } finally {
      service.close();
      db.close();
    }
  });

  it('registers migration 25 and creates both usage tables', () => {
    const migration = migrations.find((candidate) => candidate.id === 25);
    expect(migration?.name).toBe('usage_history');

    const db = openMemoryDb();
    try {
      const tables = (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as unknown as Array<{ name: string }>
      ).map((row) => row.name);
      expect(tables).toEqual(expect.arrayContaining(['usage_files', 'usage_daily']));
    } finally {
      db.close();
    }
  });
});
