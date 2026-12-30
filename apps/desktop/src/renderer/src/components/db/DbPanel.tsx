import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  CSSProperties,
  PointerEvent as ReactPointerEvent,
  ReactElement,
  ReactNode,
} from 'react';
import { containsMutatingStatement, splitStatements } from '@nest/shared';
import type {
  DbCell,
  DbColumn,
  DbConnection,
  DbDatabase,
  DbDatabasesResult,
  DbStatementResult,
  DbTable,
  DbTableDescription,
  DbTablesResult,
  NestClient,
} from '@nest/shared';
import { dbDrafts, DRAFT_PREFIX } from '../../state/dbDrafts';
import { dbMetaCache } from '../../state/dbMetaCache';
import { dbTabs } from '../../state/dbTabsStore';
import type { DbTabState, DbTabTable } from '../../state/dbTabsStore';
import { errorMessage } from '../../utils';
import { copyResultText, copySummary } from './copy';
import type { CopyFormat } from './copy';
import { DbConfirmDialog } from './DbConfirmDialog';
import { DbConnectionDialog } from './DbConnectionDialog';
import { ErrorBlock } from './ErrorBlock';
import { PAGE_SIZE_OPTIONS, ResultGrid, statementLabel } from './ResultGrid';
import type { PageSize } from './ResultGrid';
import { connectionEndpointChanged } from './connectionChange';
import {
  SchemaSidebar,
  databaseKey,
  databasesCacheKey,
  kindBadge,
  otherServerDatabases,
  parseDatabaseKey,
  tablesCacheKey,
} from './SchemaSidebar';
import { SqlEditor } from './SqlEditor';
import type { SqlEditorHandle } from './SqlEditor';
import { clampEditorHeight, parseEditorHeight } from './dbLayout';
import { formatSql } from './format';
import { loadMetadata } from './metaPolling';
import { qualifyTableName, resolveErrorTarget, statementOffset } from './runTarget';
import { buildSqlNamespace, tableDescriptionCacheKey } from './schemaNamespace';
import './db.css';

const LAST_CONNECTION_KEY = 'nest.db.lastConnection';
const EDITOR_HEIGHT_KEY = 'nest.db.editorHeight';
const LAST_DATABASE_PREFIX = 'nest.db.lastDatabase.';
const RECENT_PREFIX = 'nest.db.recent.';
const PAGE_SIZE_KEY = 'nest.db.pageSize';
const RECENT_LIMIT = 5;
const CONNECTIONS_CHANGED_EVENT = 'nest:db-connections-changed';
const TOAST_MS = 2500;
const READ_ONLY_MUTATION_STATUS = 'Read-only connection: statement changes data';
const ELAPSED_TICK_MS = 100;
const AUTOCOMPLETE_PREFETCH_LIMIT = 25;

export interface DbPanelProps {
  client: NestClient;
  /** Stable id of this panel instance for `db.sessions.open`; one per task tab. */
  tabId: string;
  /** Called when the Describe column opens or closes; the shell folds the right panel while it is open. */
  onDescribeChange?: (open: boolean) => void;
  /** The Database surface is on screen; a query finishing while hidden stays unread. Defaults to true. */
  visible?: boolean;
}

type PickerKind = 'connection' | 'database' | null;

type DialogState =
  | { kind: 'connection'; connection: DbConnection | null; duplicateFrom?: DbConnection | null }
  | { kind: 'create-database'; connectionId: string }
  | { kind: 'drop-database'; connectionId: string; database: string }
  | { kind: 'remove-connection'; connection: DbConnection }
  | null;

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readStorage(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // A full or disabled store must not break the panel.
  }
}

