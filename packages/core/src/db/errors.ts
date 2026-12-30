export interface DbDriverErrorFields {
  code?: string | null;
  position?: number | null;
  line?: number | null;
  column?: number | null;
  detail?: string | null;
  hint?: string | null;
}

/** A database error already reduced to the fields the UI shows. */
export class DbDriverError extends Error {
  readonly code: string | null;
  readonly position: number | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly detail: string | null;
  readonly hint: string | null;

  constructor(message: string, fields?: DbDriverErrorFields) {
    super(message);
    this.name = 'DbDriverError';
    this.code = fields?.code ?? null;
    this.position = fields?.position ?? null;
    this.line = fields?.line ?? null;
    this.column = fields?.column ?? null;
    this.detail = fields?.detail ?? null;
    this.hint = fields?.hint ?? null;
  }
}

/** The own properties of a thrown value, for drivers that shape errors as plain objects. */
export function errorFields(error: unknown): Record<string, unknown> {
  if (typeof error !== 'object' || error === null) return {};
  return error as Record<string, unknown>;
}

/** The message of a thrown value, whatever it is. */
export function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  const message = errorFields(error).message;
  if (typeof message === 'string') return message;
  return String(error);
}

/** A text field of a thrown value; numbers are stringified, empty strings become `null`. */
export function errorFieldText(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** A numeric field of a thrown value; drivers disagree on whether positions arrive as text. */
export function errorFieldNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}
