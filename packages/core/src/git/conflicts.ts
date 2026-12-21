import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_ENCODING_SNIFF_BYTES,
  decodeUtf8Normalized,
  detectBomAndEol,
  detectFileEncoding,
  encodeWithBomAndEol,
  hasConflictMarkers,
  parseConflictBlocks,
} from '@nest/shared';
import type {
  ConflictBlock,
  ConflictIndexEntry,
  ConflictOperation,
  ConflictReadResult,
  ConflictSaveResult,
  ConflictSnapshot,
  ConflictSnapshotRef,
  ConflictUnsupportedReason,
  NestEvent,
} from '@nest/shared';
import { NestError } from '../errors.js';
import { writeFileAtomically } from '../atomic-file.js';
import { resolveInsideWorkspace } from '../paths.js';
import { dominantEol, encodePreservingMixedEol, encodeRawLines, splitRawLines } from './eol.js';
import { git, gitBuffer, gitRead, gitReadOrNull } from './exec.js';

/**
 * Merge conflict resolution for the conflict editor.
 *
 * Git and the working file are the only source of truth. The unmerged state and
 * the three sides come from the index entries of exactly one path (stage 1 is
 * base, 2 current, 3 incoming); the blocks come from the working file, because
 * the user may already have resolved part of it in another editor.
 *
 * Two rules shape every function here:
 *
 * - A path is a literal. Every git argument is passed as an array element after
 *   `--`, so a name with spaces, quotes or Cyrillic never turns into a pathspec
 *   expression, and `-z` keeps the output unambiguous.
 * - A write is guarded by a snapshot. Before saving or staging, the file hash
 *   and the index entries are read again; if either moved, the caller gets
 *   `conflict_stale_snapshot` instead of a write over somebody else's edit.
 *
 * Only `stageConflict` touches the index, and only for the one path it was
 * given: saving a draft leaves the file unmerged on purpose, so the user keeps
 * seeing it in the Conflicts list until they say it is resolved.
 */

/** A conflict larger than this is not text somebody edits in a panel. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Git's own binary probe: a NUL byte in the first few kilobytes. */
const BINARY_CHECK_BYTES = 8000;
/** What git writes when `conflict-marker-size` says nothing useful. */
const DEFAULT_MARKER_LENGTH = 7;
/** The shared contract does not describe shorter markers. */
const MIN_MARKER_LENGTH = 7;
/** Mode of a new file when the original one could not be stat'ed. */
const DEFAULT_FILE_MODE = 0o644;

/** Git dir entries that tell which operation is in progress. */
const OPERATION_MARKERS = [
  'MERGE_HEAD',
  'REBASE_HEAD',
  'rebase-merge',
  'rebase-apply',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
] as const;
/** Stage numbers of an unmerged path: base, current and incoming. */
const STAGE_BASE = 1;
const STAGE_CURRENT = 2;
const STAGE_INCOMING = 3;

export interface ConflictOperationInfo {
  operation: ConflictOperation;
  currentRoleLabel: string;
  incomingRoleLabel: string;
}

/**
 * Role labels per operation. A rebase is never "my branch": both sides are
 * commits being replayed, so the labels name the direction instead.
 */
function roleLabels(operation: ConflictOperation): Omit<ConflictOperationInfo, 'operation'> {
  switch (operation) {
    case 'rebase':
      return {
        currentRoleLabel: 'Current (onto / upstream)',
        incomingRoleLabel: 'Incoming (rebased commit)',
      };
    case 'merge':
      return { currentRoleLabel: 'Current (HEAD)', incomingRoleLabel: 'Incoming (merged)' };
    case 'cherry-pick':
      return { currentRoleLabel: 'Current (HEAD)', incomingRoleLabel: 'Incoming (cherry-picked)' };
    case 'revert':
      return { currentRoleLabel: 'Current (HEAD)', incomingRoleLabel: 'Incoming (reverted)' };
    case 'other':
      return { currentRoleLabel: 'Current', incomingRoleLabel: 'Incoming' };
  }
}

