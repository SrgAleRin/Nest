import type { NestClient } from '@nest/shared';
import { errorCode, errorMessage } from '../utils';

/**
 * SQL drafts of the Database tab, kept outside React for the whole window run.
 *
 * The SQL text itself never goes to localStorage anymore: main encrypts it with
 * the OS keystore behind `db.drafts.get` / `db.drafts.save`. A legacy plaintext
 * `nest.db.draft.<connectionId>.<database>` key is migrated once and removed.
 * When the OS encryption is unavailable the panel keeps working with drafts in
 * memory only and shows a quiet warning instead of writing plaintext back.
 */

/** Legacy localStorage prefix of the plaintext drafts; read once, then removed. */
export const DRAFT_PREFIX = 'nest.db.draft.';
/** Quiet period of typing before a draft is pushed to main. */
export const DRAFT_SAVE_DELAY_MS = 300;

const MEMORY_ONLY_WARNING =
  'SQL drafts are kept in memory: OS encryption is unavailable on this machine.';

type DraftStorage = Pick<Storage, 'getItem' | 'removeItem'>;

export interface DbDraftsOptions {
  storage?: DraftStorage | null;
  delayMs?: number;
}

export interface DbDraftsStore {
  /** Text for a pair, or null when nothing is loaded/known. */
  peek(connectionId: string, database: string): string | null;
  /** Quiet warning for a pair (e.g. memory-only drafts without OS encryption), or null. */
  warning(connectionId: string, database: string): string | null;
  /**
   * Loads the draft of a pair from main. Migrates a legacy localStorage draft
   * into encrypted storage and deletes the plaintext key. Never rejects.
   */
  load(client: NestClient, connectionId: string, database: string): Promise<string | null>;
  /** Updates the in-memory text immediately and schedules an encrypted save. */
  set(client: NestClient, connectionId: string, database: string, sql: string): void;
  /** Persists pending text now (all pairs, or one pair when both ids are given). Never rejects. */
  flush(client: NestClient, connectionId?: string, database?: string): Promise<void>;
  /** Drops the memory entries, pending timers and warnings of one connection. */
  clearConnection(connectionId: string): void;
  /** Notified when any pair's warning or memory-only state changes, or entries are dropped. */
  subscribe(listener: () => void): () => void;
}

