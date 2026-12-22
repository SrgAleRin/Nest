/**
 * Recognises `path:line` style file references in plain terminal text, so a
 * later task can turn them into Ctrl+click links. Pure: no I/O, no DOM.
 */
export interface FileReference {
  /** The path exactly as it appeared, without the line/column suffix. */
  path: string;
  /** 1-based line number, or `null` when the reference carries none. */
  line: number | null;
  /** 1-based column number, or `null` when the reference carries none. */
  column: number | null;
  /** The whole matched text, including the suffix. */
  text: string;
  /** Index of the first character of the match in the source string. */
  start: number;
  /** Index one past the last character of the match. */
  end: number;
}

/** No path may be longer than this, so one runaway line cannot match forever. */
const MAX_PATH_LENGTH = 512;

/**
 * A candidate reference, scanned left to right with `g`.
 *
 * - The optional drive prefix `C:` is followed by a separator, so the letter
 *   and colon stay inside the match and `path`/`start` cover them.
 * - The path is segments of `[\p{L}\p{N}_@.+-]` (any Unicode letter or digit)
 *   joined by `/` or `\`. A separator needs a segment after it, so `a.ts(:1`
 *   never matches. A path may not contain spaces.
 * - The suffix is `:line`, `:line:column`, `(line)`, `(line, column)` or the
 *   GitHub-style `#Lline` (also `#Lline-Lend`, optionally with `Ccolumn`).
 *   Only the digits are captured, so the path group never swallows a colon or a
 *   hash. A reference always needs this line suffix; that is a deliberate
 *   limit.
 * - The trailing lookahead rejects a letter, digit or path character that would
 *   extend the token (`src/a.ts:12abc`, `src/a.ts:12.x`), while a lone trailing
 *   `.` is punctuation and stays outside the match, so `src/a.ts:12.` matches
 *   `src/a.ts:12`.
 */
const REFERENCE_PATTERN =
  /(?:[A-Za-z]:[\\/])?(?:\.\.?[\\/])?[\p{L}\p{N}_@.+-]+(?:[\\/][\p{L}\p{N}_@.+-]+)*(?::(\d{1,6})(?::(\d{1,4}))?|\((\d{1,6})(?:,\s*(\d{1,4}))?\)|#L(\d{1,6})(?:C(\d{1,4}))?(?:-L(\d{1,6})(?:C(\d{1,4}))?)?)(?!\.?[\p{L}\p{N}_@+-])(?!\.[\p{L}\p{N}_@.+-])/gu;

/** A character that may not directly precede a match: a path segment character. */
const WORD_CHAR = /[\p{L}\p{N}_@.+-]/u;

/** Characters that end the token a match sits in, used only to spot a URL around it. */
const TOKEN_BREAK = /[\s"'`<>(){}[\],;]/;

/** The full token a match belongs to. */
function tokenAround(text: string, start: number, end: number): string {
  let from = start;
  while (from > 0 && !TOKEN_BREAK.test(text[from - 1] ?? '')) from -= 1;
  let to = end;
  while (to < text.length && !TOKEN_BREAK.test(text[to] ?? '')) to += 1;
  return text.slice(from, to);
}

/**
 * The path as it appeared, or `null` when it does not qualify. It needs a
 * separator or a last segment ending in `.<ext>` (`[A-Za-z][A-Za-z0-9]{0,9}`,
 * which keeps a version such as `v1.2.3` out), it may not be longer than
 * `MAX_PATH_LENGTH`, and it may not contain a `..` segment.
 */
function qualifiedPath(raw: string): string | null {
  if (raw.length > MAX_PATH_LENGTH) return null;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.split('/').includes('..')) return null;
  const last = normalized.slice(normalized.lastIndexOf('/') + 1);
  const hasSeparator = normalized.includes('/');
  if (!hasSeparator && !/\.[A-Za-z][A-Za-z0-9]{0,9}$/.test(last)) return null;
  return raw;
}

/** A parsed number ≥ 1, or `null` when the raw digits name something else. */
function positive(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = Number.parseInt(raw, 10);
  return value >= 1 ? value : null;
}

/**
 * Where the path stops inside a candidate: at the suffix, which starts with `:`,
 * `(` or `#L`, skipping the `C:` of a drive prefix.
 */
function pathLength(raw: string): number {
  const from = /^[A-Za-z]:[\\/]/.test(raw) ? 2 : 0;
  const stops = [raw.indexOf(':', from), raw.indexOf('(', from), raw.indexOf('#L', from)].filter(
    (index) => index >= 0,
  );
  return stops.length === 0 ? raw.length : Math.min(...stops);
}

/** Every non-overlapping reference in `text`, left to right. */
export function findFileReferences(text: string): FileReference[] {
  const references: FileReference[] = [];
  if (!text) return references;

  REFERENCE_PATTERN.lastIndex = 0;
  let match = REFERENCE_PATTERN.exec(text);
  while (match !== null) {
    const start = match.index;
    const raw = match[0];
    const path = qualifiedPath(raw.slice(0, pathLength(raw)));
    const lineRaw = match[1] ?? match[3] ?? match[5];
    const columnRaw = match[2] ?? match[4] ?? match[6];
    const line = positive(lineRaw);
    const column = positive(columnRaw);
    // A `:0` column (`:12:0`) is digit-shaped but names nothing, so it is refused
    // rather than silently dropped; a zero line falls into `line === null`. The
    // range end of `#L10-L20` follows the same rule.
    const badSuffix =
      (columnRaw !== undefined && column === null) ||
      (match[7] !== undefined && positive(match[7]) === null) ||
      (match[8] !== undefined && positive(match[8]) === null);
    // The drive letter is part of the match, so the character before the match
    // is prose; a word character there means a longer word is being cut.
    const previous = start > 0 ? (text[start - 1] ?? '') : '';
    const cutWord = previous !== '' && WORD_CHAR.test(previous);
    const end = start + raw.length;
    const token = tokenAround(text, start, end);
    const isUrl = token.includes('://');
    // A `..` segment anywhere in the token is refused as a whole, so `a/../b.ts:2`
    // yields nothing even though `b.ts:2` looks valid on its own.
    const escapes = token.replace(/\\/g, '/').split('/').includes('..');

    if (path === null || line === null || badSuffix || cutWord || isUrl || escapes) {
      // Resume one character later, so a rejected candidate cannot hide a good
      // reference that starts inside it, but never inside a `..` token.
      REFERENCE_PATTERN.lastIndex = escapes || isUrl ? end : start + 1;
    } else {
      references.push({ path, line, column, text: raw, start, end });
    }
    match = REFERENCE_PATTERN.exec(text);
  }

  return references;
}

/** The first reference in `text`, or `null` when there is none. */
export function parseFileReference(text: string): FileReference | null {
  return findFileReferences(text)[0] ?? null;
}
