import type { RowDataPacket } from 'mysql2/promise';
import type { ConnectionPool, IResult } from 'mssql';
import { describe, expect, it } from 'vitest';
import {
  dropMssqlDatabase,
  groupForeignKeys as groupMssqlForeignKeys,
  groupIndexes as groupMssqlIndexes,
  MSSQL_INDEXES_SQL,
  readColumn as readMssqlColumn,
  readResult as readMssqlResult,
} from './mssql.js';
import type { Row as MssqlRow } from './mssql.js';
import {
  affectedRowsOf,
  groupForeignKeys as groupMysqlForeignKeys,
  groupIndexes as groupMysqlIndexes,
  lowerCaseRowKeys,
  readColumn as readMysqlColumn,
} from './mysql.js';
import {
  FOREIGN_KEYS_SQL,
  groupForeignKeys as groupPgForeignKeys,
  parseIndexColumns,
  readColumn as readPgColumn,
  readIndex,
  statementQueryConfig,
} from './postgres.js';
import type { PgColumnRow, PgForeignKeyRow } from './postgres.js';

/** A plain object shaped like a mysql2 row, cast through the helper's parameter type. */
function mysqlRow(row: Record<string, unknown>): RowDataPacket {
  return row as RowDataPacket;
}

describe('postgres mapping', () => {
  it('parses index columns from CREATE INDEX, dropping DESC and quotes', () => {
    expect(
      parseIndexColumns('CREATE UNIQUE INDEX x ON public.t USING btree (id, email DESC)'),
    ).toEqual(['id', 'email']);
    expect(
      parseIndexColumns('CREATE INDEX x ON public.t USING btree ("id", "email" DESC)'),
    ).toEqual(['id', 'email']);
  });

  it('passes the driver safety timeout as query_timeout', () => {
    expect(statementQueryConfig('select 1', 3200)).toEqual({
      text: 'select 1',
      rowMode: 'array',
      query_timeout: 3200,
    });
    expect(statementQueryConfig('select 1', 0.2).query_timeout).toBe(1);
  });

  it('keeps expression indexes, INCLUDE and WHERE out of the column list', () => {
    expect(
      parseIndexColumns(
        'CREATE INDEX x ON public.t USING btree (lower(email)) WHERE (active = true)',
      ),
    ).toEqual(['lower(email)']);
    expect(
      parseIndexColumns('CREATE UNIQUE INDEX x ON public.t USING btree (a, b DESC) INCLUDE (c)'),
    ).toEqual(['a', 'b']);
  });

  it('reads an index name, unique flag and columns', () => {
    expect(
      readIndex({
        indexname: 't_email_key',
        indexdef: 'CREATE UNIQUE INDEX t_email_key ON public.t USING btree (email)',
      }),
    ).toEqual({ name: 't_email_key', columns: ['email'], unique: true });
    expect(
      readIndex({
        indexname: 't_name_idx',
        indexdef: 'CREATE INDEX t_name_idx ON public.t USING btree (name)',
      }),
    ).toEqual({ name: 't_name_idx', columns: ['name'], unique: false });
  });

  it('reads a column with its identity, key flags and comment', () => {
    const row: PgColumnRow = {
      column_name: 'id',
      data_type: 'integer',
      is_nullable: 'NO',
      column_default: "nextval('public.t_id_seq'::regclass)",
      comment: 'primary key',
    };
    expect(readPgColumn(row, new Set(['id']), new Set(['id', 'email']))).toEqual({
      name: 'id',
      dataType: 'integer',
      nullable: false,
      defaultValue: "nextval('public.t_id_seq'::regclass)",
      primaryKey: true,
      unique: true,
      autoIncrement: true,
      comment: 'primary key',
    });

    const plain: PgColumnRow = {
      column_name: 'email',
      data_type: 'text',
      is_nullable: 'YES',
      column_default: null,
      comment: null,
    };
    expect(readPgColumn(plain, new Set(['id']), new Set(['email']))).toEqual({
      name: 'email',
      dataType: 'text',
      nullable: true,
      defaultValue: null,
      primaryKey: false,
      unique: true,
      autoIncrement: false,
      comment: null,
    });
  });

  it('treats a GENERATED AS IDENTITY column as auto increment without a default', () => {
    const identity: PgColumnRow = {
      column_name: 'id',
      data_type: 'integer',
      is_nullable: 'NO',
      column_default: null,
      is_identity: 'YES',
      comment: null,
    };
    const column = readPgColumn(identity, new Set(['id']), new Set<string>());
    expect(column.autoIncrement).toBe(true);
    expect(column.defaultValue).toBeNull();
  });

  it('pairs referenced columns by ordinal position for composite foreign keys', () => {
    expect(FOREIGN_KEYS_SQL).toContain('information_schema.key_column_usage rkcu');
    expect(FOREIGN_KEYS_SQL).toContain('rkcu.ordinal_position = kcu.position_in_unique_constraint');
    expect(FOREIGN_KEYS_SQL).toContain('rkcu.table_schema');
    expect(FOREIGN_KEYS_SQL).not.toContain('constraint_column_usage');
  });

  it('groups foreign keys by constraint name, keeping column order', () => {
    const rows: PgForeignKeyRow[] = [
      {
        constraint_name: 'fk_orders_user',
        column_name: 'user_id',
        references_table: 'users',
        references_column: 'id',
      },
      {
        constraint_name: 'fk_orders_user',
        column_name: 'tenant_id',
        references_table: 'users',
        references_column: 'tenant_id',
      },
      {
        constraint_name: 'fk_orders_team',
        column_name: 'team_id',
        references_table: 'teams',
        references_column: 'id',
      },
    ];
    expect(groupPgForeignKeys(rows)).toEqual([
      {
        columns: ['user_id', 'tenant_id'],
        referencesTable: 'users',
        referencesColumns: ['id', 'tenant_id'],
      },
      {
        columns: ['team_id'],
        referencesTable: 'teams',
        referencesColumns: ['id'],
      },
    ]);
  });
});

