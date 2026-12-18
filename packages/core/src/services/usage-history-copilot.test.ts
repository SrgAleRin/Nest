import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { copilotUsageSource } from './usage-history-copilot.js';
import type { UsageSourceFile, UsageSourceOptions } from './usage-history-types.js';

const SCHEMA = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  cwd TEXT,
  repository TEXT,
  host_type TEXT,
  branch TEXT,
  summary TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE assistant_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_index INTEGER,
  agent_id TEXT,
  parent_tool_call_id TEXT,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  reasoning_tokens INTEGER,
  total_nano_aiu INTEGER,
  request_multiplier REAL,
  duration_ms INTEGER,
  time_to_first_token_ms INTEGER,
  inter_token_latency_ms INTEGER,
  initiator TEXT,
  api_endpoint TEXT,
  reasoning_effort TEXT,
  finish_reason TEXT,
  content_filter_triggered INTEGER,
  token_details_json TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
`;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nest-usage-copilot-'));
  tempDirs.push(dir);
  return dir;
}

function dbPathFor(homeDir: string): string {
  return path.join(homeDir, '.copilot', 'session-store.db');
}

function optionsFor(homeDir: string): UsageSourceOptions {
  return { homeDir, env: {}, now: () => new Date() };
}

function openFixture(homeDir: string, schema: string = SCHEMA): DatabaseSync {
  const dbPath = dbPathFor(homeDir);
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(schema);
  return db;
}

function usageFileFor(homeDir: string): UsageSourceFile {
  const dbPath = dbPathFor(homeDir);
  const stats = statSync(dbPath);
  return { path: dbPath, size: stats.size, mtimeMs: stats.mtimeMs };
}

interface EventInput {
  sessionId: string;
  model: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  createdAt?: string | number | null;
}

function insertEvent(db: DatabaseSync, event: EventInput): void {
  db.prepare(
    `INSERT INTO assistant_usage_events (
       session_id, model, input_tokens, output_tokens, cache_read_tokens,
       cache_write_tokens, reasoning_tokens, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.sessionId,
    event.model,
    event.inputTokens ?? null,
    event.outputTokens ?? null,
    event.cacheReadTokens ?? null,
    event.cacheWriteTokens ?? null,
    event.reasoningTokens ?? null,
    event.createdAt === undefined ? null : event.createdAt,
  );
}

function expectedLocalDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

