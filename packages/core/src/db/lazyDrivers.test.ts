import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createDriver } from './drivers.js';
import { mapMssqlError } from './mssql.js';
import { mapMysqlError, mysqlTypeName } from './mysql.js';
import type { SqlConnectionConfig } from './types.js';

const DRIVER_MODULE_PATTERN = /node_modules[\\/](pg|mysql2|mssql|tedious)[\\/]/;

/** The driver packages that are already in the require cache, so a failure names them. */
function loadedDriverModules(): string[] {
  return Object.keys(createRequire(import.meta.url).cache).filter((path) =>
    DRIVER_MODULE_PATTERN.test(path),
  );
}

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

describe('lazy driver loading', () => {
  it.each(['postgres', 'mysql', 'mssql'] as const)(
    'does not load the %s package while building and closing a driver',
    async (kind) => {
      const driver = createDriver(config(kind));
      await driver.close();
      expect(loadedDriverModules()).toEqual([]);
    },
  );

  it('does not load a package from the synchronous error and type helpers', () => {
    expect(mysqlTypeName(3)).toBe('LONG');
    expect(mysqlTypeName(242)).toBe('VECTOR');
    expect(mysqlTypeName(9999)).toBe('type:9999');
    expect(mapMysqlError(new Error('boom')).message).toBe('boom');
    expect(mapMssqlError(new Error('boom')).message).toBe('boom');
    expect(loadedDriverModules()).toEqual([]);
  });
});
