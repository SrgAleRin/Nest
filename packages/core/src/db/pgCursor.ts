import type { SqlColumnMeta, SqlCursor, SqlCursorPage } from './types.js';
import { kindFromType, toDbCell } from './values.js';
import type { DbCell } from './values.js';

/** The subset of pg's Connection the portal drives (typed locally, no pg internals import). */
export interface PgPortalConnection {
  parse(config: { text: string; name?: string; types?: unknown }): void;
  bind(config: {
    portal: string;
    statement: string;
    values?: unknown[];
    binary?: boolean;
    valueMapper?: unknown;
  }): void;
  describe(config: { type: 'P' | 'S'; name: string }): void;
  execute(config: { portal: string; rows: number }): void;
  flush(): void;
  sync(): void;
  close(config: { type: 'P' | 'S'; name: string }): void;
}

/** The subset of pg's Client the portal drives. `client.query(cursor)` queues the Submittable. */
export interface PgPortalClient {
  query(config: unknown): unknown;
}

/** pg type parsers, i.e. `pg.types` after applyPgTypeParsers. */
export interface PgTypeParsers {
  getTypeParser(oid: number, format?: string): (value: string) => unknown;
}

export interface PgPortalStart {
  columns: SqlColumnMeta[] | null;
  firstPage: SqlCursorPage | null;
  affectedRows: number | null;
  /** Present only when firstPage.hasMore is true. */
  cursor: PgPortalCursor | null;
}

interface PgFieldDescription {
  name: string;
  dataTypeID: number;
  format?: string;
}

interface PgRowDescriptionMessage {
  fields?: readonly PgFieldDescription[];
}

interface PgDataRowMessage {
  fields?: readonly (string | Buffer | null)[];
}

interface PgCommandCompleteMessage {
  text?: string;
  command?: string;
}

/** Outcome of one portal step, as the first page and the cursor see it. */
interface PgPageResult {
  columns: SqlColumnMeta[] | null;
  page: SqlCursorPage | null;
  affectedRows: number | null;
}

interface PageOutcome {
  page: SqlCursorPage | null;
  affectedRows: number | null;
}

interface StartWait {
  kind: 'start';
  resolve: (value: PgPageResult) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

interface FetchWait {
  kind: 'fetch';
  resolve: (value: SqlCursorPage) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

type PageWait = StartWait | FetchWait;

interface CloseWait {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Hard bound on waiting for ReadyForQuery after `close()`, so a wedged server cannot hang it. */
const CLOSE_GUARD_MS = 500;
const TIMEOUT_MESSAGE = 'Query timed out';
const ALREADY_FETCHING_MESSAGE = 'A fetch is already in progress on this cursor.';
const CLOSED_MESSAGE = 'The cursor was closed.';

const PG_TYPE_NAMES: Record<number, string> = {
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  114: 'json',
  700: 'float4',
  701: 'float8',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1700: 'numeric',
  2950: 'uuid',
  3802: 'jsonb',
};

/** The name of a PostgreSQL type OID, or `oid:<id>` when the static table does not know it. */
export function pgTypeName(type: number): string {
  return PG_TYPE_NAMES[type] ?? `oid:${type}`;
}

/** No statement parameters are ever bound, so the mapper is never called; pg still wants one. */
function identityValueMapper(value: unknown): unknown {
  return value;
}

/** Rows per Execute: a non-positive or fractional limit becomes one row, never "unlimited". */
function rowLimit(maxRows: number): number {
  const limit = Math.floor(maxRows);
  return Number.isFinite(limit) && limit > 0 ? limit : 1;
}

/** The trailing integer of a command tag (`SELECT 5`, `INSERT 0 3`, `UPDATE 2`), else null. */
function commandRowCount(text: string | undefined): number | null {
  if (typeof text !== 'string') return null;
  const match = /(\d+)\s*$/.exec(text);
  if (match === null) return null;
  const digits = match[1];
  if (digits === undefined) return null;
  const value = Number.parseInt(digits, 10);
  return Number.isFinite(value) ? value : null;
}

function clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer !== null) clearTimeout(timer);
}

function emptyPage(rowCount: number | null): SqlCursorPage {
  return { rows: [], hasMore: false, rowCount, durationMs: 0 };
}

/**
 * A `pg` Submittable that drives one unnamed statement and portal through the extended
 * query protocol. Each Execute asks for one page, so rows are never read ahead of the
 * request and the portal stays open on the server between pages.
 */
export class PgPortalCursor implements SqlCursor {
  private readonly types: PgTypeParsers;
  private connection: PgPortalConnection | null = null;
  private sql = '';
  private nextRows = 1;
  private columns: SqlColumnMeta[] | null = null;
  private parsers: Array<(value: unknown) => unknown> = [];
  private binaryFields: boolean[] = [];
  private rows: DbCell[][] = [];
  private totalRows = 0;
  private rowCount: number | null = null;
  private empty = false;
  private isClosed = false;
  private failed = false;
  private portalOpen = false;
  private pendingOutcome: PageOutcome | null = null;
  private wait: PageWait | null = null;
  private closeWait: CloseWait | null = null;
  private stepStartedAt = Date.now();

