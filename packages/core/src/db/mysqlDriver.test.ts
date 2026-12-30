import { EventEmitter } from 'node:events';
import type { Connection } from 'mysql2/promise';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MysqlDriver, closeMysqlConnection } from './mysql.js';
import type { SqlConnectionConfig } from './types.js';

const mysqlMock = vi.hoisted(() => ({ createConnection: vi.fn() }));

vi.mock('mysql2/promise', () => ({
  default: { createConnection: mysqlMock.createConnection },
  createConnection: mysqlMock.createConnection,
}));

function neverResolving(): Promise<void> {
  return new Promise<void>(() => undefined);
}

/** The real mysql2 shape: a raw connection with its own socket stream underneath. */
function socketConnection(end: () => Promise<void>) {
  const streamDestroy = vi.fn();
  const destroy = vi.fn();
  return {
    streamDestroy,
    destroy,
    end,
    connection: { stream: { destroy: streamDestroy }, destroy },
  };
}

describe('closeMysqlConnection', () => {
  it('bounds an end() that never resolves and destroys the socket once', async () => {
    const { streamDestroy, destroy, ...connection } = socketConnection(neverResolving);
    const beganAt = Date.now();
    await closeMysqlConnection(connection, false);
    const elapsed = Date.now() - beganAt;
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(700);
    expect(streamDestroy).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('destroys at once when stalled and does not await end()', async () => {
    const end = vi.fn(neverResolving);
    const { streamDestroy, destroy, ...connection } = socketConnection(end);
    const beganAt = Date.now();
    await closeMysqlConnection(connection, true);
    expect(Date.now() - beganAt).toBeLessThan(100);
    expect(streamDestroy).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it('destroys the socket once after a graceful end()', async () => {
    const end = vi.fn(() => Promise.resolve());
    const { streamDestroy, destroy, ...connection } = socketConnection(end);
    const beganAt = Date.now();
    await closeMysqlConnection(connection, false);
    expect(Date.now() - beganAt).toBeLessThan(200);
    expect(end).toHaveBeenCalledTimes(1);
    expect(streamDestroy).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  it('falls back to destroy() when the connection exposes no stream', async () => {
    const destroy = vi.fn();
    const connection = { connection: { destroy }, end: neverResolving };
    await closeMysqlConnection(connection, true);
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('resolves when stream.destroy throws', async () => {
    const streamDestroy = vi.fn(() => {
      throw new Error('socket already closed');
    });
    const destroy = vi.fn();
    const connection = {
      connection: { stream: { destroy: streamDestroy }, destroy },
      end: neverResolving,
    };
    await expect(closeMysqlConnection(connection, true)).resolves.toBeUndefined();
    expect(streamDestroy).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });
});

const config: SqlConnectionConfig = {
  kind: 'mysql',
  host: 'localhost',
  port: 3306,
  username: 'nest',
  password: 'nest',
  database: 'app',
  ssl: false,
  allowSelfSigned: false,
};

/** A fake mysql2 connection driven by a fake raw command emitter. */
function fakeConnection(endsAfterFirstPage: boolean) {
  const command = new EventEmitter();
  const streamDestroy = vi.fn();
  const rawDestroy = vi.fn();
  let emitted = false;
  const raw = {
    query: vi.fn(() => command),
    pause: vi.fn(),
    resume: vi.fn(() => {
      if (emitted) return;
      emitted = true;
      command.emit('fields', [{ name: 'id', columnType: 3, type: 3 }]);
      command.emit('result', [1]);
      command.emit('result', [2]);
      // Without `end` the result set stays open and good for one page, so the cursor has to stall.
      if (endsAfterFirstPage) command.emit('end');
    }),
    destroy: rawDestroy,
    stream: { destroy: streamDestroy },
  };
  const end = vi.fn(async () => undefined);
  return {
    // `threadId` 0 makes the KILL QUERY admin hop a no-op, so createConnection only sees sessions.
    connection: { threadId: 0, query: vi.fn(async () => [[], []]), end, connection: raw },
    streamDestroy,
    rawDestroy,
    end,
  };
}

describe('MysqlDriver.openSession', () => {
  afterEach(() => {
    mysqlMock.createConnection.mockReset();
  });

  it('reopens the session and destroys the stalled socket after a stalled cursor close', async () => {
    const stalled = fakeConnection(false);
    const fresh = fakeConnection(true);
    mysqlMock.createConnection
      .mockResolvedValueOnce(stalled.connection as unknown as Connection)
      .mockResolvedValueOnce(fresh.connection as unknown as Connection);

    const driver = new MysqlDriver(config);
    const session = await driver.openSession('app');
    const first = await session.runStatement('SELECT id FROM big_table', {
      maxRows: 2,
      timeoutMs: 1000,
    });
    const cursor = first.cursor;
    if (cursor === null) throw new Error('expected a cursor');

    await cursor.close();
    expect(stalled.streamDestroy).not.toHaveBeenCalled();

    const second = await session.runStatement('SELECT id FROM big_table', {
      maxRows: 2,
      timeoutMs: 1000,
    });

    expect(mysqlMock.createConnection).toHaveBeenCalledTimes(2);
    expect(stalled.streamDestroy).toHaveBeenCalledTimes(1);
    expect(stalled.rawDestroy).not.toHaveBeenCalled();
    expect(stalled.end).not.toHaveBeenCalled();
    expect(second.columns).not.toBeNull();

    await session.close();
    expect(fresh.streamDestroy).toHaveBeenCalledTimes(1);
  });
});