/**
 * The git dir of `cwd`, resolved without a child process where possible.
 *
 * A normal checkout has a `.git` directory; a linked worktree has a `.git` file
 * holding `gitdir: <path>`. Reading that file is what git does itself, and it
 * costs no child process, which matters because every conflict read, save and
 * stage asks for the state of the operation. Only when `.git` is absent or
 * unparseable (a subdirectory of the workspace, or a `GIT_DIR` override) does
 * git get asked for the answer.
 */
async function resolveGitDirFast(cwd: string): Promise<string | null> {
  const dotGit = path.join(cwd, '.git');
  try {
    const link = await lstat(dotGit);
    if (link.isDirectory()) return dotGit;
    if (link.isFile()) {
      const content = await readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      const target = match?.[1]?.trim();
      if (target) {
        const dir = path.resolve(cwd, target);
        const exists = await stat(dir).then(
          (info) => info.isDirectory(),
          () => false,
        );
        if (exists) return dir;
      }
    }
  } catch {
    // Missing `.git`: fall through to git, which also knows about `GIT_DIR`.
  }
  const raw = await gitReadOrNull(cwd, ['rev-parse', '--absolute-git-dir']);
  const dir = raw?.trim();
  return dir ? path.resolve(cwd, dir) : null;
}

/**
 * Which operation left the workspace unmerged, read from the git dir.
 *
 * A rebase wins over a merge, because a rebase of a merge commit has both
 * `MERGE_HEAD` and its own state directory.
 *
 * `REBASE_HEAD` alone is not a rebase in progress: Git keeps it after a rebase
 * that stopped on a conflict was continued, so only the state directory of a
 * rebase that is really open counts.
 */
export async function detectOperation(cwd: string): Promise<ConflictOperationInfo> {
  const gitDir = await resolveGitDirFast(cwd);
  if (gitDir === null) return { operation: 'other', ...roleLabels('other') };
  const present = new Set<string>();
  for (const marker of OPERATION_MARKERS) {
    if (existsSync(path.join(gitDir, marker))) present.add(marker);
  }

  const operation: ConflictOperation =
    present.has('rebase-merge') || present.has('rebase-apply')
      ? 'rebase'
      : present.has('CHERRY_PICK_HEAD')
        ? 'cherry-pick'
        : present.has('REVERT_HEAD')
          ? 'revert'
          : present.has('MERGE_HEAD')
            ? 'merge'
            : 'other';

  return { operation, ...roleLabels(operation) };
}

/** Git paths are always written with forward slashes, including on Windows. */
function toGitPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, BINARY_CHECK_BYTES).includes(0);
}

/** Parses `<mode> <oid> <stage>\t<path>\0` records of `git ls-files --stage`. */
function parseStageRecords(raw: string): ConflictIndexEntry[] {
  const entries: ConflictIndexEntry[] = [];
  for (const record of raw.split('\0')) {
    if (record.length === 0) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, oid, stage] = record.slice(0, tab).split(' ');
    if (mode === undefined || oid === undefined || stage === undefined) continue;
    const number = Number(stage);
    if (number !== 0 && number !== 1 && number !== 2 && number !== 3) continue;
    entries.push({ stage: number, mode, oid });
  }
  // A stable order makes the snapshot comparable with the one the renderer holds.
  return entries.sort((left, right) => left.stage - right.stage);
}

/** Index entries of exactly one path; `--` keeps the name out of pathspec syntax. */
async function readIndexEntries(cwd: string, gitPath: string): Promise<ConflictIndexEntry[]> {
  const { stdout } = await gitRead(cwd, ['ls-files', '--stage', '-z', '--', gitPath]);
  return parseStageRecords(stdout);
}

/**
 * `conflict-marker-size` of the path, or the default.
 *
 * The attribute is read from git rather than from the working file, because the
 * attribute can be set per path and git is what wrote the markers. A value
 * below the contract's minimum, `unset` or `unspecified` all mean seven.
 */
async function readMarkerLength(cwd: string, gitPath: string): Promise<number> {
  const { stdout } = await gitRead(cwd, [
    'check-attr',
    '-z',
    'conflict-marker-size',
    '--',
    gitPath,
  ]);
  // `<path>\0<attribute>\0<value>\0`
  const value = stdout.split('\0')[2];
  if (value === undefined || !/^\d+$/.test(value)) return DEFAULT_MARKER_LENGTH;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= MIN_MARKER_LENGTH ? size : DEFAULT_MARKER_LENGTH;
}

