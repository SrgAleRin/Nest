/**
 * Shared in-file search helpers for the plain-text file preview and the plain
 * rows of the diff panel.
 *
 * The UI keeps every search match as a UTF-16 range inside a single line so it
 * can highlight exactly what it found without re-running the search, and caps
 * the number of collected matches so a huge file cannot stall the renderer.
 */
export interface TextMatchRange {
  /** UTF-16 offset of the first matched character inside the line. */
  start: number;
  /** UTF-16 offset just past the matched characters inside the line. */
  end: number;
}

/** Matches collected by a search, and whether more matches exist past the cap. */
export interface InFileSearchResult<TMatch> {
  matches: TMatch[];
  /** True when at least one further match was found past `maxMatches`. */
  capped: boolean;
}

/** Upper bound on collected matches, keeping highlight work bounded on huge files. */
export const MAX_IN_FILE_SEARCH_MATCHES = 5000;

/**
 * Non-overlapping `[start, end)` ranges of `query` inside one line of `text`.
 *
 * Case folding can change a string's length for exotic Unicode, so the end
 * offset is clamped to the original text length and every offset is resolved
 * against the original string.
 */
export function findLineMatchRanges(
  text: string,
  query: string,
  caseSensitive: boolean,
): TextMatchRange[] {
  if (query === '') return [];
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  if (needle.length === 0) return [];

  const ranges: TextMatchRange[] = [];
  let index = 0;
  while (index <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    const start = Math.min(found, text.length);
    const end = Math.min(text.length, start + needle.length);
    if (end > start) ranges.push({ start, end });
    index = found + needle.length;
  }
  return ranges;
}

/** One match inside a preview line, addressed by line index and column range. */
export interface PreviewSearchMatch {
  lineIndex: number;
  start: number;
  end: number;
}

/** One match inside a diff content line, addressed by row index and column range. */
export interface DiffRowSearchMatch {
  rowIndex: number;
  start: number;
  end: number;
}

/**
 * The slice of a diff row the search reads. Diff rows carry comments, hunk
 * headers and file headers too; only content lines are searched.
 */
export interface SearchableDiffRow {
  kind: string;
  line?: { text: string };
  hunk?: { header: string; section: string };
  file?: { path: string };
}

/**
 * Collects matches from `items` until the cap is reached.
 *
 * The cap is only reported as reached when another match actually exists past
 * it, so a file with exactly `maxMatches` matches does not read as truncated.
 */
function collectMatches<TItem, TMatch>(
  items: Iterable<TItem>,
  textOf: (item: TItem) => string | undefined,
  query: string,
  caseSensitive: boolean,
  maxMatches: number,
  create: (item: TItem, range: TextMatchRange) => TMatch,
): InFileSearchResult<TMatch> {
  const matches: TMatch[] = [];
  if (query === '') return { matches, capped: false };
  for (const item of items) {
    const text = textOf(item);
    if (text === undefined) continue;
    for (const range of findLineMatchRanges(text, query, caseSensitive)) {
      if (matches.length >= maxMatches) return { matches, capped: true };
      matches.push(create(item, range));
    }
  }
  return { matches, capped: false };
}

/** Finds every match of `query` across the lines of a plain-text file preview. */
export function searchPreviewLines(
  lines: readonly string[],
  query: string,
  caseSensitive: boolean,
  maxMatches: number = MAX_IN_FILE_SEARCH_MATCHES,
): InFileSearchResult<PreviewSearchMatch> {
  return collectMatches(
    lines.entries(),
    ([, line]) => line,
    query,
    caseSensitive,
    maxMatches,
    ([lineIndex], range) => ({ lineIndex, start: range.start, end: range.end }),
  );
}

/** Finds every match of `query` across the content lines of a diff row list. */
export function searchDiffRows(
  rows: readonly SearchableDiffRow[],
  query: string,
  caseSensitive: boolean,
  maxMatches: number = MAX_IN_FILE_SEARCH_MATCHES,
): InFileSearchResult<DiffRowSearchMatch> {
  return collectMatches(
    rows.entries(),
    ([, row]) => (row.kind === 'line' ? row.line?.text : undefined),
    query,
    caseSensitive,
    maxMatches,
    ([rowIndex], range) => ({ rowIndex, start: range.start, end: range.end }),
  );
}

/**
 * The match index reached by stepping from `current`.
 *
 * Without a current match the step lands on the first match going forward and
 * on the last one going backward; otherwise it wraps around the ends.
 */
export function stepSearchMatchIndex(
  current: number,
  total: number,
  direction: 'next' | 'prev',
): number {
  if (total <= 0) return -1;
  if (current < 0 || current >= total) return direction === 'next' ? 0 : total - 1;
  return (current + (direction === 'next' ? 1 : -1) + total) % total;
}

/** A run of text inside a line, either plain or belonging to one global match. */
export interface HighlightSegment {
  text: string;
  /** Global match index of the run, `null` for text between matches. */
  matchIndex: number | null;
}

/**
 * Splits `text` into alternating plain and matched runs.
 *
 * Matches are re-ordered defensively and clamped to the line, so stale or
 * overlapping ranges still produce a clean segmentation without empty runs.
 */
export function splitTextWithMatches(
  text: string,
  matches: readonly { start: number; end: number; globalIndex: number }[],
): HighlightSegment[] {
  if (text === '') return [];
  if (matches.length === 0) return [{ text, matchIndex: null }];

  const segments: HighlightSegment[] = [];
  const ordered = [...matches].sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (const match of ordered) {
    const start = Math.min(text.length, Math.max(cursor, match.start));
    const end = Math.min(text.length, Math.max(start, match.end));
    if (end <= start) continue;
    if (start > cursor) segments.push({ text: text.slice(cursor, start), matchIndex: null });
    segments.push({ text: text.slice(start, end), matchIndex: match.globalIndex });
    cursor = end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), matchIndex: null });
  return segments;
}

/** The `3/5000+` style counter shown next to the search field. */
export function formatMatchCounter(activeIndex: number, total: number, capped = false): string {
  if (total <= 0) return '0/0';
  const position = activeIndex >= 0 ? activeIndex + 1 : 1;
  return `${position}/${total}${capped ? '+' : ''}`;
}
