import { EventEmitter } from 'node:events';
import type { FieldPacket } from 'mysql2/promise';
import { describe, expect, it, vi } from 'vitest';
import { openMysqlCursor } from './mysqlCursor.js';
import type { MysqlCursorHooks, MysqlRawConnection, MysqlStreamCommand } from './mysqlCursor.js';

type FakePacket =
  | { kind: 'fields'; fields: FieldPacket[] | undefined }
  | { kind: 'result'; row: unknown }
  | { kind: 'end' }
  | { kind: 'error'; error: unknown };

class FakeCommand extends EventEmitter {}

class FakeRawConnection implements MysqlRawConnection {
  readonly queries: Array<{ sql: string; rowsAsArray?: boolean }> = [];
  readonly log: string[] = [];
  readonly command = new FakeCommand();
  paused = false;
  pauseCount = 0;
  resumeCount = 0;
  private readonly packets: FakePacket[];
  private index = 0;

  constructor(packets: FakePacket[]) {
    this.packets = packets;
  }

  query(options: { sql: string; rowsAsArray?: boolean }): MysqlStreamCommand {
    this.queries.push(options);
    this.log.push('query');
    return this.command as unknown as MysqlStreamCommand;
  }

  pause(): void {
    this.paused = true;
    this.pauseCount += 1;
    this.log.push('pause');
  }

  resume(): void {
    this.resumeCount += 1;
    this.log.push('resume');
    this.paused = false;
    while (!this.paused && this.index < this.packets.length) {
      const packet = this.packets[this.index];
      this.index += 1;
      if (packet === undefined) break;
      this.dispatch(packet);
    }
  }

  emitEnd(): void {
    this.command.emit('end');
  }

  private dispatch(packet: FakePacket): void {
    if (packet.kind === 'fields') this.command.emit('fields', packet.fields);
    else if (packet.kind === 'result') this.command.emit('result', packet.row);
    else if (packet.kind === 'end') this.command.emit('end');
    else this.command.emit('error', packet.error);
  }
}

function field(name: string, columnType: number): FieldPacket {
  return { name, columnType, type: columnType } as unknown as FieldPacket;
}

function rowsPacket(rows: unknown[]): FakePacket[] {
  return rows.map((row) => ({ kind: 'result' as const, row }));
}

function hooks(overrides: Partial<MysqlCursorHooks> = {}): MysqlCursorHooks {
  return {
    killQuery: vi.fn(async () => undefined),
    cancelDrainTimeoutMs: 100,
    ...overrides,
  };
}

function tablePackets(total: number): FakePacket[] {
  const rows = Array.from({ length: total }, (_, index) => [index + 1, `name-${index + 1}`]);
  return [
    { kind: 'fields', fields: [field('id', 3), field('name', 253)] },
    ...rowsPacket(rows),
    { kind: 'end' },
  ];
}

