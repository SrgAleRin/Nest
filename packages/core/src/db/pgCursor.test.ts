import { describe, expect, it, vi } from 'vitest';
import { openPgPortal, pgTypeName, PgPortalCursor } from './pgCursor.js';
import type {
  PgPortalClient,
  PgPortalConnection,
  PgPortalStart,
  PgTypeParsers,
} from './pgCursor.js';
import { pgTypeName as pgTypeNameFromDriver, usesPortal } from './postgres.js';
import type { SqlCursorPage } from './types.js';

type Call = { method: string; config: unknown };

/** Records every protocol call the portal makes on pg's Connection. */
class FakeConnection implements PgPortalConnection {
  readonly calls: Call[] = [];

  private record(method: string, config: unknown): void {
    this.calls.push({ method, config });
  }

  parse(config: { text: string; name?: string }): void {
    this.record('parse', config);
  }

  bind(config: { portal: string; statement: string; values?: unknown[] }): void {
    this.record('bind', config);
  }

  describe(config: { type: 'P' | 'S'; name: string }): void {
    this.record('describe', config);
  }

  execute(config: { portal: string; rows: number }): void {
    this.record('execute', config);
  }

  flush(): void {
    this.record('flush', undefined);
  }

  sync(): void {
    this.record('sync', undefined);
  }

  close(config: { type: 'P' | 'S'; name: string }): void {
    this.record('close', config);
  }

  /** Method names in the order they were sent, for compact assertions. */
  methods(): string[] {
    return this.calls.map((call) => call.method);
  }

  /** Configs of one method, in call order. */
  of(method: string): unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.config);
  }
}

/** The Submittable handlers pg's Client calls on the active query. */
interface PortalSubmittable {
  submit(connection: PgPortalConnection): null;
  handleRowDescription(msg: unknown): void;
  handleDataRow(msg: unknown): void;
  handlePortalSuspended(connection?: PgPortalConnection): void;
  handleCommandComplete(msg: unknown, connection?: PgPortalConnection): void;
  handleError(err: unknown, connection?: PgPortalConnection): void;
  handleReadyForQuery(connection?: PgPortalConnection): void;
  handleEmptyQuery(connection?: PgPortalConnection): void;
  handleCopyInResponse(connection?: PgPortalConnection): void;
  handleCopyData(): void;
  fetch(maxRows: number, timeoutMs: number): Promise<SqlCursorPage>;
  close(): Promise<void>;
  readonly closed: boolean;
}

/** A fake pg Client: `query(cursor)` submits the Submittable straight away. */
class FakeClient implements PgPortalClient {
  cursor: PortalSubmittable | null = null;

  constructor(private readonly connection: FakeConnection) {}

  query(config: unknown): unknown {
    const submittable = config as PortalSubmittable;
    this.cursor = submittable;
    submittable.submit(this.connection);
    return config;
  }
}

/** Type parsers shaped like `pg.types`: int4 and bool get real parsers, the rest stay strings. */
const TYPES: PgTypeParsers = {
  getTypeParser: (oid) => {
    if (oid === 23) return (value) => Number.parseInt(value, 10);
    if (oid === 16) return (value) => value === 't' || value === 'true';
    return (value) => value;
  },
};

function field(name: string, dataTypeID: number, format = 'text') {
  return { name, dataTypeID, format };
}

interface Harness {
  connection: FakeConnection;
  client: FakeClient;
  cursor: PortalSubmittable;
  started: Promise<PgPortalStart>;
}

/** `timeoutMs` defaults to 0 (no timer) so a test that never settles a wait leaves no timer behind. */
function open(sql = 'SELECT id, name FROM people', maxRows = 2, timeoutMs = 0): Harness {
  const connection = new FakeConnection();
  const client = new FakeClient(connection);
  const started = openPgPortal(client, sql, TYPES, maxRows, timeoutMs);
  const cursor = client.cursor;
  if (cursor === null) throw new Error('openPgPortal did not hand the cursor to the client');
  return { connection, client, cursor, started };
}

