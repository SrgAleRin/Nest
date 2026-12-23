import { z } from 'zod';
import { FileEncodingSchema } from './files.js';

/**
 * Merge conflict resolution: the wire contract shared by main, preload and the
 * renderer, plus the pure text helpers both sides agree on.
 *
 * Nothing here touches the filesystem or git. The core service reads the file
 * and the index, builds a {@link ConflictSnapshot}, parses the working file with
 * {@link parseConflictBlocks} and hands the renderer plain data. The renderer
 * edits a draft, replaces block spans with {@link replaceConflictBlocks} and
 * saves the result. Only `git.conflict.stage` touches the index.
 */

export const ConflictOperationSchema = z.enum(['merge', 'rebase', 'cherry-pick', 'revert', 'other']);
export type ConflictOperation = z.infer<typeof ConflictOperationSchema>;

/**
 * What a delegation asks the agent to resolve: every conflicted file, one whole
 * file, or only the conflict blocks the user picked in the editor.
 */
export const ConflictDelegationModeSchema = z.enum(['all', 'file', 'blocks']);
export type ConflictDelegationMode = z.infer<typeof ConflictDelegationModeSchema>;

/**
 * One unmerged index entry of the conflicted path. Stage 1/2/3 are the base,
 * current and incoming sides; stage 0 only appears for a resolved path.
 */
export const ConflictIndexEntrySchema = z.object({
  stage: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
  mode: z.string(),
  oid: z.string(),
});
export type ConflictIndexEntry = z.infer<typeof ConflictIndexEntrySchema>;

/**
 * The part of a snapshot that has to still match before Nest writes or stages.
 * The renderer holds one, core re-reads the file and the index and compares.
 */
export const ConflictSnapshotRefSchema = z.object({
  fileHash: z.string().nullable(),
  indexEntries: z.array(ConflictIndexEntrySchema),
});
export type ConflictSnapshotRef = z.infer<typeof ConflictSnapshotRefSchema>;

export const ConflictSnapshotSchema = z.object({
  taskId: z.string(),
  path: z.string(),
  exists: z.boolean(),
  fileHash: z.string().nullable(),
  /** Line endings and BOM of the working file, restored on save. */
  eol: z.enum(['lf', 'crlf']),
  hasBom: z.boolean(),
  /** Detected encoding of the working file; null when its bytes were not read. */
  encoding: FileEncodingSchema.nullable(),
  indexEntries: z.array(ConflictIndexEntrySchema),
  /** Git still reports the path as unmerged, even when it has no markers left. */
  unmerged: z.boolean(),
  operation: ConflictOperationSchema,
  /** Role labels of the two sides; a rebase labels them instead of "mine". */
  currentRoleLabel: z.string(),
  incomingRoleLabel: z.string(),
});
export type ConflictSnapshot = z.infer<typeof ConflictSnapshotSchema>;

export const ConflictBlockSchema = z.object({
  id: z.string(),
  /** 1-based line of the opening marker. */
  startLine: z.number().int().positive(),
  /** 1-based line of the closing marker, or the last line when it is unclosed. */
  endLine: z.number().int().positive(),
  currentText: z.string(),
  incomingText: z.string(),
  /** Stage 1 text of a `diff3`/`zdiff3` block; null for a two-way conflict. */
  baseText: z.string().nullable(),
  markerLength: z.number().int().min(7),
  currentLabel: z.string().nullable(),
  incomingLabel: z.string().nullable(),
  baseLabel: z.string().nullable(),
  hasBase: z.boolean(),
  /** Nested, unclosed or malformed markers: the block must not be auto-replaced. */
  ambiguous: z.boolean(),
});
export type ConflictBlock = z.infer<typeof ConflictBlockSchema>;

export const ConflictUnsupportedReasonSchema = z.enum([
  'binary',
  'unsupported_encoding',
  'too_large',
  'modify_delete',
  'rename_delete',
  'symlink',
  'submodule',
  'not_unmerged',
  'unreadable',
]);
export type ConflictUnsupportedReason = z.infer<typeof ConflictUnsupportedReasonSchema>;

/**
 * The answer of `git.conflict.read`.
 *
 * Two members share `supported: true`, so a union is used instead of a
 * discriminated one: `unchanged` tells a silent refresh that only the snapshot
 * matches the one the caller already holds, and that no texts or blobs were
 * read. The full read no longer carries `blocks`; the renderer parses its draft
 * itself.
 */
