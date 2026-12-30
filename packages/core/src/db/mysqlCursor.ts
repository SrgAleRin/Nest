import type { FieldPacket } from 'mysql2/promise';
import { affectedRowsOf, mysqlDisplayTypeName } from './mysql.js';
import type { SqlColumnMeta, SqlCursor, SqlCursorPage } from './types.js';
import { kindFromType, toDbCell } from './values.js';
import type { DbCell } from './values.js';

/** The subset of mysql2's raw command emitter the streaming cursor listens to. */
export interface MysqlStreamCommand {
  on(event: 'fields', listener: (fields: FieldPacket[] | undefined) => void): unknown;
  on(event: 'result', listener: (row: unknown) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
}

/** The raw callback-mode connection underneath a `mysql2/promise` connection. */
export interface MysqlRawConnection {
  query(options: { sql: string; rowsAsArray?: boolean }): MysqlStreamCommand;
  pause(): void;
  resume(): void;
  destroy?(): void;
  /** The underlying socket; `destroy()` here really closes both directions. */
  stream?: { destroy?: () => void };
}

export interface MysqlCursorStart {
  columns: SqlColumnMeta[] | null;
  firstPage: SqlCursorPage | null;
  affectedRows: number | null;
  /** Present only when firstPage.hasMore is true. */
  cursor: MysqlStreamCursor | null;
}

export interface MysqlCursorHooks {
  /** Runs `KILL QUERY <threadId>` on a short admin connection. */
  killQuery: () => Promise<void>;
  /** How long `close()` waits for the stream to end after KILL QUERY. Default 500 ms. */
  cancelDrainTimeoutMs?: number;
  /** Called when `close()` before EOF could not drain and the socket must be treated as dead. */
  onStalledClose?: () => void;
}

const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS = 500;

interface PendingPage {
  limit: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (page: SqlCursorPage | null) => void;
  reject: (error: unknown) => void;
}

function normalizeLimit(maxRows: number): number {
  return Number.isInteger(maxRows) && maxRows > 0 ? maxRows : 0;
}

export class MysqlStreamCursor implements SqlCursor {
  private readonly raw: MysqlRawConnection;
  private readonly hooks: MysqlCursorHooks;
  private readonly cancelDrainTimeoutMs: number;

  private columns: SqlColumnMeta[] | null = null;
  private affectedRows: number | null = null;
  private totalRows = 0;
  private buffer: DbCell[][] = [];

  private pending: PendingPage | null = null;
  private ended = false;
  private failed = false;
  private closing = false;
  private closed = false;
  private closeSettle: (() => void) | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(raw: MysqlRawConnection, command: MysqlStreamCommand, hooks: MysqlCursorHooks) {
    this.raw = raw;
    this.hooks = hooks;
    this.cancelDrainTimeoutMs =
      hooks.cancelDrainTimeoutMs === undefined
        ? DEFAULT_CANCEL_DRAIN_TIMEOUT_MS
        : hooks.cancelDrainTimeoutMs;
    command.on('fields', (fields) => this.onFields(fields));
    command.on('result', (row) => this.onResult(row));
    command.on('end', () => this.onEnd());
    command.on('error', (error) => this.onError(error));
  }

  /** Reads the first page, or resolves null when the statement has no result set. */
  start(maxRows: number, timeoutMs: number): Promise<SqlCursorPage | null> {
    return this.requestPage(maxRows, timeoutMs);
  }

  getColumns(): SqlColumnMeta[] | null {
    return this.columns;
  }

  getAffectedRows(): number | null {
    return this.affectedRows;
  }