describe('openPgPortal first page', () => {
  it('sends Parse, Bind, Describe, Execute and Flush, never Sync', () => {
    const { connection, cursor, started } = open();
    expect(connection.methods()).toEqual(['parse', 'bind', 'describe', 'execute', 'flush']);
    expect(connection.of('parse')).toEqual([{ text: 'SELECT id, name FROM people', name: '' }]);
    expect(connection.of('bind')).toEqual([
      {
        portal: '',
        statement: '',
        values: [],
        binary: false,
        valueMapper: expect.any(Function),
      },
    ]);
    expect(connection.of('describe')).toEqual([{ type: 'P', name: '' }]);
    expect(connection.of('execute')).toEqual([{ portal: '', rows: 2 }]);
    expect(connection.of('sync')).toEqual([]);
    // Keep the promise handled so a failing assertion does not leak an unhandled rejection.
    void started.catch(() => undefined);
    expect(cursor).toBeInstanceOf(PgPortalCursor);
  });

  it('resolves the first page on PortalSuspended with columns, parsed rows and a cursor', async () => {
    const { connection, cursor, started } = open();
    cursor.handleRowDescription({
      fields: [field('id', 23), field('name', 25)],
    });
    cursor.handleDataRow({ fields: ['1', 'ada'] });
    cursor.handleDataRow({ fields: ['2', null] });
    cursor.handlePortalSuspended(connection);

    const result = await started;
    expect(result.columns).toEqual([
      { name: 'id', dataType: 'int4', kind: 'number' },
      { name: 'name', dataType: 'text', kind: 'text' },
    ]);
    expect(result.firstPage).toEqual({
      rows: [
        [1, 'ada'],
        [2, null],
      ],
      hasMore: true,
      rowCount: null,
      durationMs: expect.any(Number),
    });
    expect(result.firstPage?.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.affectedRows).toBeNull();
    expect(result.cursor).toBe(cursor);
    // Nothing else went on the wire: no Execute, Close or Sync before the next fetch.
    expect(connection.methods()).toEqual(['parse', 'bind', 'describe', 'execute', 'flush']);
  });

  it('keeps dates, json and booleans as the parsers return them', async () => {
    const { connection, cursor, started } = open('SELECT * FROM events');
    cursor.handleRowDescription({
      fields: [field('active', 16), field('payload', 3802), field('created_at', 1114)],
    });
    cursor.handleDataRow({ fields: ['t', '{"a":1}', '2024-01-02 03:04:05'] });
    cursor.handleCommandComplete({ text: 'SELECT 1' }, connection);
    cursor.handleReadyForQuery(connection);

    const result = await started;
    expect(result.columns).toEqual([
      { name: 'active', dataType: 'bool', kind: 'boolean' },
      { name: 'payload', dataType: 'jsonb', kind: 'json' },
      { name: 'created_at', dataType: 'timestamp', kind: 'time' },
    ]);
    expect(result.firstPage?.rows).toEqual([[true, '{"a":1}', '2024-01-02 03:04:05']]);
    expect(result.firstPage?.hasMore).toBe(false);
    expect(result.firstPage?.rowCount).toBe(1);
    expect(result.cursor).toBeNull();
  });
});

