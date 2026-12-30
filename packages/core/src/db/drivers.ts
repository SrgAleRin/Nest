import { NestError } from '../errors.js';
import { MssqlDriver } from './mssql.js';
import { MysqlDriver } from './mysql.js';
import { PostgresDriver } from './postgres.js';
import type { SqlConnectionConfig, SqlDriver } from './types.js';

/** Builds the driver for a connection config. Nothing is connected until a method runs. */
export function createDriver(config: SqlConnectionConfig): SqlDriver {
  switch (config.kind) {
    case 'postgres':
      return new PostgresDriver(config);
    case 'mysql':
      return new MysqlDriver(config);
    case 'mssql':
      return new MssqlDriver(config);
    default: {
      const kind: never = config.kind;
      throw new NestError('db_driver_unavailable', `Unsupported database kind: ${String(kind)}`);
    }
  }
}

/** The first `maxRows` rows, and whether the input had more. A negative or fractional limit is 0. */
export { sliceRows } from './rows.js';
