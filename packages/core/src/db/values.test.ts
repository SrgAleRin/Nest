import { describe, expect, it } from 'vitest';
import { kindFromType, toDbCell } from './values.js';

describe('toDbCell', () => {
  it('maps nullish values to null', () => {
    expect(toDbCell(null)).toBeNull();
    expect(toDbCell(undefined)).toBeNull();
  });

  it('keeps booleans as is', () => {
    expect(toDbCell(true)).toBe(true);
    expect(toDbCell(false)).toBe(false);
  });

  it('keeps finite numbers and stringifies non-finite ones', () => {
    expect(toDbCell(0)).toBe(0);
    expect(toDbCell(42)).toBe(42);
    expect(toDbCell(-1.5)).toBe(-1.5);
    expect(toDbCell(Number.NaN)).toBe('NaN');
    expect(toDbCell(Number.POSITIVE_INFINITY)).toBe('Infinity');
    expect(toDbCell(Number.NEGATIVE_INFINITY)).toBe('-Infinity');
  });

  it('renders bigint as a decimal string', () => {
    expect(toDbCell(0n)).toBe('0');
    expect(toDbCell(9007199254740993n)).toBe('9007199254740993');
    expect(toDbCell(-12n)).toBe('-12');
  });

  it('renders dates as ISO strings and survives an invalid date', () => {
    expect(toDbCell(new Date('2024-01-02T03:04:05.678Z'))).toBe('2024-01-02T03:04:05.678Z');
    expect(toDbCell(new Date(Number.NaN))).toBe('Invalid Date');
  });

  it('renders buffers and typed arrays as prefixed lowercase hex', () => {
    expect(toDbCell(Buffer.from([0, 1, 15, 16, 255]))).toBe('0x00010f10ff');
    expect(toDbCell(new Uint8Array([0xde, 0xad]))).toBe('0xdead');
    expect(toDbCell(new Uint8Array(0))).toBe('0x');
  });

  it('caps rendered bytes at 4096 and reports the remaining count', () => {
    const cell = toDbCell(Buffer.alloc(5000, 0xab));
    expect(typeof cell).toBe('string');
    const text = cell as string;
    expect(text.startsWith('0x')).toBe(true);
    expect(text.endsWith('\u2026(+904 bytes)')).toBe(true);
    expect(text.slice(2, 2 + 4096 * 2)).toBe('ab'.repeat(4096));
    expect(text.length).toBe(2 + 4096 * 2 + '\u2026(+904 bytes)'.length);
  });

  it('keeps strings as is', () => {
    expect(toDbCell('hello')).toBe('hello');
    expect(toDbCell('')).toBe('');
  });

  it('serializes plain objects and arrays as JSON', () => {
    expect(toDbCell({ a: 1 })).toBe('{"a":1}');
    expect(toDbCell({ a: 1, b: [true, null, 'x'] })).toBe('{"a":1,"b":[true,null,"x"]}');
    expect(toDbCell([1, 'two', null])).toBe('[1,"two",null]');
    expect(toDbCell(Object.create(null) as object)).toBe('{}');
  });

  it('handles objects that JSON.stringify cannot serialize', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(toDbCell(cyclic)).toBe('[object Object]');
    expect(toDbCell({ big: 1n })).toBe('[object Object]');
    expect(toDbCell(new Map([['a', 1]]))).toBe('[object Map]');
  });

  it('falls back to String() for functions and symbols', () => {
    const fn = function named() {};
    expect(toDbCell(fn)).toBe(String(fn));
    expect(toDbCell(Symbol('tag'))).toBe('Symbol(tag)');
  });

  it('never returns undefined, bigint, Buffer or an object', () => {
    const values: unknown[] = [
      null,
      undefined,
      true,
      1,
      Number.NaN,
      1n,
      'text',
      new Date(0),
      Buffer.from('a'),
      new Uint8Array([1]),
      { a: 1 },
      [1],
      new Map(),
      Symbol('s'),
      () => 1,
    ];
    for (const value of values) {
      const cell = toDbCell(value);
      expect(cell === null || ['string', 'number', 'boolean'].includes(typeof cell)).toBe(true);
      expect(typeof cell).not.toBe('bigint');
      expect(cell).not.toBeInstanceOf(Buffer);
      if (typeof cell === 'number') expect(Number.isFinite(cell)).toBe(true);
    }
    expect(toDbCell(null)).toBeNull();
  });
});

describe('kindFromType', () => {
  it('maps json types', () => {
    expect(kindFromType('json')).toBe('json');
    expect(kindFromType('jsonb')).toBe('json');
  });

  it('maps byte types', () => {
    for (const type of [
      'bytea',
      'blob',
      'tinyblob',
      'mediumblob',
      'longblob',
      'binary',
      'varbinary',
      'image',
    ]) {
      expect(kindFromType(type), type).toBe('bytes');
    }
    expect(kindFromType('varbinary(255)')).toBe('bytes');
  });

  it('maps boolean types', () => {
    expect(kindFromType('bool')).toBe('boolean');
    expect(kindFromType('boolean')).toBe('boolean');
    expect(kindFromType('bit')).toBeUndefined();
  });

  it('maps time types', () => {
    for (const type of [
      'date',
      'timestamp',
      'timestamptz',
      'timestamp with time zone',
      'timestamp(3) without time zone',
      'datetime',
      'datetime2(7)',
      'time',
      'time without time zone',
    ]) {
      expect(kindFromType(type), type).toBe('time');
    }
  });

  it('maps numeric types, ignoring precision and unsigned', () => {
    for (const type of [
      'int',
      'int4',
      'bigint',
      'smallint',
      'tinyint',
      'tinyint(1) unsigned',
      'integer',
      'decimal',
      'decimal(10,2)',
      'numeric(12,2)',
      'real',
      'double',
      'double precision',
      'float',
      'float8',
      'money',
      'number',
    ]) {
      expect(kindFromType(type), type).toBe('number');
    }
    expect(kindFromType('int unsigned')).toBe('number');
  });

  it('maps text types', () => {
    for (const type of [
      'char',
      'char(10)',
      'character varying',
      'varchar',
      'varchar(64)',
      'text',
      'text[]',
      'nvarchar',
      'nvarchar(50)',
      'nchar(4)',
      'uuid',
      'uniqueidentifier',
      'enum',
      'set',
    ]) {
      expect(kindFromType(type), type).toBe('text');
    }
  });

  it('maps the readable MySQL numeric type names', () => {
    expect(kindFromType('mediumint')).toBe('number');
    expect(kindFromType('year')).toBe('number');
  });

  it('is case-insensitive and trims', () => {
    expect(kindFromType('  JSONB  ')).toBe('json');
    expect(kindFromType('VARCHAR(10)')).toBe('text');
    expect(kindFromType('Decimal(12, 2)')).toBe('number');
    expect(kindFromType('timestamp WITH TIME ZONE')).toBe('time');
  });

  it('returns undefined for unknown and empty types', () => {
    expect(kindFromType('mystery')).toBeUndefined();
    expect(kindFromType('')).toBeUndefined();
    expect(kindFromType('   ')).toBeUndefined();
    expect(kindFromType('geometry')).toBeUndefined();
  });

  it('matches integer types as whole words only', () => {
    expect(kindFromType('int')).toBe('number');
    expect(kindFromType('int4')).toBe('number');
    expect(kindFromType('int8')).toBe('number');
    expect(kindFromType('interval')).toBeUndefined();
    expect(kindFromType('interval year to month')).toBeUndefined();
    expect(kindFromType('integer[]')).toBe('number');
  });
});