describe('PgPortalCursor.fetch', () => {
  async function suspended(): Promise<Harness> {
    const harness = open();
    harness.cursor.handleRowDescription({ fields: [field('id', 23), field('name', 25)] });
    harness.cursor.handleDataRow({ fields: ['1', 'ada'] });
    harness.cursor.handleDataRow({ fields: ['2', 'grace'] });
    harness.cursor.handlePortalSuspended(harness.connection);
    await harness.started;
    return harness;
  }

  it('asks for exactly one more page and resolves only its rows', async () => {
    const { connection, cursor } = await suspended();
    const page = cursor.fetch(2, 60_000);
    expect(connection.methods().slice(-2)).toEqual(['execute', 'flush']);
    expect(connection.of('execute')).toEqual([
      { portal: '', rows: 2 },
      { portal: '', rows: 2 },
    ]);
    expect(connection.of('sync')).toEqual([]);

    cursor.handleDataRow({ fields: ['3', 'linus'] });
    cursor.handleDataRow({ fields: ['4', null] });
    cursor.handlePortalSuspended(connection);

    await expect(page).resolves.toEqual({
      rows: [
        [3, 'linus'],
        [4, null],
      ],
      hasMore: true,
      rowCount: null,
      durationMs: expect.any(Number),
    });
  });

  it('closes the portal and reports the exact row count on the last page', async () => {
    const { connection, cursor } = await suspended();
    const page = cursor.fetch(5, 60_000);
    cursor.handleDataRow({ fields: ['3', 'linus'] });
    // PostgreSQL reports only the rows of this Execute call in the command tag.
    cursor.handleCommandComplete({ text: 'SELECT 1' }, connection);
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);
    expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);

    cursor.handleReadyForQuery(connection);
    await expect(page).resolves.toEqual({
      rows: [[3, 'linus']],
      hasMore: false,
      rowCount: 3,
      durationMs: expect.any(Number),
    });
    expect(cursor.closed).toBe(true);

    const callsBefore = connection.calls.length;
    await expect(cursor.fetch(5, 60_000)).resolves.toEqual({
      rows: [],
      hasMore: false,
      rowCount: 3,
      durationMs: 0,
    });
    expect(connection.calls.length).toBe(callsBefore);
  });

  it('rejects a concurrent fetch while one is already pending', async () => {
    const { cursor } = await suspended();
    const first = cursor.fetch(2, 60_000);
    await expect(cursor.fetch(2, 60_000)).rejects.toThrow(/in progress/i);
    cursor.handlePortalSuspended();
    await expect(first).resolves.toMatchObject({ hasMore: true });
  });

  it('resolves an empty page for a fetch after the portal is finished', async () => {
    const { connection, cursor } = await suspended();
    const page = cursor.fetch(2, 60_000);
    cursor.handleDataRow({ fields: ['3', 'linus'] });
    cursor.handleDataRow({ fields: ['4', null] });
    cursor.handleCommandComplete({ text: 'SELECT 2' }, connection);
    cursor.handleReadyForQuery(connection);
    await expect(page).resolves.toEqual({
      rows: [
        [3, 'linus'],
        [4, null],
      ],
      hasMore: false,
      rowCount: 4,
      durationMs: expect.any(Number),
    });

    const callsBefore = connection.calls.length;
    await expect(cursor.fetch(1, 60_000)).resolves.toEqual({
      rows: [],
      hasMore: false,
      rowCount: 4,
      durationMs: 0,
    });
    expect(connection.calls.length).toBe(callsBefore);
  });

  it('closes the portal on the real EOF shape with no rows and rowCount 0 from the tag', async () => {
    const { connection, cursor } = await suspended();
    const page = cursor.fetch(2, 60_000);
    cursor.handleCommandComplete({ text: 'SELECT 0' }, connection);
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);

    cursor.handleReadyForQuery(connection);
    await expect(page).resolves.toEqual({
      rows: [],
      hasMore: false,
      rowCount: 2,
      durationMs: expect.any(Number),
    });
    expect(cursor.closed).toBe(true);
  });
});