  fetch(maxRows: number, timeoutMs: number): Promise<SqlCursorPage> {
    return this.requestPage(maxRows, timeoutMs).then(
      (page) => page ?? { rows: [], hasMore: false, rowCount: this.totalRows, durationMs: 0 },
    );
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    if (this.ended || this.failed) {
      this.closed = true;
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    this.closePromise = new Promise<void>((resolve) => {
      this.closing = true;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.closeSettle = null;
        this.closing = false;
        this.failed = true;
        this.closed = true;
        this.raw.pause();
        this.hooks.onStalledClose?.();
        resolve();
      }, this.cancelDrainTimeoutMs);
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.closeSettle = null;
        this.closing = false;
        this.closed = true;
        resolve();
      };
      this.closeSettle = finish;
      this.rejectPending(new Error('Cursor closed'));
      this.raw.resume();
      try {
        void Promise.resolve(this.hooks.killQuery()).catch(() => undefined);
      } catch {
        // Errors from the kill hook are ignored; the drain timeout still bounds close().
      }
    });
    return this.closePromise;
  }

  private requestPage(maxRows: number, timeoutMs: number): Promise<SqlCursorPage | null> {
    if (this.failed || this.closed) {
      return Promise.reject(new Error('Cursor is closed'));
    }
    if (this.ended) {
      return Promise.resolve({
        rows: [],
        hasMore: false,
        rowCount: this.totalRows,
        durationMs: 0,
      });
    }
    if (this.closing) return Promise.reject(new Error('Cursor is closed'));
    if (this.pending !== null) {
      return Promise.reject(new Error('A fetch is already pending'));
    }
    this.buffer = [];
    return new Promise<SqlCursorPage | null>((resolve, reject) => {
      const startedAt = Date.now();
      const pending: PendingPage = {
        limit: normalizeLimit(maxRows),
        startedAt,
        timer: null,
        resolve,
        reject,
      };
      this.pending = pending;
      pending.timer = setTimeout(() => {
        if (this.pending !== pending) return;
        this.pending = null;
        pending.timer = null;
        this.failed = true;
        this.closed = true;
        this.raw.pause();
        pending.reject(new Error('Query timed out'));
        this.settleClose();
      }, timeoutMs);
      this.raw.resume();
    });
  }

  private onFields(fields: FieldPacket[] | undefined): void {
    if (this.ended || this.failed || this.closing || this.closed) return;
    if (fields === undefined || fields === null || fields.length === 0) return;
    this.columns = fields.map((field) => {
      const dataType = mysqlDisplayTypeName(field.columnType ?? field.type ?? 0);
      return { name: field.name, dataType, kind: kindFromType(dataType) };
    });
    const pending = this.pending;
    if (pending !== null && pending.limit === 0) {
      this.raw.pause();
      this.resolvePending({
        rows: [],
        hasMore: true,
        rowCount: null,
        durationMs: Date.now() - pending.startedAt,
      });
    }
  }

  private onResult(row: unknown): void {
    if (this.ended || this.failed || this.closing || this.closed) return;
    if (this.columns === null) {
      this.affectedRows = affectedRowsOf(row);
      return;
    }
    const pending = this.pending;
    if (pending === null) return;
    const cells = Array.isArray(row) ? row.map(toDbCell) : [];
    this.buffer.push(cells);
    this.totalRows += 1;
    if (this.buffer.length >= pending.limit) {
      this.raw.pause();
      const rows = this.buffer;
      this.buffer = [];
      this.resolvePending({
        rows,
        hasMore: true,
        rowCount: null,
        durationMs: Date.now() - pending.startedAt,
      });
    }
  }

  private onEnd(): void {
    const pending = this.pending;
    if (pending !== null) {
      if (this.columns === null) {
        this.resolvePending(null);
      } else {
        const rows = this.buffer;
        this.buffer = [];
        this.resolvePending({
          rows,
          hasMore: false,
          rowCount: this.totalRows,
          durationMs: Date.now() - pending.startedAt,
        });
      }
    }
    this.ended = true;
    this.settleClose();
  }

  private onError(error: unknown): void {
    this.failed = true;
    this.rejectPending(error);
    this.settleClose();
  }

  private settleClose(): void {
    const settle = this.closeSettle;
    if (settle !== null) settle();
  }

  private resolvePending(page: SqlCursorPage | null): void {
    const pending = this.pending;
    if (pending === null) return;
    this.pending = null;
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.resolve(page);
  }

  private rejectPending(error: unknown): void {
    const pending = this.pending;
    if (pending === null) return;
    this.pending = null;
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending.reject(error);
  }
}

export async function openMysqlCursor(
  raw: MysqlRawConnection,
  sql: string,
  maxRows: number,
  timeoutMs: number,
  hooks: MysqlCursorHooks,
): Promise<MysqlCursorStart> {
  const command = raw.query({ sql, rowsAsArray: true });
  raw.pause();
  const cursor = new MysqlStreamCursor(raw, command, hooks);
  const firstPage = await cursor.start(maxRows, timeoutMs);
  const columns = cursor.getColumns();
  if (columns === null || firstPage === null) {
    return {
      columns: null,
      firstPage: null,
      affectedRows: cursor.getAffectedRows(),
      cursor: null,
    };
  }
  return {
    columns,
    firstPage,
    affectedRows: null,
    cursor: firstPage.hasMore ? cursor : null,
  };
}
