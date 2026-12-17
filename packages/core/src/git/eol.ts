const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export type LineEnding = '\r\n' | '\n' | '\r' | '';

export interface RawLine {
  content: string;
  eol: LineEnding;
}

/** Splits decoded UTF-8 text (without BOM) into lines with their original endings. */
export function splitRawLines(raw: string): RawLine[] {
  const lines: RawLine[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    if (ch === 0x0d) {
      const isCrlf = i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a;
      lines.push({ content: raw.slice(start, i), eol: isCrlf ? '\r\n' : '\r' });
      if (isCrlf) i += 1;
      start = i + 1;
    } else if (ch === 0x0a) {
      lines.push({ content: raw.slice(start, i), eol: '\n' });
      start = i + 1;
    }
  }
  lines.push({ content: raw.slice(start), eol: '' });
  return lines;
}

/** Rebuilds text from lines and endings, adding the UTF-8 BOM when present. */
export function encodeRawLines(lines: readonly RawLine[], hasBom: boolean): Buffer {
  const body = Buffer.from(lines.map((line) => line.content + line.eol).join(''), 'utf8');
  return hasBom ? Buffer.concat([UTF8_BOM, body]) : body;
}

/**
 * Dominant line ending for newly inserted lines in a mixed-EOL file.
 * Falls back to `fallback` (the first detected EOL) on a tie or no endings.
 */
export function dominantEol(lines: readonly RawLine[], fallback: 'lf' | 'crlf'): '\r\n' | '\n' {
  let crlf = 0;
  let lf = 0;
  for (const line of lines) {
    if (line.eol === '\r\n') crlf += 1;
    else if (line.eol === '\n') lf += 1;
  }
  if (crlf > lf) return '\r\n';
  if (lf > crlf) return '\n';
  return fallback === 'crlf' ? '\r\n' : '\n';
}

/**
 * Matches untouched lines between `oldLines` and `newContents` using LCS inside
 * the differing middle slice, returning for each index in `newContents` the
 * matched index in `oldLines` (or `-1` when inserted/modified).
 */
function matchUnchangedLines(
  oldLines: readonly RawLine[],
  newContents: readonly string[],
): Int32Array {
  const n = oldLines.length;
  const m = newContents.length;
  const match = new Int32Array(m).fill(-1);

  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix]!.content === newContents[prefix]) {
    match[prefix] = prefix;
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldLines[n - 1 - suffix]!.content === newContents[m - 1 - suffix]
  ) {
    match[m - 1 - suffix] = n - 1 - suffix;
    suffix += 1;
  }

  const oldMidLen = n - prefix - suffix;
  const newMidLen = m - prefix - suffix;
  if (oldMidLen <= 0 || newMidLen <= 0) return match;

  // Bounded DP on the middle window; if the middle is huge, fall back to greedy
  // forward matching so save stays fast and low-memory.
  const MAX_DP_CELLS = 4_000_000;
  if (oldMidLen * newMidLen <= MAX_DP_CELLS) {
    const stride = newMidLen + 1;
    const dp = new Uint32Array((oldMidLen + 1) * stride);
    for (let i = oldMidLen - 1; i >= 0; i -= 1) {
      const oldContent = oldLines[prefix + i]!.content;
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = newMidLen - 1; j >= 0; j -= 1) {
        if (oldContent === newContents[prefix + j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[row + j + 1]!;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < oldMidLen && j < newMidLen) {
      if (oldLines[prefix + i]!.content === newContents[prefix + j]) {
        match[prefix + j] = prefix + i;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        i += 1;
      } else {
        j += 1;
      }
    }
    return match;
  }

  // Greedy fallback for very large edits: match identical lines in order.
  const positions = new Map<string, number[]>();
  for (let i = 0; i < oldMidLen; i += 1) {
    const content = oldLines[prefix + i]!.content;
    const list = positions.get(content);
    if (list) list.push(prefix + i);
    else positions.set(content, [prefix + i]);
  }
  let cursor = prefix;
  for (let j = 0; j < newMidLen; j += 1) {
    const list = positions.get(newContents[prefix + j]!);
    if (!list) continue;
    const found = list.find((pos) => pos >= cursor);
    if (found !== undefined) {
      match[prefix + j] = found;
      cursor = found + 1;
    }
  }
  return match;
}

/**
 * Encodes edited LF-normalized text back onto a mixed-EOL file while keeping
 * every untouched line's original terminator intact.
 */
export function encodePreservingMixedEol(
  oldRawLines: readonly RawLine[],
  newNormalizedText: string,
  hasBom: boolean,
  defaultEol: '\r\n' | '\n',
): Buffer {
  const newContents = newNormalizedText.replace(/\r\n?/g, '\n').split('\n');
  const matches = matchUnchangedLines(oldRawLines, newContents);
  const lastIndex = newContents.length - 1;
  const result: RawLine[] = new Array(newContents.length);

  for (let j = 0; j < newContents.length; j += 1) {
    const content = newContents[j]!;
    if (j === lastIndex) {
      result[j] = { content, eol: '' };
      continue;
    }
    const matchedOld = matches[j]!;
    const oldEol = matchedOld >= 0 ? oldRawLines[matchedOld]!.eol : '';
    result[j] = { content, eol: oldEol !== '' ? oldEol : defaultEol };
  }
  return encodeRawLines(result, hasBom);
}
