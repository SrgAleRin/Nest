import { stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  UsageFileUsage,
  UsageSlice,
  UsageSource,
  UsageSourceFile,
  UsageSourceOptions,
} from './usage-history-types.js';
import { asRecord, num, text } from './usage-net.js';

const SQLITE_UTC = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Local calendar day of an instant, independent of the host time zone. */
function localDay(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseCreatedAt(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value !== 'string') return null;

  const match = SQLITE_UTC.exec(value);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (Number.isNaN(date.getTime())) return null;
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day ||
      date.getUTCHours() !== hour ||
      date.getUTCMinutes() !== minute ||
      date.getUTCSeconds() !== second
    ) {
      return null;
    }
    return date;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function discover(options: UsageSourceOptions): Promise<UsageSourceFile[]> {
  const dbPath = path.join(options.homeDir, '.copilot', 'session-store.db');
  const walPath = `${dbPath}-wal`;
  try {
    const db = await stat(dbPath);
    let wal: Awaited<ReturnType<typeof stat>> | null = null;
    try {
      wal = await stat(walPath);
    } catch {
      wal = null;
    }
    return [
      {
        path: dbPath,
        // Copilot writes in WAL mode, so rows may live only in the sidecar file.
        size: db.size + (wal?.size ?? 0),
        mtimeMs: Math.max(db.mtimeMs, wal?.mtimeMs ?? 0),
      },
    ];
  } catch {
    return [];
  }
}

async function parse(file: UsageSourceFile, _options: UsageSourceOptions): Promise<UsageFileUsage> {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(file.path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000');
    } catch {
      // Best effort: the query below still runs without the timeout.
    }

    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'assistant_usage_events'",
      )
      .get();
    if (!table) return { slices: [] };

    const rows = db
      .prepare(
        `SELECT e.model AS model,
                e.input_tokens AS inputTokens,
                e.output_tokens AS outputTokens,
                e.cache_read_tokens AS cacheRead,
                e.cache_write_tokens AS cacheWrite,
                e.reasoning_tokens AS reasoning,
                e.created_at AS createdAt,
                s.cwd AS cwd
         FROM assistant_usage_events e
         LEFT JOIN sessions s ON s.id = e.session_id`,
      )
      .all();

    const byKey = new Map<string, UsageSlice>();
    for (const raw of rows) {
      const row = asRecord(raw);
      if (!row) continue;

      const createdAt = parseCreatedAt(row.createdAt);
      if (!createdAt) continue;

      const inputRaw = num(row.inputTokens);
      const outputRaw = num(row.outputTokens);
      if (inputRaw === null && outputRaw === null) continue;

      const input = inputRaw ?? 0;
      const output = outputRaw ?? 0;
      const cacheRead = num(row.cacheRead) ?? 0;
      const cacheWrite = num(row.cacheWrite) ?? 0;
      const reasoning = num(row.reasoning) ?? 0;
      const model = text(row.model) ?? '';
      const project = text(row.cwd) ?? '';
      const day = localDay(createdAt);

      const key = `${day}\u0000${model}\u0000${project}`;
      let slice = byKey.get(key);
      if (!slice) {
        slice = {
          day,
          model,
          project,
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        };
        byKey.set(key, slice);
      }
      // Copilot reports prompt tokens including the cached ones — unverified,
      // because the table was empty on the build machine; keep the uncached
      // remainder so inputTokens matches the other sources.
      slice.inputTokens += Math.max(0, input - cacheRead);
      slice.cachedInputTokens += cacheRead;
      slice.cacheWriteTokens += cacheWrite;
      slice.outputTokens += output;
      slice.reasoningTokens += reasoning;
    }

    const slices = [...byKey.values()].sort(
      (a, b) =>
        compareText(a.day, b.day) ||
        compareText(a.model, b.model) ||
        compareText(a.project, b.project),
    );
    return { slices };
  } catch {
    return { slices: [] };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Closing a failed or already-broken handle must not make parse throw.
      }
    }
  }
}

export const copilotUsageSource: UsageSource = { id: 'copilot', discover, parse };