describe('mysql mapping', () => {
  it('normalises the upper-case information_schema keys MySQL 8 returns', () => {
    const row = lowerCaseRowKeys(
      mysqlRow({
        COLUMN_NAME: 'id',
        COLUMN_TYPE: 'int',
        IS_NULLABLE: 'NO',
        COLUMN_DEFAULT: null,
        COLUMN_KEY: 'PRI',
        EXTRA: 'auto_increment',
        COLUMN_COMMENT: 'display name',
      }),
    );
    expect(Object.keys(row).sort()).toEqual([
      'column_comment',
      'column_default',
      'column_key',
      'column_name',
      'column_type',
      'extra',
      'is_nullable',
    ]);
    expect(readMysqlColumn(row, new Set<string>()).name).toBe('id');
    expect(readMysqlColumn(row, new Set<string>()).comment).toBe('display name');
  });

  it('reads a column with its key flags, auto increment and comment', () => {
    expect(
      readMysqlColumn(
        mysqlRow({
          column_name: 'id',
          column_type: 'int',
          is_nullable: 'NO',
          column_default: null,
          column_key: 'PRI',
          extra: 'AUTO_INCREMENT',
          column_comment: '',
        }),
        new Set<string>(),
      ),
    ).toEqual({
      name: 'id',
      dataType: 'int',
      nullable: false,
      defaultValue: null,
      primaryKey: true,
      unique: false,
      autoIncrement: true,
      comment: null,
    });

    expect(
      readMysqlColumn(
        mysqlRow({
          column_name: 'email',
          column_type: 'varchar(255)',
          is_nullable: 'YES',
          column_default: '',
          column_key: 'UNI',
          extra: '',
          column_comment: 'login',
        }),
        new Set(['email']),
      ),
    ).toEqual({
      name: 'email',
      dataType: 'varchar(255)',
      nullable: true,
      defaultValue: '',
      primaryKey: false,
      unique: true,
      autoIncrement: false,
      comment: 'login',
    });
  });

  it('groups indexes in seq order and takes unique columns from single-column ones', () => {
    const rows = [
      mysqlRow({ index_name: 'PRIMARY', non_unique: 0, column_name: 'id' }),
      mysqlRow({ index_name: 'idx_user_created', non_unique: 1, column_name: 'user_id' }),
      mysqlRow({ index_name: 'idx_user_created', non_unique: 1, column_name: 'created_at' }),
      mysqlRow({ index_name: 'uq_email', non_unique: 0, column_name: 'email' }),
      mysqlRow({ index_name: 'uq_pair', non_unique: 0, column_name: 'a' }),
      mysqlRow({ index_name: 'uq_pair', non_unique: 0, column_name: 'b' }),
    ];
    const { indexes, uniqueColumns } = groupMysqlIndexes(rows);
    expect(indexes).toEqual([
      { name: 'PRIMARY', columns: ['id'], unique: true },
      { name: 'idx_user_created', columns: ['user_id', 'created_at'], unique: false },
      { name: 'uq_email', columns: ['email'], unique: true },
      { name: 'uq_pair', columns: ['a', 'b'], unique: true },
    ]);
    expect([...uniqueColumns].sort()).toEqual(['email', 'id']);
  });

  it('groups a multi-column foreign key into one entry in order', () => {
    const rows = [
      mysqlRow({
        constraint_name: 'fk_orders_user',
        column_name: 'user_id',
        referenced_table_name: 'users',
        referenced_column_name: 'id',
      }),
      mysqlRow({
        constraint_name: 'fk_orders_user',
        column_name: 'tenant_id',
        referenced_table_name: 'users',
        referenced_column_name: 'tenant_id',
      }),
    ];
    expect(groupMysqlForeignKeys(rows)).toEqual([
      {
        columns: ['user_id', 'tenant_id'],
        referencesTable: 'users',
        referencesColumns: ['id', 'tenant_id'],
      },
    ]);
  });

  it('reads affected rows from an OK packet, its array form, and nothing else', () => {
    expect(affectedRowsOf({ affectedRows: 3 })).toBe(3);
    expect(affectedRowsOf([{ affectedRows: 2 }])).toBe(2);
    expect(affectedRowsOf('not a packet')).toBeNull();
    expect(affectedRowsOf(null)).toBeNull();
  });
});

