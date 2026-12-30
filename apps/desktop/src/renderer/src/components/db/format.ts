import type { DbKind } from '@nest/shared';

export function formatterLanguage(kind: DbKind): 'postgresql' | 'mysql' | 'tsql' {
  switch (kind) {
    case 'postgres':
      return 'postgresql';
    case 'mysql':
      return 'mysql';
    case 'mssql':
      return 'tsql';
  }
}

/** Formats SQL with `sql-formatter` loaded on demand; returns the input unchanged on failure. */
export async function formatSql(sql: string, kind: DbKind): Promise<string> {
  if (sql.trim() === '') return sql;
  try {
    const { format } = await import('sql-formatter');
    return format(sql, {
      language: formatterLanguage(kind),
      keywordCase: 'upper',
      tabWidth: 2,
      linesBetweenQueries: 2,
    });
  } catch {
    return sql;
  }
}