describe('PgPortalCursor.close', () => {
  it('closes the open portal before EOF and resolves on ReadyForQuery', async () => {
    const { connection, cursor } = open();
    cursor.handleRowDescription({ fields: [field('id', 23)] });
    cursor.handleDataRow({ fields: ['1'] });
    cursor.handlePortalSuspended(connection);
    const executesBefore = connection.of('execute').length;

    const closed = cursor.close();
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);
    expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);
    expect(connection.of('execute').length).toBe(executesBefore);

    cursor.handleReadyForQuery(connection);
    await expect(closed).resolves.toBeUndefined();
    expect(cursor.closed).toBe(true);

    // Idempotent: a second close resolves without touching the connection again.
    const callsBefore = connection.calls.length;
    await expect(cursor.close()).resolves.toBeUndefined();
    expect(connection.calls.length).toBe(callsBefore);
  });

  it('stops waiting for the server after the 500 ms guard', async () => {
    vi.useFakeTimers();
    try {
      const { cursor } = open();
      cursor.handlePortalSuspended();
      const closed = cursor.close();
      await vi.advanceTimersByTimeAsync(500);
      await expect(closed).resolves.toBeUndefined();
      expect(cursor.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends no second Sync when a row handler throws while close is in flight', async () => {
    const throwingRowTypes: PgTypeParsers = {
      getTypeParser: (oid) => {
        if (oid === 23) {
          return () => {
            throw new Error('bad row value');
          };
        }
        return (value) => value;
      },
    };
    const connection = new FakeConnection();
    const client = new FakeClient(connection);
    const started = openPgPortal(client, 'SELECT id FROM people', throwingRowTypes, 2, 0);
    const cursor = client.cursor;
    if (cursor === null) throw new Error('openPgPortal did not hand the cursor to the client');
    const settled = started.catch((error: unknown) => error);

    cursor.handleRowDescription({ fields: [field('id', 23)] });
    const closed = cursor.close();
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);

    // With the close in flight a late row must not send its own Close + Sync.
    expect(() => cursor.handleDataRow({ fields: ['1'] })).not.toThrow();
    expect(connection.of('sync')).toHaveLength(1);
    expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);

    cursor.handleReadyForQuery(connection);
    await expect(closed).resolves.toBeUndefined();
    expect(connection.of('sync')).toHaveLength(1);
    await expect(settled).resolves.toBeInstanceOf(Error);
  });

  it('sends no second Sync when an ErrorResponse arrives while close is in flight', async () => {
    const { connection, cursor, started } = open();
    cursor.handleRowDescription({ fields: [field('id', 23)] });
    cursor.handleDataRow({ fields: ['1'] });
    cursor.handlePortalSuspended(connection);
    await started;

    let resolved = false;
    const closed = cursor.close().then(() => {
      resolved = true;
    });
    expect(connection.of('sync')).toHaveLength(1);

    // The cancel/timeout ErrorResponse for the in-flight step must not send a second Sync
    // and must not settle the close before its own ReadyForQuery acknowledges the Close.
    expect(() =>
      cursor.handleError(new Error('canceling statement due to user request'), connection),
    ).not.toThrow();
    expect(connection.of('sync')).toHaveLength(1);
    expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);
    await Promise.resolve();
    expect(resolved).toBe(false);

    cursor.handleReadyForQuery(connection);
    await expect(closed).resolves.toBeUndefined();
    expect(resolved).toBe(true);
    expect(connection.of('sync')).toHaveLength(1);
  });

  it('sends no second Sync when a handler fails through fail() while close is in flight', async () => {
    const { connection, cursor, started } = open();
    const settled = started.catch((error: unknown) => error);
    const closed = cursor.close();
    expect(connection.of('sync')).toHaveLength(1);

    const brokenTag = {
      get text(): string {
        throw new Error('bad command tag');
      },
    };
    expect(() => cursor.handleCommandComplete(brokenTag, connection)).not.toThrow();
    expect(connection.of('sync')).toHaveLength(1);
    expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);
    await expect(closed).resolves.toBeUndefined();
    await expect(settled).resolves.toBeInstanceOf(Error);
  });
});

