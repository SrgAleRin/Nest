import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { decodeUtf8Normalized, encodeWithBomAndEol, MAX_DIFF_EDIT_BYTES } from '@nest/shared';
import { writeFileAtomically } from '../atomic-file.js';
import { NestError } from '../errors.js';
import { resolveInsideWorkspace } from '../paths.js';
import { git, gitBuffer } from './exec.js';
import { assertRef } from './refs.js';

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

type LineEnding = '\r\n' | '\n' | '\r' | '';

interface RawLine {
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
function encodeRawLines(lines: readonly RawLine[], hasBom: boolean): Buffer {
  const body = Buffer.from(lines.map((line) => line.content + line.eol).join(''), 'utf8');
  return hasBom ? Buffer.concat([UTF8_BOM, body]) : body;
}

/**
 * Dominant line ending for newly inserted lines in a mixed-EOL file.
 * Falls back to `fallback` (the first detected EOL) on a tie or no endings.
 */
function dominantEol(lines: readonly RawLine[], fallback: 'lf' | 'crlf'): '\r\n' | '\n' {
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

export async function readDiffEditFile(cwd: string, filePath: string) {
  const target = await resolveInsideWorkspace(cwd, filePath);
  const info = await lstat(path.resolve(cwd, filePath)).catch(() => null);
  if (!info?.isFile()) {
    throw new NestError('diff_edit_unsupported', 'Only existing regular files can be edited.');
  }
  if (info.size > MAX_DIFF_EDIT_BYTES) throw tooLarge();
  const handle = await open(target, 'r');
  let bytes: Buffer;
  try {
    const buffer = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== info.size) throw staleEdit();
    bytes = buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
  if (bytes.includes(0)) throw unsupportedText();
  const decoded = (() => {
    try {
      return decodeUtf8Normalized(bytes);
    } catch {
      throw unsupportedText();
    }
  })();
  const { text, hasBom, eol } = decoded;
  const consistentEol = bytes.equals(encodeWithBomAndEol(text, hasBom, eol));
  let rawLines: RawLine[] | null = null;
  if (!consistentEol) {
    // Mixed line endings (e.g. CRLF + LF) are supported as long as the bytes
    // round-trip cleanly as UTF-8. Reject anything else so untouched bytes
    // are never silently rewritten.
    const rawDecoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const withoutBom =
      hasBom && rawDecoded.charCodeAt(0) === 0xfeff ? rawDecoded.slice(1) : rawDecoded;
    rawLines = splitRawLines(withoutBom);
    if (!bytes.equals(encodeRawLines(rawLines, hasBom))) throw unsupportedText();
  }
  return {
    target,
    mode: info.mode & 0o777,
    hasBom,
    eol,
    rawLines,
    text,
    fileHash: createHash('sha256').update(bytes).digest('hex'),
  };
}

export async function saveDiffEditFile(
  cwd: string,
  filePath: string,
  expectedHash: string,
  text: string,
): Promise<{ fileHash: string }> {
  const current = await readDiffEditFile(cwd, filePath);
  if (current.fileHash !== expectedHash) throw staleEdit();
  // Nothing changed, so the draft already matches the bytes on disk.
  if (text === current.text) return { fileHash: current.fileHash };
  if (text.includes('\0') || /[\uD800-\uDFFF]/u.test(text)) throw unsupportedText();
  const bytes =
    current.rawLines !== null
      ? encodePreservingMixedEol(
          current.rawLines,
          text,
          current.hasBom,
          dominantEol(current.rawLines, current.eol),
        )
      : encodeWithBomAndEol(text, current.hasBom, current.eol);
  if (bytes.length > MAX_DIFF_EDIT_BYTES) throw tooLarge();
  try {
    await writeFileAtomically(current.target, bytes, current.mode, async () => {
      const latest = await readDiffEditFile(cwd, filePath).catch(() => null);
      if (
        latest?.fileHash !== expectedHash ||
        latest.target !== current.target ||
        latest.mode !== current.mode
      ) {
        throw staleEdit();
      }
    });
  } catch (error) {
    if (error instanceof NestError) throw error;
    throw new NestError('diff_edit_write_failed', `Could not save ${filePath}.`);
  }
  return { fileHash: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Baseline side of an editable diff: the index blob or a blob of the base ref.
 *
 * A path that is absent from that side (a new file, an untracked file, a base
 * ref that does not contain it) reads as an empty document instead of failing:
 * the editor then shows the whole file as one insertion.
 */
export async function readOriginalDiffEditText(
  cwd: string,
  filePath: string,
  spec: { kind: 'index' } | { kind: 'ref'; ref: string },
  oldPath?: string | null,
): Promise<string> {
  const revision = spec.kind === 'index' ? ':0' : assertRef(spec.ref, 'diff edit base ref');
  // A rename keeps its baseline at the source path; the index may still hold
  // the destination, so both candidates are tried before giving up.
  const candidates =
    spec.kind === 'index'
      ? oldPath && oldPath !== filePath
        ? [filePath, oldPath]
        : [filePath]
      : [oldPath ? oldPath : filePath];
  for (const candidate of candidates) {
    const relative = candidate.replace(/\\/g, '/');
    // The boundary check runs before git names the path in a revision.
    await resolveInsideWorkspace(cwd, relative);
    const bytes = await showBlob(cwd, `${revision}:${relative}`);
    if (bytes === null) continue;
    return decodeBaselineText(bytes);
  }
  return '';
}

/** Blob bytes of a revision path, or null when that side has no such object. */
async function showBlob(cwd: string, spec: string): Promise<Buffer | null> {
  // Existence is probed first: a failed `gitBuffer` call reports its stderr as
  // a Buffer, so the missing-object case has no NestError code to match on.
  if (!(await hasObject(cwd, spec))) return null;
  return gitBuffer(cwd, ['show', spec]);
}

/** True when `spec` names an existing object; a missing one is not an error. */
async function hasObject(cwd: string, spec: string): Promise<boolean> {
  try {
    await git(cwd, ['cat-file', '-e', spec]);
    return true;
  } catch (error) {
    if (error instanceof NestError && error.code === 'git_failed') return false;
    throw error;
  }
}

function decodeBaselineText(bytes: Buffer): string {
  if (bytes.includes(0)) throw unsupportedOriginalText();
  // The editable side is capped, so a bigger baseline would not fit the editor.
  if (bytes.length > MAX_DIFF_EDIT_BYTES) throw tooLarge();
  try {
    return decodeUtf8Normalized(bytes).text;
  } catch {
    throw unsupportedOriginalText();
  }
}

function staleEdit(): NestError {
  return new NestError('diff_edit_stale', 'The file changed on disk. Your draft was not saved.');
}

function tooLarge(): NestError {
  return new NestError('diff_edit_too_large', 'The diff editor supports files up to 512 KiB.');
}

function unsupportedText(): NestError {
  return new NestError('diff_edit_unsupported', 'Only UTF-8 text files can be edited.');
}

function unsupportedOriginalText(): NestError {
  return new NestError('diff_edit_unsupported', 'Only UTF-8 text files can be edited.');
}
