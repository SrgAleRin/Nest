import { describe, expect, it } from 'vitest';
import { MssqlStreamCursor, mssqlColumns, mssqlRowCells, openMssqlCursor } from './mssqlCursor.js';
import type { MssqlStreamRequest } from './mssqlCursor.js';

const COLUMNS = [
  { name: 'id', type: { name: 'int' } },
  { name: 'name', type: { name: 'nvarchar' } },
];

/** A fake mssql streaming request: records pause/resume/cancel and lets a test emit events. */
class FakeRequest implements MssqlStreamRequest {
  stream?: boolean;
  arrayRowMode?: boolean;
  calls: string[] = [];
  queries: string[] = [];
  streamAtQuery: boolean | undefined = undefined;
  arrayRowModeAtQuery: boolean | undefined = undefined;
  private listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  pause(): void {
    this.calls.push('pause');
    this.emit('pause');
  }

  resume(): void {
    this.calls.push('resume');
    this.emit('resume');
  }

  cancel(): void {
    this.calls.push('cancel');
  }

  query(sql: string): Promise<unknown> {
    this.calls.push('query');
    this.queries.push(sql);
    this.streamAtQuery = this.stream;
    this.arrayRowModeAtQuery = this.arrayRowMode;
    return Promise.resolve({});
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
  }

  count(name: string): number {
    return this.calls.filter((call) => call === name).length;
  }
}

/** Opens a cursor whose first page is full (one row), paused with the request still open. */
async function openFullCursor(request: FakeRequest): Promise<MssqlStreamCursor> {
  const started = openMssqlCursor(request, 'select id, name from t', 1, 1000, {});
  request.emit('recordset', COLUMNS);
  request.emit('row', [1, 'a']);
  const start = await started;
  const cursor = start.cursor;
  if (cursor === null) throw new Error('expected an open cursor');
  return cursor;
}

describe('openMssqlCursor', () => {
  it('streams array rows and returns the first page paused at the limit', async () => {
    const request = new FakeRequest();
    const started = openMssqlCursor(request, 'select id, name from t', 2, 1000, {});
    expect(request.streamAtQuery).toBe(true);
    expect(request.arrayRowModeAtQuery).toBe(true);
    expect(request.queries).toEqual(['select id, name from t']);

    request.emit('recordset', COLUMNS);
    request.emit('row', [1, 'a']);
    request.emit('row', [2, 'b']);
    request.emit('row', [3, 'c']);

    const start = await started;
    expect(start.columns).toEqual([
      { name: 'id', dataType: 'int', kind: 'number' },
      { name: 'name', dataType: 'nvarchar', kind: 'text' },
    ]);
    expect(start.firstPage).toEqual({
      rows: [
        [1, 'a'],
        [2, 'b'],
      ],
      hasMore: true,
      rowCount: null,
      durationMs: expect.any(Number),
    });
    expect(start.affectedRows).toBeNull();
    expect(start.cursor).toBeInstanceOf(MssqlStreamCursor);
    expect(request.count('pause')).toBe(1);
    expect(request.count('resume')).toBe(0);
  });

  it('drops the rows of a second recordset but still drains to done', async () => {
    const request = new FakeRequest();
    const started = openMssqlCursor(request, 'select 1; select 2', 10, 1000, {});
    request.emit('recordset', COLUMNS);
    request.emit('row', [1, 'a']);
    request.emit('recordset', [{ name: 'other', type: { name: 'int' } }]);
    request.emit('row', [2, 'b']);
    request.emit('done', { rowsAffected: 0 });
    const start = await started;
    expect(start.columns?.map((column) => column.name)).toEqual(['id', 'name']);
    expect(start.firstPage).toEqual({
      rows: [[1, 'a']],
      hasMore: false,
      rowCount: 1,
      durationMs: expect.any(Number),
    });
    expect(start.cursor).toBeNull();
  });

  it('resolves a command without a result set with its affected rows', async () => {
    const request = new FakeRequest();
    const started = openMssqlCursor(request, 'update t set a = 1', 500, 1000, {});
    request.emit('rowsaffected', 4);
    request.emit('done', { rowsAffected: 4 });
    const start = await started;
    expect(start).toEqual({ columns: null, firstPage: null, affectedRows: 4, cursor: null });
    expect(request.count('pause')).toBe(0);
  });

  it('rejects the first page on an error event', async () => {
    const request = new FakeRequest();
    const started = openMssqlCursor(request, 'select 1', 10, 1000, {});
    request.emit('recordset', COLUMNS);
    request.emit('error', new Error('boom'));
    await expect(started).rejects.toThrow('boom');
  });

  it('times out a stalled first page and cancels the request', async () => {
    const request = new FakeRequest();
    const started = openMssqlCursor(request, 'select 1', 10, 20, {});
    await expect(started).rejects.toThrow('Query timed out');
    expect(request.count('cancel')).toBe(1);
  });
});

