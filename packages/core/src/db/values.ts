/** JSON-safe cell as it travels over RPC. */
export type DbCell = string | number | boolean | null;
export type DbCellKind = 'text' | 'number' | 'boolean' | 'json' | 'bytes' | 'time';

const MAX_BYTES = 4096;
const BYTE_CHUNK = 2;

function formatBytes(bytes: Uint8Array): string {
  const shown = bytes.length > MAX_BYTES ? bytes.subarray(0, MAX_BYTES) : bytes;
  let hex = '';
  for (let i = 0; i < shown.length; i += 1) {
    hex += (shown[i] ?? 0).toString(16).padStart(BYTE_CHUNK, '0');
  }
  const rest = bytes.length - shown.length;
  return rest > 0 ? `0x${hex}\u2026(+${rest} bytes)` : `0x${hex}`;
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Serializes an object cell, never throwing on cycles or unsupported members. */
function stringifyObject(value: object): string {
  if (Array.isArray(value) || isPlainObject(value)) {
    try {
      const json = JSON.stringify(value);
      if (typeof json === 'string') return json;
    } catch {
      // Fall through to String() for cycles, BigInt members and throwing toJSON hooks.
    }
  }
  return String(value);
}

export function toDbCell(value: unknown): DbCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return value;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (value instanceof Uint8Array) return formatBytes(value);
  if (typeof value === 'object') return stringifyObject(value);
  return String(value);
}

function normalizeType(dataType: string): string {
  return dataType
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[\]/g, ' ')
    .replace(/\bunsigned\b/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

const JSON_TYPES = new Set(['json', 'jsonb']);
const BYTES_TYPES = new Set([
  'bytea',
  'blob',
  'tinyblob',
  'mediumblob',
  'longblob',
  'binary',
  'varbinary',
  'image',
]);
// MySQL BIT arrives as a Buffer (rendered as hex) while MSSQL bit arrives as a real
// boolean value, so `bit` must not pick the boolean kind.
const BOOLEAN_TYPES = new Set(['bool', 'boolean']);
const TIME_TYPES = new Set(['date', 'timestamptz']);
const NUMBER_TYPES = new Set([
  'bigint',
  'smallint',
  'tinyint',
  'mediumint',
  'year',
  'integer',
  'decimal',
  'numeric',
  'real',
  'money',
  'number',
]);
const TEXT_TYPES = new Set(['uuid', 'uniqueidentifier', 'enum', 'set']);
/** Integer type names: `int`, or `int` plus an optional width such as `int4`. */
const INT_TYPE = /^int(\d+)?$/;

export function kindFromType(dataType: string): DbCellKind | undefined {
  const type = normalizeType(dataType);
  if (type.length === 0) return undefined;

  if (JSON_TYPES.has(type)) return 'json';
  if (BYTES_TYPES.has(type)) return 'bytes';
  if (BOOLEAN_TYPES.has(type)) return 'boolean';
  if (
    TIME_TYPES.has(type) ||
    type.startsWith('timestamp') ||
    type.startsWith('datetime') ||
    type.startsWith('time')
  ) {
    return 'time';
  }
  if (
    NUMBER_TYPES.has(type) ||
    INT_TYPE.test(type) ||
    type.startsWith('double') ||
    type.startsWith('float')
  ) {
    return 'number';
  }
  if (
    TEXT_TYPES.has(type) ||
    type.startsWith('char') ||
    type.startsWith('varchar') ||
    type.startsWith('text') ||
    type.startsWith('nvarchar') ||
    type.startsWith('nchar')
  ) {
    return 'text';
  }
  return undefined;
}