describe('PgPortalCursor errors', () => {
  it('rejects the pending page with the raw error, sends Sync, and lets close resolve', async () => {
    const { connection, cursor, started } = open();
    const raw = { code: '42P01', message: 'relation "nope" does not exist' };
    cursor.handleRowDescription({ fields: [field('id', 23)] });

    expect(() => cursor.handleError(raw, connection)).not.toThrow();
    expect(connection.of('sync')).toHaveLength(1);
    await expect(started).rejects.toBe(raw);
    expect(cursor.closed).toBe(true);
    await expect(cursor.close()).resolves.toBeUndefined();
    await expect(cursor.fetch(2, 60_000)).resolves.toEqual({
      rows: [],
      hasMore: false,
      rowCount: null,
      durationMs: 0,
    });
  });

  it('rejects a pending fetch with the raw error', async () => {
    const { connection, cursor, started } = open();
    cursor.handleRowDescription({ fields: [field('id', 23)] });
    cursor.handlePortalSuspended(connection);
    await started;

    const page = cursor.fetch(1, 60_000);
    const raw = { code: '57014', message: 'canceling statement due to user request' };
    cursor.handleError(raw, connection);
    await expect(page).rejects.toBe(raw);
    expect(cursor.closed).toBe(true);
  });

  it('closes the open portal before Sync when an error arrives mid-fetch', async () => {
    const { connection, cursor, started } = open();
    cursor.handleRowDescription({ fields: [field('id', 23)] });
    cursor.handleDataRow({ fields: ['1'] });
    cursor.handlePortalSuspended(connection);
    await started;

    const page = cursor.fetch(1, 60_000);
    const raw = { code: '57014', message: 'canceling statement due to user request' };
    cursor.handleError(raw, connection);
    expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);
    await expect(page).rejects.toBe(raw);
    expect(cursor.closed).toBe(true);
  });

  it('closes the portal and sends Sync when a handler fails mid-stream', async () => {
    const throwingTypes: PgTypeParsers = {
      getTypeParser: (oid) => {
        if (oid === 23) throw new Error('bad type parser');
        return (value) => value;
      },
    };
    const connection = new FakeConnection();
    const client = new FakeClient(connection);
    const started = openPgPortal(client, 'SELECT id FROM people', throwingTypes, 2, 0);
    const cursor = client.cursor;
    if (cursor === null) throw new Error('openPgPortal did not hand the cursor to the client');

    cursor.handleRowDescription({ fields: [field('id', 23)] });

    await expect(started).rejects.toThrow('bad type parser');
    expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);
    expect(cursor.closed).toBe(true);
    await expect(cursor.close()).resolves.toBeUndefined();
  });

  it('never throws from a handler when no connection was recorded', async () => {
    const cursor = new PgPortalCursor(TYPES);
    // No submit(): every handler and close must still be safe to call.
    expect(() => cursor.handleRowDescription({ fields: [field('id', 23)] })).not.toThrow();
    expect(() => cursor.handleDataRow({ fields: ['1'] })).not.toThrow();
    expect(() => cursor.handlePortalSuspended()).not.toThrow();
    expect(() => cursor.handleCommandComplete({ text: 'SELECT 1' })).not.toThrow();
    expect(() => cursor.handleError(new Error('boom'))).not.toThrow();
    expect(() => cursor.handleReadyForQuery()).not.toThrow();
    expect(() => cursor.handleEmptyQuery()).not.toThrow();
    expect(() => cursor.handleCopyInResponse()).not.toThrow();
    expect(() => cursor.handleCopyData()).not.toThrow();
    await expect(cursor.close()).resolves.toBeUndefined();
  });

  it('marks the cursor failed when submit cannot write to the connection', async () => {
    const connection = new FakeConnection();
    connection.parse = () => {
      throw new Error('socket gone');
    };
    const client = new FakeClient(connection);
    const started = openPgPortal(client, 'SELECT 1', TYPES, 2, 60_000);
    await expect(started).rejects.toThrow('socket gone');
    expect(client.cursor?.closed).toBe(true);
  });
});

