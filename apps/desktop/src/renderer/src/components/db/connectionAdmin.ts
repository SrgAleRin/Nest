import type { DbConnection, DbDatabasesResult, NestClient } from '@nest/shared';
import { dbMetaCache } from '../../state/dbMetaCache';
import { dbTabs } from '../../state/dbTabsStore';
import { connectionEndpointChanged } from './connectionChange';
import { CONNECTIONS_CHANGED_EVENT, clearConnectionStorage } from './connectionStorage';
import { databasesCacheKey, tablesCacheKey } from './SchemaSidebar';
import { describePrefix } from './schemaNamespace';

/** Drops every metadata cache entry of one connection. */
function dropMetaCaches(connectionId: string): void {
  dbMetaCache.delete(databasesCacheKey(connectionId));
  // `tablesCacheKey(connectionId, '')` is exactly the `tables:<id>:` prefix.
  dbMetaCache.deletePrefix(tablesCacheKey(connectionId, ''));
  dbMetaCache.deletePrefix(describePrefix(connectionId));
}

/**
 * A connection was saved or edited in the panel: drop what the old endpoint or
 * credential produced. A rename keeps the caches and the sessions.
 */
export function connectionSavedEverywhere(
  previous: DbConnection | null,
  saved: DbConnection,
  secretChanged: boolean,
): void {
  if (previous !== null) {
    const changed =
      connectionEndpointChanged(previous, saved) ||
      secretChanged ||
      previous.hasSecret !== saved.hasSecret;
    if (changed) {
      dropMetaCaches(saved.id);
      for (const [tabId, tab] of Object.entries(dbTabs.getSnapshot())) {
        if (tab.connectionId === saved.id) dbTabs.disconnect(tabId);
      }
    } else {
      // Only a rename or another cosmetic field: keep the cached tree and just
      // re-mark the default database.
      const cached = dbMetaCache.peek<DbDatabasesResult>(databasesCacheKey(saved.id));
      if (cached !== null) {
        dbMetaCache.set(
          databasesCacheKey(saved.id),
          {
            ...cached.value,
            databases: cached.value.databases.map((database) => ({
              ...database,
              isDefault: database.name === saved.defaultDatabase,
            })),
          },
          cached.fetchedAt,
        );
      }
    }
  }
  window.dispatchEvent(new Event(CONNECTIONS_CHANGED_EVENT));
}

/** Removes a connection everywhere: the row, its password, its caches and the sessions of its tabs. */
export async function removeConnectionEverywhere(
  client: NestClient,
  connection: DbConnection,
): Promise<void> {
  await client.invoke('db.connections.remove', { id: connection.id });
  clearConnectionStorage(connection.id);
  dropMetaCaches(connection.id);
  for (const [tabId, tab] of Object.entries(dbTabs.getSnapshot())) {
    if (tab.connectionId === connection.id) dbTabs.clearPair(tabId);
  }
  window.dispatchEvent(new Event(CONNECTIONS_CHANGED_EVENT));
}