  constructor(types: PgTypeParsers) {
    this.types = types;
  }

  /** True once the result set ended, the portal was closed, or a step failed or timed out. */
  get closed(): boolean {
    return this.isClosed;
  }

  /** Arms the first-page wait. Call before handing the cursor to `client.query`. */
  start(sql: string, maxRows: number, timeoutMs: number): Promise<PgPageResult> {
    this.sql = sql;
    this.nextRows = rowLimit(maxRows);
    this.rows = [];
    this.totalRows = 0;
    this.stepStartedAt = Date.now();
    return new Promise<PgPageResult>((resolve, reject) => {
      const wait: StartWait = { kind: 'start', resolve, reject, timer: null };
      this.wait = wait;
      this.armTimer(wait, timeoutMs);
    });
  }

  /** Rejects the outstanding wait with `error` and marks the cursor failed. Used by the opener. */
  fail(error: unknown): void {
    const wasOpen = this.portalOpen;
    // A close already put its own Close + Sync on the wire; a second Sync would answer one
    // query with two ReadyForQuery messages.
    const closing = this.closeWait !== null;
    this.markFailed();
    const wait = this.takeWait();
    if (wait !== null) wait.reject(error);
    this.resolveCloseWait();
    if (!closing) this.closePortalAndSync(this.connection, wasOpen);
  }

  fetch(maxRows: number, timeoutMs: number): Promise<SqlCursorPage> {
    if (this.failed || this.isClosed) return Promise.resolve(emptyPage(this.reportedRowCount()));
    if (this.wait !== null) return Promise.reject(new Error(ALREADY_FETCHING_MESSAGE));
    const connection = this.connection;
    if (connection === null) return Promise.resolve(emptyPage(this.reportedRowCount()));
    this.nextRows = rowLimit(maxRows);
    this.rows = [];
    this.stepStartedAt = Date.now();
    return new Promise<SqlCursorPage>((resolve, reject) => {
      const wait: FetchWait = { kind: 'fetch', resolve, reject, timer: null };
      this.wait = wait;
      this.armTimer(wait, timeoutMs);
      try {
        connection.execute({ portal: '', rows: this.nextRows });
        connection.flush();
      } catch (error) {
        this.fail(error);
      }
    });
  }

  close(): Promise<void> {
    const pending = this.takeWait();
    if (pending !== null) pending.reject(new Error(CLOSED_MESSAGE));
    this.isClosed = true;
    this.pendingOutcome = null;
    const connection = this.connection;
    if (!this.portalOpen || connection === null) {
      this.portalOpen = false;
      this.resolveCloseWait();
      return Promise.resolve();
    }
    this.portalOpen = false;
    return new Promise<void>((resolve) => {
      const wait: CloseWait = { resolve, timer: null };
      this.closeWait = wait;
      wait.timer = setTimeout(() => {
        wait.timer = null;
        if (this.closeWait === wait) this.closeWait = null;
        resolve();
      }, CLOSE_GUARD_MS);
      try {
        connection.close({ type: 'P', name: '' });
        connection.sync();
      } catch {
        clearTimer(wait.timer);
        wait.timer = null;
        if (this.closeWait === wait) this.closeWait = null;
        resolve();
      }
    });
  }

  // --- pg Submittable surface -------------------------------------------------

