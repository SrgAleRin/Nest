import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactElement } from 'react';
import type {
  DbConnection,
  DbDatabase,
  DbDatabasesResult,
  DbKind,
  DbTable,
  DbTablesResult,
} from '@nest/shared';
import { clampMenuPosition } from './dbLayout';

/** How many databases of one server the tree shows before the `N more` row. */
export const DATABASE_PAGE_SIZE = 20;

export interface SchemaSidebarProps {
  /** The connection of the active query tab, or null when none is picked yet. */
  connection: DbConnection | null;
  /** Databases of that connection as the panel last read them (unsorted). */
  databases: readonly DbDatabase[];
  /** The cached databases result of that connection: error, refreshing, or undefined while loading. */
  databasesResult: DbDatabasesResult | undefined;
  activeDatabase: string | null;
  tablesByKey: Record<string, DbTablesResult | undefined>;
  expandedDatabases: Record<string, boolean>;
  selectedTable: {
    connectionId: string;
    database: string;
    schema: string | null;
    name: string;
  } | null;
  filter: string;
  onFilterChange: (value: string) => void;
  onToggleDatabase: (key: string) => void;
  onSelectDatabase: (connectionId: string, database: string) => void;
  onSelectTable: (connectionId: string, database: string, table: DbTable) => void;
  onRefreshDatabases: (connectionId: string) => void;
  onRefreshTables: (connectionId: string, database: string) => void;
  onCreateDatabase: (connectionId: string) => void;
  onDropDatabase: (connectionId: string, database: string) => void;
  onCopyName: (name: string) => void;
  onOpenInQuery: (connectionId: string, database: string, table?: DbTable) => void;
  /** True when the connection forbids statements that change data. */
  isConnectionReadOnly?: (connectionId: string) => boolean;
}

/** Key of one database in the sidebar tree: `expandedDatabases` and `tablesByKey` use it. */
export function databaseKey(connectionId: string, database: string): string {
  return `${connectionId}:${database}`;
}

export function parseDatabaseKey(key: string): { connectionId: string; database: string } | null {
  const cut = key.indexOf(':');
  if (cut <= 0 || cut === key.length - 1) return null;
  return { connectionId: key.slice(0, cut), database: key.slice(cut + 1) };
}

/** Cache key of the databases of one connection in `dbMetaCache`. */
export function databasesCacheKey(connectionId: string): string {
  return `databases:${connectionId}`;
}

/** Cache key of the tables of one database in `dbMetaCache`. */
export function tablesCacheKey(connectionId: string, database: string): string {
  return `tables:${connectionId}:${database}`;
}

export function kindBadge(kind: DbKind): string {
  if (kind === 'postgres') return 'PG';
  if (kind === 'mysql') return 'MY';
  return 'MS';
}

/** Narrows the databases of one connection by name; an empty filter keeps all, in order. */
export function filterDatabases(databases: readonly DbDatabase[], filter: string): DbDatabase[] {
  const needle = filter.trim().toLowerCase();
  if (needle === '') return [...databases];
  return databases.filter((database) => database.name.toLowerCase().includes(needle));
}

/**
 * Databases of another server under `Other servers` in the database picker: a
 * filter query narrows them by name, while an empty query keeps only the active
 * database so the group stays short.
 */
export function otherServerDatabases(
  activeDatabase: string | null,
  query: string,
  databases: readonly DbDatabase[],
): DbDatabase[] {
  const needle = query.trim().toLowerCase();
  if (needle !== '') {
    return databases.filter((database) => database.name.toLowerCase().includes(needle));
  }
  if (activeDatabase === null) return [];
  return databases.filter((database) => database.name === activeDatabase);
}

/** The default database first; the rest keep the order the caller handed over. */
export function orderDatabases(databases: readonly DbDatabase[]): DbDatabase[] {
  return [
    ...databases.filter((database) => database.isDefault),
    ...databases.filter((database) => !database.isDefault),
  ];
}

interface ContextMenuItem {
  label: string;
  onSelect: () => void;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
}

interface MenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

/**
 * The schema tree of the active query tab's connection: its databases and (once
 * expanded) the tables and views of a database. Fully controlled — the panel
 * above owns expansion, selection, the metadata cache and every action the
 * context menu starts.
 */
