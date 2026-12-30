import { NestError } from '@nest/core';
import type { RpcMethod, RpcParams, RpcResult } from '@nest/shared';
import type { ConnectionManager } from './manager';

type DbRpcMethod = Extract<RpcMethod, `db.${string}`>;

/** The slice of ConnectionManager the db.* handlers call; a fake is easy to pass in tests. */
export type DbRpcManager = Pick<
  ConnectionManager,
  | 'listConnections'
  | 'saveConnection'
  | 'removeConnection'
  | 'testConnection'
  | 'databases'
  | 'createDatabase'
  | 'dropDatabase'
  | 'tables'
  | 'describeTable'
  | 'openSession'
  | 'closeSession'
  | 'query'
  | 'cancel'
  | 'fetchCursor'
  | 'closeCursor'
  | 'listSessions'
  | 'lastResult'
  | 'getDraft'
  | 'saveDraft'
>;

export function createDbHandlers(options: { manager: DbRpcManager | null }): {
  [M in DbRpcMethod]: (params: RpcParams<M>) => RpcResult<M> | Promise<RpcResult<M>>;
} {
  const manager = (): DbRpcManager => {
    if (options.manager === null) {
      throw new NestError('db_driver_unavailable', 'Database support is not available.');
    }
    return options.manager;
  };

  return {
    'db.connections.list': async () => manager().listConnections(),
    'db.connections.save': async (params) => manager().saveConnection(params),
    'db.connections.remove': async (params) => {
      await manager().removeConnection(params.id);
    },
    'db.test': async (params) => manager().testConnection(params),
    'db.databases': async (params) =>
      manager().databases(params.connectionId, { refresh: params.refresh }),
    'db.createDatabase': async (params) =>
      manager().createDatabase(params.connectionId, params.name),
    'db.dropDatabase': async (params) => {
      await manager().dropDatabase(params.connectionId, params.name);
    },
    'db.tables': async (params) =>
      manager().tables(params.connectionId, params.database, { refresh: params.refresh }),
    'db.describeTable': async (params) =>
      manager().describeTable(params.connectionId, params.database, {
        schema: params.schema ?? null,
        table: params.table,
      }),
    'db.sessions.open': async (params) => manager().openSession(params),
    'db.sessions.close': async (params) => {
      await manager().closeSession(params.sessionId);
    },
    'db.query': async (params) => manager().query(params),
    'db.cancel': async (params) => {
      await manager().cancel(params.queryId);
    },
    'db.cursor.fetch': async (params) => manager().fetchCursor(params),
    'db.cursor.close': async (params) => {
      await manager().closeCursor(params.cursorId);
    },
    'db.sessions.list': async (params) => manager().listSessions(params),
    'db.sessions.lastResult': async (params) => manager().lastResult(params.sessionId),
    'db.drafts.get': async (params) => manager().getDraft(params),
    'db.drafts.save': async (params) => {
      await manager().saveDraft(params);
    },
  };
}