describe('statements without a result set', () => {
  it('resolves a command without RowDescription after Close and ReadyForQuery', async () => {
    const { connection, cursor, started } = open('INSERT INTO people VALUES (1)');
    cursor.handleCommandComplete({ text: 'INSERT 0 1' }, connection);
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);
    cursor.handleReadyForQuery(connection);

    await expect(started).resolves.toEqual({
      columns: null,
      firstPage: null,
      affectedRows: 1,
      cursor: null,
    });
  });

  it('reads the trailing integer of UPDATE and DELETE tags', async () => {
    for (const [tag, count] of [
      ['UPDATE 42', 42],
      ['DELETE 0', 0],
      ['CREATE TABLE', null],
    ] as const) {
      const { connection, cursor, started } = open('UPDATE people SET name = name');
      cursor.handleCommandComplete({ text: tag }, connection);
      cursor.handleReadyForQuery(connection);
      const result = await started;
      expect(result.affectedRows).toBe(count);
      expect(result.firstPage).toBeNull();
      expect(result.cursor).toBeNull();
    }
  });

  it('treats an empty query as no columns, no rows and no affected rows', async () => {
    const { connection, cursor, started } = open('/* nothing */');
    cursor.handleEmptyQuery(connection);
    expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);
    cursor.handleReadyForQuery(connection);
    await expect(started).resolves.toEqual({
      columns: null,
      firstPage: null,
      affectedRows: null,
      cursor: null,
    });
  });

  it('reports a SELECT without rows as an empty last page with rowCount 0', async () => {
    const { connection, cursor, started } = open('SELECT id FROM people WHERE false');
    cursor.handleRowDescription({ fields: [field('id', 23)] });
    cursor.handleCommandComplete({ text: 'SELECT 0' }, connection);
    cursor.handleReadyForQuery(connection);
    const result = await started;
    expect(result.columns).toEqual([{ name: 'id', dataType: 'int4', kind: 'number' }]);
    expect(result.firstPage).toEqual({
      rows: [],
      hasMore: false,
      rowCount: 0,
      durationMs: expect.any(Number),
    });
    expect(result.cursor).toBeNull();
  });
});

