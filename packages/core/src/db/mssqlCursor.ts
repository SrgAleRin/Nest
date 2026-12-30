import type { SqlColumnMeta, SqlCursor, SqlCursorPage } from './types.js';
import { kindFromType, toDbCell } from './values.js';
import type { DbCell } from './values.js';

/**
 * The slice of the `mssql` `Request` the cursor drives. Kept narrow so unit tests can fake it
 * without importing `mssql` at runtime.
 */
export interface MssqlStreamRequest {
  stream?: boolean;
  arrayRowMode?: boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  pause(): void;
  resume(): void;
  cancel(): void;
  query(sql: string): Promise<unknown>;
}

export interface MssqlColumnMetaLike {
  name?: string;
  type?: { name?: string };
}

export interface MssqlCursorStart {
  columns: SqlColumnMeta[] | null;
  firstPage: SqlCursorPage | null;
  affectedRows: number | null;
  /** Present only when `firstPage.hasMore` is true. */
  cursor: MssqlStreamCursor | null;
}

export interface MssqlCursorHooks {
  /** Wait for the request's `done` after cancel before giving up. Default 500 ms. */
  cancelDrainTimeoutMs?: number;
  /** Called when `close()` before EOF could not drain after cancel. */
  onStalledClose?: () => void;
}

const DEFAULT_CANCEL_DRAIN_TIMEOUT_MS = 500;
/** Rows buffered from a TDS packet that was already in flight when `pause()` was called. */
const MAX_STASH_ROWS = 10_000;
/** Pause again once the stash grows past this many rows. */
const STASH_PAUSE_AT = MAX_STASH_ROWS + 1;

function isColumnContainer(
  value: unknown,
): value is MssqlColumnMetaLike[] | Record<string, MssqlColumnMetaLike> {
  return typeof value === 'object' && value !== null;
}

/** Maps mssql column metadata (an array in array-row mode, or an object map) to column info. */
export function mssqlColumns(columns: unknown): SqlColumnMeta[] {
  let list: MssqlColumnMetaLike[];
  if (Array.isArray(columns)) {
    list = columns as MssqlColumnMetaLike[];
  } else if (isColumnContainer(columns)) {
    list = Object.values(columns);
  } else {
    list = [];
  }
  return list.map((column) => {
    const dataType = column?.type?.name ?? 'unknown';
    return { name: column?.name ?? '', dataType, kind: kindFromType(dataType) };
  });
}

/** Maps one mssql row (an array in array-row mode, or an object map) to JSON-safe cells. */
export function mssqlRowCells(row: unknown): DbCell[] {
  if (Array.isArray(row)) return row.map(toDbCell);
  if (isColumnContainer(row)) return Object.values(row).map(toDbCell);
  return row === null || row === undefined ? [] : [toDbCell(row)];
}

function hasColumns(columns: unknown): boolean {
  if (Array.isArray(columns)) return columns.length > 0;
  if (isColumnContainer(columns)) return Object.keys(columns).length > 0;
  return false;
}

/** A page always collects at least one row, so a page limit is never zero. */
function pageLimit(maxRows: number): number {
  return Number.isFinite(maxRows) && maxRows >= 1 ? Math.floor(maxRows) : 1;
}

interface Wait {
  /** Rows this wait collects before it pauses the request. */
  readonly limit: number;
  /** Rows collected so far for this wait. */
  readonly rows: DbCell[][];
  readonly startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Set when the wait is the first page of a statement. */
  readonly resolveStart: ((start: MssqlCursorStart) => void) | null;
  /** Set when the wait is a cursor `fetch()`. */
  readonly resolvePage: ((page: SqlCursorPage) => void) | null;
  readonly reject: (error: unknown) => void;
}

/**
 * A streaming MSSQL cursor: collects rows up to the page limit, pauses the underlying request
 * there, and resumes it on the next `fetch()`. Rows that tedious still delivers from the TDS
 * packet already in flight land in a small stash and are handed out first.
 */
