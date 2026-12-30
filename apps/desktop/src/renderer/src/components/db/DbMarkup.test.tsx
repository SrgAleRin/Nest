import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DbColumnMeta,
  DbConnection,
  DbDatabasesResult,
  DbStatementError,
  DbStatementResult,
  DbTableDescription,
  NestClient,
} from '@nest/shared';
import { DbConfirmDialog } from './DbConfirmDialog';
import { DbConnectionDialog } from './DbConnectionDialog';
import { DescribePanel } from './DbPanel';
import { ErrorBlock } from './ErrorBlock';
import { ResultGrid, ResultGridHeader, resultResetKey } from './ResultGrid';
import { SchemaSidebar } from './SchemaSidebar';

const noopClient: NestClient = {
  invoke: (() => Promise.resolve(null)) as unknown as NestClient['invoke'],
  on: () => () => undefined,
};

const failure: DbStatementError = {
  message: 'column o.custmer_id does not exist',
  code: '42703',
  position: 90,
  line: 3,
  column: 27,
  detail: 'Perhaps you meant to reference the column "o.customer_id".',
  hint: 'Check the JOIN condition of "customers".',
};

const SQL = 'select o.id\nfrom orders o\njoin customers c on c.id = o.custmer_id';

function renderError(overrides: Partial<DbStatementError> = {}, onJump?: () => void): string {
  return renderToStaticMarkup(
    <ErrorBlock
      error={{ ...failure, ...overrides }}
      sql={SQL}
      connectionName="acme-web-dev"
      database="shop"
      onJump={onJump}
      onCopyError={() => undefined}
    />,
  );
}

describe('ErrorBlock markup', () => {
  it('shows the message, the code chip and the position as line:column', () => {
    const html = renderError({}, () => undefined);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Query failed');
    expect(html).toContain('42703');
    expect(html).toContain('column o.custmer_id does not exist');
    expect(html).toContain('Position');
    expect(html).toContain('3:27');
    expect(html).toContain('Detail');
    expect(html).toContain('Hint');
    expect(html).toContain('o.custmer_id');
  });

  it('offers Copy error always and Jump to position only when a line and a handler exist', () => {
    const both = renderError({}, () => undefined);
    expect(both).toContain('Copy error');
    expect(both).toContain('Jump to position');
    const noHandler = renderError({}, undefined);
    expect(noHandler).toContain('Copy error');
    expect(noHandler).not.toContain('Jump to position');
    const noLine = renderError({ line: null, column: null }, () => undefined);
    expect(noLine).toContain('Copy error');
    expect(noLine).not.toContain('Jump to position');
    // Without a line the raw offset is the best position available.
    expect(noLine).toContain('Position');
    expect(noLine).toContain('>90<');
    const noPosition = renderError({ line: null, column: null, position: null }, () => undefined);
    expect(noPosition).not.toContain('Position');
    expect(noPosition).not.toContain('Jump to position');
  });

  it('omits the code chip when the driver gave no code', () => {
    const html = renderError({ code: null }, () => undefined);
    expect(html).not.toContain('db-err-code');
  });

  it('is focusable so Ctrl+C copies the whole error', () => {
    const html = renderError();
    expect(html).toMatch(/^<div[^>]*class="db-err"[^>]*tabindex="0"/);
  });
});

describe('ResultGridHeader markup', () => {
  const columns: DbColumnMeta[] = [
    { name: 'id', dataType: 'int8', kind: 'number' },
    { name: 'metadata', dataType: 'jsonb', kind: 'json' },
    { name: 'email', dataType: 'text' },
  ];

  it('renders one header cell per column with name and type', () => {
    const html = renderToStaticMarkup(<ResultGridHeader columns={columns} />);
    expect(html).toContain('db-grid-rownum');
    expect(html).toContain('db-grid-colname');
    expect(html).toContain('>id<');
    expect(html).toContain('>int8<');
    expect(html).toContain('>metadata<');
    expect(html).toContain('>jsonb<');
    expect(html).toContain('>email<');
    expect(html).toContain('>text<');
  });

  it('marks the json column type with the teal class', () => {
    const html = renderToStaticMarkup(<ResultGridHeader columns={columns} />);
    expect(html).toMatch(/db-grid-coltype-json[^>]*>jsonb</);
    expect(html).not.toMatch(/db-grid-coltype-json[^>]*>email</);
  });
});