export const ConflictReadResultSchema = z.union([
  z.object({
    supported: z.literal(true),
    unchanged: z.literal(true),
    snapshot: ConflictSnapshotSchema,
  }),
  z.object({
    supported: z.literal(true),
    unchanged: z.literal(false),
    snapshot: ConflictSnapshotSchema,
    /** The working file, decoded and normalized to LF. */
    text: z.string(),
    currentFileText: z.string().nullable(),
    incomingFileText: z.string().nullable(),
    baseFileText: z.string().nullable(),
    markerLength: z.number().int().min(7),
  }),
  z.object({
    supported: z.literal(false),
    snapshot: ConflictSnapshotSchema,
    reason: ConflictUnsupportedReasonSchema,
    message: z.string(),
  }),
]);
export type ConflictReadResult = z.infer<typeof ConflictReadResultSchema>;

export const ConflictSaveResultSchema = z.object({
  snapshot: ConflictSnapshotSchema,
});
export type ConflictSaveResult = z.infer<typeof ConflictSaveResultSchema>;

/**
 * One block as it is sent to an agent: the two sides, the optional base and a
 * limited amount of surrounding context. Block ids and line ranges are the
 * renderer's; the agent edits the file on disk and never sees a path it has to
 * trust from this payload.
 */
export const ConflictDelegateBlockSchema = z.object({
  blockId: z.string().min(1),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  currentText: z.string(),
  incomingText: z.string(),
  baseText: z.string().nullable(),
  contextBefore: z.string(),
  contextAfter: z.string(),
});
export type ConflictDelegateBlock = z.infer<typeof ConflictDelegateBlockSchema>;

export const ConflictDelegateFailureReasonSchema = z.enum([
  'no_active_session',
  'session_not_running',
  'session_belongs_to_another_task',
  'unsupported_harness',
]);
export type ConflictDelegateFailureReason = z.infer<typeof ConflictDelegateFailureReasonSchema>;

export const ConflictDelegateResultSchema = z.object({
  sent: z.boolean(),
  reason: ConflictDelegateFailureReasonSchema.optional(),
  /** The prompt that was handed to the session, so the UI can show it. */
  text: z.string(),
});
export type ConflictDelegateResult = z.infer<typeof ConflictDelegateResultSchema>;

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

/** BOM and line endings of a working file, without decoding it. */
export function detectBomAndEol(bytes: Uint8Array): { hasBom: boolean; eol: 'lf' | 'crlf' } {
  const hasBom =
    bytes.length >= 3 && bytes[0] === UTF8_BOM[0] && bytes[1] === UTF8_BOM[1] && bytes[2] === UTF8_BOM[2];
  let eol: 'lf' | 'crlf' = 'lf';
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0x0a) {
      eol = index > 0 && bytes[index - 1] === 0x0d ? 'crlf' : 'lf';
      break;
    }
  }
  return { hasBom, eol };
}

/**
 * Decodes a working file as UTF-8 and normalizes it to LF so block spans, line
 * numbers and replacements are one shape everywhere. `encodeWithBomAndEol`
 * restores the BOM and the line endings on save. Invalid UTF-8 throws: an
 * unsupported encoding is the caller's reason to report, not to guess bytes.
 */
export function decodeUtf8Normalized(bytes: Uint8Array): {
  text: string;
  hasBom: boolean;
  eol: 'lf' | 'crlf';
} {
  const { hasBom, eol } = detectBomAndEol(bytes);
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const withoutBom = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  return { text: withoutBom.replace(/\r\n?/g, '\n'), hasBom, eol };
}

/** Encodes normalized LF text back to the BOM and line endings of the file. */
export function encodeWithBomAndEol(text: string, hasBom: boolean, eol: 'lf' | 'crlf'): Uint8Array {
  const normalized = text.replace(/\r\n?/g, '\n');
  const body = eol === 'crlf' ? normalized.replace(/\n/g, '\r\n') : normalized;
  const encoded = new TextEncoder().encode(body);
  if (!hasBom) return encoded;
  const withBom = new Uint8Array(encoded.length + 3);
  withBom.set(UTF8_BOM, 0);
  withBom.set(encoded, 3);
  return withBom;
}

export interface ConflictMarkerParseResult {
  blocks: ConflictBlock[];
  /** Any conflict marker line, including a stray one. */
  hasAnyMarkers: boolean;
  /** At least one block cannot be replaced safely automatically. */
  hasAmbiguousMarkers: boolean;
}