export class MssqlStreamCursor implements SqlCursor {
  private readonly request: MssqlStreamRequest;
  private readonly hooks: MssqlCursorHooks;
  private columns: SqlColumnMeta[] | null = null;
  private totalRows = 0;
  private affectedRows: number | null = null;
  private stash: DbCell[][] = [];
  private wait: Wait | null = null;
  private ended = false;
  private failed = false;
  private ignoreRows = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private drainWaiters: Array<() => void> = [];

  constructor(request: MssqlStreamRequest, hooks: MssqlCursorHooks) {
    this.request = request;
    this.hooks = hooks;
  }

  /** Switches the request to streaming array rows and waits for the first page. */
  begin(sql: string, maxRows: number, timeoutMs: number): Promise<MssqlCursorStart> {
    this.request.stream = true;
    this.request.arrayRowMode = true;
    this.installListeners();
    const started = this.waitForStart(maxRows, timeoutMs);
    // The promise rejects on error too; errors arrive through the `'error'` event.
    void this.request.query(sql).catch(() => undefined);
    return started;
  }

  fetch(maxRows: number, timeoutMs: number): Promise<SqlCursorPage> {
    if (this.ended) {
      const rows = this.stash.splice(0, pageLimit(maxRows));
      const hasMore = this.stash.length > 0;
      return Promise.resolve({
        rows,
        hasMore,
        rowCount: hasMore ? null : this.totalRows,
        durationMs: 0,
      });
    }
    if (this.failed || this.closing) return Promise.reject(new Error('Cursor is closed'));
    if (this.wait !== null) return Promise.reject(new Error('A fetch is already pending'));
    const limit = pageLimit(maxRows);
    const startedAt = Date.now();
    const rows = this.stash.splice(0, limit);
    if (rows.length >= limit) {
      // The stash alone fills the page: stay paused and hand the rows out at once.
      this.request.pause();
      return Promise.resolve({
        rows,
        hasMore: true,
        rowCount: null,
        durationMs: Date.now() - startedAt,
      });
    }
    return new Promise<SqlCursorPage>((resolve, reject) => {
      const wait: Wait = {
        limit,
        rows,
        startedAt,
        timer: null,
        resolveStart: null,
        resolvePage: resolve,
        reject,
      };
      // Set the wait before resuming: a request can deliver rows synchronously from `resume()`.
      this.wait = wait;
      this.armTimeout(wait, timeoutMs);
      this.request.resume();
    });
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closePromise = this.finishClose();
    return this.closePromise;
  }

  private async finishClose(): Promise<void> {
    if (this.ended || this.failed) {
      this.closing = true;
      return;
    }
    this.closing = true;
    this.rejectWait(new Error('Cursor closed'));
    const timeoutMs =
      this.hooks.cancelDrainTimeoutMs !== undefined &&
      Number.isFinite(this.hooks.cancelDrainTimeoutMs) &&
      this.hooks.cancelDrainTimeoutMs >= 0
        ? this.hooks.cancelDrainTimeoutMs
        : DEFAULT_CANCEL_DRAIN_TIMEOUT_MS;
    const drained = this.waitForDrain(timeoutMs);
    this.request.cancel();
    const settled = await drained;
    if (!settled) this.hooks.onStalledClose?.();
  }