interface WorkingFile {
  exists: boolean;
  /** The path itself is a link, whatever the index says about its mode. */
  symlink: boolean;
  size: number;
  mode: number;
  /** Bytes of the file, or null when it is missing, too large or unreadable. */
  bytes: Buffer | null;
  hash: string | null;
  hasBom: boolean;
  eol: 'lf' | 'crlf';
}

const MISSING_WORKING_FILE: WorkingFile = {
  exists: false,
  symlink: false,
  size: 0,
  mode: DEFAULT_FILE_MODE,
  bytes: null,
  hash: null,
  hasBom: false,
  eol: 'lf',
};

/**
 * The working file of a conflict.
 *
 * `lexicalPath` is the path as the renderer named it, which is what an `lstat`
 * has to see to notice that the entry itself is a link; `resolvedPath` is the
 * physical path `resolveInsideWorkspace` already approved, which is what is
 * read. Nothing is read for a file above the size limit: the reason to report
 * is `too_large`, not a two-hundred-megabyte allocation.
 */
async function readWorkingFile(lexicalPath: string, resolvedPath: string): Promise<WorkingFile> {
  const link = await lstat(lexicalPath).catch(() => null);
  if (link === null) return MISSING_WORKING_FILE;
  if (link.isSymbolicLink()) {
    return { ...MISSING_WORKING_FILE, exists: true, symlink: true, size: link.size };
  }

  const info = await stat(resolvedPath).catch(() => null);
  if (info === null) return MISSING_WORKING_FILE;
  if (!info.isFile()) return { ...MISSING_WORKING_FILE, exists: true };

  const mode = info.mode & 0o777 || DEFAULT_FILE_MODE;
  if (info.size > MAX_FILE_BYTES) {
    return { ...MISSING_WORKING_FILE, exists: true, size: info.size, mode };
  }

  const bytes = await readFile(resolvedPath).catch(() => null);
  if (bytes === null) {
    return { ...MISSING_WORKING_FILE, exists: true, size: info.size, mode };
  }
  const { hasBom, eol } = detectBomAndEol(bytes);
  return {
    exists: true,
    symlink: false,
    size: bytes.byteLength,
    mode,
    bytes,
    hash: hashBytes(bytes),
    hasBom,
    eol,
  };
}

/**
 * Side text of an unmerged stage, read from the object database.
 *
 * A blob is returned as null when it cannot be shown in a text editor: too
 * large, binary or not valid UTF-8. The caller still has the working file, so
 * one unreadable side never fails the read.
 */
async function readSingleSideText(cwd: string, oid: string): Promise<string | null> {
  const bytes = await gitBuffer(cwd, ['cat-file', '-p', oid], { noOptionalLocks: true });
  return sideTextFromBytes(bytes);
}

/** Bytes of one blob as editor text, or null when it is not editable text. */
function sideTextFromBytes(bytes: Buffer): string | null {
  if (bytes.byteLength > MAX_FILE_BYTES) return null;
  if (isBinary(bytes)) return null;
  try {
    return decodeUtf8Normalized(bytes).text;
  } catch {
    return null;
  }
}

/**
 * Walks the strict `<oid> <type> <size>\n<bytes>\n` records of `cat-file --batch`
 * by byte offsets. The stream is never decoded as a whole, because one side may
 * be binary or in another encoding while the other two are valid UTF-8.
 */
function parseBatchSides(
  output: Buffer,
  requested: readonly string[],
  texts: Map<string, string | null>,
): boolean {
  let cursor = 0;
  for (const oid of requested) {
    if (cursor >= output.byteLength) return false;
    const newline = output.indexOf(0x0a, cursor);
    if (newline < 0) return false;
    const header = output.subarray(cursor, newline).toString('utf8');
    cursor = newline + 1;
    if (header.endsWith(' missing')) {
      texts.set(oid, null);
      continue;
    }
    const [echoed, type, sizeText] = header.split(' ');
    const size = Number(sizeText);
    if (echoed === undefined || type === undefined || !Number.isSafeInteger(size) || size < 0) {
      return false;
    }
    if (cursor + size > output.byteLength) return false;
    const bytes = output.subarray(cursor, cursor + size);
    // Git ends every record with a newline after the object bytes.
    cursor += size + 1;
    texts.set(oid, type === 'blob' ? sideTextFromBytes(bytes) : null);
  }
  return true;
}