describe('MssqlStreamCursor', () => {
  it('keeps rows that arrive after pause in the stash and hands them out first', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    request.emit('row', [2, 'b']);
    request.emit('row', [3, 'c']);
    const before = request.calls.length;
    const page = await cursor.fetch(1, 1000);
    expect(page.rows).toEqual([[2, 'b']]);
    expect(page.hasMore).toBe(true);
    expect(page.rowCount).toBeNull();
    expect(request.calls.slice(before)).toEqual(['pause']);

    const next = await cursor.fetch(1, 1000);
    expect(next.rows).toEqual([[3, 'c']]);
    expect(next.hasMore).toBe(true);
    expect(request.calls.slice(before)).toEqual(['pause', 'pause']);
  });

  it('reports a null row count while stashed rows remain after done', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    request.emit('row', [2, 'b']);
    request.emit('row', [3, 'c']);
    request.emit('done', { rowsAffected: 3 });

    const first = await cursor.fetch(1, 1000);
    expect(first).toEqual({
      rows: [[2, 'b']],
      hasMore: true,
      rowCount: null,
      durationMs: 0,
    });

    const last = await cursor.fetch(1, 1000);
    expect(last).toEqual({
      rows: [[3, 'c']],
      hasMore: false,
      rowCount: 3,
      durationMs: 0,
    });
  });

  it('re-arms the stash pause when rows keep arriving past the limit', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const pausesBefore = request.count('pause');

    for (let n = 2; n <= 10_003; n += 1) request.emit('row', [n, 'x']);
    expect(request.count('pause') - pausesBefore).toBe(2);

    request.emit('done', { rowsAffected: 10_003 });
    const rows: unknown[][] = [];
    for (;;) {
      const page = await cursor.fetch(4000, 1000);
      rows.push(...page.rows);
      if (!page.hasMore) break;
    }
    expect(rows).toHaveLength(10_002);
    expect(rows[0]).toEqual([2, 'x']);
    expect(rows.at(-1)).toEqual([10_003, 'x']);
    expect(rows.map((row) => row[0])).toEqual(
      Array.from({ length: 10_002 }, (_, index) => index + 2),
    );
  });

  it('drops a later recordset that arrives while the cursor is paused', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const before = request.calls.length;
    request.emit('recordset', [{ name: 'other', type: { name: 'int' } }]);
    request.emit('row', [2, 'b']);
    const fetching = cursor.fetch(10, 1000);
    request.emit('done', { rowsAffected: 0 });
    const page = await fetching;
    expect(page).toEqual({ rows: [], hasMore: false, rowCount: 1, durationMs: expect.any(Number) });
    expect(request.calls.slice(before)).toEqual(['resume']);
  });

  it('resumes on the next fetch and ends at done with the exact row count', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const before = request.calls.length;
    const fetching = cursor.fetch(10, 1000);
    expect(request.calls.slice(before)).toEqual(['resume']);
    request.emit('row', [2, 'b']);
    request.emit('row', [3, 'c']);
    request.emit('done', { rowsAffected: 3 });
    const page = await fetching;
    expect(page).toEqual({
      rows: [
        [2, 'b'],
        [3, 'c'],
      ],
      hasMore: false,
      rowCount: 3,
      durationMs: expect.any(Number),
    });

    const after = await cursor.fetch(10, 1000);
    expect(after).toEqual({ rows: [], hasMore: false, rowCount: 3, durationMs: 0 });
    expect(request.calls.slice(before)).toEqual(['resume']);
  });

  it('rejects a second concurrent fetch', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const first = cursor.fetch(10, 1000);
    await expect(cursor.fetch(10, 1000)).rejects.toThrow('A fetch is already pending');
    request.emit('done', { rowsAffected: 1 });
    await expect(first).resolves.toMatchObject({ hasMore: false, rowCount: 1 });
  });

  it('rejects the pending page on an error event and still closes', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const fetching = cursor.fetch(10, 1000);
    request.emit('error', new Error('wire broke'));
    await expect(fetching).rejects.toThrow('wire broke');
    await expect(cursor.close()).resolves.toBeUndefined();
  });

  it('cancels on close and waits for done', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const before = request.calls.length;
    const closing = cursor.close();
    expect(request.calls.slice(before)).toEqual(['cancel']);
    request.emit('done', { rowsAffected: 0 });
    await expect(closing).resolves.toBeUndefined();
    expect(request.count('resume')).toBe(0);
  });

  it('rejects a pending fetch when closed before it settles', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const fetching = cursor.fetch(10, 1000);
    const closing = cursor.close();
    await expect(fetching).rejects.toThrow('Cursor closed');
    request.emit('done', { rowsAffected: 0 });
    await expect(closing).resolves.toBeUndefined();
  });

  it('gives up on a stalled close after cancelDrainTimeoutMs', async () => {
    const request = new FakeRequest();
    let stalled = 0;
    const started = openMssqlCursor(request, 'select id from t', 1, 1000, {
      cancelDrainTimeoutMs: 20,
      onStalledClose: () => {
        stalled += 1;
      },
    });
    request.emit('recordset', COLUMNS);
    request.emit('row', [1, 'a']);
    const start = await started;
    const cursor = start.cursor;
    if (cursor === null) throw new Error('expected an open cursor');

    const beganAt = Date.now();
    await cursor.close();
    expect(Date.now() - beganAt).toBeGreaterThanOrEqual(10);
    expect(request.count('cancel')).toBe(1);
    expect(request.count('resume')).toBe(0);
    expect(stalled).toBe(1);
  });

  it('times out a stalled fetch, cancels the request and closes the cursor', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const beganAt = Date.now();
    await expect(cursor.fetch(10, 20)).rejects.toThrow('Query timed out');
    expect(Date.now() - beganAt).toBeGreaterThanOrEqual(10);
    expect(request.count('cancel')).toBe(1);
    await expect(cursor.close()).resolves.toBeUndefined();
    await expect(cursor.fetch(10, 1000)).rejects.toThrow('Cursor is closed');
  });

  it('closes only once when called twice', async () => {
    const request = new FakeRequest();
    const cursor = await openFullCursor(request);
    const first = cursor.close();
    const second = cursor.close();
    request.emit('done', { rowsAffected: 0 });
    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
    expect(request.count('cancel')).toBe(1);
  });
});

