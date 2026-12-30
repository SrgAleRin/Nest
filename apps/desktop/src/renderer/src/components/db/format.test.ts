import { describe, expect, it } from 'vitest';
import { formatSql, formatterLanguage } from './format';

describe('formatterLanguage', () => {
  it('maps every dialect', () => {
    expect(formatterLanguage('postgres')).toBe('postgresql');
    expect(formatterLanguage('mysql')).toBe('mysql');
    expect(formatterLanguage('mssql')).toBe('tsql');
  });
});

describe('formatSql', () => {
  it('uppercases keywords and breaks a postgres query into lines', async () => {
    const formatted = await formatSql('select a,b from t where x=1', 'postgres');
    expect(formatted).toBe('SELECT\n  a,\n  b\nFROM\n  t\nWHERE\n  x = 1');
  });

  it("keeps a string literal's case", async () => {
    const formatted = await formatSql("select 'KeepMe' from t", 'postgres');
    expect(formatted).toContain("'KeepMe'");
    expect(formatted.startsWith('SELECT')).toBe(true);
  });

  it('returns empty input unchanged', async () => {
    await expect(formatSql('', 'postgres')).resolves.toBe('');
    await expect(formatSql('   \n ', 'mysql')).resolves.toBe('   \n ');
  });

  it('separates two statements with a blank line', async () => {
    const formatted = await formatSql('select a from t; select b from u', 'postgres');
    expect(formatted).toContain(';\n\n');
    expect(formatted).toContain('SELECT');
    expect(formatted.match(/SELECT/g)).toHaveLength(2);
  });

  it('returns the input unchanged when the formatter rejects it', async () => {
    const broken = "select 'unterminated";
    await expect(formatSql(broken, 'postgres')).resolves.toBe(broken);
  });
});