const DEFAULT_MARKER_LENGTH = 7;

interface MarkerLine {
  char: '<' | '|' | '=' | '>';
  length: number;
  label: string | null;
}

interface TextLine {
  /** Line without its terminator, so `\r\n` files parse the same as `\n`. */
  body: string;
  start: number;
  /** Offset just past the line terminator. */
  end: number;
}

export interface ConflictMarkerSpan {
  role: 'open' | 'base' | 'separator' | 'close' | 'nested';
  /** Offset of the first character of the marker line. */
  start: number;
  /** Offset just past the marker line and its terminator. */
  end: number;
}

export interface ConflictRange {
  /** The block exactly as `parseConflictBlocks` returns it. */
  block: ConflictBlock;
  /** Offset of the opening marker line; `end` is just past the closing marker line. */
  start: number;
  /** Offset just past the closing marker line and its terminator, or text end when unclosed. */
  end: number;
  /** The closing marker line ended with a newline, so a replacement must too. */
  terminated: boolean;
  /** Text between the opening marker and the base (or separator) marker line. */
  current: { start: number; end: number };
  /** Text between the base and the separator marker line; null without a base. */
  base: { start: number; end: number } | null;
  /** Text between the separator and the closing marker line; to `text.length` when unclosed. */
  incoming: { start: number; end: number };
  /** Every marker line the parser saw inside the block, in file order. */
  markerLines: ConflictMarkerSpan[];
}

export interface ConflictRangesResult {
  ranges: ConflictRange[];
  /** Same 1-based lines as `strayConflictMarkerLines`. */
  strayMarkerLines: number[];
}

type ParsedEntry = ConflictRange;

function markerSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return DEFAULT_MARKER_LENGTH;
  return Math.floor(value);
}

/** A marker line: a run of one marker character, then an optional label. */
function markerAt(line: string, size: number): MarkerLine | null {
  const first = line[0];
  if (first !== '<' && first !== '|' && first !== '=' && first !== '>') return null;
  let length = 0;
  while (line[length] === first) length += 1;
  if (length < size) return null;
  const rest = line.slice(length);
  if (rest.length > 0 && !rest.startsWith(' ')) return null;
  // The separator is always bare; a labelled `=======` is ordinary text.
  if (first === '=' && rest.trim().length > 0) return null;
  const label = rest.trim();
  return { char: first, length, label: label.length > 0 ? label : null };
}

function splitTextLines(text: string): TextLine[] {
  const lines: TextLine[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const stop = newline === -1 ? text.length : newline;
    let end = stop;
    let body = text.slice(start, stop);
    if (body.endsWith('\r')) body = body.slice(0, -1);
    if (newline !== -1) end = newline + 1;
    lines.push({ body, start, end });
    start = end;
  }
  return lines;
}

/** Side text of a block: the exact lines between two markers, with their newline. */
function sideText(lines: TextLine[]): string {
  if (lines.length === 0) return '';
  return `${lines.map((line) => line.body).join('\n')}\n`;
}

