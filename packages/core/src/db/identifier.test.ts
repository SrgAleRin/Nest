import { describe, expect, it } from 'vitest';
import { NestError } from '../errors.js';
import { assertIdentifier, quoteIdentifier } from './identifier.js';

describe('assertIdentifier', () => {
  it('returns the trimmed name', () => {
    expect(assertIdentifier('  users  ')).toBe('users');
    expect(assertIdentifier('a')).toBe('a');
    expect(assertIdentifier('x'.repeat(128))).toBe('x'.repeat(128));
  });

  it('keeps inner spaces and non-ASCII letters', () => {
    expect(assertIdentifier('user name')).toBe('user name');
    expect(assertIdentifier('Ünïcode')).toBe('Ünïcode');
  });

  it('rejects an empty or blank name', () => {
    for (const name of ['', '   ', '\t \n']) {
      expect(() => assertIdentifier(name)).toThrow(NestError);
    }
    try {
      assertIdentifier('');
      expect.unreachable('empty identifier must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(NestError);
      const nestError = error as NestError;
      expect(nestError.code).toBe('db_invalid_identifier');
      expect(nestError.message.length).toBeGreaterThan(0);
    }
  });

  it('rejects a name longer than 128 characters', () => {
    const name = 'x'.repeat(129);
    try {
      assertIdentifier(name);
      expect.unreachable('over-long identifier must throw');
    } catch (error) {
      const nestError = error as NestError;
      expect(nestError).toBeInstanceOf(NestError);
      expect(nestError.code).toBe('db_invalid_identifier');
      expect(nestError.message).toContain('128');
    }
  });

  it('rejects control characters', () => {
    for (const name of ['bad\nname', 'bad\u0000name', 'tab\tname', 'del\u007fname']) {
      try {
        assertIdentifier(name);
        expect.unreachable('control characters must throw');
      } catch (error) {
        const nestError = error as NestError;
        expect(nestError).toBeInstanceOf(NestError);
        expect(nestError.code).toBe('db_invalid_identifier');
        expect(nestError.message.toLowerCase()).toContain('control');
      }
    }
  });
});

describe('quoteIdentifier', () => {
  it('quotes for postgres with doubled double quotes', () => {
    expect(quoteIdentifier('users', 'postgres')).toBe('"users"');
    expect(quoteIdentifier('user name', 'postgres')).toBe('"user name"');
    expect(quoteIdentifier('we"ird', 'postgres')).toBe('"we""ird"');
    expect(quoteIdentifier('Ünïcode', 'postgres')).toBe('"Ünïcode"');
  });

  it('quotes for mysql with doubled backticks', () => {
    expect(quoteIdentifier('users', 'mysql')).toBe('`users`');
    expect(quoteIdentifier('user name', 'mysql')).toBe('`user name`');
    expect(quoteIdentifier('we`ird', 'mysql')).toBe('`we``ird`');
    expect(quoteIdentifier('Ünïcode', 'mysql')).toBe('`Ünïcode`');
  });

  it('quotes for mssql with doubled closing brackets', () => {
    expect(quoteIdentifier('users', 'mssql')).toBe('[users]');
    expect(quoteIdentifier('user name', 'mssql')).toBe('[user name]');
    expect(quoteIdentifier('we]ird', 'mssql')).toBe('[we]]ird]');
    expect(quoteIdentifier('Ünïcode', 'mssql')).toBe('[Ünïcode]');
  });

  it('trims before quoting and rejects invalid names', () => {
    expect(quoteIdentifier('  users  ', 'postgres')).toBe('"users"');
    expect(() => quoteIdentifier('   ', 'mysql')).toThrow(NestError);
    expect(() => quoteIdentifier('a\nb', 'mssql')).toThrow(NestError);
  });
});