describe('PgPortalCursor timeouts', () => {
  it('rejects a stalled first page, syncs and closes the cursor', async () => {
    vi.useFakeTimers();
    try {
      const { connection, cursor, started } = open('SELECT id FROM people', 2, 1_000);
      const rejection = expect(started).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;
      expect(cursor.closed).toBe(true);
      expect(connection.of('sync')).toHaveLength(1);
      expect(connection.of('close')).toEqual([{ type: 'P', name: '' }]);
      expect(connection.methods().slice(-2)).toEqual(['close', 'sync']);
      await expect(cursor.fetch(2, 1_000)).resolves.toEqual({
        rows: [],
        hasMore: false,
        rowCount: null,
        durationMs: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends only Sync when a timed-out cursor is submitted later', async () => {
    vi.useFakeTimers();
    try {
      const cursor = new PgPortalCursor(TYPES);
      const started = cursor.start('SELECT id FROM people', 2, 1_000);
      const rejection = expect(started).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;

      const connection = new FakeConnection();
      expect(cursor.submit(connection)).toBeNull();
      expect(connection.methods()).toEqual(['sync']);
      expect(connection.of('parse')).toEqual([]);
      expect(connection.of('execute')).toEqual([]);
      // The portal was never opened, so a later fetch writes nothing to the connection.
      await expect(cursor.fetch(2, 1_000)).resolves.toEqual({
        rows: [],
        hasMore: false,
        rowCount: null,
        durationMs: 0,
      });
      expect(connection.methods()).toEqual(['sync']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a stalled fetch', async () => {
    vi.useFakeTimers();
    try {
      const { connection, cursor, started } = open();
      cursor.handleRowDescription({ fields: [field('id', 23)] });
      cursor.handleDataRow({ fields: ['1'] });
      cursor.handlePortalSuspended(connection);
      await started;

      const timedOut = cursor.fetch(1, 250);
      const rejection = expect(timedOut).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(250);
      await rejection;
      expect(cursor.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not fire the timeout once the page settles', async () => {
    vi.useFakeTimers();
    try {
      const { connection, cursor, started } = open('SELECT id FROM people', 2, 1_000);
      cursor.handleRowDescription({ fields: [field('id', 23)] });
      cursor.handleCommandComplete({ text: 'SELECT 0' }, connection);
      cursor.handleReadyForQuery(connection);
      await expect(started).resolves.toMatchObject({ cursor: null });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(cursor.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('usesPortal', () => {
  it('accepts statement shapes that can run in the extended protocol', () => {
    const portal = [
      'SELECT 1',
      '  select id from people',
      '-- leading comment\nSELECT 1',
      '/* block */ SELECT 1',
      '/**/ SELECT 1',
      '/* /* inner */ still a comment */ SELECT 1',
      '/* a */ -- b\n  ( SELECT 1 )',
      '((SELECT 1))',
      'WITH x AS (SELECT 1) SELECT * FROM x',
      'VALUES (1), (2)',
      'TABLE people',
      'SHOW server_version',
      'EXPLAIN ANALYZE SELECT 1',
      "INSERT INTO people (name) VALUES ('ada') RETURNING id",
      "UPDATE people SET name = 'grace' RETURNING *",
      'DELETE FROM people WHERE id = 1 RETURNING *',
      'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE',
      'CALL do_work()',
      'FETCH 10 FROM cursor_name',
      'MOVE 10 FROM cursor_name',
      'EXECUTE prepared(1)',
      'DESCRIBE prepared',
    ];
    for (const sql of portal) expect(usesPortal(sql), sql).toBe(true);
  });

  it('keeps session control and DDL on the simple query protocol', () => {
    const simple = [
      '',
      '   ',
      '-- only a comment',
      '/* only a comment */',
      '/* /* inner */ never closed SELECT 1',
      '/*/ SELECT 1',
      'SET search_path = public',
      'RESET ALL',
      'BEGIN',
      'COMMIT',
      'ROLLBACK',
      'SAVEPOINT s',
      'RELEASE SAVEPOINT s',
      'CREATE TABLE people (id int)',
      'DROP TABLE people',
      'ALTER TABLE people ADD COLUMN age int',
      'TRUNCATE people',
      'VACUUM ANALYZE people',
      'ANALYZE people',
      'COPY people FROM STDIN',
      'LISTEN channel',
      'NOTIFY channel',
      'GRANT SELECT ON people TO reader',
      'REVOKE SELECT ON people FROM reader',
      'PREPARE plan (int) AS SELECT $1',
      'DEALLOCATE plan',
      'DISCARD ALL',
      'LOCK TABLE people',
      'DO $$ BEGIN END $$',
      "COMMENT ON TABLE people IS 'x'",
      'CLUSTER people',
      'REINDEX TABLE people',
      'CHECKPOINT',
      ')',
    ];
    for (const sql of simple) expect(usesPortal(sql), sql).toBe(false);
  });
});

describe('pgTypeName', () => {
  it('names the common OIDs and falls back to the raw OID', () => {
    expect(pgTypeName(23)).toBe('int4');
    expect(pgTypeName(25)).toBe('text');
    expect(pgTypeName(3802)).toBe('jsonb');
    expect(pgTypeName(1700)).toBe('numeric');
    expect(pgTypeName(999_999)).toBe('oid:999999');
  });

  it('is re-exported unchanged from postgres.ts', () => {
    expect(pgTypeNameFromDriver).toBe(pgTypeName);
  });
});