/**
 * Side texts of several stages in one `git cat-file --batch` child. Undefined
 * oids (a missing side, e.g. the base of an add/add) answer null without being
 * asked for, and a malformed batch stream falls back to one child per oid so a
 * quirk in git's output can never break a read.
 */
async function readSideTexts(
  cwd: string,
  oids: readonly (string | undefined)[],
): Promise<(string | null)[]> {
  const unique: string[] = [];
  for (const oid of oids) {
    if (oid !== undefined && !unique.includes(oid)) unique.push(oid);
  }
  if (unique.length === 0) return oids.map(() => null);

  const texts = new Map<string, string | null>();
  let parsed = false;
  try {
    const output = await gitBuffer(cwd, ['cat-file', '--batch'], {
      input: unique.map((oid) => `${oid}\n`).join(''),
      noOptionalLocks: true,
    });
    parsed = parseBatchSides(output, unique, texts);
  } catch {
    parsed = false;
  }
  if (!parsed) {
    const singles = await Promise.all(unique.map((oid) => readSingleSideText(cwd, oid)));
    unique.forEach((oid, index) => texts.set(oid, singles[index] ?? null));
  }
  return oids.map((oid) => (oid === undefined ? null : (texts.get(oid) ?? null)));
}

interface ConflictState {
  resolvedPath: string;
  gitPath: string;
  snapshot: ConflictSnapshot;
  working: WorkingFile;
  markerLength: number;
}

/**
 * Everything a read, a save and a stage have to agree on: the snapshot the
 * renderer holds, the working file behind it and the marker size of the path.
 *
 * `includeMarkerLength` is off for a save, which writes the draft and never
 * looks at markers, so it saves a `git check-attr` child per write.
 */
async function readState(
  cwd: string,
  taskId: string,
  filePath: string,
  options: { includeMarkerLength?: boolean } = {},
): Promise<ConflictState> {
  // The boundary check comes first and runs before any disk or git access, so a
  // link inside the workspace cannot pull a read or a write outside it.
  const resolvedPath = await resolveInsideWorkspace(cwd, filePath);
  const gitPath = toGitPath(filePath);
  const [indexEntries, markerLength, operation, working] = await Promise.all([
    readIndexEntries(cwd, gitPath),
    options.includeMarkerLength === false
      ? Promise.resolve(DEFAULT_MARKER_LENGTH)
      : readMarkerLength(cwd, gitPath),
    detectOperation(cwd),
    readWorkingFile(path.resolve(cwd, filePath), resolvedPath),
  ]);

  const snapshot: ConflictSnapshot = {
    taskId,
    path: filePath,
    exists: working.exists,
    fileHash: working.hash,
    eol: working.eol,
    hasBom: working.hasBom,
    encoding:
      working.bytes === null
        ? null
        : detectFileEncoding(working.bytes.subarray(0, MAX_ENCODING_SNIFF_BYTES)),
    indexEntries,
    unmerged: indexEntries.some((entry) => entry.stage > 0),
    operation: operation.operation,
    currentRoleLabel: operation.currentRoleLabel,
    incomingRoleLabel: operation.incomingRoleLabel,
  };

  return { resolvedPath, gitPath, snapshot, working, markerLength };
}

function unsupported(
  snapshot: ConflictSnapshot,
  reason: ConflictUnsupportedReason,
  message: string,
): ConflictReadResult {
  return { supported: false, snapshot, reason, message };
}

/**
 * Name of the "one side is gone" case. A rename/delete conflict is reported by
 * `git status` with a rename letter; everything else is a modify/delete.
 */