describe('DbConfirmDialog markup', () => {
  it('keeps the red confirm button disabled until the exact name is typed', () => {
    const html = renderToStaticMarkup(
      <DbConfirmDialog
        title="Drop database"
        message={<span>This permanently deletes shop.</span>}
        confirmLabel="Drop database"
        danger
        requireText="shop"
        inputLabel="Type shop to confirm"
        onConfirm={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('Drop database');
    expect(html).toContain('This permanently deletes shop.');
    expect(html).toContain('Type shop to confirm');
    expect(html).toMatch(/db-confirm-accept[^>]*btn-danger|btn-danger[^>]*db-confirm-accept/);
    expect(html).toMatch(/data-testid="db-confirm-accept"[^>]*disabled/);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
  });

  it('keeps the create button disabled while the name input is empty', () => {
    const html = renderToStaticMarkup(
      <DbConfirmDialog
        title="Create database"
        message="New database on acme-web-dev."
        confirmLabel="Create database"
        inputLabel="Database name"
        onConfirm={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('Database name');
    expect(html).toMatch(/data-testid="db-confirm-accept"[^>]*disabled/);
    expect(html).not.toContain('btn-danger');
    expect(html).toMatch(/db-confirm-accept[^>]*btn-primary|btn-primary[^>]*db-confirm-accept/);
  });
});

describe('ResultGrid markup', () => {
  const result = {
    index: 0,
    sql: 'select 1',
    status: 'ok' as const,
    columns: [{ name: 'id', dataType: 'int8' }],
    rows: [[1], [2]],
    rowCount: 2,
    affectedRows: null,
    durationMs: 4,
    truncated: true,
    hasMore: false,
    cursorId: null,
    error: null,
  };

  it('shows the copy menu, the truncation note and the footer summary', () => {
    const html = renderToStaticMarkup(<ResultGrid result={result} onCopy={() => undefined} />);
    expect(html).toContain('Copy ▾');
    expect(html).toContain('first 2 rows · Copy');
    expect(html).toContain('2 rows · 4 ms');
  });

  it('shows only the footer for a command result', () => {
    const html = renderToStaticMarkup(
      <ResultGrid
        result={{ ...result, columns: null, rows: null, affectedRows: 5, truncated: false }}
        onCopy={() => undefined}
      />,
    );
    expect(html).toContain('5 affected · 4 ms');
    expect(html).not.toContain('Copy ▾');
  });

  it('shows the total row count in the truncation banner when more rows exist', () => {
    const more = renderToStaticMarkup(
      <ResultGrid result={{ ...result, rowCount: 50 }} onCopy={() => undefined} />,
    );
    expect(more).toContain('first 2 of 50 rows · Copy');
    const exact = renderToStaticMarkup(
      <ResultGrid result={{ ...result, rowCount: 2 }} onCopy={() => undefined} />,
    );
    expect(exact).toContain('first 2 rows · Copy');
    expect(exact).not.toContain('of 2');
  });

  it('shows the paging banner with the page-size Load buttons and Copy loaded', () => {
    const html = renderToStaticMarkup(
      <ResultGrid
        result={{ ...result, rowCount: null, hasMore: true, cursorId: 'c1' }}
        onCopy={() => undefined}
        onLoadMore={() => undefined}
      />,
    );
    expect(html).toContain('Loaded 2 rows (more available)');
    expect(html).toContain('Load +500');
    expect(html).toContain('Load +2000');
    expect(html).toContain('Copy loaded');
    expect(html).toContain('data-testid="db-load-more"');
    expect(html).toContain('data-testid="db-load-more-2000"');
    expect(html).toContain('data-testid="db-copy-loaded"');
    expect(html).toContain('2 rows loaded · 4 ms');
    expect(html).not.toContain('db-grid-trunc');
    expect(html).not.toContain('first 2 rows');
  });

  it('renders the 2000-page Load button once when the page size is already 2000', () => {
    const html = renderToStaticMarkup(
      <ResultGrid
        result={{ ...result, rowCount: null, hasMore: true, cursorId: 'c1' }}
        onCopy={() => undefined}
        onLoadMore={() => undefined}
        pageSize={2000}
      />,
    );
    expect(html.match(/Load \+2000/g) ?? []).toHaveLength(1);
    expect(html).not.toContain('data-testid="db-load-more-2000"');
    expect(html).toContain('data-testid="db-load-more"');
    expect(html).not.toContain('Load +500');
  });

  it('keeps Copy loaded but hides the Load buttons without a load handler', () => {
    const html = renderToStaticMarkup(
      <ResultGrid
        result={{ ...result, rowCount: null, hasMore: true, cursorId: 'c1' }}
        onCopy={() => undefined}
      />,
    );
    expect(html).toContain('Copy loaded');
    expect(html).not.toContain('Load +500');
    expect(html).not.toContain('Load +2000');
  });

  it('disables the Load buttons and shows the cap hint at 50 000 rows', () => {
    const rows = Array.from({ length: 50_000 }, (_value, index) => [index]);
    const html = renderToStaticMarkup(
      <ResultGrid
        result={{ ...result, rows, rowCount: null, hasMore: true, cursorId: 'c1' }}
        onCopy={() => undefined}
        onLoadMore={() => undefined}
      />,
    );
    const primary = html.match(/<button[^>]*data-testid="db-load-more"[^>]*>/)?.[0] ?? '';
    const large = html.match(/<button[^>]*data-testid="db-load-more-2000"[^>]*>/)?.[0] ?? '';
    expect(primary).toContain('disabled');
    expect(large).toContain('disabled');
    expect(html).toContain('data-testid="db-load-cap"');
    expect(html).toContain('Row cap reached (50000 rows). Add LIMIT or WHERE to narrow the query.');
  });

  it('shows the truncated first N banner without Load buttons when no cursor can page', () => {
    const html = renderToStaticMarkup(
      <ResultGrid
        result={{ ...result, rowCount: 50, hasMore: true, cursorId: null }}
        onCopy={() => undefined}
        onLoadMore={() => undefined}
      />,
    );
    expect(html).toContain('first 2 of 50 rows · Copy');
    expect(html).not.toContain('Loaded 2 rows (more available)');
    expect(html).not.toContain('db-load-more');
    expect(html).not.toContain('Copy loaded');
  });
});

describe('resultResetKey', () => {
  const solved: DbStatementResult = {
    index: 0,
    sql: 'select id from orders',
    status: 'ok',
    columns: [{ name: 'id', dataType: 'int8' }],
    rows: [[1], [2]],
    rowCount: 2,
    affectedRows: null,
    durationMs: 4,
    truncated: false,
    hasMore: false,
    cursorId: null,
    error: null,
  };

  it('gives a new run of the same SQL with another duration a different key', () => {
    const rerun: DbStatementResult = { ...solved, durationMs: 9 };
    expect(resultResetKey(rerun)).not.toBe(resultResetKey(solved));
  });

  it('keeps the key when a page appends more rows to the same statement', () => {
    const appended: DbStatementResult = { ...solved, rows: [[1], [2], [3]], rowCount: 3 };
    expect(resultResetKey(appended)).toBe(resultResetKey(solved));
  });

  it('prefers an explicit resultKey over the derived triple', () => {
    expect(resultResetKey(solved, 'q1:0')).toBe('q1:0');
    const rerun: DbStatementResult = { ...solved, durationMs: 9 };
    expect(resultResetKey(rerun, 'q2:0')).toBe('q2:0');
  });
});

describe('DescribePanel markup', () => {
  const description: DbTableDescription = {
    schema: 'public',
    name: 'orders',
    kind: 'table',
    comment: null,
    columns: [
      {
        name: 'id',
        dataType: 'bigint',
        nullable: false,
        defaultValue: null,
        primaryKey: true,
        unique: true,
        autoIncrement: true,
        comment: null,
      },
      {
        name: 'email',
        dataType: 'text',
        nullable: false,
        defaultValue: null,
        primaryKey: false,
        unique: true,
        autoIncrement: false,
        comment: null,
      },
      {
        name: 'customer_id',
        dataType: 'bigint',
        nullable: false,
        defaultValue: null,
        primaryKey: false,
        unique: false,
        autoIncrement: false,
        comment: null,
      },
    ],
    indexes: [],
    foreignKeys: [
      { columns: ['customer_id'], referencesTable: 'customers', referencesColumns: ['id'] },
    ],
  };

  const html = renderToStaticMarkup(
    <DescribePanel
      table={{ connectionId: 'c1', database: 'shop', schema: 'public', name: 'orders' }}
      description={description}
      loading={false}
      error={null}
      onClose={() => undefined}
      onInsert={() => undefined}
    />,
  );

  it('marks primary key, unique and auto-increment columns', () => {
    expect(html).toContain('>PK<');
    expect(html).toContain('>UQ<');
    expect(html).toContain('>FK<');
    expect(html).toContain('>AUTO<');
  });

  it('shows the column names with their key badges', () => {
    expect(html).toContain('title="id"');
    expect(html).toContain('>email<');
    expect(html).toContain('>customer_id<');
  });
});

const connection: DbConnection = {
  id: 'c1',
  name: 'acme-web-dev',
  kind: 'postgres',
  host: '10.0.0.5',
  port: 5432,
  username: 'nest_ro',
  defaultDatabase: 'shop',
  ssl: true,
  allowSelfSigned: false,
  readOnly: true,
  hasSecret: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('DbConnectionDialog markup', () => {
  it('edits a saved connection with the unchanged password hint', () => {
    const html = renderToStaticMarkup(
      <DbConnectionDialog
        client={noopClient}
        connection={connection}
        onSaved={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('Edit connection');
    expect(html).toContain('acme-web-dev');
    expect(html).toContain('unchanged');
    expect(html).toContain('Require SSL');
    expect(html).toContain('Allow self-signed certificate');
    expect(html).toContain('Read-only session');
    expect(html).toContain('Test connection');
  });

  it('starts a new connection with the PostgreSQL dialect and default port', () => {
    const html = renderToStaticMarkup(
      <DbConnectionDialog
        client={noopClient}
        connection={null}
        onSaved={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('New connection');
    expect(html).toContain('Save connection');
    expect(html).toMatch(/aria-label="Port"[^>]*value="5432"/);
  });

  it('hides the SQL Server TLS hint for PostgreSQL and shows it for MSSQL', () => {
    const postgres = renderToStaticMarkup(
      <DbConnectionDialog
        client={noopClient}
        connection={{ ...connection, kind: 'postgres' }}
        onSaved={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(postgres).not.toContain('db-checks-hint');
    expect(postgres).not.toContain('SQL Server always encrypts');
    const mssql = renderToStaticMarkup(
      <DbConnectionDialog
        client={noopClient}
        connection={{ ...connection, kind: 'mssql' }}
        onSaved={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(mssql).toContain('db-checks-hint');
    expect(mssql).toContain('SQL Server always encrypts');
  });

  it('disables Allow self-signed certificate until Require SSL is on', () => {
    const html = renderToStaticMarkup(
      <DbConnectionDialog
        client={noopClient}
        connection={{ ...connection, ssl: false }}
        onSaved={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(html).toMatch(/<input[^>]*disabled[^>]*>\s*Allow self-signed certificate/);
    const enabled = renderToStaticMarkup(
      <DbConnectionDialog
        client={noopClient}
        connection={{ ...connection, ssl: true }}
        onSaved={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(enabled).not.toMatch(/<input[^>]*disabled[^>]*>\s*Allow self-signed certificate/);
  });
});

describe('SchemaSidebar markup', () => {
  const connectionRow: DbConnection = { ...connection, id: 'c1', name: 'acme-web-dev' };
  const shopDatabasesResult: DbDatabasesResult = {
    databases: [
      { name: 'shop', isDefault: true },
      { name: 'analytics', isDefault: false },
    ],
    serverVersion: '16.2',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    fromCache: false,
    refreshing: false,
    error: null,
  };
  const ordersTables = {
    tables: [
      { schema: 'public', name: 'orders', kind: 'table' as const },
      { schema: 'public', name: 'revenue', kind: 'view' as const },
    ],
    fetchedAt: '2026-01-01T00:00:00.000Z',
    fromCache: false,
    refreshing: false,
    error: null,
  };

  interface RenderSidebarOptions {
    connection?: DbConnection | null;
    databasesResult?: DbDatabasesResult | undefined;
    expandedDatabases?: Record<string, boolean>;
    tablesByKey?: Record<string, typeof ordersTables | undefined>;
    selectedTable?: {
      connectionId: string;
      database: string;
      schema: string | null;
      name: string;
    } | null;
    filter?: string;
  }

  function renderSidebar(options: RenderSidebarOptions = {}): string {
    const connectionValue = options.connection === undefined ? connectionRow : options.connection;
    const databasesResult =
      'databasesResult' in options ? options.databasesResult : shopDatabasesResult;
    return renderToStaticMarkup(
      <SchemaSidebar
        connection={connectionValue}
        databases={databasesResult?.databases ?? []}
        databasesResult={databasesResult}
        activeDatabase="shop"
        tablesByKey={options.tablesByKey ?? {}}
        expandedDatabases={options.expandedDatabases ?? {}}
        selectedTable={options.selectedTable ?? null}
        filter={options.filter ?? ''}
        onFilterChange={() => undefined}
        onToggleDatabase={() => undefined}
        onSelectDatabase={() => undefined}
        onSelectTable={() => undefined}
        onRefreshDatabases={() => undefined}
        onRefreshTables={() => undefined}
        onCreateDatabase={() => undefined}
        onDropDatabase={() => undefined}
        onCopyName={() => undefined}
        onOpenInQuery={() => undefined}
      />,
    );
  }

  it('shows the filter input, the database rows and the default badge', () => {
    const html = renderSidebar();
    expect(html).toContain('placeholder="Filter databases"');
    expect(html).toContain('aria-label="Filter databases"');
    expect(html).toContain('shop');
    expect(html).toContain('analytics');
    expect(html).toContain('db-tree-default');
    expect(html).not.toContain('Add connection');
    expect(html).not.toContain('db-tree-conn');
    expect(html).not.toContain('acme-web-dev');
    expect(html).not.toContain('db-tree-skel');
  });

  it('shows only the databases matching the filter', () => {
    const html = renderSidebar({
      databasesResult: {
        ...shopDatabasesResult,
        databases: [
          { name: 'shop', isDefault: true },
          { name: 'warehouse', isDefault: false },
        ],
      },
      filter: 'shop',
    });
    expect(html).toContain('shop');
    expect(html).not.toContain('warehouse');
  });

  it('says No connection when the query tab has no connection yet', () => {
    const html = renderSidebar({ connection: null, databasesResult: undefined });
    expect(html).toContain('No connection');
    expect(html).not.toContain('db-tree-skel');
  });

  it('shows skeleton lines while the connection has no cached databases yet', () => {
    const html = renderSidebar({ databasesResult: undefined });
    expect(html).toContain('db-tree-skel');
    expect(html).not.toContain('db-tree-dbgroup');
  });

  it('shows the refreshing indicator in the head when the connection is reloading', () => {
    const html = renderSidebar({
      databasesResult: { ...shopDatabasesResult, fromCache: true, refreshing: true },
    });
    expect(html).toContain('db-tree-refreshing');
    expect(html).toContain('title="Refreshing in the background"');
    expect(html).toMatch(/db-side-head[^]*db-tree-refreshing[^]*db-tree-dbgroup/);
    expect(html).toContain('shop');
  });

  it('shows the error line above the cached database rows', () => {
    const html = renderSidebar({
      databasesResult: { ...shopDatabasesResult, error: 'connection refused' },
    });
    expect(html).toContain('connection refused');
    expect(html).toContain('db-tree-dbgroup');
    expect(html.indexOf('connection refused')).toBeLessThan(html.indexOf('db-tree-dbgroup'));
  });

  it('highlights selectedTable only when connectionId, database, name and schema all match', () => {
    const expandedDatabases = { 'c1:shop': true };
    const tablesByKey = { 'c1:shop': ordersTables };
    const matching = renderSidebar({
      expandedDatabases,
      tablesByKey,
      selectedTable: { connectionId: 'c1', database: 'shop', schema: 'public', name: 'orders' },
    });
    expect(matching).toContain('orders');
    expect(matching).toContain('revenue');
    expect(matching).toMatch(/db-tree-tbl[^"]*db-tree-row-active[^"]*"[^]*orders/);
    expect(matching).toMatch(/db-tree-sec-name">Tables<[^]*db-tree-sec-name">Views</);

    const cases = [
      { connectionId: 'c2', database: 'shop', schema: 'public', name: 'orders' },
      { connectionId: 'c1', database: 'analytics', schema: 'public', name: 'orders' },
      { connectionId: 'c1', database: 'shop', schema: 'public', name: 'customers' },
      { connectionId: 'c1', database: 'shop', schema: 'sales', name: 'orders' },
    ];
    for (const selectedTable of cases) {
      const html = renderSidebar({ expandedDatabases, tablesByKey, selectedTable });
      expect(html).not.toMatch(/db-tree-tbl[^"]*db-tree-row-active/);
    }
    const exact = renderSidebar({
      expandedDatabases,
      tablesByKey,
      selectedTable: { connectionId: 'c1', database: 'shop', schema: 'public', name: 'orders' },
    });
    expect(exact).toMatch(/db-tree-tbl[^"]*db-tree-row-active/);
  });
});
