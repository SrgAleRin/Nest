import { describe, expect, it, vi } from 'vitest';
import { NestError } from '@nest/core';
import { rpcMethods } from '@nest/shared';
import { createDbHandlers, type DbRpcManager } from './ipc';

function createFake() {
  const methods = {
    listConnections: vi.fn(),
    saveConnection: vi.fn(),
    removeConnection: vi.fn(),
    testConnection: vi.fn(),
    databases: vi.fn(),
    createDatabase: vi.fn(),
    dropDatabase: vi.fn(),
    tables: vi.fn(),
    describeTable: vi.fn(),
    openSession: vi.fn(),
    closeSession: vi.fn(),
    query: vi.fn(),
    cancel: vi.fn(),
    fetchCursor: vi.fn(),
    closeCursor: vi.fn(),
    listSessions: vi.fn(),
    lastResult: vi.fn(),
    getDraft: vi.fn(),
    saveDraft: vi.fn(),
  };
  return { manager: methods as unknown as DbRpcManager, methods };
}

describe('createDbHandlers', () => {
  it('has a handler for every db.* RPC method', () => {
    const { manager } = createFake();
    const handlers = createDbHandlers({ manager });
    const dbKeys = Object.keys(rpcMethods).filter((key) => key.startsWith('db.'));
    expect(dbKeys.length).toBeGreaterThan(0);
    for (const key of dbKeys) {
      expect(typeof handlers[key as keyof typeof handlers]).toBe('function');
    }
  });

  it('forwards db.databases params and returns the manager result', async () => {
    const { manager, methods } = createFake();
    const result = {
      databases: [{ name: 'app', isDefault: true }],
      serverVersion: '16.1',
      fetchedAt: '2026-01-01T00:00:00.000Z',
      fromCache: false,
      refreshing: false,
      error: null,
    };
    methods.databases.mockResolvedValue(result);
    const handlers = createDbHandlers({ manager });

    const answer = await handlers['db.databases']({ connectionId: 'c1', refresh: true });

    expect(methods.databases).toHaveBeenCalledWith('c1', { refresh: true });
    expect(answer).toBe(result);
  });

  it('forwards db.describeTable schema as null when omitted and table', async () => {
    const { manager, methods } = createFake();
    const result = { schema: null, name: 'users' };
    methods.describeTable.mockResolvedValue(result);
    const handlers = createDbHandlers({ manager });

    const answer = await handlers['db.describeTable']({
      connectionId: 'c1',
      database: 'app',
      table: 'users',
    });

    expect(methods.describeTable).toHaveBeenCalledWith('c1', 'app', {
      schema: null,
      table: 'users',
    });
    expect(answer).toBe(result);
  });

  it('forwards db.describeTable explicit schema', async () => {
    const { manager, methods } = createFake();
    methods.describeTable.mockResolvedValue({});
    const handlers = createDbHandlers({ manager });

    await handlers['db.describeTable']({
      connectionId: 'c1',
      database: 'app',
      schema: 'public',
      table: 'users',
    });

    expect(methods.describeTable).toHaveBeenCalledWith('c1', 'app', {
      schema: 'public',
      table: 'users',
    });
  });

  it('forwards db.cursor.fetch and db.cursor.close to the manager', async () => {
    const { manager, methods } = createFake();
    const answer = {
      cursorId: 'cur-1',
      rows: [[1]],
      hasMore: true,
      totalLoaded: 2,
      durationMs: 1,
    };
    methods.fetchCursor.mockResolvedValue(answer);
    methods.closeCursor.mockResolvedValue(undefined);
    const handlers = createDbHandlers({ manager });
    const params = { cursorId: 'cur-1', maxRows: 500, timeoutMs: 1000, queryId: 'q-1' };

    const fetched = await handlers['db.cursor.fetch'](params);

    expect(methods.fetchCursor).toHaveBeenCalledWith(params);
    expect(fetched).toBe(answer);

    await handlers['db.cursor.close']({ cursorId: 'cur-1' });

    expect(methods.closeCursor).toHaveBeenCalledWith('cur-1');
  });

  it('calls manager.cancel with the query id', async () => {
    const { manager, methods } = createFake();
    methods.cancel.mockResolvedValue(undefined);
    const handlers = createDbHandlers({ manager });

    await handlers['db.cancel']({ queryId: 'q1' });

    expect(methods.cancel).toHaveBeenCalledWith('q1');
  });

  it('returns db.connections.save result and propagates manager errors unchanged', async () => {
    const { manager, methods } = createFake();
    const saved = { id: 'c1', name: 'Local' };
    methods.saveConnection.mockResolvedValueOnce(saved);
    const handlers = createDbHandlers({ manager });
    const input = {
      name: 'Local',
      kind: 'postgres' as const,
      host: 'localhost',
      port: 5432,
      username: 'postgres',
    };

    const answer = await handlers['db.connections.save'](input);
    expect(answer).toBe(saved);

    const error = new NestError('db_read_only', 'x');
    methods.saveConnection.mockRejectedValueOnce(error);
    await expect(handlers['db.connections.save'](input)).rejects.toBe(error);
  });

  it('forwards db.sessions.list and db.sessions.lastResult to the manager', async () => {
    const { manager, methods } = createFake();
    const summaries = [{ sessionId: 's1' }];
    const last = { queryId: 'q1', results: [], totalMs: 0 };
    methods.listSessions.mockReturnValue(summaries);
    methods.lastResult.mockReturnValue(last);
    const handlers = createDbHandlers({ manager });

    const listed = await handlers['db.sessions.list']({ tabId: 'tab-1' });
    expect(methods.listSessions).toHaveBeenCalledWith({ tabId: 'tab-1' });
    expect(listed).toBe(summaries);

    const result = await handlers['db.sessions.lastResult']({ sessionId: 's1' });
    expect(methods.lastResult).toHaveBeenCalledWith('s1');
    expect(result).toBe(last);
  });

  it('forwards db.drafts.get and db.drafts.save to the manager', async () => {
    const { manager, methods } = createFake();
    methods.getDraft.mockReturnValue({ sql: 'select 1' });
    methods.saveDraft.mockResolvedValue(undefined);
    const handlers = createDbHandlers({ manager });

    const draftParams = { connectionId: 'c1', database: 'app' };
    const answer = await handlers['db.drafts.get'](draftParams);
    expect(methods.getDraft).toHaveBeenCalledWith(draftParams);
    expect(answer).toEqual({ sql: 'select 1' });

    const saveParams = { connectionId: 'c1', database: 'app', sql: 'select 1' };
    await expect(handlers['db.drafts.save'](saveParams)).resolves.toBeUndefined();
    expect(methods.saveDraft).toHaveBeenCalledWith(saveParams);
  });

  it('propagates draft errors from the manager unchanged', async () => {
    const { manager, methods } = createFake();
    const error = new NestError('db_secret_unavailable', 'locked');
    methods.saveDraft.mockRejectedValueOnce(error);
    const handlers = createDbHandlers({ manager });

    await expect(
      handlers['db.drafts.save']({ connectionId: 'c1', database: 'app', sql: 'select 1' }),
    ).rejects.toBe(error);
  });

  it('rejects every call with db_driver_unavailable when the manager is null', async () => {
    const handlers = createDbHandlers({ manager: null });
    const calls: Array<() => unknown> = [
      () => handlers['db.connections.list']({}),
      () =>
        handlers['db.query']({
          sessionId: 's1',
          sql: 'select 1',
          queryId: 'q1',
        }),
      () => handlers['db.databases']({ connectionId: 'c1' }),
    ];
    for (const call of calls) {
      const caught = await Promise.resolve()
        .then(call)
        .catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(NestError);
      expect((caught as NestError).code).toBe('db_driver_unavailable');
    }
  });
});
