import { z } from 'zod';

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

export const ConflictReadResultSchema = z.discriminatedUnion('supported', [
  z.object({
    supported: z.literal(true),
    snapshot: ConflictSnapshotSchema,
    /** The working file, decoded and normalized to LF. */
    text: z.string(),
    blocks: z.array(ConflictBlockSchema),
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
 * renderer's; the agent returns ids only and never offsets or paths.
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

interface ParsedEntry {
  block: ConflictBlock;
  /** Offset of the opening marker line. */
  start: number;
  /** Offset just past the closing marker line and its terminator. */
  end: number;
  /** The closing marker line ended with a newline, so a replacement must too. */
  terminated: boolean;
}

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
): { entries: ParsedEntry[]; hasAnyMarkers: boolean; hasAmbiguousMarkers: boolean } {
  const lines = splitTextLines(text);
  const entries: ParsedEntry[] = [];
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
      }
      index += 1;
      continue;
    }
    hasAnyMarkers = true;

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

    if (ambiguous) hasAmbiguousMarkers = true;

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
    });

    index = closed ? close + 1 : lines.length;
  }

  return { entries, hasAnyMarkers, hasAmbiguousMarkers };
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

/** True when the text still carries a conflict marker line. */
export function hasConflictMarkers(text: string, markerLength?: number): boolean {
  return parseEntries(text, markerSize(markerLength)).hasAnyMarkers;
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

export interface ProposalExpectation {
  requestId: string;
  mode: 'blocks' | 'file';
  /**
   * Blocks the request asked for. Omitted means the request did not restrict
   * the ids; an id outside the list is always rejected.
   */
  selectedBlockIds?: readonly string[];
  markerLength?: number;
}

export type ProposalValidationResult =
  | { ok: true; mode: 'blocks'; blocks: Array<{ blockId: string; replacement: string }> }
  | { ok: true; mode: 'file'; replacementText: string }
  | { ok: false; error: string };

/** A rejected proposal keeps the agent's whole answer out of memory. */
const MAX_PROPOSAL_CHARS = 2_000_000;

/** Strips an optional ```` ```json ... ``` ```` wrapper around the answer. */
function stripCodeFence(value: string): string {
  const fenced = /^```[\w-]*\s*\n([\s\S]*?)\n?```$/;
  const match = fenced.exec(value);
  if (match === null) return value;
  return (match[1] ?? '').trim();
}

function shortId(value: string): string {
  return sanitizeTerminalText(value).slice(0, 80);
}

/**
 * Validates an agent proposal against the request that produced it.
 *
 * The agent never sends paths or offsets: it answers with block ids of the
 * request, or with a whole replacement text. Every check here is about the
 * answer alone, so a caller can run it before touching the draft.
 */
export function parseAndValidateProposal(
  rawJson: string,
  expected: ProposalExpectation,
): ProposalValidationResult {
  if (rawJson.length > MAX_PROPOSAL_CHARS) {
    return { ok: false, error: `proposal is larger than ${MAX_PROPOSAL_CHARS} characters` };
  }
  const trimmed = stripCodeFence(rawJson.trim());
  if (trimmed.length === 0) return { ok: false, error: 'proposal is empty' };

  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'proposal is not valid JSON' };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, error: 'proposal must be a JSON object' };
  }

  const record = payload as Record<string, unknown>;
  const requestId = record['requestId'];
  if (typeof requestId !== 'string' || requestId !== expected.requestId) {
    return { ok: false, error: 'proposal requestId does not match this request' };
  }

  const size = markerSize(expected.markerLength);

  if (expected.mode === 'file') {
    const replacement = record['replacementText'];
    if (typeof replacement !== 'string') {
      return { ok: false, error: 'a whole-file proposal needs a replacementText string' };
    }
    if (hasConflictMarkers(replacement, size)) {
      return { ok: false, error: 'replacementText still contains conflict markers' };
    }
    return { ok: true, mode: 'file', replacementText: replacement };
  }

  const rawBlocks = record['blocks'];
  if (!Array.isArray(rawBlocks)) {
    return { ok: false, error: 'a block proposal needs a blocks array' };
  }
  const allowed = expected.selectedBlockIds === undefined ? null : new Set(expected.selectedBlockIds);
  const blocks: Array<{ blockId: string; replacement: string }> = [];
  const seen = new Set<string>();

  for (const item of rawBlocks) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, error: 'every block needs a blockId and a replacement' };
    }
    const entry = item as Record<string, unknown>;
    const blockId = entry['blockId'];
    const replacement = entry['replacement'];
    if (typeof blockId !== 'string' || blockId.length === 0) {
      return { ok: false, error: 'every block needs a blockId string' };
    }
    if (typeof replacement !== 'string') {
      return { ok: false, error: `block ${shortId(blockId)} needs a replacement string` };
    }
    if (seen.has(blockId)) {
      return { ok: false, error: `block ${shortId(blockId)} appears more than once` };
    }
    if (allowed !== null && !allowed.has(blockId)) {
      return { ok: false, error: `block ${shortId(blockId)} was not part of the request` };
    }
    if (hasConflictMarkers(replacement, size)) {
      return { ok: false, error: `replacement for ${shortId(blockId)} still contains conflict markers` };
    }
    seen.add(blockId);
    blocks.push({ blockId, replacement });
  }

  return { ok: true, mode: 'blocks', blocks };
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
  requestId: string;
  path: string;
  mode: 'blocks' | 'file';
  instruction?: string;
  blocks?: ConflictDelegateBlock[];
  fileText?: string;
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
 * Builds the prompt that hands a conflict to the agent session of the task.
 *
 * It asks for a single JSON object and forbids both editing files and running
 * git commands that change state: an existing CLI session can still write to
 * the worktree, so Nest only applies what it parsed itself. All file content
 * goes through {@link sanitizeTerminalText} first.
 */