export function SchemaSidebar(props: SchemaSidebarProps): ReactElement {
  const {
    connection,
    databases,
    databasesResult,
    activeDatabase,
    tablesByKey,
    expandedDatabases,
    selectedTable,
    filter,
    onFilterChange,
    onToggleDatabase,
    onSelectDatabase,
    onSelectTable,
    onRefreshDatabases,
    onRefreshTables,
    onCreateDatabase,
    onDropDatabase,
    onCopyName,
    onOpenInQuery,
    isConnectionReadOnly,
  } = props;
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);

  // Ctrl+F (Cmd+F) focuses the filter, unless a modal or a text field owns the keyboard.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.key.toLowerCase() !== 'f') return;
      if (document.querySelector('.modal-overlay') !== null) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea' || target.isContentEditable) return;
      }
      const input = filterRef.current;
      if (input === null || input.offsetParent === null) return;
      event.preventDefault();
      input.focus();
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (menu === null) return;
    function onMouseDown(event: MouseEvent): void {
      const element = menuRef.current;
      if (element !== null && event.target instanceof Node && element.contains(event.target))
        return;
      setMenu(null);
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setMenu(null);
    }
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menu]);

  function openMenu(event: ReactMouseEvent<HTMLElement>, items: ContextMenuItem[]): void {
    event.preventDefault();
    event.stopPropagation();
    const position = clampMenuPosition(event.clientX, event.clientY, 200, items.length * 28 + 16, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    setMenu({ x: position.x, y: position.y, items });
  }

  function databaseMenu(connection: DbConnection, database: DbDatabase): ContextMenuItem[] {
    const readOnly = isConnectionReadOnly?.(connection.id) === true;
    const readOnlyGuard = readOnly ? { disabled: true, title: 'Read-only connection' } : {};
    return [
      {
        label: 'Create database…',
        onSelect: () => onCreateDatabase(connection.id),
        ...readOnlyGuard,
      },
      {
        label: 'Drop database…',
        onSelect: () => onDropDatabase(connection.id, database.name),
        danger: true,
        ...readOnlyGuard,
      },
      {
        label: 'Refresh',
        onSelect: () => {
          onRefreshDatabases(connection.id);
          onRefreshTables(connection.id, database.name);
        },
      },
      { label: 'Copy name', onSelect: () => onCopyName(database.name) },
      { label: 'Open in query', onSelect: () => onOpenInQuery(connection.id, database.name) },
    ];
  }

  function tableMenu(
    connection: DbConnection,
    database: DbDatabase,
    table: DbTable,
  ): ContextMenuItem[] {
    return [
      { label: 'Describe', onSelect: () => onSelectTable(connection.id, database.name, table) },
      {
        label: 'Insert name',
        onSelect: () => onOpenInQuery(connection.id, database.name, table),
      },
      {
        label: 'Refresh tables',
        onSelect: () => onRefreshTables(connection.id, database.name),
      },
    ];
  }

  const ordered = orderDatabases(filterDatabases(databases, filter));
  const visible = ordered.slice(0, DATABASE_PAGE_SIZE);
  const remaining = ordered.length - visible.length;

  return (
    <aside className="db-side" data-testid="db-sidebar">
      <div className="db-side-head">
        Databases
        {databasesResult?.refreshing === true ? (
          <span
            className="db-tree-refreshing"
            data-testid="db-tree-refreshing"
            title="Refreshing in the background"
          >
            refreshing
          </span>
        ) : null}
      </div>
      <input
        className="db-side-filter"
        type="search"
        placeholder="Filter databases"
        aria-label="Filter databases"
        ref={filterRef}
        value={filter}
        onChange={(event) => onFilterChange(event.target.value)}
      />
      <div className="db-tree">
        {connection === null ? (
          <div className="db-tree-empty">No connection</div>
        ) : (
          <>
            {databasesResult?.error ? (
              <div className="db-tree-err">{databasesResult.error}</div>
            ) : null}
            {databasesResult === undefined ? (
              <div className="db-tree-skel" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
            ) : (
              <>
                {visible.map((database) => {
                  const key = databaseKey(connection.id, database.name);
                  const dbExpanded = expandedDatabases[key] === true;
                  const selected = database.name === activeDatabase;
                  const tablesResult = tablesByKey[key];
                  const tables = tablesResult?.tables ?? [];
                  const groups: { label: string; items: DbTable[] }[] = [
                    { label: 'Tables', items: tables.filter((table) => table.kind === 'table') },
                    { label: 'Views', items: tables.filter((table) => table.kind === 'view') },
                  ];
                  return (
                    <div className="db-tree-dbgroup" key={key}>
                      <div
                        className={`db-tree-row db-tree-db${selected ? ' db-tree-row-active' : ''}`}
                        onContextMenu={(event) =>
                          openMenu(event, databaseMenu(connection, database))
                        }
                      >
                        <button
                          type="button"
                          className="db-tree-twisty"
                          aria-label={dbExpanded ? 'Collapse database' : 'Expand database'}
                          aria-expanded={dbExpanded}
                          onClick={() => onToggleDatabase(key)}
                        >
                          {dbExpanded ? '▾' : '▸'}
                        </button>
                        <button
                          type="button"
                          className="db-tree-db-name"
                          onClick={() => onSelectDatabase(connection.id, database.name)}
                        >
                          <span className="db-tree-name">{database.name}</span>
                          {database.isDefault ? (
                            <span className="db-tree-default">default</span>
                          ) : null}
                        </button>
                      </div>
                      {dbExpanded && tablesResult === undefined ? (
                        <div className="db-tree-loading">Loading tables…</div>
                      ) : null}
                      {dbExpanded && tablesResult !== undefined ? (
                        <>
                          {tablesResult.error ? (
                            <div className="db-tree-err">{tablesResult.error}</div>
                          ) : null}
                          {groups.map((group) =>
                            group.items.length === 0 ? null : (
                              <div className="db-tree-section" key={group.label}>
                                <div className="db-tree-row db-tree-sec">
                                  <span className="db-tree-sec-name">{group.label}</span>
                                  <span className="db-tree-count">{group.items.length}</span>
                                </div>
                                {group.items.map((table) => {
                                  const active =
                                    selectedTable !== null &&
                                    selectedTable.connectionId === connection.id &&
                                    selectedTable.database === database.name &&
                                    selectedTable.name === table.name &&
                                    (selectedTable.schema ?? null) === (table.schema ?? null);
                                  return (
                                    <div
                                      key={`${table.schema ?? ''}.${table.name}`}
                                      className={`db-tree-row db-tree-tbl${active ? ' db-tree-row-active' : ''}`}
                                      onContextMenu={(event) =>
                                        openMenu(event, tableMenu(connection, database, table))
                                      }
                                    >
                                      <span
                                        className={`db-tree-ticon${table.kind === 'view' ? ' db-tree-ticon-view' : ''}`}
                                        aria-hidden="true"
                                      >
                                        {table.kind === 'view' ? '◇' : '▦'}
                                      </span>
                                      <button
                                        type="button"
                                        className="db-tree-tbl-name"
                                        onClick={() =>
                                          onSelectTable(connection.id, database.name, table)
                                        }
                                      >
                                        {table.name}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            ),
                          )}
                          {tables.length === 0 ? (
                            <div className="db-tree-empty">No tables</div>
                          ) : null}
                        </>
                      ) : null}
                    </div>
                  );
                })}
                {remaining > 0 ? (
                  <div className="db-tree-more">{remaining} more · filter to narrow</div>
                ) : null}
                {ordered.length === 0 ? <div className="db-tree-empty">No databases</div> : null}
              </>
            )}
          </>
        )}
      </div>
      {menu !== null ? (
        <div
          className="db-menu db-context-menu"
          role="menu"
          ref={menuRef}
          style={{ left: menu.x, top: menu.y }}
        >
          {menu.items.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={`db-menu-item${item.danger ? ' db-menu-danger' : ''}`}
              disabled={item.disabled === true}
              title={item.title}
              onClick={() => {
                if (item.disabled === true) return;
                setMenu(null);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </aside>
  );
}
