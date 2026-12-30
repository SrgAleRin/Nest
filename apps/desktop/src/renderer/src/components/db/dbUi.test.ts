import { describe, expect, it } from 'vitest';
import type { DbConnection, DbStatementResult } from '@nest/shared';
import { confirmDialogReady } from './DbConfirmDialog';
import {
  connectionTestLabel,
  parseConnectionUrl,
  passwordPayload,
  savedEndpointMatches,
} from './DbConnectionDialog';
import { pushRecentDatabase } from './connectionStorage';
import { cellText, resultSummary, statementLabel } from './ResultGrid';
import { databaseKey, parseDatabaseKey } from './SchemaSidebar';
import { errorPosition, isCopyShortcut } from './ErrorBlock';

function statement(overrides: Partial<DbStatementResult> = {}): DbStatementResult {
  return {
    index: 0,
    sql: 'select 1',
    status: 'ok',
    columns: null,
    rows: null,
    rowCount: null,
    affectedRows: null,
    durationMs: 1,
    truncated: false,
    hasMore: false,
    cursorId: null,
    error: null,
    ...overrides,
  };
}

function connection(overrides: Partial<DbConnection> = {}): DbConnection {
  return {
    id: 'c1',
    name: 'acme-web-dev',
    kind: 'postgres',
    host: '10.0.0.5',
    port: 5432,
    username: 'nest_ro',
    defaultDatabase: 'shop',
    ssl: true,
    allowSelfSigned: false,
    readOnly: false,
    hasSecret: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('resultSummary', () => {
  it('counts rows for a selection result', () => {
    const value = statement({
      columns: [{ name: 'id', dataType: 'int8' }],
      rows: [[1], [2], [3]],
      rowCount: 3,
      durationMs: 12.4,
    });
    expect(resultSummary(value)).toBe('3 rows · 12 ms');
  });

  it('says rows loaded when more rows are available on the server', () => {
    const value = statement({
      columns: [{ name: 'id', dataType: 'int8' }],
      rows: [[1], [2]],
      rowCount: null,
      hasMore: true,
      cursorId: 'c1',
      durationMs: 12.4,
    });
    expect(resultSummary(value)).toBe('2 rows loaded · 12 ms');
  });

  it('counts affected rows for a command result', () => {
    const value = statement({ columns: null, rows: null, affectedRows: 5, durationMs: 8 });
    expect(resultSummary(value)).toBe('5 affected · 8 ms');
  });

  it('has no footer for a failed statement', () => {
    expect(resultSummary(statement({ status: 'error', durationMs: 3 }))).toBe('');
  });
});

describe('statementLabel', () => {
  it('numbers statements from one', () => {
    expect(statementLabel(0)).toBe('Result 1');
    expect(statementLabel(2)).toBe('Result 3');
  });
});

describe('cellText', () => {
  it('keeps NULL visible and collapses tabs and line breaks', () => {
    expect(cellText(null)).toBe('NULL');
    expect(cellText(42)).toBe('42');
    expect(cellText('a\tb\nc')).toBe('a b c');
  });
});

describe('errorPosition', () => {
  it('prefers line:column, then the offset, then nothing', () => {
    const base = {
      message: 'boom',
      code: null,
      position: null,
      line: null,
      column: null,
      detail: null,
      hint: null,
    };
    expect(errorPosition({ ...base, line: 3, column: 27, position: 90 })).toBe('3:27');
    expect(errorPosition({ ...base, line: 3, column: null, position: 90 })).toBe('3');
    expect(errorPosition({ ...base, position: 90 })).toBe('90');
    expect(errorPosition(base)).toBe('');
  });
});

describe('isCopyShortcut', () => {
  it('accepts c or C with Ctrl or Cmd only', () => {
    expect(isCopyShortcut({ key: 'c', ctrlKey: true, metaKey: false })).toBe(true);
    expect(isCopyShortcut({ key: 'C', ctrlKey: true, metaKey: false })).toBe(true);
    expect(isCopyShortcut({ key: 'c', ctrlKey: false, metaKey: true })).toBe(true);
    expect(isCopyShortcut({ key: 'C', ctrlKey: false, metaKey: true })).toBe(true);
    expect(isCopyShortcut({ key: 'c', ctrlKey: false, metaKey: false })).toBe(false);
    expect(isCopyShortcut({ key: 'v', ctrlKey: true, metaKey: false })).toBe(false);
    expect(isCopyShortcut({ key: 'Insert', ctrlKey: true, metaKey: false })).toBe(false);
  });
});

describe('pushRecentDatabase', () => {
  it('puts the newest first, drops duplicates and keeps at most five', () => {
    expect(pushRecentDatabase([], 'shop')).toEqual(['shop']);
    expect(pushRecentDatabase(['shop', 'reporting'], 'shop')).toEqual(['shop', 'reporting']);
    expect(pushRecentDatabase(['a', 'b', 'c', 'd', 'e'], 'f')).toEqual(['f', 'a', 'b', 'c', 'd']);
    expect(pushRecentDatabase(['a', 'b'], 'c', 3)).toEqual(['c', 'a', 'b']);
  });
});

describe('database keys', () => {
  it('round-trips connection and database', () => {
    const key = databaseKey('c1', 'shop');
    expect(parseDatabaseKey(key)).toEqual({ connectionId: 'c1', database: 'shop' });
    expect(parseDatabaseKey('broken')).toBeNull();
  });
});

describe('parseConnectionUrl', () => {
  it('parses a postgres URL into every field', () => {
    expect(parseConnectionUrl('postgres://nest_ro:s3cret@10.0.0.5:5432/shop')).toEqual({
      kind: 'postgres',
      host: '10.0.0.5',
      port: 5432,
      username: 'nest_ro',
      password: 's3cret',
      database: 'shop',
    });
  });

  it('parses mysql and mssql URLs and percent-decoded credentials', () => {
    expect(parseConnectionUrl('mysql://root@localhost/appdb')).toEqual({
      kind: 'mysql',
      host: 'localhost',
      port: null,
      username: 'root',
      password: null,
      database: 'appdb',
    });
    expect(parseConnectionUrl('mssql://sa:p%40ss@sql.local:1433/master')).toEqual({
      kind: 'mssql',
      host: 'sql.local',
      port: 1433,
      username: 'sa',
      password: 'p@ss',
      database: 'master',
    });
  });

  it('accepts a URL without a database or credentials', () => {
    expect(parseConnectionUrl('postgresql://db.internal')).toEqual({
      kind: 'postgres',
      host: 'db.internal',
      port: null,
      username: '',
      password: null,
      database: null,
    });
  });

  it('rejects text that is not a supported connection URL', () => {
    expect(parseConnectionUrl('')).toBeNull();
    expect(parseConnectionUrl('not a url')).toBeNull();
    expect(parseConnectionUrl('https://example.com')).toBeNull();
    expect(parseConnectionUrl('postgres://')).toBeNull();
  });
});

describe('connection dialog helpers', () => {
  it('keeps, clears or replaces the password', () => {
    expect(passwordPayload('', false)).toBeUndefined();
    expect(passwordPayload('typed', false)).toBe('typed');
    expect(passwordPayload('', true)).toBeNull();
  });

  it('labels a server version with its product when the driver returns a bare version', () => {
    expect(connectionTestLabel('postgres', '16.2')).toBe('PostgreSQL 16.2');
    expect(connectionTestLabel('postgres', 'PostgreSQL 16.2')).toBe('PostgreSQL 16.2');
    expect(connectionTestLabel('mysql', null)).toBe('MySQL connection OK');
  });

  it('reuses the saved secret only for the saved endpoint', () => {
    const saved = connection();
    const form = {
      kind: saved.kind,
      host: saved.host,
      port: saved.port,
      username: saved.username,
      ssl: saved.ssl,
      allowSelfSigned: saved.allowSelfSigned,
    };
    expect(savedEndpointMatches(saved, form)).toBe(true);
    expect(
      savedEndpointMatches(saved, {
        ...form,
        host: `  ${saved.host}  `,
        username: ` ${saved.username} `,
      }),
    ).toBe(true);
    expect(savedEndpointMatches(saved, { ...form, kind: 'mysql' })).toBe(false);
    expect(savedEndpointMatches(saved, { ...form, host: 'other-host' })).toBe(false);
    expect(savedEndpointMatches(saved, { ...form, port: 6543 })).toBe(false);
    expect(savedEndpointMatches(saved, { ...form, username: 'other' })).toBe(false);
    expect(savedEndpointMatches(saved, { ...form, ssl: !saved.ssl })).toBe(false);
    expect(savedEndpointMatches(saved, { ...form, allowSelfSigned: !saved.allowSelfSigned })).toBe(
      false,
    );
  });
});

describe('confirmDialogReady', () => {
  it('needs the exact text for a destructive drop and any name for a create', () => {
    expect(confirmDialogReady('sho', 'shop', true)).toBe(false);
    expect(confirmDialogReady('shop', 'shop', true)).toBe(true);
    expect(confirmDialogReady('   ', undefined, true)).toBe(false);
    expect(confirmDialogReady('newdb', undefined, true)).toBe(true);
    expect(confirmDialogReady('', undefined, false)).toBe(true);
  });
});