export function formatConflictDelegationPrompt(input: ConflictDelegationPromptInput): string {
  const clean = sanitizeTerminalText;
  const requestId = clean(input.requestId);
  const blocks = input.blocks ?? [];
  const lines: string[] = [];

  lines.push(
    input.mode === 'file'
      ? 'You are helping resolve one merge conflict. The whole conflicted file follows.'
      : 'You are helping resolve one merge conflict. Only the selected conflict blocks follow.',
  );
  lines.push('');
  lines.push('Rules:');
  lines.push('- Reply with ONE JSON object and nothing else: no prose, no markdown, no code fence.');
  lines.push('- Do not edit, create or delete working files, and do not stage anything yourself.');
  lines.push('- Do not run git commands that change state (merge, rebase, add, commit, checkout,');
  lines.push('  reset, restore, stash). Reading is fine.');
  lines.push('- Resolve only what was sent. Keep the surrounding code and its indentation style.');
  lines.push('- Do not return conflict markers ("<<<<<<<", "=======", ">>>>>>>") in your answer.');
  lines.push('');
  lines.push(`Request id: ${requestId}`);
  lines.push(`Path: ${clean(input.path)}`);
  lines.push('');

  if (input.mode === 'file') {
    lines.push('Reply with exactly this shape, with the complete resolved file in replacementText:');
    lines.push(`{ "requestId": ${JSON.stringify(requestId)}, "replacementText": "<resolved file>" }`);
  } else {
    lines.push('Reply with exactly this shape, one entry per block id you were given:');
    lines.push(
      `{ "requestId": ${JSON.stringify(requestId)}, "blocks": [ { "blockId": "block-0", "replacement": "<resolved text>" } ] }`,
    );
    lines.push('An empty replacement string means the block disappears from the file.');
  }

  const instruction = input.instruction === undefined ? '' : clean(input.instruction).trim();
  if (instruction.length > 0) {
    lines.push('');
    lines.push('What the user wants:');
    lines.push(instruction);
  }

  if (input.mode === 'file') {
    lines.push('');
    lines.push('Current file (conflict markers included):');
    lines.push(...fenced(input.fileText ?? ''));
    return lines.join('\n');
  }

  for (const block of blocks) {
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
  return lines.join('\n');
}
