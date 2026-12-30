/**
 * Per-harness environment overrides from Settings.
 *
 * Three forms, one assignment per line:
 * - `KEY=value` sets the variable to `value` verbatim: quotes are not stripped
 *   and `=` inside the value is kept.
 * - `KEY=` with nothing after the `=` (or only whitespace) removes the
 *   variable, matching `set "SSL_CERT_FILE="` on Windows: the variable leaves
 *   the spawned process's environment instead of being set to an empty string.
 * - `KEY=""` or `KEY=''` (a value that is exactly `""` or `''` after trimming,
 *   so `KEY="  "` and `KEY=""x` stay verbatim) sets the variable to an empty
 *   string.
 *
 * Blank lines and `#` comments are ignored, and a line without an `=` or with a
 * key that is not a plain variable name is skipped, never partially applied.
 */

/** Names Windows and POSIX shells accept; `PROGRAMFILES(X86)` style keys included. */
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_().-]*$/;

export interface EnvAssignment {
  key: string;
  /** `null` removes this variable; an empty string sets it to an empty string. */
  value: string | null;
}

/**
 * Splits an env text into its lines and classifies each one.
 *
 * Returns the usable assignment plus whether the line was dropped as unusable
 * (as opposed to a blank line or a `#` comment).
 */
function scanHarnessEnv(text: string): { assignment?: EnvAssignment; unusable?: string }[] {
  const result: { assignment?: EnvAssignment; unusable?: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      result.push({});
      continue;
    }
    const separator = trimmed.indexOf('=');
    if (separator <= 0) {
      result.push({ unusable: trimmed });
      continue;
    }
    const key = trimmed.slice(0, separator).trim();
    if (!ENV_KEY.test(key)) {
      result.push({ unusable: trimmed });
      continue;
    }
    // Everything after the first `=` is the value: `=` inside a value is kept
    // and quotes are not stripped, so tokens and paths arrive verbatim. Only
    // the two empty states are special: nothing after `=` removes the variable,
    // one matching quote pair sets it to an empty string.
    const raw = trimmed.slice(separator + 1).trim();
    const value = raw === '' ? null : raw === '""' || raw === "''" ? '' : raw;
    result.push({ assignment: { key, value } });
  }
  return result;
}

/** The usable assignments of an env text, in the order they were written. */
export function parseHarnessEnv(text: string): EnvAssignment[] {
  const assignments: EnvAssignment[] = [];
  for (const entry of scanHarnessEnv(text)) {
    if (entry.assignment) assignments.push(entry.assignment);
  }
  return assignments;
}

/**
 * The stored form: only usable assignments survive, one per line, in written
 * order, formatted exactly as `parseHarnessEnv` reads them. Keeping the stored
 * value equal to what gets applied means blank lines, comments and unusable
 * lines never reach the database.
 */
export function normalizeHarnessEnv(text: string): string {
  return parseHarnessEnv(text)
    .map(({ key, value }) => {
      if (value === null) return `${key}=`;
      if (value === '') return `${key}=""`;
      return `${key}=${value}`;
    })
    .join('\n');
}

/**
 * The trimmed text of each line `parseHarnessEnv` would silently ignore, in
 * order. Blank lines and `#` comments are not issues: these are the lines the
 * field drops on save, so the dialog can warn instead of staying silent.
 */
export function harnessEnvIssues(text: string): string[] {
  const issues: string[] = [];
  for (const entry of scanHarnessEnv(text)) {
    if (entry.unusable !== undefined) issues.push(entry.unusable);
  }
  return issues;
}
