/**
 * Visible whitespace helpers and local UI preference for the Diff panel.
 *
 * The toggle lives in `localStorage` so it persists across tabs and sessions
 * without touching SQLite settings.
 */

export const DIFF_SHOW_WHITESPACE_STORAGE_KEY = 'nest.diff.showWhitespace';

export type WhitespaceSegment =
  | { kind: 'text'; text: string }
  | { kind: 'space'; text: string }
  | { kind: 'tab'; text: string }
  | { kind: 'cr'; text: '\r' };

/**
 * Splits a plain string into runs of non-whitespace text, individual space
 * runs, and individual tab and carriage return characters so the plain diff
 * renderer can draw subtle markers for spaces, tabs and carriage returns
 * without altering copy-pasted characters.
 */
export function splitWhitespaceSegments(text: string): WhitespaceSegment[] {
  if (text.length === 0) return [];
  const segments: WhitespaceSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const ch = text.charAt(cursor);
    if (ch === '\t') {
      segments.push({ kind: 'tab', text: '\t' });
      cursor += 1;
      continue;
    }
    if (ch === '\r') {
      segments.push({ kind: 'cr', text: '\r' });
      cursor += 1;
      continue;
    }
    if (ch === ' ') {
      segments.push({ kind: 'space', text: ' ' });
      cursor += 1;
      continue;
    }
    let end = cursor + 1;
    while (end < text.length) {
      const next = text.charAt(end);
      if (next === ' ' || next === '\t' || next === '\r') break;
      end += 1;
    }
    segments.push({ kind: 'text', text: text.slice(cursor, end) });
    cursor = end;
  }

  return segments;
}

export function readDiffShowWhitespace(
  getStorage: () => Pick<Storage, 'getItem'> = () => window.localStorage,
): boolean {
  try {
    return getStorage().getItem(DIFF_SHOW_WHITESPACE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeDiffShowWhitespace(
  enabled: boolean,
  getStorage: () => Pick<Storage, 'setItem' | 'removeItem'> = () => window.localStorage,
): void {
  try {
    const storage = getStorage();
    if (enabled) storage.setItem(DIFF_SHOW_WHITESPACE_STORAGE_KEY, '1');
    else storage.removeItem(DIFF_SHOW_WHITESPACE_STORAGE_KEY);
  } catch {
    // Unavailable storage must not block the toggle.
  }
}
