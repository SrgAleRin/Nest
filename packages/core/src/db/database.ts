import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { migrations } from './migrations.js';
import { nowIso } from '@nest/shared';

/**
 * What the services use of the database. `prepare` returns a cached statement
 * when the connection was opened by `openDatabase`, so a hot path does not parse
 * its SQL again on every call.
 */
export interface Db {
  prepare(sql: string): StatementSync;
  exec(sql: string): void;
  close(): void;
}

/** Statements kept per connection; the SQL texts of the services are a fixed, small set. */
export const STATEMENT_CACHE_LIMIT = 128;

export function openDatabase(dbPath: string): Db {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  // WAL plus NORMAL keeps a commit durable across an app crash (only an OS
  // crash may lose the last transactions) and skips the per-commit fsync of
  // FULL, which the per-session status writes would pay for constantly.
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  // Every service calls `prepare` on each call; caching by SQL text keeps the
  // parse cost out of the hot paths instead of every service growing its own map.
  const statements = new Map<string, StatementSync>();
  return {
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    prepare: (sql) => {
      const cached = statements.get(sql);
      if (cached !== undefined) return cached;
      const statement = db.prepare(sql);
      // Bounded like the other module caches: evict the oldest inserted entry.
      if (statements.size >= STATEMENT_CACHE_LIMIT) {
        const oldest = statements.keys().next();
        if (!oldest.done) statements.delete(oldest.value);
      }
      statements.set(sql, statement);
      return statement;
    },
  };
}

export function migrate(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    (db.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: number }>).map(
      (row) => row.id,
    ),
  );

  for (const migration of migrations) {
    if (applied.has(migration.id)) continue;
    db.exec('BEGIN');
    try {
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)').run(
        migration.id,
        migration.name,
        nowIso(),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(
        `Migration ${migration.id} (${migration.name}) failed: ${(error as Error).message}`,
      );
    }
  }
}
