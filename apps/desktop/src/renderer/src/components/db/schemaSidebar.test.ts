import { describe, expect, it } from 'vitest';
import type { DbDatabase } from '@nest/shared';
import { filterDatabases, otherServerDatabases } from './SchemaSidebar';

describe('filterDatabases', () => {
  const all: DbDatabase[] = [
    { name: 'shop', isDefault: true },
    { name: 'shop_archive', isDefault: false },
    { name: 'warehouse', isDefault: false },
  ];
  const names = (list: DbDatabase[]): string[] => list.map((database) => database.name);

  it('keeps every database in order for an empty or blank filter', () => {
    expect(names(filterDatabases(all, ''))).toEqual(['shop', 'shop_archive', 'warehouse']);
    expect(names(filterDatabases(all, '   '))).toEqual(['shop', 'shop_archive', 'warehouse']);
    expect(filterDatabases(all, '')).not.toBe(all);
  });

  it('narrows by a case-insensitive substring match', () => {
    expect(names(filterDatabases(all, 'arch'))).toEqual(['shop_archive']);
    expect(names(filterDatabases(all, 'SHOP'))).toEqual(['shop', 'shop_archive']);
    expect(names(filterDatabases(all, 'Ware'))).toEqual(['warehouse']);
  });

  it('gives an empty list when nothing matches', () => {
    expect(filterDatabases(all, 'nowhere')).toEqual([]);
  });
});

describe('otherServerDatabases', () => {
  const databases: DbDatabase[] = [
    { name: 'shop', isDefault: true },
    { name: 'shop_archive', isDefault: false },
    { name: 'warehouse', isDefault: false },
  ];
  const names = (list: DbDatabase[]): string[] => list.map((database) => database.name);

  it('keeps only the active database for an empty query', () => {
    expect(names(otherServerDatabases('shop', '', databases))).toEqual(['shop']);
    expect(names(otherServerDatabases('shop', '   ', databases))).toEqual(['shop']);
  });

  it('returns nothing for an empty query without an active database', () => {
    expect(otherServerDatabases(null, '', databases)).toEqual([]);
  });

  it('returns every matching name for a query', () => {
    expect(names(otherServerDatabases('shop', 'sh', databases))).toEqual(['shop', 'shop_archive']);
    expect(names(otherServerDatabases('shop', 'ware', databases))).toEqual(['warehouse']);
  });

  it('matches the query case-insensitively', () => {
    expect(names(otherServerDatabases('shop', 'SHOP', databases))).toEqual([
      'shop',
      'shop_archive',
    ]);
    expect(names(otherServerDatabases(null, 'Ware', databases))).toEqual(['warehouse']);
  });
});
