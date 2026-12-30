import { randomUUID } from 'node:crypto';
import { DbConnectionSaveSchema, nowIso, type DbConnectionSaveInput } from '@nest/shared';
import { NestError } from '../errors.js';
import type { Db } from '../db/database.js';

/** A configured server. `kind` mirrors `DbKind` in shared. */
export interface DbConnectionRecord {
  id: string;
  name: string;
  kind: 'postgres' | 'mysql' | 'mssql';
  host: string;
  port: number;
  username: string;
  defaultDatabase: string | null;
  ssl: boolean;
  allowSelfSigned: boolean;
  readOnly: boolean;
  /** Opaque encrypted blob; the service never inspects it. */
  secret: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DbConnectionInput {
  id?: string;
  name: string;
  kind: 'postgres' | 'mysql' | 'mssql';
  host: string;
  port: number;
  username: string;
  /** `undefined` keeps the stored secret, `null` clears it, a string replaces it. */
  password?: string | null;
  defaultDatabase?: string | null;
  ssl?: boolean;
  allowSelfSigned?: boolean;
  readOnly?: boolean;
}

export interface CachedDatabase {
  name: string;
  isDefault: boolean;
  fetchedAt: string;
}

interface ConnectionRow {
  id: string;
  name: string;
  kind: string;
  host: string;
  port: number | bigint;
  username: string;
  default_database: string | null;
  ssl: number | bigint;
  allow_self_signed: number | bigint;
  read_only: number | bigint;
  secret: string | null;
  created_at: string;
  updated_at: string;
}

interface CachedDatabaseRow {
  name: string;
  is_default: number | bigint;
  fetched_at: string;
}

/** A stored secret is a base64-wrapped ciphertext blob, never a typed password. */
const MAX_STORED_SECRET_LENGTH = 8192;

function toRecord(row: ConnectionRow): DbConnectionRecord {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as DbConnectionRecord['kind'],
    host: row.host,
    port: Number(row.port),
    username: row.username,
    defaultDatabase: row.default_database,
    ssl: Number(row.ssl) !== 0,
    allowSelfSigned: Number(row.allow_self_signed) !== 0,
    readOnly: Number(row.read_only) !== 0,
    secret: row.secret,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const CONNECTION_COLUMNS = `id, name, kind, host, port, username, default_database, ssl,
  allow_self_signed, read_only, secret, created_at, updated_at`;

/**
 * Configured database servers plus the per-server metadata cache: the last known
 * database names. Rows are plain storage; reaching a server is the caller's job.
 */
export class DatabaseService {
  constructor(private readonly db: Db) {}

  list(): DbConnectionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${CONNECTION_COLUMNS} FROM db_connections ORDER BY name COLLATE NOCASE, created_at`,
      )
      .all() as unknown as ConnectionRow[];
    return rows.map(toRecord);
  }

  get(id: string): DbConnectionRecord | null {
    const row = this.db
      .prepare(`SELECT ${CONNECTION_COLUMNS} FROM db_connections WHERE id = ?`)
      .get(id) as unknown as ConnectionRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** Validates the connection fields; throws `db_invalid_connection` when they are unusable. */
  validate(input: DbConnectionInput): DbConnectionSaveInput {
    const parsed = DbConnectionSaveSchema.safeParse({ ...input, password: null });
    if (!parsed.success) {
      throw new NestError(
        'db_invalid_connection',
        parsed.error.issues[0]?.message ?? 'Invalid database connection.',
      );
    }
    return parsed.data;
  }

  /** Creates or updates one server; callers pass an existing `id` to update it. */
  save(input: DbConnectionInput): DbConnectionRecord {
    // The password reaches this service already encrypted, so the shared plaintext
    // limit does not apply to it: every other field is validated as usual.
    const parsed = this.validate(input);
    if (typeof input.password === 'string' && input.password.length > MAX_STORED_SECRET_LENGTH) {
      throw new NestError('db_invalid_connection', 'Stored password is too long.');
    }
    const value = { ...parsed, password: input.password };
    const id = value.id ?? randomUUID();
    const existing = value.id === undefined ? null : this.get(value.id);
    const now = nowIso();
    // `undefined` keeps what is stored, `null` clears it, a value replaces it.
    const secret = value.password === undefined ? (existing?.secret ?? null) : value.password;
    const defaultDatabase =
      value.defaultDatabase === undefined
        ? (existing?.defaultDatabase ?? null)
        : value.defaultDatabase;
    const record: DbConnectionRecord = {
      id,
      name: value.name,
      kind: value.kind,
      host: value.host,
      port: value.port,
      username: value.username,
      defaultDatabase,
      ssl: value.ssl ?? existing?.ssl ?? false,
      allowSelfSigned: value.allowSelfSigned ?? existing?.allowSelfSigned ?? false,
      readOnly: value.readOnly ?? existing?.readOnly ?? false,
      secret,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO db_connections (${CONNECTION_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           kind = excluded.kind,
           host = excluded.host,
           port = excluded.port,
           username = excluded.username,
           default_database = excluded.default_database,
           ssl = excluded.ssl,
           allow_self_signed = excluded.allow_self_signed,
           read_only = excluded.read_only,
           secret = excluded.secret,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.name,
        record.kind,
        record.host,
        record.port,
        record.username,
        record.defaultDatabase,
        record.ssl ? 1 : 0,
        record.allowSelfSigned ? 1 : 0,
        record.readOnly ? 1 : 0,
        record.secret,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  /** Removes the server; cached rows go with it via ON DELETE CASCADE. */
  remove(id: string): void {
    this.db.prepare('DELETE FROM db_connections WHERE id = ?').run(id);
  }

  /** The cached names of one server, alphabetical so the list is stable. */
  cachedDatabases(connectionId: string): CachedDatabase[] {
    const rows = this.db
      .prepare(
        `SELECT name, is_default, fetched_at FROM db_databases
         WHERE connection_id = ?
         ORDER BY is_default DESC, name COLLATE NOCASE`,
      )
      .all(connectionId) as unknown as CachedDatabaseRow[];
    return rows.map((row) => ({
      name: row.name,
      isDefault: Number(row.is_default) !== 0,
      fetchedAt: row.fetched_at,
    }));
  }

  /** Replaces the cached list for one server inside one transaction. */
  replaceDatabases(connectionId: string, names: string[], fetchedAt: string): void {
    const exists = this.hasConnection(connectionId);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM db_databases WHERE connection_id = ?').run(connectionId);
      const insert = this.db.prepare(
        `INSERT INTO db_databases (connection_id, name, is_default, fetched_at)
         VALUES (?, ?, 0, ?)`,
      );
      for (const name of new Set(names)) {
        // A connection removed while the list was being fetched keeps no rows:
        // the foreign key would reject them, and the cache is worthless anyway.
        if (exists) insert.run(connectionId, name, fetchedAt);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Nothing left to roll back.
      }
      throw error;
    }
  }

  addCachedDatabase(
    connectionId: string,
    name: string,
    isDefault: boolean,
    fetchedAt: string,
  ): void {
    if (!this.hasConnection(connectionId)) return;
    this.db
      .prepare(
        `INSERT INTO db_databases (connection_id, name, is_default, fetched_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(connection_id, name) DO UPDATE SET
           is_default = excluded.is_default,
           fetched_at = excluded.fetched_at`,
      )
      .run(connectionId, name, isDefault ? 1 : 0, fetchedAt);
  }

  removeCachedDatabase(connectionId: string, name: string): void {
    this.db
      .prepare('DELETE FROM db_databases WHERE connection_id = ? AND name = ?')
      .run(connectionId, name);
  }

  /** Moves the default flag in the stored cache without touching `fetched_at`. */
  setCachedDefaultDatabase(connectionId: string, database: string | null): void {
    this.db
      .prepare(
        `UPDATE db_databases SET is_default = CASE WHEN name = ? THEN 1 ELSE 0 END
         WHERE connection_id = ?`,
      )
      .run(database ?? '', connectionId);
  }

  /** The stored ciphertext of one (connection, database) draft, or null. */
  getDraft(connectionId: string, database: string): string | null {
    const row = this.db
      .prepare('SELECT ciphertext FROM db_drafts WHERE connection_id = ? AND database = ?')
      .get(connectionId, database) as unknown as { ciphertext: string } | undefined;
    return row ? row.ciphertext : null;
  }

  /** Creates or replaces the ciphertext of one draft. */
  saveDraft(connectionId: string, database: string, ciphertext: string): void {
    this.db
      .prepare(
        `INSERT INTO db_drafts (connection_id, database, ciphertext, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(connection_id, database) DO UPDATE SET
           ciphertext = excluded.ciphertext,
           updated_at = excluded.updated_at`,
      )
      .run(connectionId, database, ciphertext, nowIso());
  }

  private hasConnection(id: string): boolean {
    return (
      this.db.prepare('SELECT 1 AS found FROM db_connections WHERE id = ?').get(id) !== undefined
    );
  }
}