async function missingSideReason(cwd: string, gitPath: string): Promise<ConflictUnsupportedReason> {
  const { stdout } = await gitRead(cwd, ['status', '--porcelain=v1', '-z', '--', gitPath]);
  const record = stdout.split('\0').find((entry) => entry.length > 2);
  if (record === undefined) return 'modify_delete';
  return record.charAt(0) === 'R' || record.charAt(1) === 'R' ? 'rename_delete' : 'modify_delete';
}

/**
 * Reads one conflicted path for the editor.
 *
 * The unsupported cases are checked in a fixed order, so the first reason a
 * caller sees is the most specific one: an unmerged symlink is reported as a
 * symlink even though its mode also rules out a text editor.
 */
export async function readConflict(
  cwd: string,
  taskId: string,
  filePath: string,
): Promise<ConflictReadResult> {
  const state = await readState(cwd, taskId, filePath);
  const { snapshot, working } = state;

  if (!snapshot.unmerged) {
    return unsupported(snapshot, 'not_unmerged', `${filePath} has no unmerged index entries.`);
  }
  if (working.symlink || snapshot.indexEntries.some((entry) => entry.mode === '120000')) {
    return unsupported(
      snapshot,
      'symlink',
      `${filePath} is a symbolic link, so it has to be resolved in a terminal.`,
    );
  }
  if (snapshot.indexEntries.some((entry) => entry.mode === '160000')) {
    return unsupported(
      snapshot,
      'submodule',
      `${filePath} is a submodule conflict, so it has to be resolved in a terminal.`,
    );
  }

  const currentOid = snapshot.indexEntries.find((entry) => entry.stage === STAGE_CURRENT)?.oid;
  const incomingOid = snapshot.indexEntries.find((entry) => entry.stage === STAGE_INCOMING)?.oid;
  if (!working.exists || currentOid === undefined || incomingOid === undefined) {
    const reason = await missingSideReason(cwd, state.gitPath);
    return unsupported(
      snapshot,
      reason,
      `One side of ${filePath} is gone, so the conflict has to be resolved in a terminal.`,
    );
  }

  if (working.bytes === null) {
    // The file exists but could not be read: either it is above the limit or the
    // read itself failed, and both are reported as an unreadable conflict.
    if (working.size > MAX_FILE_BYTES) {
      return unsupported(
        snapshot,
        'too_large',
        `${filePath} is larger than ${MAX_FILE_BYTES} bytes, so it is not opened in the editor.`,
      );
    }
    return unsupported(snapshot, 'unreadable', `${filePath} could not be read from disk.`);
  }
  if (isBinary(working.bytes)) {
    return unsupported(
      snapshot,
      'binary',
      `${filePath} is a binary file, so it has no conflict markers to resolve.`,
    );
  }

  let text: string;
  try {
    text = decodeUtf8Normalized(working.bytes).text;
  } catch {
    return unsupported(
      snapshot,
      'unsupported_encoding',
      `${filePath} is not valid UTF-8, so it cannot be edited here.`,
    );
  }

  // The blocks come from the working file, not from the three sides: the user
  // may already have resolved part of it, and the ids must address what is on
  // screen.
  const blocks: ConflictBlock[] = parseConflictBlocks(text, state.markerLength).blocks;
  const [currentFileText = null, incomingFileText = null, baseFileText = null] =
    await readSideTexts(cwd, [
      currentOid,
      incomingOid,
      snapshot.indexEntries.find((entry) => entry.stage === STAGE_BASE)?.oid,
    ]);

  return {
    supported: true,
    snapshot,
    text,
    blocks,
    currentFileText,
    incomingFileText,
    baseFileText,
    markerLength: state.markerLength,
  };
}

function staleSnapshot(): NestError {
  return new NestError(
    'conflict_stale_snapshot',
    'The file or git index changed on disk. Reload before saving.',
  );
}

function sameIndexEntries(
  expected: readonly ConflictIndexEntry[],
  current: readonly ConflictIndexEntry[],
): boolean {
  if (expected.length !== current.length) return false;
  const sorted = [...expected].sort((left, right) => left.stage - right.stage);
  return sorted.every((entry, index) => {
    const other = current[index];
    return (
      other !== undefined &&
      other.stage === entry.stage &&
      other.mode === entry.mode &&
      other.oid === entry.oid
    );
  });
}