  submit(connection: PgPortalConnection): null {
    if (this.failed || this.isClosed) {
      // The cursor already settled: send nothing but Sync, so pg releases the client.
      try {
        connection.sync();
      } catch {
        // Best effort: the promise was already settled before the cursor reached pg.
      }
      return null;
    }
    try {
      this.connection = connection;
      this.portalOpen = true;
      connection.parse({ text: this.sql, name: '' });
      connection.bind({
        portal: '',
        statement: '',
        values: [],
        binary: false,
        valueMapper: identityValueMapper,
      });
      connection.describe({ type: 'P', name: '' });
      connection.execute({ portal: '', rows: this.nextRows });
      connection.flush();
    } catch (error) {
      this.fail(error);
    }
    return null;
  }

  handleRowDescription(msg: PgRowDescriptionMessage | null): void {
    if (this.failed || this.isClosed) return;
    try {
      const fields = msg?.fields ?? [];
      const columns: SqlColumnMeta[] = [];
      const parsers: Array<(value: unknown) => unknown> = [];
      const binaryFields: boolean[] = [];
      for (const field of fields) {
        const dataType = pgTypeName(field.dataTypeID);
        columns.push({ name: field.name, dataType, kind: kindFromType(dataType) });
        const format = field.format ?? 'text';
        const parser = this.types.getTypeParser(field.dataTypeID, format);
        parsers.push((value: unknown) => parser(value as string));
        binaryFields.push(format === 'binary');
      }
      this.columns = columns;
      this.parsers = parsers;
      this.binaryFields = binaryFields;
    } catch (error) {
      this.fail(error);
    }
  }

  handleDataRow(msg: PgDataRowMessage | null): void {
    if (this.failed || this.isClosed) return;
    try {
      const fields = msg?.fields ?? [];
      const row: DbCell[] = [];
      for (let i = 0; i < fields.length; i += 1) {
        const value = fields[i];
        if (value === null || value === undefined) {
          row.push(null);
          continue;
        }
        const parser = this.parsers[i];
        if (parser === undefined) {
          row.push(toDbCell(value));
          continue;
        }
        const input = this.binaryFields[i] === true ? Buffer.from(value) : value;
        row.push(toDbCell(parser(input)));
      }
      this.rows.push(row);
      this.totalRows += 1;
    } catch (error) {
      this.fail(error);
    }
  }

  handlePortalSuspended(_connection?: PgPortalConnection): void {
    if (this.failed) return;
    try {
      this.rowCount = null;
      const wait = this.takeWait();
      if (wait === null) return;
      // The portal stays open on the server and the client stays busy until the next fetch.
      this.resolvePage(wait, this.buildOutcome(true));
    } catch (error) {
      this.fail(error);
    }
  }

  handleCommandComplete(
    msg: PgCommandCompleteMessage | null,
    connection?: PgPortalConnection,
  ): void {
    if (this.failed) return;
    try {
      this.rowCount = commandRowCount(msg?.text ?? msg?.command);
      this.finishPage(connection ?? null);
    } catch (error) {
      this.fail(error);
    }
  }

  handleEmptyQuery(connection?: PgPortalConnection): void {
    if (this.failed) return;
    try {
      this.empty = true;
      this.columns = null;
      this.rowCount = null;
      this.finishPage(connection ?? null);
    } catch (error) {
      this.fail(error);
    }
  }

  handleError(err: unknown, connection?: PgPortalConnection): void {
    try {
      const wasOpen = this.portalOpen;
      // A close already put its own Close + Sync on the wire; a second Sync would answer
      // one query with two ReadyForQuery messages, and that close's Sync settles the wait.
      const closing = this.closeWait !== null;
      this.markFailed();
      const wait = this.takeWait();
      if (wait !== null) wait.reject(err);
      if (closing) return;
      this.resolveCloseWait();
      this.closePortalAndSync(connection ?? this.connection, wasOpen);
    } catch {
      // A handler never throws: the caller already has the raw error through the wait.
    }
  }

  handleReadyForQuery(_connection?: PgPortalConnection): void {
    try {
      const outcome = this.pendingOutcome;
      this.pendingOutcome = null;
      if (outcome !== null) {
        const wait = this.takeWait();
        if (wait !== null) this.resolvePage(wait, outcome);
      }
      this.resolveCloseWait();
    } catch {
      // Nothing to settle: the client is idle again either way.
    }
  }