/** Parses markers into blocks while keeping the byte offsets a save needs. */
function parseEntries(
  text: string,
  size: number,
): {
  entries: ParsedEntry[];
  hasAnyMarkers: boolean;
  hasAmbiguousMarkers: boolean;
  strayMarkerLines: number[];
} {
  const lines = splitTextLines(text);
  const entries: ParsedEntry[] = [];
  const strayLines = new Set<number>();
  let hasAnyMarkers = false;
  let hasAmbiguousMarkers = false;
  let index = 0;

  while (index < lines.length) {
    const open = markerAt(lines[index]!.body, size);
    if (open === null || open.char !== '<') {
      // A base, separator or closing marker with no opener is broken input.
      if (open !== null) {
        hasAnyMarkers = true;
        hasAmbiguousMarkers = true;
        strayLines.add(index);
      }
      index += 1;
      continue;
    }
    hasAnyMarkers = true;
    const markerLines = [index];

    let separator = -1;
    let base = -1;
    let close = -1;
    let depth = 0;
    let ambiguous = false;
    let cursor = index + 1;
    let closeMarker: MarkerLine | null = null;

    for (; cursor < lines.length; cursor += 1) {
      const nested = markerAt(lines[cursor]!.body, size);
      if (nested === null) continue;
      hasAnyMarkers = true;
      markerLines.push(cursor);
      if (nested.char === '<') {
        // A nested opener means the file was edited by hand; skip its body so
        // the outer block still ends at the right line.
        ambiguous = true;
        depth += 1;
        continue;
      }
      if (nested.char === '>') {
        if (depth > 0) {
          depth -= 1;
          ambiguous = true;
          continue;
        }
        close = cursor;
        closeMarker = nested;
        break;
      }
      if (depth > 0) continue;
      if (nested.char === '|') {
        if (base >= 0 || separator >= 0) {
          ambiguous = true;
          continue;
        }
        if (nested.length !== open.length) ambiguous = true;
        base = cursor;
        continue;
      }
      if (separator >= 0) {
        ambiguous = true;
        continue;
      }
      if (nested.length !== open.length) ambiguous = true;
      separator = cursor;
    }

    const closed = close >= 0;
    if (!closed) ambiguous = true;
    if (separator < 0) ambiguous = true;

    const lastLine = closed ? close : lines.length - 1;
    // A diff3 base marker ends the current side earlier than the separator.
    const currentEnd =
      base >= 0 ? base : separator >= 0 ? separator : closed ? close : lines.length;
    const currentLines = lines.slice(index + 1, Math.max(index + 1, currentEnd));
    const incomingLines = separator >= 0 ? lines.slice(separator + 1, closed ? close : lines.length) : [];
    const baseLines = base >= 0 && separator > base ? lines.slice(base + 1, separator) : [];
    const baseMarker = base >= 0 ? markerAt(lines[base]!.body, size) : null;

    if (ambiguous) {
      hasAmbiguousMarkers = true;
      for (const lineIndex of markerLines) strayLines.add(lineIndex);
    }

    const currentSpan = {
      start: lines[index]!.end,
      end: currentEnd < lines.length ? lines[currentEnd]!.start : text.length,
    };
    const baseSpan =
      base >= 0
        ? {
            start: lines[base]!.end,
            end:
              separator > base
                ? lines[separator]!.start
                : closed
                  ? lines[close]!.start
                  : text.length,
          }
        : null;
    const incomingSpan = {
      start:
        separator >= 0
          ? lines[separator]!.end
          : closed
            ? lines[close]!.start
            : text.length,
      end: closed ? lines[close]!.start : text.length,
    };
    const markerSpans: ConflictMarkerSpan[] = markerLines.map((lineIndex) => ({
      role:
        lineIndex === index
          ? 'open'
          : lineIndex === close
            ? 'close'
            : lineIndex === base
              ? 'base'
              : lineIndex === separator
                ? 'separator'
                : 'nested',
      start: lines[lineIndex]!.start,
      end: lines[lineIndex]!.end,
    }));

    entries.push({
      block: {
        id: `block-${entries.length}`,
        startLine: index + 1,
        endLine: lastLine + 1,
        currentText: sideText(currentLines),
        incomingText: sideText(incomingLines),
        baseText: base >= 0 ? sideText(baseLines) : null,
        markerLength: open.length,
        currentLabel: open.label,
        incomingLabel: closeMarker?.label ?? null,
        baseLabel: baseMarker?.label ?? null,
        hasBase: base >= 0,
        ambiguous,
      },
      start: lines[index]!.start,
      end: closed ? lines[close]!.end : text.length,
      terminated: closed && text[lines[close]!.end - 1] === '\n',
      current: currentSpan,
      base: baseSpan,
      incoming: incomingSpan,
      markerLines: markerSpans,
    });

    index = closed ? close + 1 : lines.length;
  }

  return {
    entries,
    hasAnyMarkers,
    hasAmbiguousMarkers,
    strayMarkerLines: [...strayLines].sort((left, right) => left - right).map((line) => line + 1),
  };
}

/**
 * Parses the conflict markers of a working file.
 *
 * Supports two-way and `diff3`/`zdiff3` blocks, empty sides, several blocks and
 * a file that is already partly resolved. Markers must start a line with at
 * least `markerLength` repeats (git writes seven unless `conflict-marker-size`
 * says otherwise). Nested, unclosed or malformed markers mark the affected
 * block `ambiguous` instead of failing the whole file.
 */