describe('openMysqlCursor', () => {
  it('streams the first page and pauses the raw connection at the page limit', async () => {
    const raw = new FakeRawConnection(tablePackets(8));
    const start = await openMysqlCursor(raw, 'SELECT * FROM users', 3, 1000, hooks());

    expect(raw.queries).toEqual([{ sql: 'SELECT * FROM users', rowsAsArray: true }]);
    expect(raw.log.slice(0, 2)).toEqual(['query', 'pause']);
    expect(start.columns).toEqual([
      { name: 'id', dataType: 'int', kind: 'number' },
      { name: 'name', dataType: 'varchar', kind: 'text' },
    ]);
    expect(start.affectedRows).toBeNull();
    expect(start.cursor).not.toBeNull();
    expect(start.firstPage).toMatchObject({
      rows: [
        [1, 'name-1'],
        [2, 'name-2'],
        [3, 'name-3'],
      ],
      hasMore: true,
      rowCount: null,
    });
    expect(typeof start.firstPage?.durationMs).toBe('number');
    expect(raw.paused).toBe(true);
    expect(raw.pauseCount).toBe(2);
    expect(raw.resumeCount).toBe(1);
  });

  it('fetches later pages on demand and reports the exact row count at the end', async () => {
    const raw = new FakeRawConnection(tablePackets(7));
    const start = await openMysqlCursor(raw, 'SELECT * FROM users', 2, 1000, hooks());
    expect(start.cursor).not.toBeNull();
    const cursor = start.cursor;
    if (cursor === null) throw new Error('expected a cursor');
    expect(start.firstPage?.rows).toEqual([
      [1, 'name-1'],
      [2, 'name-2'],
    ]);
    expect(raw.resumeCount).toBe(1);

    const page = await cursor.fetch(10, 1000);
    expect(raw.resumeCount).toBe(2);
    expect(page.hasMore).toBe(false);
    expect(page.rowCount).toBe(7);
    expect(page.rows).toHaveLength(5);
    expect(page.rows[4]).toEqual([7, 'name-7']);

    const empty = await cursor.fetch(10, 1000);
    expect(raw.resumeCount).toBe(2);
    expect(empty).toMatchObject({
      rows: [],
      hasMore: false,
      rowCount: 7,
      durationMs: 0,
    });
  });

  it('resolves commands without a result set to affected rows and no cursor', async () => {
    const raw = new FakeRawConnection([
      { kind: 'fields', fields: undefined },
      { kind: 'result', row: { affectedRows: 3 } },
      { kind: 'end' },
    ]);
    const start = await openMysqlCursor(raw, 'UPDATE users SET active = 1', 10, 1000, hooks());

    expect(start).toEqual({
      columns: null,
      firstPage: null,
      affectedRows: 3,
      cursor: null,
    });
  });

  it('rejects with the raw error on the first page and mid-fetch, then close resolves', async () => {
    const firstError = new Error('first page failed');
    const firstRaw = new FakeRawConnection([
      { kind: 'fields', fields: [field('id', 3)] },
      { kind: 'error', error: firstError },
    ]);
    const firstHooks = hooks();
    await expect(
      openMysqlCursor(firstRaw, 'SELECT * FROM broken', 5, 1000, firstHooks),
    ).rejects.toBe(firstError);

    const midError = new Error('mid page failed');
    const midRaw = new FakeRawConnection([
      { kind: 'fields', fields: [field('id', 3)] },
      ...rowsPacket([[1], [2]]),
      { kind: 'error', error: midError },
    ]);
    const midStart = await openMysqlCursor(midRaw, 'SELECT id FROM broken', 2, 1000, hooks());
    const cursor = midStart.cursor;
    if (cursor === null) throw new Error('expected a cursor');
    await expect(cursor.fetch(2, 1000)).rejects.toBe(midError);
    await expect(cursor.close()).resolves.toBeUndefined();
  });

  it('closes before EOF by killing the query and waiting for the stream to end', async () => {
    const raw = new FakeRawConnection([
      { kind: 'fields', fields: [field('id', 3)] },
      ...rowsPacket([[1], [2], [3], [4]]),
    ]);
    const killQuery = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            raw.emitEnd();
            resolve();
          }, 1);
        }),
    );
    const onStalledClose = vi.fn();
    const start = await openMysqlCursor(
      raw,
      'SELECT id FROM big_table',
      2,
      1000,
      hooks({ killQuery, onStalledClose, cancelDrainTimeoutMs: 100 }),
    );
    const cursor = start.cursor;
    if (cursor === null) throw new Error('expected a cursor');

    await expect(cursor.close()).resolves.toBeUndefined();
    expect(killQuery).toHaveBeenCalledTimes(1);
    expect(onStalledClose).not.toHaveBeenCalled();
    expect(raw.resumeCount).toBe(2);
  });

  it('marks a stalled close and resolves after the drain timeout', async () => {
    const raw = new FakeRawConnection([
      { kind: 'fields', fields: [field('id', 3)] },
      ...rowsPacket([[1], [2], [3], [4]]),
    ]);
    const onStalledClose = vi.fn();
    const start = await openMysqlCursor(
      raw,
      'SELECT id FROM stuck_table',
      2,
      1000,
      hooks({ onStalledClose, cancelDrainTimeoutMs: 20 }),
    );
    const cursor = start.cursor;
    if (cursor === null) throw new Error('expected a cursor');

    const startedAt = Date.now();
    await expect(cursor.close()).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(10);
    expect(onStalledClose).toHaveBeenCalledTimes(1);
  });

  it('rejects a stalled fetch on timeout and closes the cursor', async () => {
    const raw = new FakeRawConnection([
      { kind: 'fields', fields: [field('id', 3)] },
      ...rowsPacket([[1], [2]]),
    ]);
    const start = await openMysqlCursor(raw, 'SELECT id FROM slow_table', 2, 1000, hooks());
    const cursor = start.cursor;
    if (cursor === null) throw new Error('expected a cursor');
    expect(start.firstPage?.hasMore).toBe(true);

    const startedAt = Date.now();
    await expect(cursor.fetch(2, 20)).rejects.toThrow(/timed out/i);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(10);
    await expect(cursor.close()).resolves.toBeUndefined();
    await expect(cursor.fetch(2, 1000)).rejects.toThrow(/closed/i);
  });

  it('closes idempotently and immediately after EOF', async () => {
    const raw = new FakeRawConnection(tablePackets(3));
    const killQuery = vi.fn(async () => undefined);
    const start = await openMysqlCursor(raw, 'SELECT id FROM small_table', 2, 1000, {
      killQuery,
      cancelDrainTimeoutMs: 100,
    });
    const cursor = start.cursor;
    if (cursor === null) throw new Error('expected a cursor');
    const page = await cursor.fetch(5, 1000);
    expect(page.hasMore).toBe(false);
    expect(page.rowCount).toBe(3);
    const resumes = raw.resumeCount;

    await expect(cursor.close()).resolves.toBeUndefined();
    await expect(cursor.close()).resolves.toBeUndefined();
    expect(killQuery).not.toHaveBeenCalled();
    expect(raw.resumeCount).toBe(resumes);
  });
});