describe('mssql mapping', () => {
  it('reads a column with identity, nullability and comment', () => {
    const identity: MssqlRow = {
      COLUMN_NAME: 'id',
      DATA_TYPE: 'int',
      IS_NULLABLE: 'YES',
      COLUMN_DEFAULT: null,
      is_identity: 1,
      column_comment: '',
    };
    expect(readMssqlColumn(identity, new Set(['id']), new Set<string>())).toEqual({
      name: 'id',
      dataType: 'int',
      nullable: true,
      defaultValue: null,
      primaryKey: true,
      unique: false,
      autoIncrement: true,
      comment: null,
    });

    const plain: MssqlRow = {
      COLUMN_NAME: 'email',
      DATA_TYPE: 'nvarchar',
      IS_NULLABLE: 'NO',
      COLUMN_DEFAULT: "('')",
      is_identity: 0,
      column_comment: 'login',
    };
    expect(readMssqlColumn(plain, new Set(['id']), new Set(['email']))).toEqual({
      name: 'email',
      dataType: 'nvarchar',
      nullable: false,
      defaultValue: "('')",
      primaryKey: false,
      unique: true,
      autoIncrement: false,
      comment: 'login',
    });
  });

  it('groups indexes and takes unique columns from single-column ones', () => {
    const rows: MssqlRow[] = [
      { index_name: 'idx_orders_user', is_unique: false, column_name: 'user_id' },
      { index_name: 'idx_orders_user', is_unique: false, column_name: 'created_at' },
      { index_name: 'pk_orders', is_unique: true, column_name: 'id' },
      { index_name: 'uq_pair', is_unique: true, column_name: 'a' },
      { index_name: 'uq_pair', is_unique: true, column_name: 'b' },
    ];
    const { indexes, uniqueColumns } = groupMssqlIndexes(rows);
    expect(indexes).toEqual([
      { name: 'idx_orders_user', columns: ['user_id', 'created_at'], unique: false },
      { name: 'pk_orders', columns: ['id'], unique: true },
      { name: 'uq_pair', columns: ['a', 'b'], unique: true },
    ]);
    expect([...uniqueColumns]).toEqual(['id']);
  });

  it('groups a multi-column foreign key into one entry in order', () => {
    const rows: MssqlRow[] = [
      {
        constraint_name: 'fk_orders_user',
        column_name: 'user_id',
        references_table: 'users',
        references_column: 'id',
      },
      {
        constraint_name: 'fk_orders_user',
        column_name: 'tenant_id',
        references_table: 'users',
        references_column: 'tenant_id',
      },
    ];
    expect(groupMssqlForeignKeys(rows)).toEqual([
      {
        columns: ['user_id', 'tenant_id'],
        referencesTable: 'users',
        referencesColumns: ['id', 'tenant_id'],
      },
    ]);
  });

  it('excludes INCLUDE columns from the index query', () => {
    expect(MSSQL_INDEXES_SQL).toContain('ic.is_included_column = 0');
  });
});

