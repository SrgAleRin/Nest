import { NestError } from '../errors.js';
import type { SqlDialect } from './dialect.js';

const MAX_IDENTIFIER_LENGTH = 128;
const SPACE = 0x20;
const DELETE = 0x7f;

/** Rejects empty, over-long and control-character names; returns the trimmed name. */
export function assertIdentifier(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new NestError('db_invalid_identifier', 'Identifier must not be empty.');
  }
  if (trimmed.length > MAX_IDENTIFIER_LENGTH) {
    throw new NestError(
      'db_invalid_identifier',
      `Identifier must be at most ${MAX_IDENTIFIER_LENGTH} characters.`,
    );
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < SPACE || code === DELETE) {
      throw new NestError(
        'db_invalid_identifier',
        'Identifier must not contain control characters.',
      );
    }
  }
  return trimmed;
}

/** Quotes an identifier for the dialect, escaping the dialect's quote character. */
export function quoteIdentifier(name: string, dialect: SqlDialect): string {
  const clean = assertIdentifier(name);
  switch (dialect) {
    case 'postgres':
      return `"${clean.replaceAll('"', '""')}"`;
    case 'mysql':
      return `\`${clean.replaceAll('`', '``')}\``;
    case 'mssql':
      return `[${clean.replaceAll(']', ']]')}]`;
  }
}