interface DraftEntry {
  key: string;
  connectionId: string;
  database: string;
  /** `db.drafts.get` was read or attempted once for this pair. */
  loaded: boolean;
  text: string | null;
  warning: string | null;
  /** OS encryption is unavailable: `set` and `flush` never call `db.drafts.save`. */
  memoryOnly: boolean;
  /** The in-memory text is newer than what main holds. */
  dirty: boolean;
  /** Bumped by every `set`, so a load in flight never overwrites typed text. */
  revision: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingSave {
  key: string;
  connectionId: string;
  database: string;
  sql: string;
}

function pairKey(connectionId: string, database: string): string {
  return `${connectionId}|${database}`;
}

function legacyKey(connectionId: string, database: string): string {
  return `${DRAFT_PREFIX}${connectionId}.${database}`;
}

/** `window.localStorage`, resolved lazily so the module loads in a node test. */
function windowStorage(): DraftStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function createDbDraftsStore(options: DbDraftsOptions = {}): DbDraftsStore {
  const providedStorage = options.storage;
  const delayMs = options.delayMs ?? DRAFT_SAVE_DELAY_MS;
  const entries = new Map<string, DraftEntry>();
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function storage(): DraftStorage | null {
    return providedStorage === undefined ? windowStorage() : providedStorage;
  }

  function readLegacy(connectionId: string, database: string): string | null {
    const store = storage();
    if (store === null) return null;
    let value: string | null = null;
    try {
      value = store.getItem(legacyKey(connectionId, database));
    } catch {
      return null;
    }
    if (value === null) return null;
    // An empty legacy draft carries nothing; drop the key either way.
    if (value === '') {
      removeLegacy(connectionId, database);
      return null;
    }
    return value;
  }

  function removeLegacy(connectionId: string, database: string): void {
    const store = storage();
    if (store === null) return;
    try {
      store.removeItem(legacyKey(connectionId, database));
    } catch {
      // A broken store must never break the panel.
    }
  }

  function ensureEntry(key: string, connectionId: string, database: string): DraftEntry {
    const existing = entries.get(key);
    if (existing !== undefined) return existing;
    const created: DraftEntry = {
      key,
      connectionId,
      database,
      loaded: false,
      text: null,
      warning: null,
      memoryOnly: false,
      dirty: false,
      revision: 0,
      timer: null,
    };
    entries.set(key, created);
    return created;
  }

  function clearTimer(entry: DraftEntry): void {
    if (entry.timer === null) return;
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  /** Pushes one draft to main; only an unavailable keystore changes the pair's state. */
  async function savePair(client: NestClient, pending: PendingSave): Promise<void> {
    try {
      await client.invoke('db.drafts.save', {
        connectionId: pending.connectionId,
        database: pending.database,
        sql: pending.sql,
      });
    } catch (error) {
      // Another failure is dropped silently: the next edit retries.
      if (errorCode(error) !== 'db_secret_unavailable') return;
      const entry = entries.get(pending.key);
      if (entry === undefined) return;
      clearTimer(entry);
      entry.memoryOnly = true;
      entry.warning = MEMORY_ONLY_WARNING;
      emit();
    }
  }

  async function load(
    client: NestClient,
    connectionId: string,
    database: string,
  ): Promise<string | null> {
    const key = pairKey(connectionId, database);
    const known = entries.get(key);
    if (known !== undefined && known.loaded) return known.text;
    // Captured before any await: a `set` during the read bumps the revision.
    const revisionBefore = entries.get(key)?.revision ?? 0;
    const legacy = readLegacy(connectionId, database);

    let remote: { sql: string | null } | null = null;
    let failure: unknown = null;
    try {
      remote = await client.invoke('db.drafts.get', { connectionId, database });
    } catch (error) {
      failure = error;
    }

    const entry = ensureEntry(key, connectionId, database);
    entry.loaded = true;
    // Text the user typed while the read or the migration was in flight wins.
    const unchanged = (): boolean => entry.revision === revisionBefore;
    const apply = (text: string | null): void => {
      if (unchanged()) entry.text = text;
    };

    if (remote !== null) {
      if (remote.sql !== null) {
        // Main holds an encrypted draft: it wins over any leftover plaintext key.
        apply(remote.sql);
        entry.warning = null;
        removeLegacy(connectionId, database);
        emit();
        return entry.text;
      }
      if (legacy === null) {
        apply(null);
        return entry.text;
      }
      try {
        await client.invoke('db.drafts.save', { connectionId, database, sql: legacy });
        if (entries.get(key) !== entry) return null;
        removeLegacy(connectionId, database);
        entry.warning = null;
        // Text typed while the migration was in flight keeps its own pending save.
        if (unchanged()) {
          entry.dirty = false;
          apply(legacy);
        }
      } catch (error) {
        if (entries.get(key) !== entry) return null;
        if (errorCode(error) === 'db_secret_unavailable') {
          // Never keep plaintext on disk after the migration attempt.
          removeLegacy(connectionId, database);
          entry.memoryOnly = true;
          entry.warning = MEMORY_ONLY_WARNING;
        } else {
          // Keep the plaintext key: the next start tries the migration again.
          entry.warning = errorMessage(error);
        }
        if (unchanged()) apply(legacy);
      }
      emit();
      return entry.text;
    }

    if (errorCode(failure) === 'db_secret_unavailable') {
      removeLegacy(connectionId, database);
      entry.memoryOnly = true;
      entry.warning = MEMORY_ONLY_WARNING;
      apply(legacy);
      emit();
      return entry.text;
    }
    entry.warning = errorMessage(failure);
    // The plaintext key stays: this failure is not about the keystore.
    apply(legacy);
    emit();
    return entry.text;
  }

  function set(client: NestClient, connectionId: string, database: string, sql: string): void {
    const key = pairKey(connectionId, database);
    const entry = ensureEntry(key, connectionId, database);
    entry.text = sql;
    entry.revision += 1;
    entry.dirty = true;
    clearTimer(entry);
    if (entry.memoryOnly) return;
    const timer = setTimeout(() => {
      const current = entries.get(key);
      if (current === undefined || current.timer !== timer) return;
      current.timer = null;
      if (!current.dirty || current.memoryOnly) return;
      current.dirty = false;
      void savePair(client, {
        key,
        connectionId,
        database,
        sql: current.text ?? '',
      });
    }, delayMs);
    entry.timer = timer;
  }

  function selectedEntries(connectionId?: string, database?: string): DraftEntry[] {
    if (connectionId !== undefined && database !== undefined) {
      const entry = entries.get(pairKey(connectionId, database));
      return entry === undefined ? [] : [entry];
    }
    return [...entries.values()];
  }

  async function flush(
    client: NestClient,
    connectionId?: string,
    database?: string,
  ): Promise<void> {
    const active: NestClient | null = client ?? null;
    const pending: PendingSave[] = [];
    for (const entry of selectedEntries(connectionId, database)) {
      clearTimer(entry);
      if (!entry.dirty || entry.memoryOnly) continue;
      // Without a client the text stays pending for the next flush.
      if (active === null) continue;
      entry.dirty = false;
      pending.push({
        key: entry.key,
        connectionId: entry.connectionId,
        database: entry.database,
        sql: entry.text ?? '',
      });
    }
    if (active === null || pending.length === 0) return;
    await Promise.all(pending.map((item) => savePair(active, item)));
  }

  function clearConnection(connectionId: string): void {
    const prefix = `${connectionId}|`;
    let removed = false;
    for (const [key, entry] of [...entries]) {
      if (entry.connectionId !== connectionId && !key.startsWith(prefix)) continue;
      clearTimer(entry);
      entries.delete(key);
      removed = true;
    }
    if (removed) emit();
  }

  return {
    peek(connectionId, database) {
      return entries.get(pairKey(connectionId, database))?.text ?? null;
    },
    warning(connectionId, database) {
      return entries.get(pairKey(connectionId, database))?.warning ?? null;
    },
    load,
    set,
    flush,
    clearConnection,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The one store the Database tab reads and writes. */
export const dbDrafts: DbDraftsStore = createDbDraftsStore();
