import { describe, expect, it } from 'vitest';
import type { DbTable } from '@nest/shared';
import { buildSqlNamespace, tableDescriptionCacheKey } from './schemaNamespace';

function table(
  name: string,
  schema: string | null = null,
  kind: DbTable['kind'] = 'table',
): DbTable {
  return { schema, name, kind };
}

describe('tableDescriptionCacheKey', () => {
  it('matches the main process describe key shape', () => {
    expect(tableDescriptionCacheKey('c1', 'shop', 'public', 'orders')).toBe(
      'describe:c1:shop:["public","orders"]',
    );
  });

  it('distinguishes a dotted flat name from schema + table', () => {
    expect(tableDescriptionCacheKey('c1', 'shop', null, 'a.b')).not.toBe(
      tableDescriptionCacheKey('c1', 'shop', 'a', 'b'),
    );
    expect(tableDescriptionCacheKey('c1', 'shop', null, 'a.b')).toBe(
      'describe:c1:shop:[null,"a.b"]',
    );
  });
});

describe('buildSqlNamespace', () => {
  it('maps flat mysql tables to name → columns', () => {
    const namespace = buildSqlNamespace([table('users'), table('orders')], (item) => [
      `${item.name}_id`,
      'created_at',
    ]);
    expect(namespace).toEqual({
      users: ['users_id', 'created_at'],
      orders: ['orders_id', 'created_at'],
    });
  });

  it('nests postgres public.orders under public', () => {
    const namespace = buildSqlNamespace([table('orders', 'public')], () => ['id', 'total']);
    expect(namespace).toEqual({ public: { orders: ['id', 'total'] } });
  });

  it('maps a table without a known description to an empty column array', () => {
    const namespace = buildSqlNamespace([table('ghost', 'public')], () => []);
    expect(namespace).toEqual({ public: { ghost: [] } });
  });

  it('keeps two schemas separate', () => {
    const namespace = buildSqlNamespace(
      [table('orders', 'public'), table('orders', 'archive'), table('users', 'public')],
      (item) => (item.schema === 'archive' ? ['archived_at'] : ['id']),
    );
    expect(namespace).toEqual({
      public: { orders: ['id'], users: ['id'] },
      archive: { orders: ['archived_at'] },
    });
  });

  it('treats a table and a view of a schema as the same bucket', () => {
    const namespace = buildSqlNamespace(
      [table('orders', 'public', 'table'), table('recent_orders', 'public', 'view')],
      () => ['id'],
    );
    expect(namespace).toEqual({
      public: { orders: ['id'], recent_orders: ['id'] },
    });
  });
});