describe('mssqlColumns', () => {
  it('keeps duplicate and unnamed column names in server order', () => {
    expect(
      mssqlColumns([
        { name: 'id', type: { name: 'int' } },
        { name: 'id', type: { name: 'int' } },
        { name: '', type: { name: 'nvarchar' } },
      ]),
    ).toEqual([
      { name: 'id', dataType: 'int', kind: 'number' },
      { name: 'id', dataType: 'int', kind: 'number' },
      { name: '', dataType: 'nvarchar', kind: 'text' },
    ]);
  });

  it('reads an object-shaped column map and falls back to unknown', () => {
    expect(
      mssqlColumns({
        id: { name: 'id', type: { name: 'int' } },
        odd: { name: 'odd' },
      }),
    ).toEqual([
      { name: 'id', dataType: 'int', kind: 'number' },
      { name: 'odd', dataType: 'unknown', kind: undefined },
    ]);
  });
});

describe('mssqlRowCells', () => {
  it('maps array rows and object rows to JSON-safe cells', () => {
    expect(mssqlRowCells([7, 'x', null, new Date('2024-01-02T03:04:05.000Z')])).toEqual([
      7,
      'x',
      null,
      '2024-01-02T03:04:05.000Z',
    ]);
    expect(mssqlRowCells({ id: 1, name: 'a', extra: undefined })).toEqual([1, 'a', null]);
  });
});