describe('copilotUsageSource', () => {
  it('sums events per day, model and project and subtracts cached input', async () => {
    const homeDir = tempHome();
    const db = openFixture(homeDir);
    try {
      db.prepare('INSERT INTO sessions (id, cwd) VALUES (?, ?)').run('s1', 'C:\\work\\alpha');
      db.prepare('INSERT INTO sessions (id, cwd) VALUES (?, ?)').run('s2', 'C:\\work\\beta');
      insertEvent(db, {
        sessionId: 's1',
        model: 'gpt-4.1',
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 400,
        cacheWriteTokens: 20,
        reasoningTokens: 30,
        createdAt: '2026-06-10 12:00:00',
      });
      insertEvent(db, {
        sessionId: 's1',
        model: 'gpt-4.1',
        inputTokens: 500,
        outputTokens: 50,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        reasoningTokens: 5,
        createdAt: '2026-06-10 13:00:00',
      });
      insertEvent(db, {
        sessionId: 's2',
        model: 'claude-opus-4.1',
        inputTokens: 200,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 10,
        reasoningTokens: 0,
        createdAt: '2026-06-10 12:00:00',
      });
    } finally {
      db.close();
    }

    const result = await copilotUsageSource.parse(usageFileFor(homeDir), optionsFor(homeDir));
    const day = expectedLocalDay(new Date(Date.UTC(2026, 5, 10, 12, 0, 0)));
    expect(result.slices).toEqual([
      {
        day,
        model: 'claude-opus-4.1',
        project: 'C:\\work\\beta',
        inputTokens: 200,
        cachedInputTokens: 0,
        cacheWriteTokens: 10,
        outputTokens: 20,
        reasoningTokens: 0,
      },
      {
        day,
        model: 'gpt-4.1',
        project: 'C:\\work\\alpha',
        inputTokens: 1000,
        cachedInputTokens: 500,
        cacheWriteTokens: 20,
        outputTokens: 150,
        reasoningTokens: 35,
      },
    ]);
  });

  it('maps SQLite UTC timestamps to the local calendar day of that instant', async () => {
    const homeDir = tempHome();
    const db = openFixture(homeDir);
    try {
      db.prepare('INSERT INTO sessions (id, cwd) VALUES (?, ?)').run('s1', '/work/repo');
      insertEvent(db, {
        sessionId: 's1',
        model: 'gpt-4.1',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        createdAt: '2026-12-01 23:30:00',
      });
    } finally {
      db.close();
    }

    const result = await copilotUsageSource.parse(usageFileFor(homeDir), optionsFor(homeDir));
    expect(result.slices).toHaveLength(1);
    expect(result.slices[0]?.day).toBe(
      expectedLocalDay(new Date(Date.UTC(2026, 11, 1, 23, 30, 0))),
    );
  });

  it('skips unusable rows and treats NULL cache_read_tokens as zero', async () => {
    const homeDir = tempHome();
    const db = openFixture(homeDir);
    try {
      db.prepare('INSERT INTO sessions (id, cwd) VALUES (?, ?)').run('s1', '/work/repo');
      insertEvent(db, {
        sessionId: 's1',
        model: 'good-model',
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        createdAt: '2026-06-10 12:00:00',
      });
      insertEvent(db, {
        sessionId: 's1',
        model: 'null-created-at',
        inputTokens: 100,
        outputTokens: 10,
        createdAt: null,
      });
      insertEvent(db, {
        sessionId: 's1',
        model: 'bad-created-at',
        inputTokens: 100,
        outputTokens: 10,
        createdAt: 'not-a-date',
      });
      insertEvent(db, {
        sessionId: 's1',
        model: 'no-tokens',
        inputTokens: null,
        outputTokens: null,
        createdAt: '2026-06-10 12:00:00',
      });
    } finally {
      db.close();
    }

    const result = await copilotUsageSource.parse(usageFileFor(homeDir), optionsFor(homeDir));
    expect(result.slices).toEqual([
      {
        day: expectedLocalDay(new Date(Date.UTC(2026, 5, 10, 12, 0, 0))),
        model: 'good-model',
        project: '/work/repo',
        inputTokens: 100,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 10,
        reasoningTokens: 0,
      },
    ]);
  });

  it('returns no slices when the events table is missing', async () => {
    const homeDir = tempHome();
    const db = openFixture(homeDir, 'CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT);');
    db.close();

    const result = await copilotUsageSource.parse(usageFileFor(homeDir), optionsFor(homeDir));
    expect(result).toEqual({ slices: [] });
  });

  it('treats a missing store as empty for discover and parse', async () => {
    const homeDir = tempHome();
    const missing: UsageSourceFile = {
      path: dbPathFor(homeDir),
      size: 0,
      mtimeMs: 0,
    };

    await expect(copilotUsageSource.discover(optionsFor(homeDir))).resolves.toEqual([]);
    await expect(copilotUsageSource.parse(missing, optionsFor(homeDir))).resolves.toEqual({
      slices: [],
    });
  });

  it('returns no slices for a file that is not a database', async () => {
    const homeDir = tempHome();
    const dbPath = dbPathFor(homeDir);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    writeFileSync(dbPath, 'this is plain text, not a sqlite database');

    const result = await copilotUsageSource.parse(usageFileFor(homeDir), optionsFor(homeDir));
    expect(result).toEqual({ slices: [] });
  });

  it('folds the WAL sidecar into the discovered file size', async () => {
    const homeDir = tempHome();
    const db = openFixture(homeDir);
    db.close();
    const dbPath = dbPathFor(homeDir);

    const before = await copilotUsageSource.discover(optionsFor(homeDir));
    expect(before).toHaveLength(1);
    expect(before[0]?.path).toBe(dbPath);
    const sizeBefore = before[0]?.size ?? 0;

    writeFileSync(`${dbPath}-wal`, 'x'.repeat(256));

    const after = await copilotUsageSource.discover(optionsFor(homeDir));
    expect(after).toHaveLength(1);
    expect(after[0]?.path).toBe(dbPath);
    expect(after[0]?.size).toBeGreaterThan(sizeBefore);
  });
});