export function parseConflictBlocks(text: string, markerLength?: number): ConflictMarkerParseResult {
  const parsed = parseEntries(text, markerSize(markerLength));
  return {
    blocks: parsed.entries.map((entry) => entry.block),
    hasAnyMarkers: parsed.hasAnyMarkers,
    hasAmbiguousMarkers: parsed.hasAmbiguousMarkers,
  };
}

/**
 * Parses conflict markers with the byte offsets the editor decorations and
 * block navigation need. Blocks are exactly the ones `parseConflictBlocks`
 * returns; stray lines match `strayConflictMarkerLines`.
 */
export function parseConflictRanges(text: string, markerLength?: number): ConflictRangesResult {
  const parsed = parseEntries(text, markerSize(markerLength));
  return {
    ranges: parsed.entries,
    strayMarkerLines: parsed.strayMarkerLines,
  };
}

/** True when the text still carries a conflict marker line. */
export function hasConflictMarkers(text: string, markerLength?: number): boolean {
  return parseEntries(text, markerSize(markerLength)).hasAnyMarkers;
}

/**
 * 1-based lines of conflict markers that belong to no parsed block.
 *
 * A marker line inside a well-formed block is not stray. An unclosed opener, a
 * lone separator/base/closing marker and every marker line of an ambiguous
 * block (one the parser refuses to replace automatically) are stray.
 */
export function strayConflictMarkerLines(text: string, markerLength?: number): number[] {
  return parseEntries(text, markerSize(markerLength)).strayMarkerLines;
}

export type ConflictBlockReplacementResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

/**
 * Replaces whole blocks of one revision of a file. Ids address blocks of the
 * current parse only, so the caller has to re-check its snapshot before saving.
 * An empty replacement deletes the block, which is how "accept neither side"
 * is expressed.
 */
export function replaceConflictBlocks(
  text: string,
  replacements: ReadonlyArray<{ blockId: string; replacement: string }>,
  markerLength?: number,
): ConflictBlockReplacementResult {
  const parsed = parseEntries(text, markerSize(markerLength));
  const byId = new Map(parsed.entries.map((entry) => [entry.block.id, entry]));
  const values = new Map<string, string>();
  const chosen: ParsedEntry[] = [];

  for (const item of replacements) {
    if (values.has(item.blockId)) {
      return { ok: false, error: `conflict block ${item.blockId} appears more than once` };
    }
    const entry = byId.get(item.blockId);
    if (entry === undefined) {
      return { ok: false, error: `unknown conflict block ${item.blockId}` };
    }
    if (entry.block.ambiguous) {
      return { ok: false, error: `conflict block ${item.blockId} has ambiguous markers` };
    }
    values.set(item.blockId, item.replacement);
    chosen.push(entry);
  }

  // Right to left, so the offsets of the blocks still to replace stay valid.
  chosen.sort((left, right) => right.start - left.start);
  let result = text;
  for (const entry of chosen) {
    const replacement = values.get(entry.block.id) ?? '';
    const needsNewline = entry.terminated && replacement.length > 0 && !replacement.endsWith('\n');
    const body = needsNewline ? `${replacement}\n` : replacement;
    result = result.slice(0, entry.start) + body + result.slice(entry.end);
  }
  return { ok: true, text: result };
}

/**
 * Drops raw control characters before text goes into a terminal: the escape
 * byte and its friends become terminal commands, so an agent or a file must
 * never be able to smuggle them into a PTY. Tab, newline and carriage return
 * stay, because the prompt itself is multi-line.
 */
export function sanitizeTerminalText(input: string): string {
  let output = '';
  for (const char of input) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      output += char;
      continue;
    }
    if (code < 0x20 || code === 0x7f) continue;
    output += char;
  }
  return output;
}

export interface ConflictDelegationPromptInput {
  mode: ConflictDelegationMode;
  /** Repository-relative paths of conflicted files. One path for 'file'/'blocks'; one or more for 'all'. */
  paths: readonly string[];
  /** Active git operation (merge, rebase, cherry-pick, revert, other). */
  operation?: ConflictOperation;
  instruction?: string;
  /** Only used when mode === 'blocks'. */
  blocks?: readonly ConflictDelegateBlock[];
}

/** Fenced content that cannot close the fence it sits in. */
function fenced(text: string): string[] {
  const safe = sanitizeTerminalText(text)
    .split('\n')
    .map((line) => (line.startsWith('```') ? `\u200b${line}` : line))
    .join('\n');
  return ['```text', safe.replace(/\n$/, ''), '```'];
}

