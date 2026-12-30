import { Types } from 'mysql2';
import { describe, expect, it } from 'vitest';
import { NestError } from '../errors.js';
import { createDriver, sliceRows } from './drivers.js';
import { mapMssqlError, poolConfig, requestOverrides, testDatabase } from './mssql.js';
import {
  connectionOptions,
  mapMysqlError,
  mysqlDisplayTypeName,
  mysqlTypeName,
  testConnectionOptions,
} from './mysql.js';
import {
  adminDatabases,
  applyPgTypeParsers,
  mapPgError,
  pgTypeName,
  testDatabases,
} from './postgres.js';
import type { SqlConnectionConfig } from './types.js';

function config(kind: SqlConnectionConfig['kind']): SqlConnectionConfig {
  return {
    kind,
    host: '127.0.0.1',
    port: 1,
    username: 'user',
    password: 'secret',
    database: null,
    ssl: false,
    allowSelfSigned: false,
  };
}

describe('mapPgError', () => {
  it('keeps the fields the UI shows', () => {
    const error = mapPgError({
      code: '42703',
      message: 'column x does not exist',
      position: '42',
      detail: 'd',
      hint: 'h',
    });
    expect(error.code).toBe('42703');
    expect(error.message).toBe('column x does not exist');
    expect(error.position).toBe(42);
    expect(error.detail).toBe('d');
    expect(error.hint).toBe('h');
    expect(error.line).toBeNull();
    expect(error.column).toBeNull();
  });

  it('reduces a plain error to its message', () => {
    const error = mapPgError(new Error('boom'));
    expect(error.message).toBe('boom');
    expect(error.code).toBeNull();
    expect(error.position).toBeNull();
    expect(error.line).toBeNull();
    expect(error.column).toBeNull();
    expect(error.detail).toBeNull();
    expect(error.hint).toBeNull();
  });
});

describe('mapMysqlError', () => {
  it('keeps the code and the server message', () => {
    const error = mapMysqlError({
      code: 'ER_BAD_FIELD_ERROR',
      sqlMessage: 'Unknown column',
      sqlState: '42S22',
    });
    expect(error.code).toBe('ER_BAD_FIELD_ERROR');
    expect(error.message).toBe('Unknown column');
    expect(error.line).toBeNull();
  });

  it('names the dialog switches when MySQL refuses the caching_sha2 key over plaintext', () => {
    const error = mapMysqlError({
      code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED',
      message:
        "Server requested authentication using caching_sha2_password, which needs the server's " +
        'RSA public key. Retrieving that key over a connection without TLS lets anyone on the ' +
        'network path substitute their own key and recover the password, so it is disabled by ' +
        'default. Connect over TLS (`ssl` option), provide the trusted key with the ' +
        '`serverPublicKey` option, or set `allowPublicKeyRetrieval` to `true` to accept this risk.',
    });
    expect(error.code).toBe('PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED');
    expect(error.message).toContain('Require SSL');
    expect(error.message).toContain('Allow self-signed certificate');
    expect(error.message).not.toContain('allowPublicKeyRetrieval');
  });

  it('points at the self-signed switch when the server certificate is not trusted', () => {
    const error = mapMysqlError({
      code: 'HANDSHAKE_SSL_ERROR',
      message: 'self-signed certificate in certificate chain',
    });
    expect(error.code).toBe('HANDSHAKE_SSL_ERROR');
    expect(error.message).toBe(
      'self-signed certificate in certificate chain. Turn on Allow self-signed certificate in ' +
        'the connection dialog for this server.',
    );
    // Node's own TLS layer spells it without the hyphen.
    expect(
      mapMysqlError({ message: 'self signed certificate in certificate chain' }).message,
    ).toContain('Turn on Allow self-signed certificate');
  });
});

describe('mapMssqlError', () => {
  it('keeps the numeric code and the line', () => {
    const error = mapMssqlError({ number: 207, message: 'Invalid column name', lineNumber: 3 });
    expect(error.code).toBe('207');
    expect(error.line).toBe(3);
    expect(error.message).toBe('Invalid column name');
  });
});

describe('mysqlTypeName', () => {
  it('names a known type code', () => {
    expect(mysqlTypeName(Types.LONG)).toBe('LONG');
  });

  it('falls back to the raw code', () => {
    expect(mysqlTypeName(9999)).toBe('type:9999');
  });
});

describe('mysqlDisplayTypeName', () => {
  it('maps wire codes to readable SQL type names', () => {
    expect(mysqlDisplayTypeName(3)).toBe('int');
    expect(mysqlDisplayTypeName(8)).toBe('bigint');
    expect(mysqlDisplayTypeName(9)).toBe('mediumint');
    expect(mysqlDisplayTypeName(246)).toBe('decimal');
    expect(mysqlDisplayTypeName(253)).toBe('varchar');
    expect(mysqlDisplayTypeName(254)).toBe('char');
    expect(mysqlDisplayTypeName(245)).toBe('json');
  });

  it('falls back to the wire name for unknown codes', () => {
    expect(mysqlDisplayTypeName(9999)).toBe('type:9999');
  });
});

describe('connectionOptions', () => {
  it('keeps dates and big numbers as strings', () => {
    const options = connectionOptions(config('mysql'));
    expect(options.dateStrings).toBe(true);
    expect(options.supportBigNumbers).toBe(true);
    expect(options.bigNumberStrings).toBe(true);
    expect(options.jsonStrings).toBe(true);
  });
});

describe('testConnectionOptions', () => {
  it('carries the configured database', () => {
    const options = testConnectionOptions({ ...config('mysql'), database: 'app' });
    expect(options.database).toBe('app');
  });

  it('omits the database when none is configured', () => {
    const options = testConnectionOptions({ ...config('mysql'), database: null });
    expect('database' in options).toBe(false);
  });
});