function removeStorage(key: string): void {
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

function readRecentDatabases(connectionId: string): string[] {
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

function writeRecentDatabases(connectionId: string, names: readonly string[]): void {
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

function emptyDatabases(): DbDatabasesResult {
  return {
    databases: [],
    serverVersion: null,
    fetchedAt: new Date().toISOString(),
    fromCache: false,
    refreshing: false,
    error: null,
  };
}

function emptyTables(): DbTablesResult {
  return {
    tables: [],
    fetchedAt: new Date().toISOString(),
    fromCache: false,
    refreshing: false,
    error: null,
  };
}

function pickDatabaseFor(connection: DbConnection): string | null {
  const cached =
    dbMetaCache.peek<DbDatabasesResult>(databasesCacheKey(connection.id))?.value.databases ?? [];
  const names = cached.map((database) => database.name);
  const remembered = readStorage(`${LAST_DATABASE_PREFIX}${connection.id}`);
  if (remembered !== null && (names.length === 0 || names.includes(remembered))) return remembered;
  const defaultDatabase =
    cached.find((database) => database.isDefault)?.name ?? connection.defaultDatabase;
  if (
    defaultDatabase !== null &&
    defaultDatabase !== undefined &&
    (names.length === 0 || names.includes(defaultDatabase))
  ) {
    return defaultDatabase;
  }
  return cached[0]?.name ?? null;
}

function connectionMatches(connection: DbConnection, query: string): boolean {
  if (query === '') return true;
  return (
    connection.name.toLowerCase().includes(query) || connection.host.toLowerCase().includes(query)
  );
}

function parsePageSize(raw: string | null): PageSize {
  const value = Number(raw);
  return (PAGE_SIZE_OPTIONS as readonly number[]).includes(value) ? (value as PageSize) : 500;
}

interface PickerPopoverProps {
  label: string;
  placeholder: string;
  onClose: () => void;
  children: (query: string) => ReactNode;
  footer?: ReactNode;
}

/** The small filterable popover behind the connection and database pickers. */
function PickerPopover({
  label,
  placeholder,
  onClose,
  children,
  footer,
}: PickerPopoverProps): ReactElement {
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    function onMouseDown(event: MouseEvent): void {
      const root = rootRef.current;
      const target = event.target;
      if (root === null || !(target instanceof Node)) return;
      if (root.contains(target)) return;
      if (target instanceof HTMLElement && target.closest('[data-db-picker-toggle]') !== null) {
        return;
      }
      onClose();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    }
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose]);

  return (
    <div className="db-combo" role="dialog" aria-label={label} ref={rootRef}>
      <input
        className="db-combo-input"
        autoFocus
        placeholder={placeholder}
        aria-label={placeholder}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="db-combo-list">{children(query)}</div>
      {footer}
    </div>
  );
}

interface DescribePanelProps {
  table: DbTabTable;
  description: DbTableDescription | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onInsert: () => void;
}

/** The right column of mockup screen 3: columns, indexes and foreign keys of a table. */
export function DescribePanel({
  table,
  description,
  loading,
  error,
  onClose,
  onInsert,
}: DescribePanelProps): ReactElement {
  const columns = description?.columns ?? [];
  const indexes = description?.indexes ?? [];
  const foreignKeys = description?.foreignKeys ?? [];
  const foreignKeyColumns = new Set(foreignKeys.flatMap((foreignKey) => foreignKey.columns));
  const qualified = table.schema === null ? table.name : `${table.schema}.${table.name}`;
  const countLabel = (count: number, one: string, many: string): string =>
    `${count} ${count === 1 ? one : many}`;
  return (
    <aside className="db-describe" data-testid="db-describe">
      <div className="db-desc-head">
        <div className="db-desc-title">
          <span className="db-desc-name" title={qualified}>
            {qualified}
          </span>
          <span className="db-desc-kind">{description?.kind ?? 'table'}</span>
          <span className="db-desc-acts">
            <button type="button" className="db-btn db-btn-mini" onClick={onInsert}>
              Insert
            </button>
            <button
              type="button"
              className="db-btn db-btn-mini"
              aria-label="Close describe"
              onClick={onClose}
            >
              ×
            </button>
          </span>
        </div>
        {description !== null ? (
          <div className="db-desc-meta">
            {countLabel(columns.length, 'column', 'columns')} ·{' '}
            {countLabel(indexes.length, 'index', 'indexes')} ·{' '}
            {countLabel(foreignKeys.length, 'foreign key', 'foreign keys')}
          </div>
        ) : null}
        {description?.comment ? <div className="db-desc-comment">{description.comment}</div> : null}
      </div>
      {loading ? <div className="db-desc-empty">Loading…</div> : null}
      {error !== null ? <div className="db-desc-empty db-desc-error">{error}</div> : null}
      {description !== null && error === null ? (
        <>
          <div className="db-desc-sec">Columns</div>
          <div className="db-desc-col db-desc-col-head">
            <span />
            <span>name</span>
            <span>type</span>
            <span className="db-desc-null">null</span>
          </div>
          {columns.map((column: DbColumn) => (
            <div className="db-desc-colgroup" key={column.name}>
              <div className="db-desc-col">
                <span
                  className={`db-desc-key${column.primaryKey ? '' : foreignKeyColumns.has(column.name) ? ' db-desc-key-fk' : ''}`}
                >
                  {column.primaryKey
                    ? 'PK'
                    : foreignKeyColumns.has(column.name)
                      ? 'FK'
                      : column.unique
                        ? 'UQ'
                        : ''}
                </span>
                <span className="db-desc-colname" title={column.name}>
                  {column.name}
                  {column.autoIncrement ? <span className="db-desc-tag">AUTO</span> : null}
                  {column.unique && !column.primaryKey && foreignKeyColumns.has(column.name) ? (
                    <span className="db-desc-tag">UNIQUE</span>
                  ) : null}
                </span>
                <span className="db-desc-type" title={column.dataType}>
                  {column.dataType}
                </span>
                <span className="db-desc-null">{column.nullable ? 'yes' : 'no'}</span>
              </div>
              {column.defaultValue !== null && column.defaultValue !== '' ? (
                <div className="db-desc-default">{column.defaultValue}</div>
              ) : null}
              {column.comment !== null && column.comment !== '' ? (
                <div className="db-desc-default">{column.comment}</div>
              ) : null}
            </div>
          ))}
          <div className="db-desc-sec">Indexes</div>
          {indexes.length === 0 ? (
            <div className="db-desc-empty">No indexes</div>
          ) : (
            <div className="db-desc-list">
              {indexes.map((index) => (
                <div className="db-desc-item" key={index.name}>
                  <span className="db-desc-item-name">{index.name}</span> (
                  {index.columns.join(', ')})
                  {index.unique ? <span className="db-desc-tag">UNIQUE</span> : null}
                </div>
              ))}
            </div>
          )}
          <div className="db-desc-sec">Foreign keys</div>
          {foreignKeys.length === 0 ? (
            <div className="db-desc-empty">No foreign keys</div>
          ) : (
            <div className="db-desc-list">
              {foreignKeys.map((foreignKey, index) => (
                <div className="db-desc-item" key={`${foreignKey.columns.join(',')}-${index}`}>
                  <span className="db-desc-item-name">{foreignKey.columns.join(', ')}</span> →{' '}
                  {foreignKey.referencesTable}({foreignKey.referencesColumns.join(', ')})
                </div>
              ))}
            </div>
          )}
        </>
      ) : null}
    </aside>
  );
}

/**
 * The Database tab: connection and database pickers, the SQL editor, the result
 * area (grid, error block, statement tabs) and the schema sidebar. Metadata is
 * painted from the shared `dbMetaCache` and refreshed in the background; the
 * query session is opened lazily on the first `Run` of a database.
 */
export function DbPanel({
  client,
  tabId,
  onDescribeChange,
  visible = true,
}: DbPanelProps): ReactElement {
  const [connections, setConnections] = useState<DbConnection[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeConnectionId, setActiveConnectionId] = useState<string | null>(null);
  const [activeDatabase, setActiveDatabase] = useState<string | null>(null);
  const [expandedConnections, setExpandedConnections] = useState<Record<string, boolean>>({});
  const [expandedDatabases, setExpandedDatabases] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState('');
  const [describe, setDescribe] = useState<DbTableDescription | null>(null);
  const [describeError, setDescribeError] = useState<string | null>(null);
  const [describeLoading, setDescribeLoading] = useState(false);
  const [text, setText] = useState('');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [pageSize, setPageSize] = useState<PageSize>(() =>
    parsePageSize(readStorage(PAGE_SIZE_KEY)),
  );
  const [errorTarget, setErrorTarget] = useState<{
    line: number;
    column: number;
    nonce: number;
    focus: boolean;
  } | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [metaVersion, setMetaVersion] = useState(0);
  const [picker, setPicker] = useState<PickerKind>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [editorHeight, setEditorHeight] = useState(() =>
    parseEditorHeight(readStorage(EDITOR_HEIGHT_KEY)),
  );
  /** False until the session list of main was read once; the first pick waits for it. */
  const [synced, setSynced] = useState(false);

  // The query lifecycle, the result and the Describe selection outlive this
  // component: they live in the window-scoped store.
  const readTab = (): DbTabState => dbTabs.getTab(tabId);
  const tab = useSyncExternalStore(dbTabs.subscribe, readTab, readTab);
  const running = tab.running;
  const queryResult = tab.queryResult;
  const resultIndex = tab.resultIndex;
  const loadingMore = tab.loadingMore;
  const status = tab.status;
  const selectedTable = tab.selectedTable;
  const setStatus = (message: string | null): void => {
    dbTabs.patch(tabId, { status: message });
  };
  const setSelectedTable = (table: DbTabTable | null): void => {
    dbTabs.patch(tabId, { selectedTable: table });
  };
  // The draft store raises the memory-only warning asynchronously, after a debounced save fails.
  const readDraftWarning = (): string | null =>
    activeConnectionId !== null && activeDatabase !== null
      ? dbDrafts.warning(activeConnectionId, activeDatabase)
      : null;
  const draftWarning = useSyncExternalStore(dbDrafts.subscribe, readDraftWarning, readDraftWarning);

  const editorRef = useRef<SqlEditorHandle | null>(null);
  const textRef = useRef(text);
  const pairRef = useRef<{ connectionId: string; database: string } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const metaRequests = useRef(new Set<string>());
  const metaRefresh = useRef(new Set<string>());
  const activeConnectionIdRef = useRef<string | null>(activeConnectionId);
  activeConnectionIdRef.current = activeConnectionId;
  const nonceRef = useRef(0);
  const overflowRef = useRef<HTMLDivElement | null>(null);
  const pendingInsertRef = useRef<string | null>(null);
  const editorHeightRef = useRef(editorHeight);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  /** `queryId:index` of the error already marked in the editor, so it marks once per result. */
  const markedErrorRef = useRef<{ key: string; ready: boolean } | null>(null);

  const connectionList = connections ?? [];
  const activeConnection =
    connectionList.find((candidate) => candidate.id === activeConnectionId) ?? null;

  const databasesByConnection: Record<string, DbDatabasesResult | undefined> = {};
  const tablesByKey: Record<string, DbTablesResult | undefined> = {};
  for (const connection of connectionList) {
    const databases = dbMetaCache.peek<DbDatabasesResult>(databasesCacheKey(connection.id))?.value;
    if (databases !== undefined) databasesByConnection[connection.id] = databases;
    for (const database of databases?.databases ?? []) {
      const tables = dbMetaCache.peek<DbTablesResult>(
        tablesCacheKey(connection.id, database.name),
      )?.value;
      if (tables !== undefined) tablesByKey[databaseKey(connection.id, database.name)] = tables;
    }
  }

  const activeResult =
    queryResult === null
      ? null
      : (queryResult.results[resultIndex] ?? queryResult.results[0] ?? null);
  const queryFailed = activeResult?.status === 'error';
  const noCopyableResult =
    activeResult === null ||
    activeResult.status !== 'ok' ||
    activeResult.columns === null ||
    activeResult.columns.length === 0;

  // Autocomplete reads the active database's cached tables and descriptions;
  // the signatures keep unrelated cache notifications from rebuilding it.
  const activeTablesKey =
    activeConnectionId === null || activeDatabase === null
      ? null
      : tablesCacheKey(activeConnectionId, activeDatabase);
  const activeTables =
    activeTablesKey === null
      ? []
      : (dbMetaCache.peek<DbTablesResult>(activeTablesKey)?.value.tables ?? []);
  const tablesSignature =
    activeTablesKey === null
      ? ''
      : `${activeTablesKey}|${activeTables.map((table) => `${table.schema ?? ''}.${table.name}`).join('|')}`;
  const descriptionsSignature =
    activeConnectionId === null || activeDatabase === null
      ? ''
      : activeTables
          .map((table) =>
            dbMetaCache.peek<DbTableDescription>(
              tableDescriptionCacheKey(
                activeConnectionId,
                activeDatabase,
                table.schema,
                table.name,
              ),
            ) === null
              ? '0'
              : '1',
          )
          .join('');
  const sqlSchema = useMemo(() => {
    if (activeConnectionId === null || activeDatabase === null) {
      return buildSqlNamespace([], () => []);
    }
    const tables =
      dbMetaCache.peek<DbTablesResult>(tablesCacheKey(activeConnectionId, activeDatabase))?.value
        .tables ?? [];
    return buildSqlNamespace(tables, (table) => {
      const cached = dbMetaCache.peek<DbTableDescription>(
        tableDescriptionCacheKey(activeConnectionId, activeDatabase, table.schema, table.name),
      );
      return cached === null ? [] : cached.value.columns.map((column) => column.name);
    });
  }, [activeConnectionId, activeDatabase, tablesSignature, descriptionsSignature]);

  // A read-only connection must not offer Run when every statement changes data, so
  // a plain SELECT in a mixed script stays runnable.
  const { readOnlyMutation } = useMemo(() => {
    const ranges =
      activeConnection?.readOnly === true ? splitStatements(text, activeConnection.kind) : [];
    const mutation =
      ranges.length > 0 &&
      activeConnection !== null &&
      ranges.every((range) => containsMutatingStatement(range.text, activeConnection.kind));
    return { readOnlyMutation: mutation };
  }, [text, activeConnection?.kind, activeConnection?.readOnly]);

  // Metadata: cached values paint synchronously through the cache subscription;
  // a missing or stale key asks the main process once and then polls while it
  // reports `refreshing` until the background fill is done.
  function ensureDatabases(connectionId: string, refresh = false): void {
    const key = databasesCacheKey(connectionId);
    if (!refresh && !dbMetaCache.isStale(key)) return;
    if (metaRequests.current.has(key)) {
      if (refresh) metaRefresh.current.add(key);
      return;
    }
    metaRequests.current.add(key);
    void (async () => {
      try {
        await loadMetadata(
          (first) =>
            client.invoke('db.databases', {
              connectionId,
              ...(first && refresh ? { refresh: true } : {}),
            }),
          (value, fetchedAt) => {
            dbMetaCache.set(key, value, fetchedAt);
          },
        );
      } catch (error) {
        const previous = dbMetaCache.peek<DbDatabasesResult>(key)?.value ?? emptyDatabases();
        // An old `fetchedAt` keeps the entry stale so the next call retries.
        dbMetaCache.set(key, { ...previous, refreshing: false, error: errorMessage(error) }, 0);
      } finally {
        metaRequests.current.delete(key);
        if (metaRefresh.current.delete(key)) ensureDatabases(connectionId, true);
      }
    })();
  }

  function ensureTables(connectionId: string, database: string, refresh = false): void {
    const key = tablesCacheKey(connectionId, database);
    if (!refresh && !dbMetaCache.isStale(key)) return;
    if (metaRequests.current.has(key)) {
      if (refresh) metaRefresh.current.add(key);
      return;
    }
    metaRequests.current.add(key);
    void (async () => {
      try {
        await loadMetadata(
          (first) =>
            client.invoke('db.tables', {
              connectionId,
              database,
              ...(first && refresh ? { refresh: true } : {}),
            }),
          (value, fetchedAt) => {
            dbMetaCache.set(key, value, fetchedAt);
          },
        );
      } catch (error) {
        const previous = dbMetaCache.peek<DbTablesResult>(key)?.value ?? emptyTables();
        // An old `fetchedAt` keeps the entry stale so the next call retries.
        dbMetaCache.set(key, { ...previous, refreshing: false, error: errorMessage(error) }, 0);
      } finally {
        metaRequests.current.delete(key);
        if (metaRefresh.current.delete(key)) ensureTables(connectionId, database, true);
      }
    })();
  }

  function selectConnection(connectionId: string): void {
    const connection = connectionList.find((candidate) => candidate.id === connectionId);
    if (connection === undefined) return;
    const database = pickDatabaseFor(connection);
    // The store cancels the running query and closes the old session for us.
    dbTabs.selectPair(tabId, connectionId, database);
    setActiveConnectionId(connectionId);
    writeStorage(LAST_CONNECTION_KEY, connectionId);
    setActiveDatabase(database);
    if (database !== null) writeStorage(`${LAST_DATABASE_PREFIX}${connectionId}`, database);
    ensureDatabases(connectionId);
  }

  function rememberDatabase(connectionId: string, database: string): void {
    writeRecentDatabases(
      connectionId,
      pushRecentDatabase(readRecentDatabases(connectionId), database),
    );
  }

  function selectDatabase(connectionId: string, database: string): void {
    dbTabs.selectPair(tabId, connectionId, database);
    setActiveConnectionId(connectionId);
    setActiveDatabase(database);
    writeStorage(LAST_CONNECTION_KEY, connectionId);
    writeStorage(`${LAST_DATABASE_PREFIX}${connectionId}`, database);
    rememberDatabase(connectionId, database);
    ensureDatabases(connectionId);
  }

  function toggleConnection(connectionId: string): void {
    const next = expandedConnections[connectionId] !== true;
    setExpandedConnections({ ...expandedConnections, [connectionId]: next });
    if (next) ensureDatabases(connectionId);
  }

  function toggleDatabase(key: string): void {
    const next = expandedDatabases[key] !== true;
    setExpandedDatabases({ ...expandedDatabases, [key]: next });
    if (!next) return;
    const parsed = parseDatabaseKey(key);
    if (parsed !== null) ensureTables(parsed.connectionId, parsed.database);
  }

  function selectTable(connectionId: string, database: string, table: DbTable): void {
    dbTabs.selectPair(tabId, connectionId, database);
    setActiveConnectionId(connectionId);
    setActiveDatabase(database);
    writeStorage(LAST_CONNECTION_KEY, connectionId);
    writeStorage(`${LAST_DATABASE_PREFIX}${connectionId}`, database);
    rememberDatabase(connectionId, database);
    // The Describe column survives a remount with the store holding the table.
    dbTabs.patch(tabId, {
      selectedTable: { connectionId, database, schema: table.schema, name: table.name },
    });
  }

  function insertIntoEditor(fragment: string): void {
    const current = textRef.current;
    const separator = current === '' || /\s$/.test(current) ? '' : ' ';
    const next = `${current}${separator}${fragment}`;
    textRef.current = next;
    setText(next);
    const pair = pairRef.current;
    if (pair !== null) {
      dbDrafts.set(client, pair.connectionId, pair.database, next);
    }
  }

  function openInQuery(connectionId: string, database: string, table?: DbTable): void {
    dbTabs.selectPair(tabId, connectionId, database);
    setActiveConnectionId(connectionId);
    setActiveDatabase(database);
    writeStorage(LAST_CONNECTION_KEY, connectionId);
    writeStorage(`${LAST_DATABASE_PREFIX}${connectionId}`, database);
    rememberDatabase(connectionId, database);
    if (table === undefined) return;
    const connection = connectionList.find((candidate) => candidate.id === connectionId);
    const quoted = qualifyTableName(connection?.kind ?? 'postgres', table.schema, table.name);
    const current = pairRef.current;
    const samePair =
      current !== null && current.connectionId === connectionId && current.database === database;
    if (!samePair) {
      // The draft of the other pair lands first; the name is appended after it.
      pendingInsertRef.current = quoted;
      return;
    }
    insertIntoEditor(quoted);
    editorRef.current?.focus();
  }

  /**
   * The query runs in the store, not here: switching task or tab unmounts this
   * component while the server keeps working, and coming back must show the
   * result of the run that was started before.
   */
  function runQuery(rawSql: string): void {
    const sql = rawSql.trim();
    if (sql === '' || activeConnection === null || activeDatabase === null || running) return;
    const connectionId = activeConnection.id;
    const database = activeDatabase;
    writeStorage(`${LAST_DATABASE_PREFIX}${connectionId}`, database);
    rememberDatabase(connectionId, database);
    void dbTabs.startQuery(tabId, { connectionId, database, sql, maxRows: pageSize });
  }

  function handleLoadMore(step: number): void {
    void dbTabs.loadMore(tabId, step);
  }

  function handleRun(statement: string): void {
    if (
      activeConnection?.readOnly === true &&
      containsMutatingStatement(statement, activeConnection.kind)
    ) {
      setStatus(READ_ONLY_MUTATION_STATUS);
      return;
    }
    void runQuery(statement);
  }

  function handleRunAll(): void {
    const script = textRef.current;
    if (
      activeConnection?.readOnly === true &&
      containsMutatingStatement(script, activeConnection.kind)
    ) {
      setStatus(READ_ONLY_MUTATION_STATUS);
      return;
    }
    void runQuery(script);
  }

  function handleRunButton(): void {
    if (editorRef.current !== null) editorRef.current.run();
    else handleRunAll();
  }

  function handleCancel(): void {
    dbTabs.cancelQuery(tabId);
  }

  function handleTextChange(value: string): void {
    textRef.current = value;
    setText(value);
    const pair = pairRef.current;
    if (pair === null) return;
    dbDrafts.set(client, pair.connectionId, pair.database, value);
  }

  async function handleFormat(): Promise<void> {
    if (activeConnection === null) return;
    const pair = pairRef.current;
    const current = textRef.current;
    const formatted = await formatSql(current, activeConnection.kind);
    if (formatted === current) return;
    // Another text or another connection|database pair owns the editor now.
    if (
      textRef.current !== current ||
      pairRef.current?.connectionId !== pair?.connectionId ||
      pairRef.current?.database !== pair?.database
    ) {
      return;
    }
    textRef.current = formatted;
    setText(formatted);
    if (pair !== null) {
      dbDrafts.set(client, pair.connectionId, pair.database, formatted);
    }
  }

  function showToast(message: string): void {
    setToast(message);
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, TOAST_MS);
  }

  async function copyToClipboard(value: string, notice?: string): Promise<void> {
    try {
      await client.invoke('clipboard.write', { text: value });
      setStatus(null);
      if (notice !== undefined && notice !== '') showToast(notice);
    } catch (error) {
      setStatus(`Could not copy: ${errorMessage(error)}`);
    }
  }

  function handleCopyResult(format: CopyFormat, rows?: DbCell[][]): void {
    if (activeResult === null) return;
    const value = copyResultText(activeResult, format, rows);
    if (value === '') return;
    const rowCount = rows?.length ?? activeResult.rows?.length ?? 0;
    const columnCount = activeResult.columns?.length ?? 0;
    void copyToClipboard(value, copySummary({ rows: rowCount, columns: columnCount, format }));
  }

  function handleCopyError(value: string): void {
    void copyToClipboard(value, 'Copied error');
  }

  /** Underlines or jumps to the failed statement, using its index to pick the right occurrence. */
  function applyErrorTarget(statement: DbStatementResult, focus: boolean): void {
    const error = statement.error;
    if (error === null) return;
    nonceRef.current = Math.max(Date.now(), nonceRef.current + 1);
    const dialect = activeConnection?.kind ?? 'postgres';
    const start = statementOffset(textRef.current, statement.sql, dialect, statement.index);
    const target = resolveErrorTarget(
      textRef.current,
      statement.sql,
      error.line,
      error.column,
      start,
    );
    setErrorTarget({ line: target.line, column: target.column, nonce: nonceRef.current, focus });
  }

  /** Underlines the failed token right away; the caret stays where the user is. */
  function markError(statement: DbStatementResult): void {
    applyErrorTarget(statement, false);
  }

  function jumpToError(statement: DbStatementResult): void {
    applyErrorTarget(statement, true);
  }

  function handleReconnect(): void {
    dbTabs.disconnect(tabId);
    if (activeConnectionId !== null) {
      ensureDatabases(activeConnectionId, true);
      if (activeDatabase !== null) ensureTables(activeConnectionId, activeDatabase, true);
    }
    setStatus('Reconnected');
  }

  function handleDisconnect(): void {
    dbTabs.disconnect(tabId);
    setStatus('Disconnected');
  }

  function handleReconnectConnection(connectionId: string): void {
    // The tab holds at most one session, so only its own connection needs it closed.
    if (connectionId === activeConnectionId) dbTabs.disconnect(tabId);
    ensureDatabases(connectionId, true);
    if (connectionId === activeConnectionId && activeDatabase !== null) {
      ensureTables(connectionId, activeDatabase, true);
    }
    setStatus('Reconnected');
  }

  function handleConnectionSaved(saved: DbConnection, secretChanged = false): void {
    const existed = (connections ?? []).some((candidate) => candidate.id === saved.id);
    setConnections((current) => {
      const list = current ?? [];
      const index = list.findIndex((candidate) => candidate.id === saved.id);
      if (index === -1) return [...list, saved];
      const next = list.slice();
      next[index] = saved;
      return next;
    });
    window.dispatchEvent(new Event(CONNECTIONS_CHANGED_EVENT));
    setDialog(null);
    const database = pickDatabaseFor(saved);
    dbTabs.selectPair(tabId, saved.id, database);
    setActiveConnectionId(saved.id);
    writeStorage(LAST_CONNECTION_KEY, saved.id);
    setActiveDatabase(database);
    if (database !== null) writeStorage(`${LAST_DATABASE_PREFIX}${saved.id}`, database);
    if (existed) {
      // A saved password may have changed: sessions reopen lazily on the next Run.
      const current = dbTabs.getTab(tabId);
      if (current.sessionKey !== null && current.sessionKey.startsWith(`${saved.id}|`)) {
        dbTabs.disconnect(tabId);
      }
      const previous = (connections ?? []).find((candidate) => candidate.id === saved.id) ?? null;
      // Only a moved endpoint, dialect or changed secret invalidates the cached tree; a rename keeps it.
      if (
        previous === null ||
        connectionEndpointChanged(previous, saved) ||
        secretChanged ||
        previous.hasSecret !== saved.hasSecret
      ) {
        dbMetaCache.deletePrefix(`tables:${saved.id}:`);
        dbMetaCache.deletePrefix(databasesCacheKey(saved.id));
        dbMetaCache.deletePrefix(`describe:${saved.id}:`);
        ensureDatabases(saved.id, true);
      } else {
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
    } else {
      ensureDatabases(saved.id);
    }
  }

  async function handleRemoveConnection(connection: DbConnection): Promise<void> {
    await client.invoke('db.connections.remove', { id: connection.id });
    clearConnectionStorage(connection.id);
    dbMetaCache.deletePrefix(databasesCacheKey(connection.id));
    dbMetaCache.deletePrefix(`tables:${connection.id}:`);
    dbMetaCache.deletePrefix(`describe:${connection.id}:`);
    setConnections((current) =>
      (current ?? []).filter((candidate) => candidate.id !== connection.id),
    );
    window.dispatchEvent(new Event(CONNECTIONS_CHANGED_EVENT));
    if (activeConnectionId === connection.id) {
      // The store closes the session and drops the result, the table and the status.
      dbTabs.clearPair(tabId);
      setActiveConnectionId(null);
      setActiveDatabase(null);
    } else {
      const current = dbTabs.getTab(tabId);
      if (current.sessionKey !== null && current.sessionKey.startsWith(`${connection.id}|`)) {
        dbTabs.disconnect(tabId);
      }
    }
    setMetaVersion((version) => version + 1);
  }

  // The panel is on screen only while its surface is active: a query that
  // settles while the user reads another tab marks the tab unread instead of
  // flashing a result nobody looked at.
  useEffect(() => {
    dbTabs.setViewed(tabId, visible);
    return () => dbTabs.setViewed(tabId, false);
  }, [tabId, visible]);

  // The renderer is only a view of the sessions main keeps alive: on mount the
  // store reads what is still open for this tab (a reload loses the promise).
  useEffect(() => {
    let alive = true;
    setSynced(false);
    void dbTabs.syncTab(tabId).finally(() => {
      if (alive) setSynced(true);
    });
    return () => {
      alive = false;
    };
  }, [client, tabId]);

  // Connections are read once on mount; nothing else here touches the network.
  useEffect(() => {
    let alive = true;
    client
      .invoke('db.connections.list', {})
      .then((list) => {
        if (!alive) return;
        setConnections(list);
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setConnections([]);
        setLoadError(errorMessage(error));
      });
    return () => {
      alive = false;
    };
  }, [client]);

  // Another Database tab saving or removing a connection refreshes this list.
  useEffect(() => {
    function onConnectionsChanged(): void {
      client
        .invoke('db.connections.list', {})
        .then((list) => {
          setConnections(list);
          const activeId = activeConnectionIdRef.current;
          if (activeId !== null && !list.some((candidate) => candidate.id === activeId)) {
            // Another tab removed the connection this panel was showing.
            dbTabs.clearPair(tabId);
            setActiveConnectionId(null);
            setActiveDatabase(null);
          }
        })
        .catch(() => {
          // Keep the current list when the refresh fails.
        });
    }
    window.addEventListener(CONNECTIONS_CHANGED_EVENT, onConnectionsChanged);
    return () => window.removeEventListener(CONNECTIONS_CHANGED_EVENT, onConnectionsChanged);
  }, [client]);

  // A second Database tab writing metadata re-renders this one too.
  useEffect(
    () =>
      dbMetaCache.subscribe(() => {
        setMetaVersion((version) => version + 1);
      }),
    [],
  );

  /** The pair the store still shows and that this connection list can open. */
  const restoredConnectionId =
    tab.connectionId !== null &&
    connectionList.some((candidate) => candidate.id === tab.connectionId)
      ? tab.connectionId
      : null;

  // A session restored from main names the pair of a background query: adopt it
  // before the first-connection pick, so a reload never closes what was running.
  useEffect(() => {
    if (restoredConnectionId === null) return;
    setActiveConnectionId((current) => current ?? restoredConnectionId);
    setActiveDatabase((current) => current ?? tab.database);
  }, [restoredConnectionId, tab.database]);

  // First connection: the last used one, else the first of the list. Waits for
  // the session list, so a restored session keeps the pair it was opened on.
  useEffect(() => {
    if (
      !synced ||
      connections === null ||
      connections.length === 0 ||
      activeConnectionId !== null ||
      restoredConnectionId !== null
    ) {
      return;
    }
    const remembered = readStorage(LAST_CONNECTION_KEY);
    const initial = connections.find((candidate) => candidate.id === remembered) ?? connections[0];
    if (initial === undefined) return;
    setExpandedConnections({ [initial.id]: true });
    selectConnection(initial.id);
  }, [connections, activeConnectionId, metaVersion, synced, restoredConnectionId]);

  // The remembered database may arrive with the cached list: pick it then.
  useEffect(() => {
    if (activeConnection === null || activeDatabase !== null) return;
    const database = pickDatabaseFor(activeConnection);
    if (database === null) return;
    setActiveDatabase(database);
    writeStorage(`${LAST_DATABASE_PREFIX}${activeConnection.id}`, database);
  }, [activeConnection, activeDatabase, metaVersion]);

  useEffect(() => {
    textRef.current = text;
  }, [text]);

  // While a query runs the status bar shows the elapsed time, ticked every 100 ms
  // from the real start of the query, so a remount continues where it was.
  useEffect(() => {
    if (!running || tab.startedAt === null) {
      setElapsedMs(0);
      return;
    }
    const startedAt = tab.startedAt;
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [running, tab.startedAt]);

  // The store marks a failed statement once: underline the failed token of the
  // active result, once per query and statement.
  useEffect(() => {
    if (queryResult === null) {
      if (markedErrorRef.current !== null) {
        markedErrorRef.current = null;
        setErrorTarget(null);
      }
      return;
    }
    const statement = queryResult.results[resultIndex] ?? queryResult.results[0] ?? null;
    const failure = statement?.status === 'error' ? statement.error : null;
    if (statement === null || failure === null || failure.line === null) {
      markedErrorRef.current = null;
      setErrorTarget(null);
      return;
    }
    const key = `${queryResult.queryId}:${resultIndex}`;
    const marked = markedErrorRef.current;
    if (marked !== null && marked.key === key && (marked.ready || text === '')) return;
    markedErrorRef.current = { key, ready: text !== '' };
    markError(statement);
  }, [queryResult, resultIndex, text]);

  // `Describe` takes the right column's place: the shell folds Git/Diff while it is open.
  useEffect(() => {
    onDescribeChange?.(selectedTable !== null);
  }, [onDescribeChange, selectedTable]);

  useEffect(() => () => onDescribeChange?.(false), [onDescribeChange]);

  // Another connection|database pair is another draft: stash the old text and
  // restore the new pair's, and drop the results that belonged to the old one.
  // The draft of the new pair comes from main, so the editor is cleared first
  // and a text the user typed while the read was in flight is never replaced.
  useEffect(() => {
    if (activeConnectionId === null || activeDatabase === null) {
      pairRef.current = null;
      return;
    }
    const previous = pairRef.current;
    const changed =
      previous === null ||
      previous.connectionId !== activeConnectionId ||
      previous.database !== activeDatabase;
    if (previous !== null && changed) {
      dbDrafts.set(client, previous.connectionId, previous.database, textRef.current);
      void dbDrafts.flush(client, previous.connectionId, previous.database);
    }
    pairRef.current = { connectionId: activeConnectionId, database: activeDatabase };
    if (!changed) return;
    const pending = pendingInsertRef.current;
    pendingInsertRef.current = null;
    // Nothing of the old pair stays in the editor while the draft loads.
    const placeholder = pending ?? '';
    textRef.current = placeholder;
    setText(placeholder);
    setErrorTarget(null);
    const table = dbTabs.getTab(tabId).selectedTable;
    if (
      table !== null &&
      (table.connectionId !== activeConnectionId || table.database !== activeDatabase)
    ) {
      dbTabs.patch(tabId, { selectedTable: null });
    }
    let alive = true;
    void dbDrafts.load(client, activeConnectionId, activeDatabase).then((loaded) => {
      if (!alive) return;
      const current = pairRef.current;
      if (
        current === null ||
        current.connectionId !== activeConnectionId ||
        current.database !== activeDatabase
      ) {
        return;
      }
      // The user typed for this pair while the read was in flight: keep it.
      if (textRef.current !== placeholder) return;
      const restored = loaded ?? '';
      const separator = pending === null || restored === '' || /\s$/.test(restored) ? '' : ' ';
      const nextText = pending === null ? restored : `${restored}${separator}${pending}`;
      if (nextText === textRef.current) return;
      textRef.current = nextText;
      setText(nextText);
      if (pending !== null) {
        dbDrafts.set(client, activeConnectionId, activeDatabase, nextText);
        editorRef.current?.focus();
      }
    });
    return () => {
      alive = false;
    };
  }, [activeConnectionId, activeDatabase]);

  useEffect(() => {
    if (selectedTable === null) {
      setDescribe(null);
      setDescribeError(null);
      setDescribeLoading(false);
      return;
    }
    const connectionId = selectedTable.connectionId;
    const key = tableDescriptionCacheKey(
      connectionId,
      selectedTable.database,
      selectedTable.schema,
      selectedTable.name,
    );
    const cached = dbMetaCache.peek<DbTableDescription>(key);
    let alive = true;
    if (cached !== null) {
      setDescribe(cached.value);
      setDescribeError(null);
      setDescribeLoading(false);
      if (!dbMetaCache.isStale(key)) return;
      // Revalidate in the background; the stale copy stays on screen meanwhile.
      client
        .invoke('db.describeTable', {
          connectionId,
          database: selectedTable.database,
          schema: selectedTable.schema,
          table: selectedTable.name,
        })
        .then((description) => {
          dbMetaCache.set(key, description);
          if (!alive) return;
          setDescribe(description);
          setDescribeError(null);
        })
        .catch((error: unknown) => {
          if (!alive) return;
          setDescribeError(errorMessage(error));
        });
      return () => {
        alive = false;
      };
    }
    // Another table has no description yet: drop the previous one instead of
    // showing its columns under the new name while the fetch is in flight.
    setDescribe(null);
    setDescribeLoading(true);
    setDescribeError(null);
    client
      .invoke('db.describeTable', {
        connectionId,
        database: selectedTable.database,
        schema: selectedTable.schema,
        table: selectedTable.name,
      })
      .then((description) => {
        if (!alive) return;
        dbMetaCache.set(key, description);
        setDescribe(description);
        setDescribeLoading(false);
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setDescribe(null);
        setDescribeError(errorMessage(error));
        setDescribeLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [client, selectedTable]);

  // Warms the describe cache for the active database so autocomplete knows the
  // table columns; capped and sequential so a big schema cannot flood the IPC.
  useEffect(() => {
    if (activeConnectionId === null || activeDatabase === null) return;
    const connectionId = activeConnectionId;
    const database = activeDatabase;
    const tables =
      dbMetaCache.peek<DbTablesResult>(tablesCacheKey(connectionId, database))?.value.tables ?? [];
    const missing: DbTable[] = [];
    for (const table of tables) {
      if (missing.length >= AUTOCOMPLETE_PREFETCH_LIMIT) break;
      const key = tableDescriptionCacheKey(connectionId, database, table.schema, table.name);
      if (dbMetaCache.peek<DbTableDescription>(key) !== null) continue;
      missing.push(table);
    }
    if (missing.length === 0) return;
    let alive = true;
    void (async () => {
      for (const table of missing) {
        if (!alive) return;
        const key = tableDescriptionCacheKey(connectionId, database, table.schema, table.name);
        if (dbMetaCache.peek<DbTableDescription>(key) !== null) continue;
        try {
          const description = await client.invoke('db.describeTable', {
            connectionId,
            database,
            schema: table.schema,
            table: table.name,
          });
          if (!alive) return;
          dbMetaCache.set(key, description);
        } catch {
          // One table that cannot be described must not stop the rest.
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [client, activeConnectionId, activeDatabase, tablesSignature]);

  useEffect(() => {
    if (!overflowOpen) return;
    function onMouseDown(event: MouseEvent): void {
      const wrap = overflowRef.current;
      if (wrap !== null && event.target instanceof Node && wrap.contains(event.target)) return;
      setOverflowOpen(false);
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOverflowOpen(false);
    }
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [overflowOpen]);

  // Leaving the tab only drops what belongs to this component: the pending
  // draft write of the editor, the toast and the resize listener. The server
  // session, the running query and the result stay in the store, and main closes
  // the session when the user closes the tab, switches pair, reconnects or the
  // app exits.
  useEffect(
    () => () => {
      void dbDrafts.flush(client);
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    },
    [client],
  );

  /** Drag on the divider between editor and results; the editor grows with it. */
  function startEditorResize(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = editorHeightRef.current;
    const move = (moveEvent: PointerEvent): void => {
      const next = clampEditorHeight(startHeight + (moveEvent.clientY - startY));
      editorHeightRef.current = next;
      setEditorHeight(next);
    };
    const stop = (): void => {
      cleanup();
      writeStorage(EDITOR_HEIGHT_KEY, String(editorHeightRef.current));
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  }

  function renderResults(): ReactElement {
    if (queryResult === null) {
      return <div className="db-results-empty">Ctrl+Enter to run</div>;
    }
    const active = queryResult.results[resultIndex] ?? queryResult.results[0] ?? null;
    if (active === null) return <div className="db-results-empty">No statements to show</div>;
    if (active.status === 'ok') {
      return (
        <ResultGrid
          result={active}
          resultKey={`${queryResult.queryId}:${resultIndex}`}
          onCopy={handleCopyResult}
          loadingMore={loadingMore}
          pageSize={pageSize}
          onLoadMore={(maxRows) => void handleLoadMore(maxRows)}
          onCopyCellText={(value) =>
            void copyToClipboard(value, value === '' ? 'Copied empty value' : 'Copied 1 cell')
          }
        />
      );
    }
    const failure = active.error;
    if (failure === null) return <div className="db-results-empty">Query failed</div>;
    return (
      <div className="db-results-error">
        <ErrorBlock
          error={failure}
          sql={active.sql}
          connectionName={activeConnection?.name ?? ''}
          database={activeDatabase ?? ''}
          durationMs={active.durationMs}
          onCopyError={handleCopyError}
          onJump={() => jumpToError(active)}
        />
      </div>
    );
  }

  function renderConnectionPicker(): ReactElement | null {
    if (picker !== 'connection') return null;
    return (
      <PickerPopover label="Servers" placeholder="Filter servers" onClose={() => setPicker(null)}>
        {(query) => {
          const needle = query.trim().toLowerCase();
          const list = connectionList.filter((connection) => connectionMatches(connection, needle));
          return (
            <>
              <div className="db-combo-group">
                Servers <span className="db-combo-count">{list.length}</span>
              </div>
              {list.length === 0 ? <div className="db-combo-empty">No servers match</div> : null}
              {list.map((connection) => {
                const version =
                  dbMetaCache.peek<DbDatabasesResult>(databasesCacheKey(connection.id))?.value
                    .serverVersion ?? null;
                return (
                  <button
                    key={connection.id}
                    type="button"
                    className={`db-combo-item${connection.id === activeConnectionId ? ' db-combo-item-on' : ''}`}
                    onClick={() => {
                      setPicker(null);
                      selectConnection(connection.id);
                    }}
                  >
                    <span className={`db-kind db-kind-${connection.kind}`}>
                      {kindBadge(connection.kind)}
                    </span>
                    <span className="db-combo-name">{connection.name}</span>
                    <span className="db-combo-meta">
                      {connection.host}
                      {version === null || version === '' ? '' : ` · ${version}`}
                    </span>
                  </button>
                );
              })}
            </>
          );
        }}
      </PickerPopover>
    );
  }

  function renderDatabasePicker(): ReactElement | null {
    if (picker !== 'database' || activeConnection === null) return null;
    const connectionId = activeConnection.id;
    const readOnly = activeConnection.readOnly === true;
    const databases =
      dbMetaCache.peek<DbDatabasesResult>(databasesCacheKey(connectionId))?.value.databases ?? [];
    const recentNames = readRecentDatabases(connectionId);
    return (
      <PickerPopover
        label="Databases"
        placeholder="Filter databases"
        onClose={() => setPicker(null)}
        footer={
          <div className="db-combo-foot">
            <button
              type="button"
              className="db-combo-foot-btn"
              disabled={readOnly}
              title={readOnly ? 'Read-only connection' : undefined}
              onClick={() => {
                if (readOnly) return;
                setPicker(null);
                setDialog({ kind: 'create-database', connectionId });
              }}
            >
              Create database…
            </button>
          </div>
        }
      >
        {(query) => {
          const needle = query.trim().toLowerCase();
          const matches = (database: DbDatabase): boolean =>
            needle === '' || database.name.toLowerCase().includes(needle);
          const recent = recentNames
            .map((name) => databases.find((database) => database.name === name))
            .filter((database): database is DbDatabase => database !== undefined)
            .filter(matches);
          const rest = databases.filter(matches);
          const otherServers = connectionList
            .filter((other) => other.id !== connectionId)
            .flatMap((other) => {
              const otherDatabases =
                dbMetaCache.peek<DbDatabasesResult>(databasesCacheKey(other.id))?.value.databases ??
                [];
              return otherServerDatabases(activeDatabase, needle, otherDatabases).map(
                (database) => ({ other, database }),
              );
            });
          return (
            <>
              {recent.length > 0 ? (
                <>
                  <div className="db-combo-group">Recent</div>
                  {recent.map((database) => (
                    <button
                      key={`recent-${database.name}`}
                      type="button"
                      className={`db-combo-item${database.name === activeDatabase ? ' db-combo-item-on' : ''}`}
                      onClick={() => {
                        setPicker(null);
                        selectDatabase(connectionId, database.name);
                      }}
                    >
                      <span className="db-combo-star" aria-hidden="true">
                        ★
                      </span>
                      <span className="db-combo-name">{database.name}</span>
                      <span className="db-combo-meta">recent</span>
                    </button>
                  ))}
                </>
              ) : null}
              <div className="db-combo-group">
                Databases <span className="db-combo-count">{rest.length}</span>
              </div>
              {rest.length === 0 ? (
                <div className="db-combo-empty">
                  {databases.length === 0 ? 'No databases loaded yet' : 'No databases match'}
                </div>
              ) : null}
              {rest.map((database) => (
                <button
                  key={database.name}
                  type="button"
                  className={`db-combo-item${database.name === activeDatabase ? ' db-combo-item-on' : ''}`}
                  onClick={() => {
                    setPicker(null);
                    selectDatabase(connectionId, database.name);
                  }}
                >
                  <span className="db-combo-name">{database.name}</span>
                  {database.isDefault ? <span className="db-combo-meta">default</span> : null}
                </button>
              ))}
              {otherServers.length > 0 ? (
                <>
                  <div className="db-combo-group">
                    Other servers <span className="db-combo-count">{otherServers.length}</span>
                  </div>
                  {otherServers.map(({ other, database }) => (
                    <button
                      key={`${other.id}-${database.name}`}
                      type="button"
                      className="db-combo-item"
                      onClick={() => {
                        setPicker(null);
                        selectDatabase(other.id, database.name);
                      }}
                    >
                      <span className="db-combo-name">{database.name}</span>
                      <span className="db-combo-meta">{other.name}</span>
                    </button>
                  ))}
                </>
              ) : null}
            </>
          );
        }}
      </PickerPopover>
    );
  }

  function renderDialog(): ReactElement | null {
    if (dialog === null) return null;
    if (dialog.kind === 'connection') {
      return (
        <DbConnectionDialog
          client={client}
          connection={dialog.connection}
          duplicateFrom={dialog.duplicateFrom ?? null}
          onSaved={handleConnectionSaved}
          onClose={() => setDialog(null)}
        />
      );
    }
    if (dialog.kind === 'remove-connection') {
      const connection = dialog.connection;
      return (
        <DbConfirmDialog
          title="Remove connection"
          danger
          confirmLabel="Remove connection"
          message={
            <>
              This removes <b>{connection.name}</b> on <b>{connection.host}</b> and deletes its
              saved password.
            </>
          }
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            try {
              await handleRemoveConnection(connection);
            } catch (error) {
              setStatus(errorMessage(error));
              throw error;
            }
            setDialog(null);
          }}
        />
      );
    }
    const connection =
      connectionList.find((candidate) => candidate.id === dialog.connectionId) ?? null;
    if (connection === null) return null;
    if (dialog.kind === 'create-database') {
      return (
        <DbConfirmDialog
          title="Create database"
          message={
            <>
              New database on <b>{connection.name}</b>.
            </>
          }
          confirmLabel="Create database"
          inputLabel="Database name"
          onClose={() => setDialog(null)}
          onConfirm={async (name) => {
            try {
              const created = await client.invoke('db.createDatabase', {
                connectionId: connection.id,
                name: name.trim(),
              });
              const cached = dbMetaCache.peek<DbDatabasesResult>(
                databasesCacheKey(connection.id),
              )?.value;
              if (
                cached !== undefined &&
                !cached.databases.some((entry) => entry.name === created.name)
              ) {
                dbMetaCache.set(databasesCacheKey(connection.id), {
                  ...cached,
                  databases: [...cached.databases, created],
                });
              }
              setDialog(null);
              selectDatabase(connection.id, created.name);
            } catch (error) {
              setStatus(errorMessage(error));
              throw error;
            }
          }}
        />
      );
    }
    const database = dialog.database;
    return (
      <DbConfirmDialog
        title="Drop database"
        danger
        confirmLabel="Drop database"
        requireText={database}
        inputLabel={`Type ${database} to confirm`}
        message={
          <>
            This permanently deletes <b>{database}</b> and all of its data on{' '}
            <b>{connection.name}</b>. This cannot be undone.
          </>
        }
        onClose={() => setDialog(null)}
        onConfirm={async () => {
          try {
            await client.invoke('db.dropDatabase', {
              connectionId: connection.id,
              name: database,
            });
            dbMetaCache.delete(tablesCacheKey(connection.id, database));
            dbMetaCache.deletePrefix(`describe:${connection.id}:${database}:`);
            const cached = dbMetaCache.peek<DbDatabasesResult>(
              databasesCacheKey(connection.id),
            )?.value;
            if (cached !== undefined) {
              dbMetaCache.set(databasesCacheKey(connection.id), {
                ...cached,
                databases: cached.databases.filter((entry) => entry.name !== database),
              });
            }
            const lastDatabaseKey = `${LAST_DATABASE_PREFIX}${connection.id}`;
            if (readStorage(lastDatabaseKey) === database) removeStorage(lastDatabaseKey);
            writeRecentDatabases(
              connection.id,
              readRecentDatabases(connection.id).filter((name) => name !== database),
            );
            setDialog(null);
            if (activeConnectionId === connection.id && activeDatabase === database) {
              // The dropped database cannot stay the pair of the tab: the store
              // closes its session and drops the result and the Describe table.
              dbTabs.selectPair(tabId, activeConnectionId, null);
              setActiveDatabase(null);
            }
          } catch (error) {
            setStatus(errorMessage(error));
            throw error;
          }
        }}
      />
    );
  }

  const noConnections = connections !== null && connections.length === 0;

  return (
    <div className="db-panel" data-testid="db-panel">
      <div className="db-toolbar">
        <span className="db-picker-wrap">
          <button
            type="button"
            className="db-select-btn"
            data-db-picker-toggle="connection"
            aria-haspopup="dialog"
            aria-expanded={picker === 'connection'}
            onClick={() => setPicker(picker === 'connection' ? null : 'connection')}
          >
            {activeConnection === null ? (
              <span className="db-select-name">Select connection</span>
            ) : (
              <>
                <span className={`db-kind db-kind-${activeConnection.kind}`}>
                  {kindBadge(activeConnection.kind)}
                </span>
                <span className="db-select-name">{activeConnection.name}</span>
                <span className="db-select-sub">
                  {activeConnection.host}:{activeConnection.port}
                </span>
              </>
            )}
            <span className="db-chev" aria-hidden="true">
              ▾
            </span>
          </button>
          {renderConnectionPicker()}
        </span>
        <span className="db-picker-wrap">
          <button
            type="button"
            className="db-select-btn"
            data-db-picker-toggle="database"
            aria-haspopup="dialog"
            aria-expanded={picker === 'database'}
            disabled={activeConnection === null}
            onClick={() => setPicker(picker === 'database' ? null : 'database')}
          >
            <span className="db-select-name">{activeDatabase ?? 'Select database'}</span>
            <span className="db-chev" aria-hidden="true">
              ▾
            </span>
          </button>
          {renderDatabasePicker()}
        </span>
        <span className="db-toolbar-spacer" />
        {running || loadingMore ? (
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            data-testid="db-cancel"
            onClick={handleCancel}
          >
            Cancel
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            data-testid="db-run"
            disabled={activeConnection === null || activeDatabase === null || readOnlyMutation}
            title={readOnlyMutation ? 'This connection is read-only' : undefined}
            onClick={handleRunButton}
          >
            Run <kbd className="db-kbd">Ctrl+Enter</kbd>
          </button>
        )}
        <select
          className="db-page-size"
          aria-label="Page size"
          data-testid="db-page-size"
          value={pageSize}
          onChange={(event) => {
            const next = parsePageSize(event.target.value);
            setPageSize(next);
            writeStorage(PAGE_SIZE_KEY, String(next));
          }}
        >
          {PAGE_SIZE_OPTIONS.map((option) => (
            <option key={option} value={option}>
              {option} rows
            </option>
          ))}
        </select>
        <button
          type="button"
          className="db-btn db-btn-ghost"
          disabled={activeConnection === null}
          onClick={() => void handleFormat()}
        >
          Format
        </button>
        <span className="db-picker-wrap" ref={overflowRef}>
          <button
            type="button"
            className="db-btn db-btn-ghost"
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            aria-label="More query actions"
            onClick={() => setOverflowOpen((open) => !open)}
          >
            ⋯
          </button>
          {overflowOpen ? (
            <div className="db-menu db-menu-inline" role="menu">
              {(
                [
                  [
                    'Run all',
                    handleRunAll,
                    activeConnection === null ||
                      activeDatabase === null ||
                      running ||
                      readOnlyMutation,
                  ],
                  ['Cancel', handleCancel, !(running || loadingMore)],
                  ['Copy as TSV', () => handleCopyResult('tsv'), noCopyableResult],
                  ['Copy as CSV', () => handleCopyResult('csv'), noCopyableResult],
                  ['Copy as JSON', () => handleCopyResult('json'), noCopyableResult],
                  ['Reconnect', handleReconnect, activeConnection === null],
                  ['Disconnect', handleDisconnect, tab.sessionId === null],
                ] as [string, () => void, boolean][]
              ).map(([label, action, disabled]) => (
                <button
                  key={label}
                  type="button"
                  role="menuitem"
                  className="db-menu-item"
                  disabled={disabled}
                  onClick={() => {
                    setOverflowOpen(false);
                    action();
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </span>
        <span
          className={`db-chip ${activeConnection?.readOnly === true ? 'db-chip-on' : 'db-chip-off'}`}
        >
          <span className="db-chip-dot" aria-hidden="true" />
          Read-only
        </span>
      </div>

      {noConnections ? (
        <div className="db-empty" data-testid="db-empty">
          <div className="db-empty-title">No database connections yet</div>
          {loadError !== null ? <div className="db-tree-err">{loadError}</div> : null}
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => setDialog({ kind: 'connection', connection: null })}
          >
            Add connection
          </button>
        </div>
      ) : (
        <div className="db-body">
          <SchemaSidebar
            connections={connectionList}
            activeConnectionId={activeConnectionId}
            activeDatabase={activeDatabase}
            databasesByConnection={databasesByConnection}
            tablesByKey={tablesByKey}
            expandedConnections={expandedConnections}
            expandedDatabases={expandedDatabases}
            selectedTable={selectedTable}
            filter={filter}
            onFilterChange={setFilter}
            onToggleConnection={toggleConnection}
            onToggleDatabase={toggleDatabase}
            onSelectConnection={selectConnection}
            onSelectDatabase={selectDatabase}
            onSelectTable={selectTable}
            onRefreshDatabases={(connectionId) => ensureDatabases(connectionId, true)}
            onRefreshTables={(connectionId, database) => ensureTables(connectionId, database, true)}
            onCreateDatabase={(connectionId) =>
              setDialog({ kind: 'create-database', connectionId })
            }
            onDropDatabase={(connectionId, database) =>
              setDialog({ kind: 'drop-database', connectionId, database })
            }
            onAddConnection={() => setDialog({ kind: 'connection', connection: null })}
            onEditConnection={(connection) => setDialog({ kind: 'connection', connection })}
            onRemoveConnection={(connection) =>
              setDialog({ kind: 'remove-connection', connection })
            }
            onCopyName={(name) => void copyToClipboard(name, `Copied ${name}`)}
            onOpenInQuery={openInQuery}
            onReconnectConnection={handleReconnectConnection}
            onDuplicateConnection={(connection) =>
              setDialog({ kind: 'connection', connection: null, duplicateFrom: connection })
            }
            isConnectionReadOnly={(id) =>
              connectionList.find((candidate) => candidate.id === id)?.readOnly === true
            }
          />
          <div
            className="db-main"
            style={{ '--db-editor-height': `${editorHeight}px` } as CSSProperties}
          >
            <SqlEditor
              value={text}
              onChange={handleTextChange}
              dialect={activeConnection?.kind ?? 'postgres'}
              schema={sqlSchema}
              onRun={handleRun}
              onRunAll={handleRunAll}
              onFormat={() => void handleFormat()}
              errorTarget={errorTarget}
              handleRef={editorRef}
            />
            {draftWarning !== null ? (
              <div className="db-draft-warning" data-testid="db-draft-warning">
                {draftWarning}
              </div>
            ) : null}
            <div
              className="db-splitter"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize editor and results"
              onPointerDown={startEditorResize}
            />
            <div className="db-results">
              {queryResult !== null && queryResult.results.length > 1 ? (
                <div className="db-results-tabs" role="tablist" aria-label="Statement results">
                  {queryResult.results.map((statement, index) => (
                    <button
                      key={`${statement.index}-${index}`}
                      type="button"
                      role="tab"
                      aria-selected={index === resultIndex}
                      className={`db-result-tab${index === resultIndex ? ' db-result-tab-on' : ''}${statement.status === 'error' ? ' db-result-tab-err' : ''}`}
                      onClick={() => {
                        dbTabs.patch(tabId, { resultIndex: index });
                        if (statement.status === 'error' && statement.error?.line != null) {
                          markError(statement);
                        }
                      }}
                    >
                      {statementLabel(index)}
                    </button>
                  ))}
                </div>
              ) : null}
              {renderResults()}
            </div>
            <div className="db-status">
              <span
                className={`db-status-dot${queryFailed ? ' db-status-dot-err' : ''}`}
                aria-hidden="true"
              />
              <span className="db-status-piece">{activeConnection?.name ?? 'No connection'}</span>
              <span className="db-status-sep">·</span>
              <span className="db-status-piece">{activeDatabase ?? 'No database'}</span>
              {queryResult !== null && queryResult.results.length > 1 ? (
                <>
                  <span className="db-status-sep">·</span>
                  <span className="db-status-piece">
                    statement {resultIndex + 1} of {queryResult.results.length}
                  </span>
                </>
              ) : null}
              {running ? (
                <>
                  <span className="db-status-sep">·</span>
                  <span className="db-status-piece">{(elapsedMs / 1000).toFixed(1)} s</span>
                </>
              ) : null}
              {status !== null ? (
                <>
                  <span className="db-status-sep">·</span>
                  <span className="db-status-msg" role="status">
                    {status}
                  </span>
                </>
              ) : null}
              {queryFailed ? (
                <>
                  <span className="db-status-sep">·</span>
                  <span className="db-status-msg">last query failed</span>
                </>
              ) : null}
              <span className="db-status-spacer" />
              {selectedTable !== null ? (
                <span className="db-status-piece">
                  Describe ·{' '}
                  {selectedTable.schema === null
                    ? selectedTable.name
                    : `${selectedTable.schema}.${selectedTable.name}`}
                </span>
              ) : null}
              {queryFailed ? (
                <span className="db-status-piece">Ctrl+C copies the error</span>
              ) : null}
            </div>
          </div>
          {selectedTable !== null ? (
            <DescribePanel
              table={selectedTable}
              description={describe}
              loading={describeLoading}
              error={describeError}
              onClose={() => setSelectedTable(null)}
              onInsert={() => {
                const table = selectedTable;
                openInQuery(table.connectionId, table.database, {
                  schema: table.schema,
                  name: table.name,
                  kind: describe?.kind ?? 'table',
                });
              }}
            />
          ) : null}
        </div>
      )}

      {renderDialog()}
      {toast !== null ? (
        <div className="db-toast" role="status">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
