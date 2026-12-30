import { dbDrafts, DRAFT_PREFIX } from '../../state/dbDrafts';

/**
 * The localStorage keys and the changed-event shared by the Database panels:
 * the last connection and database, the recent database names, the legacy
 * drafts of a connection, and the window event that says a connection was saved
 * or removed.
 */

export const LAST_CONNECTION_KEY = 'nest.db.lastConnection';
export const LAST_DATABASE_PREFIX = 'nest.db.lastDatabase.';
const RECENT_PREFIX = 'nest.db.recent.';
const RECENT_LIMIT = 5;
export const CONNECTIONS_CHANGED_EVENT = 'nest:db-connections-changed';

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readStorage(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeStorage(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // A full or disabled store must not break the panel.
  }
}

export function removeStorage(key: string): void {
  try {
    storage()?.removeItem(key);
  } catch {
    // Same as above: a broken store never breaks the panel.
  }
}

/** The next recent list: newest first, no duplicates, capped at `limit`. */
export function pushRecentDatabase(
  current: readonly string[],
  name: string,
  limit = RECENT_LIMIT,
): string[] {
  return [name, ...current.filter((item) => item !== name)].slice(0, limit);
}

export function readRecentDatabases(connectionId: string): string[] {
  const raw = readStorage(`${RECENT_PREFIX}${connectionId}`);
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string').slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

export function writeRecentDatabases(connectionId: string, names: readonly string[]): void {
  writeStorage(`${RECENT_PREFIX}${connectionId}`, JSON.stringify(names));
}

/**
 * Drops every localStorage entry that belonged to a removed connection: its
 * legacy drafts, its recent and last database and the remembered last
 * connection when that was this one. Keys are collected before removing because
 * deleting while index-walking a Storage skips entries. The drafts of the
 * connection in the shared store are dropped too.
 */
export function clearConnectionStorage(connectionId: string): void {
  dbDrafts.clearConnection(connectionId);
  const store = storage();
  if (store === null) return;
  const draftPrefix = `${DRAFT_PREFIX}${connectionId}.`;
  const draftKeys: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key !== null && key.startsWith(draftPrefix)) draftKeys.push(key);
    }
  } catch {
    return;
  }
  for (const key of draftKeys) removeStorage(key);
  removeStorage(`${RECENT_PREFIX}${connectionId}`);
  removeStorage(`${LAST_DATABASE_PREFIX}${connectionId}`);
  if (readStorage(LAST_CONNECTION_KEY) === connectionId) removeStorage(LAST_CONNECTION_KEY);
}