/**
 * Refuses the write when the file or the index moved since the draft was built.
 * Rendering is cheap, so the whole snapshot is compared, not just its hash.
 */
function assertFresh(expected: ConflictSnapshotRef, snapshot: ConflictSnapshot): void {
  if (expected.fileHash !== snapshot.fileHash) throw staleSnapshot();
  if (!sameIndexEntries(expected.indexEntries, snapshot.indexEntries)) throw staleSnapshot();
}

/**
 * Saves the editor draft into the working file.
 *
 * The snapshot is checked first, BOM and line endings of the original are
 * restored, and the index is left alone: nothing is staged here, so the path
 * stays in the Conflicts list until {@link stageConflict} is called.
 */
export async function saveConflict(
  cwd: string,
  taskId: string,
  filePath: string,
  expectedSnapshot: ConflictSnapshotRef,
  content: string,
): Promise<ConflictSaveResult> {
  const state = await readState(cwd, taskId, filePath, { includeMarkerLength: false });
  assertFresh(expectedSnapshot, state.snapshot);

  const working = state.working.bytes;
  const bytes = (() => {
    if (working === null) {
      // Nothing to preserve: the current behaviour stays.
      return encodeWithBomAndEol(content, state.snapshot.hasBom, state.snapshot.eol);
    }
    // `decodeUtf8Normalized` normalizes to LF, so it is only used to learn the
    // BOM and the first ending and to tell a consistent file from a mixed one.
    const { text, hasBom, eol } = decodeUtf8Normalized(working);
    if (working.equals(encodeWithBomAndEol(text, hasBom, eol))) {
      // One consistent ending: the whole file is written with it.
      return encodeWithBomAndEol(content, hasBom, eol);
    }
    // Mixed endings: untouched lines keep their own terminator, new or edited
    // lines get the dominant one. The raw bytes are decoded again because the
    // normalized text has lost every terminator.
    const rawText = new TextDecoder('utf-8', { fatal: true }).decode(working);
    const withoutBom = hasBom && rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const rawLines = splitRawLines(withoutBom);
    if (!working.equals(encodeRawLines(rawLines, hasBom))) {
      throw new NestError(
        'unsupported_encoding',
        `${filePath} cannot be saved without rewriting bytes Nest did not read as text.`,
      );
    }
    return encodePreservingMixedEol(rawLines, content, hasBom, dominantEol(rawLines, eol));
  })();
  try {
    await writeFileAtomically(state.resolvedPath, bytes, state.working.mode);
  } catch (error) {
    throw new NestError(
      'conflict_write_failed',
      `Could not write ${state.resolvedPath}`,
      error instanceof Error ? error.message : String(error),
    );
  }

  return {
    snapshot: { ...state.snapshot, exists: true, fileHash: hashBytes(bytes) },
  };
}

/**
 * Stages the saved file as resolved.
 *
 * The check runs against what is on disk, not against the editor draft, and a
 * file that still carries markers is refused: "resolved" has to mean something
 * to git. `git add -- <path>` names exactly one literal path.
 */
export async function stageConflict(
  cwd: string,
  taskId: string,
  filePath: string,
  expectedSnapshot: ConflictSnapshotRef,
  emit: (event: NestEvent) => void,
): Promise<void> {
  const state = await readState(cwd, taskId, filePath);
  assertFresh(expectedSnapshot, state.snapshot);

  if (!state.working.exists || state.working.bytes === null) {
    throw new NestError(
      'conflict_missing',
      `${filePath} is not on disk any more, so it cannot be staged as resolved.`,
    );
  }

  let text: string;
  try {
    text = decodeUtf8Normalized(state.working.bytes).text;
  } catch {
    throw new NestError(
      'unsupported_encoding',
      `${filePath} is not valid UTF-8, so it cannot be staged from here.`,
    );
  }
  if (hasConflictMarkers(text, state.markerLength)) {
    throw new NestError(
      'conflict_markers_remaining',
      'Conflict markers still remain in the saved file.',
    );
  }

  await git(cwd, ['add', '--', state.gitPath]);
  emit({ type: 'git:changed', taskId });
}