/**
 * Which side of the markers the agent is looking at. A rebase is the one
 * operation where "ours" is not the branch the user is on, so the roles have to
 * be spelled out instead of left to the marker labels.
 */
const OPERATION_CONTEXT: Record<ConflictOperation, string> = {
  merge: 'This is a git merge. "Current" is HEAD and "Incoming" is the branch being merged.',
  rebase:
    'This is a git rebase. "Current" is the branch being rebased onto (the upstream) and "Incoming" is the commit being replayed.',
  'cherry-pick':
    'This is a git cherry-pick. "Current" is HEAD and "Incoming" is the cherry-picked commit.',
  revert: 'This is a git revert. "Current" is HEAD and "Incoming" is the reverted commit.',
  other: 'This workspace has unresolved merge conflicts.',
};

const OPENING_LINE: Record<ConflictDelegationMode, string> = {
  all: 'Resolve all merge conflicts in the listed files in this Nest workspace.',
  file: 'Resolve all merge conflicts in the specified file in this Nest workspace.',
  blocks:
    'Resolve only the selected merge conflict blocks in the specified file in this Nest workspace.',
};

/**
 * Builds the prompt that hands conflicts to the agent session of the task.
 *
 * The agent edits the working files itself: no file body travels in the prompt
 * and no answer comes back, so the prompt has to be explicit about editing and
 * about never touching the index or the sequencer. Only `mode: 'blocks'` sends
 * text, and only the blocks the user selected. Every dynamic string goes
 * through {@link sanitizeTerminalText} first.
 */
export function formatConflictDelegationPrompt(input: ConflictDelegationPromptInput): string {
  const clean = sanitizeTerminalText;
  const paths = input.paths.map((path) => clean(path));
  const lines: string[] = [];

  lines.push(OPERATION_CONTEXT[input.operation ?? 'other']);
  lines.push('');
  lines.push(OPENING_LINE[input.mode]);
  lines.push('');
  lines.push('Rules:');
  lines.push(
    '- Edit and save the conflicted file(s) directly on disk. Do NOT just advise, explain, or output replacement snippets without applying them.',
  );
  lines.push(
    '- Remove all conflict markers ("<<<<<<<", "=======", ">>>>>>>") from every resolved region and preserve surrounding code and formatting.',
  );
  lines.push(
    '- Do NOT run git add, git commit, git merge/rebase/cherry-pick/revert --continue/--abort, git checkout, git reset, git restore, or git push. Leave all edited files unstaged so the user can review them and stage/continue manually.',
  );
  lines.push(
    '- You may read any files in the workspace and run read-only git commands (git status, git diff, git log, git show) to understand both sides.',
  );
  lines.push('- After editing, briefly summarize what you changed in each file.');
  if (input.mode === 'blocks') {
    lines.push(
      '- Modify only the selected conflict block(s) listed below; leave any other conflict blocks in the file untouched.',
    );
  }
  lines.push('');

  if (input.mode === 'all') {
    lines.push(`Conflicted files (${paths.length}):`);
    for (const path of paths) lines.push(`- ${path}`);
    lines.push('');
    lines.push('File contents are not included; read each file directly in the workspace.');
  } else {
    lines.push(`File: ${paths[0] ?? ''}`);
    if (input.mode === 'file') {
      lines.push('File contents are not included; read the file directly in the workspace.');
    } else {
      for (const block of input.blocks ?? []) {
        lines.push('');
        lines.push(`Block ${clean(block.blockId)} (lines ${block.startLine}-${block.endLine})`);
        if (block.contextBefore.length > 0) {
          lines.push('Context before:');
          lines.push(...fenced(block.contextBefore));
        }
        lines.push('Current side:');
        lines.push(...fenced(block.currentText));
        lines.push('Incoming side:');
        lines.push(...fenced(block.incomingText));
        if (block.baseText !== null) {
          lines.push('Base (common ancestor):');
          lines.push(...fenced(block.baseText));
        }
        if (block.contextAfter.length > 0) {
          lines.push('Context after:');
          lines.push(...fenced(block.contextAfter));
        }
      }
    }
  }

  const instruction = input.instruction === undefined ? '' : clean(input.instruction).trim();
  if (instruction.length > 0) {
    lines.push('');
    lines.push('Additional instructions:');
    lines.push(instruction);
  }

  return lines.join('\n');
}