  handleCopyInResponse(_connection?: PgPortalConnection): void {
    // no-op: the portal never streams COPY data in
  }

  handleCopyData(): void {
    // no-op
  }

  // --- internals --------------------------------------------------------------

  private markFailed(): void {
    this.failed = true;
    this.isClosed = true;
    this.portalOpen = false;
    this.pendingOutcome = null;
  }

  /**
   * Closes the unnamed portal before Sync: inside an explicit transaction an unnamed portal
   * survives Sync until the end of the transaction, so a failed step must close it explicitly.
   */
  private closePortalAndSync(ref: PgPortalConnection | null | undefined, wasOpen: boolean): void {
    if (ref === null || ref === undefined) return;
    if (wasOpen) {
      try {
        ref.close({ type: 'P', name: '' });
      } catch {
        // Best effort: the step already settled the caller's promise.
      }
    }
    try {
      ref.sync();
    } catch {
      // Best effort: the step already settled the caller's promise.
    }
  }

  private armTimer(wait: PageWait, timeoutMs: number): void {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    wait.timer = setTimeout(() => {
      wait.timer = null;
      if (this.wait === wait) this.wait = null;
      const wasOpen = this.portalOpen;
      this.markFailed();
      wait.reject(new Error(TIMEOUT_MESSAGE));
      this.closePortalAndSync(this.connection, wasOpen);
      this.resolveCloseWait();
    }, timeoutMs);
  }

  private takeWait(): PageWait | null {
    const wait = this.wait;
    this.wait = null;
    if (wait !== null) {
      clearTimer(wait.timer);
      wait.timer = null;
    }
    return wait;
  }

  /** Closes the portal after the last page and resolves the page wait on ReadyForQuery. */
  private finishPage(connection: PgPortalConnection | null): void {
    this.isClosed = true;
    const outcome = this.buildOutcome(false);
    const ref = connection ?? this.connection;
    if (this.portalOpen && ref !== null) {
      this.portalOpen = false;
      this.pendingOutcome = outcome;
      try {
        ref.close({ type: 'P', name: '' });
        ref.sync();
        return;
      } catch {
        this.pendingOutcome = null;
      }
    }
    this.portalOpen = false;
    this.pendingOutcome = null;
    const wait = this.takeWait();
    if (wait !== null) this.resolvePage(wait, outcome);
  }

  private buildOutcome(hasMore: boolean): PageOutcome {
    if (this.empty) return { page: null, affectedRows: null };
    if (this.columns === null) return { page: null, affectedRows: this.rowCount };
    const page: SqlCursorPage = {
      rows: this.rows,
      hasMore,
      rowCount: hasMore ? null : this.totalRows,
      durationMs: Math.max(0, Date.now() - this.stepStartedAt),
    };
    this.rows = [];
    return { page, affectedRows: null };
  }

  private resolvePage(wait: PageWait, outcome: PageOutcome): void {
    if (wait.kind === 'start') {
      wait.resolve({
        columns: this.columns,
        page: outcome.page,
        affectedRows: outcome.affectedRows,
      });
      return;
    }
    wait.resolve(outcome.page ?? emptyPage(this.reportedRowCount()));
  }

  /** Total rows of a row-returning result set; the command tag count for anything else. */
  private reportedRowCount(): number | null {
    if (this.columns !== null && !this.failed) return this.totalRows;
    return this.rowCount;
  }

  private resolveCloseWait(): void {
    const wait = this.closeWait;
    this.closeWait = null;
    if (wait === null) return;
    clearTimer(wait.timer);
    wait.timer = null;
    wait.resolve();
  }
}

/** Runs `sql` through an extended-protocol portal and reads the first page. */
export function openPgPortal(
  client: PgPortalClient,
  sql: string,
  types: PgTypeParsers,
  maxRows: number,
  timeoutMs: number,
): Promise<PgPortalStart> {
  const cursor = new PgPortalCursor(types);
  const started = cursor.start(sql, maxRows, timeoutMs);
  try {
    client.query(cursor);
  } catch (error) {
    cursor.fail(error);
  }
  return started.then((result) => ({
    columns: result.columns,
    firstPage: result.page,
    affectedRows: result.affectedRows,
    cursor: result.page !== null && result.page.hasMore ? cursor : null,
  }));
}