/** A recordset shaped like mssql array-row mode, cast to the result type `readResult` takes. */
function mssqlArrayResult(
  columns: Array<{ name: string; type?: { name: string } }>,
  rows: unknown[][],
): IResult<MssqlRow> {
  const recordset = Object.assign(rows, { columns });
  return { recordset } as unknown as IResult<MssqlRow>;
}

describe('mssql readResult in arrayRowMode', () => {
  it('keeps duplicate column names in column order without merging', () => {
    const result = readMssqlResult(
      mssqlArrayResult(
        [
          { name: 'id', type: { name: 'int' } },
          { name: 'id', type: { name: 'int' } },
        ],
        [
          [1, 2],
          [3, 4],
        ],
      ),
      10,
      5,
    );
    expect(result.columns?.map((column) => column.name)).toEqual(['id', 'id']);
    expect(result.columns?.map((column) => column.dataType)).toEqual(['int', 'int']);
    expect(result.rows).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(result.rowCount).toBe(2);
  });

  it('keeps unnamed columns and their values', () => {
    const result = readMssqlResult(
      mssqlArrayResult(
        [
          { name: '', type: { name: 'int' } },
          { name: '', type: { name: 'nvarchar' } },
        ],
        [[7, 'x']],
      ),
      10,
      5,
    );
    expect(result.columns?.map((column) => column.name)).toEqual(['', '']);
    expect(result.rows).toEqual([[7, 'x']]);
  });

  it('keeps numeric column names in the exact order the server returned them', () => {
    const result = readMssqlResult(
      mssqlArrayResult(
        [
          { name: '2', type: { name: 'int' } },
          { name: '1', type: { name: 'int' } },
        ],
        [[20, 10]],
      ),
      10,
      5,
    );
    expect(result.columns?.map((column) => column.name)).toEqual(['2', '1']);
    expect(result.rows).toEqual([[20, 10]]);
  });

  it('slices to maxRows while reporting the total row count', () => {
    const result = readMssqlResult(
      mssqlArrayResult([{ name: 'id', type: { name: 'int' } }], [[1], [2], [3]]),
      2,
      5,
    );
    expect(result.rows).toEqual([[1], [2]]);
    expect(result.rowCount).toBe(3);
    expect(result.truncated).toBe(true);
  });

  it('still reads object rows when array mode is off', () => {
    const result = readMssqlResult(
      {
        recordset: Object.assign([{ id: 1, name: 'a' }], {
          columns: {
            id: { name: 'id', type: { name: 'int' } },
            name: { name: 'name', type: { name: 'nvarchar' } },
          },
        }),
      } as unknown as IResult<MssqlRow>,
      10,
      5,
    );
    expect(result.columns?.map((column) => column.name)).toEqual(['id', 'name']);
    expect(result.rows).toEqual([[1, 'a']]);
  });
});

describe('dropMssqlDatabase', () => {
  it('forces single user and drops the database', async () => {
    const calls: string[] = [];
    const pool = {
      request: () => ({
        query: async (sql: string) => {
          calls.push(sql);
          return {};
        },
      }),
    } as unknown as ConnectionPool;
    await dropMssqlDatabase(pool, 'app');
    expect(calls).toEqual([
      'ALTER DATABASE [app] SET SINGLE_USER WITH ROLLBACK IMMEDIATE',
      'DROP DATABASE [app]',
    ]);
  });

  it('restores multi user access when the drop fails', async () => {
    const calls: string[] = [];
    const pool = {
      request: () => ({
        query: async (sql: string) => {
          calls.push(sql);
          if (sql.startsWith('DROP')) throw new Error('boom');
          return {};
        },
      }),
    } as unknown as ConnectionPool;
    await expect(dropMssqlDatabase(pool, 'app')).rejects.toThrow('boom');
    expect(calls).toEqual([
      'ALTER DATABASE [app] SET SINGLE_USER WITH ROLLBACK IMMEDIATE',
      'DROP DATABASE [app]',
      'ALTER DATABASE [app] SET MULTI_USER',
    ]);
  });
});