describe('testDatabases', () => {
  it('tries only the configured database when there is one', () => {
    expect(testDatabases('app')).toEqual(['app']);
  });

  it('falls back to the maintenance databases when none is configured', () => {
    expect(testDatabases(null)).toEqual(['postgres', 'template1']);
    expect(testDatabases('')).toEqual(['postgres', 'template1']);
  });
});

describe('adminDatabases', () => {
  it('tries the maintenance databases when none is configured', () => {
    expect(adminDatabases(null)).toEqual(['postgres', 'template1']);
    expect(adminDatabases('')).toEqual(['postgres', 'template1']);
  });

  it('keeps the maintenance databases first and appends the configured one', () => {
    expect(adminDatabases('app')).toEqual(['postgres', 'template1', 'app']);
  });

  it('does not repeat a configured maintenance database', () => {
    expect(adminDatabases('postgres')).toEqual(['postgres', 'template1']);
  });
});

describe('testDatabase', () => {
  it('uses the configured database when there is one', () => {
    expect(testDatabase('app')).toBe('app');
  });

  it('falls back to master when none is configured', () => {
    expect(testDatabase(null)).toBe('master');
  });
});

describe('applyPgTypeParsers', () => {
  it('registers identity parsers for the date and time OIDs', () => {
    const parsers = new Map<number, (value: string) => unknown>();
    applyPgTypeParsers({
      setTypeParser: (oid, parser) => {
        parsers.set(oid, parser);
        return undefined;
      },
    });
    expect([...parsers.keys()].sort((a, b) => a - b)).toEqual([
      114, 1082, 1083, 1114, 1184, 1266, 3802,
    ]);
    for (const oid of [1082, 1114, 1083, 1266, 1184]) {
      const parser = parsers.get(oid);
      expect(parser?.('2024-01-02 03:04:05')).toBe('2024-01-02 03:04:05');
    }
    for (const oid of [114, 3802]) {
      const parser = parsers.get(oid);
      expect(parser?.('{"a": 1}')).toBe('{"a": 1}');
    }
  });
});

describe('poolConfig', () => {
  it('pins a session to one connection when asked', () => {
    expect(poolConfig(config('mssql'), 'db', true).pool?.max).toBe(1);
  });

  it('leaves the pool size alone by default', () => {
    expect(poolConfig(config('mssql'), 'db').pool?.max).not.toBe(1);
  });

  it('bounds the connect timeout', () => {
    expect(poolConfig(config('mssql'), 'db').options?.connectTimeout).toBe(5000);
  });

  it('always encrypts the connection', () => {
    expect(poolConfig(config('mssql'), 'db').options?.encrypt).toBe(true);
    expect(poolConfig({ ...config('mssql'), ssl: true }, 'db').options?.encrypt).toBe(true);
  });

  it('validates the certificate only for a trusted ssl connection', () => {
    expect(poolConfig(config('mssql'), 'db').options?.trustServerCertificate).toBe(true);
    expect(
      poolConfig({ ...config('mssql'), ssl: true, allowSelfSigned: false }, 'db').options
        ?.trustServerCertificate,
    ).toBe(false);
    expect(
      poolConfig({ ...config('mssql'), ssl: true, allowSelfSigned: true }, 'db').options
        ?.trustServerCertificate,
    ).toBe(true);
  });
});

describe('requestOverrides', () => {
  it('passes the statement timeout as the per-request override', () => {
    expect(requestOverrides(3200)).toEqual({ requestTimeout: 3200 });
  });

  it('rounds a fractional value and never goes below one millisecond', () => {
    expect(requestOverrides(0.2)).toEqual({ requestTimeout: 1 });
    expect(requestOverrides(0)).toEqual({ requestTimeout: 1 });
    expect(requestOverrides(-50)).toEqual({ requestTimeout: 1 });
  });
});

describe('pgTypeName', () => {
  it('names the common OIDs', () => {
    expect(pgTypeName(23)).toBe('int4');
    expect(pgTypeName(3802)).toBe('jsonb');
  });

  it('falls back to the raw OID', () => {
    expect(pgTypeName(999999)).toBe('oid:999999');
  });
});

describe('sliceRows', () => {
  it('cuts the rows and reports the truncation', () => {
    expect(sliceRows([1, 2, 3], 2)).toEqual({ rows: [1, 2], truncated: true });
  });

  it('keeps every row when the limit is higher', () => {
    expect(sliceRows([1], 5)).toEqual({ rows: [1], truncated: false });
  });

  it('treats a zero limit as an empty page', () => {
    expect(sliceRows([1], 0)).toEqual({ rows: [], truncated: true });
  });
});

describe('createDriver', () => {
  it('builds every supported driver without connecting', async () => {
    for (const kind of ['postgres', 'mysql', 'mssql'] as const) {
      const driver = createDriver(config(kind));
      expect(typeof driver.test).toBe('function');
      expect(typeof driver.openAdmin).toBe('function');
      expect(typeof driver.listTables).toBe('function');
      expect(typeof driver.describeTable).toBe('function');
      expect(typeof driver.openSession).toBe('function');
      expect(typeof driver.close).toBe('function');
      await expect(driver.close()).resolves.toBeUndefined();
    }
  });

  it('rejects an unknown kind', () => {
    const bad = { ...config('postgres'), kind: 'oracle' } as unknown as SqlConnectionConfig;
    let thrown: unknown;
    try {
      createDriver(bad);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(NestError);
    expect((thrown as NestError).code).toBe('db_driver_unavailable');
  });
});