  private waitForDrain(timeoutMs: number): Promise<boolean> {
    if (this.ended || this.failed) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      this.drainWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  private notifyDrained(): void {
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private waitForStart(maxRows: number, timeoutMs: number): Promise<MssqlCursorStart> {
    return new Promise<MssqlCursorStart>((resolve, reject) => {
      const wait: Wait = {
        limit: pageLimit(maxRows),
        rows: [],
        startedAt: Date.now(),
        timer: null,
        resolveStart: resolve,
        resolvePage: null,
        reject,
      };
      this.wait = wait;
      this.armTimeout(wait, timeoutMs);
    });
  }

  private armTimeout(wait: Wait, timeoutMs: number): void {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    const timer = setTimeout(() => this.onTimeout(wait), timeoutMs);
    timer.unref?.();
    wait.timer = timer;
  }

  private onTimeout(wait: Wait): void {
    if (this.wait !== wait) return;
    this.wait = null;
    this.failed = true;
    wait.timer = null;
    this.request.cancel();
    this.notifyDrained();
    wait.reject(new Error('Query timed out'));
  }

  private installListeners(): void {
    this.request.on('recordset', (columns) => this.onRecordset(columns));
    this.request.on('row', (row) => this.onRow(row));
    this.request.on('rowsaffected', (count) => this.onRowsAffected(count));
    // The mssql Request emits exactly one `done` at the end of the request.
    this.request.on('done', () => this.onDone());
    this.request.on('error', (error) => this.onError(error));
    // `pause` and `resume` events are mssql bookkeeping and need no handling.
  }

  private onRecordset(columns: unknown): void {
    // Only the first result set is returned; a multi-resultset statement keeps draining.
    if (this.columns !== null) {
      this.ignoreRows = true;
      return;
    }
    if (!hasColumns(columns)) return;
    this.columns = mssqlColumns(columns);
  }

  private onRow(row: unknown): void {
    if (this.ended || this.failed || this.closing) return;
    // Rows of a later result set belong to columns the caller never received.
    if (this.ignoreRows) return;
    const cells = mssqlRowCells(row);
    this.totalRows += 1;
    const wait = this.wait;
    if (wait !== null) {
      wait.rows.push(cells);
      if (wait.rows.length >= wait.limit) {
        this.request.pause();
        this.completeWait(wait, wait.rows, true, null);
      }
      return;
    }
    // Still paused: a row of the TDS packet that was already in flight.
    this.stash.push(cells);
    // Re-armed on every row past the limit: one pause is not guaranteed to stop the in-flight
    // packet, so a request that keeps delivering rows must be paused again.
    if (this.stash.length >= STASH_PAUSE_AT) this.request.pause();
  }

  private onRowsAffected(count: unknown): void {
    if (this.affectedRows !== null) return;
    if (count === null || count === undefined) return;
    const value = Number(count);
    if (Number.isFinite(value)) this.affectedRows = value;
  }

  private onDone(): void {
    if (this.ended || this.failed) return;
    this.ended = true;
    const wait = this.wait;
    if (wait !== null) {
      const rows = this.columns === null ? [] : wait.rows;
      this.completeWait(wait, rows, false, this.totalRows);
    }
    this.notifyDrained();
  }

  private onError(error: unknown): void {
    if (this.ended || this.failed) return;
    this.failed = true;
    this.rejectWait(error);
    this.notifyDrained();
  }

  private rejectWait(error: unknown): void {
    const wait = this.wait;
    this.wait = null;
    if (wait === null) return;
    if (wait.timer !== null) {
      clearTimeout(wait.timer);
      wait.timer = null;
    }
    wait.reject(error);
  }

  private completeWait(
    wait: Wait,
    rows: DbCell[][],
    hasMore: boolean,
    rowCount: number | null,
  ): void {
    if (wait.timer !== null) {
      clearTimeout(wait.timer);
      wait.timer = null;
    }
    if (this.wait === wait) this.wait = null;
    const durationMs = Date.now() - wait.startedAt;
    const page: SqlCursorPage = { rows, hasMore, rowCount, durationMs };
    if (wait.resolvePage !== null) {
      wait.resolvePage(page);
      return;
    }
    wait.resolveStart?.(this.buildStart(page));
  }

  private buildStart(page: SqlCursorPage | null): MssqlCursorStart {
    if (this.columns === null || page === null) {
      return { columns: null, firstPage: null, affectedRows: this.affectedRows, cursor: null };
    }
    return {
      columns: this.columns,
      firstPage: page,
      affectedRows: null,
      cursor: page.hasMore ? this : null,
    };
  }
}

/** Opens a streaming cursor on `request` and resolves with its first page. */
export function openMssqlCursor(
  request: MssqlStreamRequest,
  sql: string,
  maxRows: number,
  timeoutMs: number,
  hooks: MssqlCursorHooks,
): Promise<MssqlCursorStart> {
  const cursor = new MssqlStreamCursor(request, hooks);
  return cursor.begin(sql, maxRows, timeoutMs);
}
