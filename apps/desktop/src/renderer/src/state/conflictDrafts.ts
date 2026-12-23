import {
  parseConflictBlocks,
  replaceConflictBlocks,
  type ConflictBlock,
  type ConflictReadResult,
  type ConflictSnapshot,
} from '@nest/shared';

/**
 * Unsaved drafts of the manual conflict editor, one entry per
 * `(taskId, path)`, kept outside React for the whole app run.
 *
 * The reason the draft lives here and not in the panel: the panel unmounts
 * whenever the user switches task, closes the tab or the watcher bumps a
 * refresh, and a draft is the only thing the user made that disk does not have.
 * Every transition below is a pure function of an entry, so the rules of the
 * editor (silent refresh when clean, an external-change banner when dirty, undo
 * before save, no leak between tasks and paths) are testable without a DOM.
 */

/** What a block button writes over one conflict block. */
export type ConflictBlockChoice =
  'current' | 'incoming' | 'both-current-first' | 'both-incoming-first';

export interface ConflictDraftEntry {
  /** The latest read of the path; `null` until the first read lands. */
  readResult: ConflictReadResult | null;
  /** The text the editor holds; the file text while the draft is clean. */
  draftText: string;
  /** Monotone counter of the draft text of this editor. */
  revision: number;
  /** The text that was last read from or written to disk. */
  savedText: string;
  /** Previous `draftText` values, oldest first; empty after a save or reload. */
  undoStack: readonly string[];
  /** Epoch ms of the last edit, null for a fresh entry and after save/reload/undo. */
  lastEditAt: number | null;
  /** `draftText` differs from what disk holds. */
  dirty: boolean;
  /** The file or the index moved while the draft was dirty. */
  externalChange: boolean;
  /** The read that made `externalChange` true, once its request resolved. */
  pendingResult: ConflictReadResult | null;
  loading: boolean;
  error: string | null;
  /** `Mark Resolved` succeeded: git no longer reports the path as unmerged. */
  staged: boolean;
}

/** Shared default of a path whose editor was never opened. */
export const EMPTY_CONFLICT_DRAFT: ConflictDraftEntry = Object.freeze({
  readResult: null,
  draftText: '',
  revision: 0,
  savedText: '',
  undoStack: Object.freeze([]) as readonly string[],
  lastEditAt: null,
  dirty: false,
  externalChange: false,
  pendingResult: null,
  loading: false,
  error: null,
  staged: false,
});

/** Undo of a long edit session stays bounded by count and by volume. */
export const MAX_UNDO = 100;
export const MAX_UNDO_BYTES = 8 * 1024 * 1024;
/** A pause longer than this starts a new undo step while typing. */
const EDIT_COALESCE_MS = 800;
/** An insertion or deletion above this length is treated as a paste or cut. */
const PASTE_CHANGE_LENGTH = 64;

/** One key per task and path, so no draft can ever leak into another. */
export function conflictDraftKey(taskId: string, path: string): string {
  return `${taskId}\u0000${path}`;
}

/** Primitive `dirty` selector of one draft, for a boolean store subscription. */
export function conflictDraftDirty(
  state: Readonly<Record<string, ConflictDraftEntry>>,
  taskId: string,
  path: string,
): boolean {
  return (state[conflictDraftKey(taskId, path)] ?? EMPTY_CONFLICT_DRAFT).dirty;
}

/** The part of a read that a save or a stage has to still match. */
export function conflictSnapshotRef(result: ConflictReadResult): {
  fileHash: string | null;
  indexEntries: ConflictSnapshot['indexEntries'];
} {
  return { fileHash: result.snapshot.fileHash, indexEntries: result.snapshot.indexEntries };
}

/** Same bytes and same index entries: the snapshot a write would name. */
export function sameConflictSnapshot(
  left: ConflictReadResult | null,
  right: ConflictReadResult | null,
): boolean {
  if (left === null || right === null) return left === right;
  if (left.snapshot.fileHash !== right.snapshot.fileHash) return false;
  return JSON.stringify(left.snapshot.indexEntries) === JSON.stringify(right.snapshot.indexEntries);
}

/** The full supported read, with its texts, as opposed to `unchanged: true`. */
export function fullConflictRead(
  result: ConflictReadResult | null,
): Extract<ConflictReadResult, { supported: true; unchanged: false }> | null {
  if (result === null || !result.supported || result.unchanged !== false) return null;
  return result;
}

/** Two reads of the same content; a reload that finds nothing new is a no-op. */
function sameConflictRead(
  left: ConflictReadResult | null,
  right: ConflictReadResult | null,
): boolean {
  if (left === null || right === null) return left === right;
  if (!sameConflictSnapshot(left, right)) return false;
  if (left.supported && right.supported) {
    if (left.unchanged === false && right.unchanged === false) return left.text === right.text;
    return true;
  }
  if (!left.supported && !right.supported) return left.reason === right.reason;
  return false;
}

/**
 * Did the file or the index move between two reads? A path that stopped being
 * unmerged counts as a change: somebody resolved it elsewhere.
 */
export function conflictMoved(
  previous: ConflictReadResult | null,
  next: ConflictReadResult,
): boolean {
  if (previous === null) return false;
  if (!next.supported) return true;
  return !sameConflictSnapshot(previous, next);
}

/** A fresh entry: the draft is the text on disk, and nothing is unsaved. */
export function loadedConflictDraft(result: ConflictReadResult, revision = 0): ConflictDraftEntry {
  const full = fullConflictRead(result);
  const text = full !== null ? full.text : '';
  return {
    readResult: result,
    draftText: text,
    revision,
    savedText: text,
    undoStack: [],
    lastEditAt: null,
    dirty: false,
    externalChange: false,
    pendingResult: null,
    loading: false,
    error: null,
    staged: false,
  };
}

/**
 * A reload the user asked for: the disk replaces the draft. The revision keeps
 * climbing, so nothing that read the old text keeps addressing it.
 */
export function reloadedConflictDraft(
  entry: ConflictDraftEntry,
  result: ConflictReadResult,
): ConflictDraftEntry {
  return loadedConflictDraft(result, entry.revision + 1);
}

export function readingConflictDraft(entry: ConflictDraftEntry): ConflictDraftEntry {
  if (entry.loading && entry.error === null) return entry;
  return { ...entry, loading: true, error: null };
}

export function failedConflictDraft(
  entry: ConflictDraftEntry,
  message: string,
): ConflictDraftEntry {
  if (!entry.loading && entry.error === message) return entry;
  return { ...entry, loading: false, error: message };
}

/**
 * A refresh that found the path staged: it left the index, which is exactly
 * what `Mark Resolved` or a `git add` elsewhere produces. The editor keeps the
 * resolved state instead of swapping it for "Git does not report this path as
 * unmerged any more", which says the same thing and takes the notice away.
 */
function resolvedByRefresh(
  entry: ConflictDraftEntry,
  result: ConflictReadResult,
): ConflictDraftEntry {
  if (entry.staged && sameConflictRead(entry.readResult, result)) return entry;
  return { ...loadedConflictDraft(result, entry.revision + 1), staged: true };
}

/**
 * Applies a read that nobody asked for (`refreshKey`, `git:changed`).
 *
 * A clean draft follows the file silently. A dirty one is never replaced: an
 * unchanged snapshot changes nothing at all, a moved one raises the banner and
 * parks the new read until the user decides what to do with it.
 */
export function refreshedConflictDraft(
  entry: ConflictDraftEntry,
  result: ConflictReadResult,
): ConflictDraftEntry {
  if (result.supported && result.unchanged) {
    return snapshotRefreshedConflictDraft(entry, result.snapshot);
  }
  if (!entry.dirty) {
    // A tail to the watcher arrives after staging and reports the same path as
    // no longer unmerged. That is the resolved state, not an unreadable one.
    if (!result.supported && result.reason === 'not_unmerged') {
      return resolvedByRefresh(entry, result);
    }
    const next = loadedConflictDraft(result, entry.revision + 1);
    // A read that found what the editor already shows changes nothing, so a
    // refresh of an idle panel never re-renders it.
    if (
      !entry.loading &&
      entry.error === null &&
      entry.staged === false &&
      entry.draftText === next.draftText &&
      sameConflictRead(entry.readResult, result)
    ) {
      return entry;
    }
    return next;
  }
  if (!conflictMoved(entry.readResult, result)) {
    if (!entry.loading && entry.error === null) return entry;
    return { ...entry, loading: false, error: null };
  }
  return {
    ...entry,
    externalChange: true,
    pendingResult: result,
    loading: false,
    error: null,
  };
}

/**
 * An unchanged silent refresh: the draft and its texts stay exactly as they
 * are, only the fresh snapshot is stored. An identical snapshot changes
 * nothing, so an idle poll does not wake the panel.
 */
export function snapshotRefreshedConflictDraft(
  entry: ConflictDraftEntry,
  snapshot: ConflictSnapshot,
): ConflictDraftEntry {
  const current = entry.readResult;
  if (current === null) return entry;
  if (JSON.stringify(current.snapshot) === JSON.stringify(snapshot)) return entry;
  const readResult: ConflictReadResult = { ...current, snapshot };
  return { ...entry, readResult };
}

/** `Keep my draft`: the banner goes away and the old snapshot stays in force. */
export function keptConflictDraft(entry: ConflictDraftEntry): ConflictDraftEntry {
  if (!entry.externalChange && entry.pendingResult === null) return entry;
  return { ...entry, externalChange: false, pendingResult: null };
}

/** A save or a stage that lost the race marks the draft as externally changed. */
export function markedConflictDraft(entry: ConflictDraftEntry): ConflictDraftEntry {
  if (entry.externalChange) return entry;
  return { ...entry, externalChange: true };
}

/** Drops the oldest entries until the stack fits both caps; keeps the newest. */
function trimUndoStack(stack: readonly string[]): readonly string[] {
  let start = Math.max(0, stack.length - MAX_UNDO);
  let total = 0;
  for (let index = start; index < stack.length; index += 1) {
    total += stack[index]!.length;
  }
  while (stack.length - start > 1 && total > MAX_UNDO_BYTES) {
    total -= stack[start]!.length;
    start += 1;
  }
  return start === 0 ? stack : stack.slice(start);
}

/** Inserted text and the size of the changed region between two revisions. */
function describeEdit(before: string, after: string): { inserted: string; length: number } {
  let prefix = 0;
  const maxPrefix = Math.min(before.length, after.length);
  while (prefix < maxPrefix && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix);
  while (
    suffix < maxSuffix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  const removed = before.length - prefix - suffix;
  const inserted = after.slice(prefix, after.length - suffix);
  return { inserted, length: Math.max(inserted.length, removed) };
}

function applyEditedText(
  entry: ConflictDraftEntry,
  text: string,
  startNewStep: boolean,
  lastEditAt: number | null,
): ConflictDraftEntry {
  if (text === entry.draftText) return entry;
  return {
    ...entry,
    draftText: text,
    revision: entry.revision + 1,
    undoStack: startNewStep ? trimUndoStack([...entry.undoStack, entry.draftText]) : entry.undoStack,
    lastEditAt,
    dirty: text !== entry.savedText,
  };
}

/**
 * The editor text, coalescing a run of typing into one undo step. A pause, an
 * inserted line break, a paste or a cut starts a new step.
 */
export function editedConflictDraft(
  entry: ConflictDraftEntry,
  text: string,
  now: number = Date.now(),
): ConflictDraftEntry {
  if (text === entry.draftText) return entry;
  const change = describeEdit(entry.draftText, text);
  const startNewStep =
    entry.lastEditAt === null ||
    entry.undoStack.length === 0 ||
    now - entry.lastEditAt > EDIT_COALESCE_MS ||
    change.inserted.includes('\n') ||
    change.length > PASTE_CHANGE_LENGTH;
  return applyEditedText(entry, text, startNewStep, now);
}

export function undoneConflictDraft(entry: ConflictDraftEntry): ConflictDraftEntry {
  const previous = entry.undoStack[entry.undoStack.length - 1];
  if (previous === undefined) return entry;
  return {
    ...entry,
    draftText: previous,
    revision: entry.revision + 1,
    undoStack: entry.undoStack.slice(0, -1),
    lastEditAt: null,
    dirty: previous !== entry.savedText,
  };
}

/** The text one block button writes in place of the block and its markers. */
export function blockReplacement(block: ConflictBlock, choice: ConflictBlockChoice): string {
  const join = (first: string, second: string): string => {
    if (first.length === 0) return second;
    if (second.length === 0) return first;
    return `${first}${first.endsWith('\n') ? '' : '\n'}${second}`;
  };
  switch (choice) {
    case 'current':
      return block.currentText;
    case 'incoming':
      return block.incomingText;
    case 'both-current-first':
      return join(block.currentText, block.incomingText);
    case 'both-incoming-first':
      return join(block.incomingText, block.currentText);
  }
}

/**
 * Replaces one block of the draft with the side the user picked. The block ids
 * address the current draft only, so they are looked up again here; an
 * ambiguous block is never replaced automatically.
 */
export function acceptedConflictBlock(
  entry: ConflictDraftEntry,
  blockId: string,
  choice: ConflictBlockChoice,
): ConflictDraftEntry {
  const readResult = fullConflictRead(entry.readResult);
  if (readResult === null) return entry;
  const markerLength = readResult.markerLength;
  const block = parseConflictBlocks(entry.draftText, markerLength).blocks.find(
    (candidate) => candidate.id === blockId,
  );
  if (block === undefined || block.ambiguous) return entry;
  const replaced = replaceConflictBlocks(
    entry.draftText,
    [{ blockId, replacement: blockReplacement(block, choice) }],
    markerLength,
  );
  if (!replaced.ok) return entry;
  // A block accept is one discrete step: it always pushes the old text and
  // clears the coalescing run so the next keystroke starts its own step.
  return applyEditedText(entry, replaced.text, true, null);
}

/** The save went through: the draft becomes what disk holds. */
export function savedConflictDraft(
  entry: ConflictDraftEntry,
  snapshot: ConflictSnapshot,
): ConflictDraftEntry {
  const readResult = entry.readResult;
  const full = fullConflictRead(readResult);
  return {
    ...entry,
    readResult: full !== null ? { ...full, snapshot } : readResult,
    savedText: entry.draftText,
    undoStack: [],
    lastEditAt: null,
    dirty: false,
    externalChange: false,
    pendingResult: null,
    loading: false,
    error: null,
  };
}

/** `Mark Resolved` went through: the path left the conflicts of the task. */
export function stagedConflictDraft(entry: ConflictDraftEntry): ConflictDraftEntry {
  return {
    ...entry,
    readResult: null,
    savedText: entry.draftText,
    undoStack: [],
    lastEditAt: null,
    dirty: false,
    externalChange: false,
    pendingResult: null,
    loading: false,
    error: null,
    staged: true,
  };
}

export type ConflictDraftsMap = Readonly<Record<string, ConflictDraftEntry>>;

/** The drafts of every task and path, with the transitions above as methods. */
export interface ConflictDraftsStore {
  /** For `useSyncExternalStore`; the map is replaced on every change. */
  subscribe(listener: () => void): () => void;
  getSnapshot(): ConflictDraftsMap;
  /** The entry of one path, or the shared default when it was never read. */
  get(taskId: string, path: string): ConflictDraftEntry;
  /** Drops the draft of one path, e.g. when the user agrees to discard it. */
  forget(taskId: string, path: string): void;
  /** Drops every draft of a task, e.g. when its worktree is removed. */
  forgetTask(taskId: string): void;
  startRead(taskId: string, path: string): void;
  /** A read nobody asked for: silent while clean, a banner while dirty. */
  load(taskId: string, path: string, result: ConflictReadResult): void;
  /** An unchanged read: keeps the draft and the texts, stores only the snapshot. */
  refreshSnapshot(taskId: string, path: string, snapshot: ConflictSnapshot): void;
  /** A read the user asked for: the disk replaces the draft. */
  reload(taskId: string, path: string, result: ConflictReadResult): void;
  fail(taskId: string, path: string, message: string): void;
  edit(taskId: string, path: string, text: string): void;
  undo(taskId: string, path: string): void;
  acceptBlock(taskId: string, path: string, blockId: string, choice: ConflictBlockChoice): void;
  saved(taskId: string, path: string, snapshot: ConflictSnapshot): void;
  staged(taskId: string, path: string): void;
  markExternal(taskId: string, path: string): void;
  keepDraft(taskId: string, path: string): void;
}

/**
 * One store for the whole renderer: the panel is the only writer, but it is
 * remounted constantly (task switch, tab switch, watcher refresh), and the
 * draft has to outlive every one of those.
 */
export function createConflictDraftsStore(options: { now?: () => number } = {}): ConflictDraftsStore {
  const now = options.now ?? (() => Date.now());
  let state: ConflictDraftsMap = {};
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  /** Runs a pure transition; an unchanged result neither writes nor emits. */
  function apply(
    taskId: string,
    path: string,
    transition: (current: ConflictDraftEntry) => ConflictDraftEntry,
  ): void {
    const key = conflictDraftKey(taskId, path);
    const current = state[key] ?? EMPTY_CONFLICT_DRAFT;
    const next = transition(current);
    if (next === current) return;
    state = { ...state, [key]: next };
    emit();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return state;
    },
    get(taskId, path) {
      return state[conflictDraftKey(taskId, path)] ?? EMPTY_CONFLICT_DRAFT;
    },
    forget(taskId, path) {
      const key = conflictDraftKey(taskId, path);
      if (!(key in state)) return;
      const next: Record<string, ConflictDraftEntry> = { ...state };
      delete next[key];
      state = next;
      emit();
    },
    forgetTask(taskId) {
      const prefix = `${taskId}\u0000`;
      const keys = Object.keys(state).filter((key) => key.startsWith(prefix));
      if (keys.length === 0) return;
      const next: Record<string, ConflictDraftEntry> = { ...state };
      for (const key of keys) delete next[key];
      state = next;
      emit();
    },
    startRead(taskId, path) {
      apply(taskId, path, readingConflictDraft);
    },
    load(taskId, path, result) {
      apply(taskId, path, (current) => refreshedConflictDraft(current, result));
    },
    refreshSnapshot(taskId, path, snapshot) {
      apply(taskId, path, (current) => snapshotRefreshedConflictDraft(current, snapshot));
    },
    reload(taskId, path, result) {
      apply(taskId, path, (current) => reloadedConflictDraft(current, result));
    },
    fail(taskId, path, message) {
      apply(taskId, path, (current) => failedConflictDraft(current, message));
    },
    edit(taskId, path, text) {
      apply(taskId, path, (current) => editedConflictDraft(current, text, now()));
    },
    undo(taskId, path) {
      apply(taskId, path, undoneConflictDraft);
    },
    acceptBlock(taskId, path, blockId, choice) {
      apply(taskId, path, (current) => acceptedConflictBlock(current, blockId, choice));
    },
    saved(taskId, path, snapshot) {
      apply(taskId, path, (current) => savedConflictDraft(current, snapshot));
    },
    staged(taskId, path) {
      apply(taskId, path, stagedConflictDraft);
    },
    markExternal(taskId, path) {
      apply(taskId, path, markedConflictDraft);
    },
    keepDraft(taskId, path) {
      apply(taskId, path, keptConflictDraft);
    },
  };
}

/** The one store the conflict panel reads and writes. */
export const conflictDrafts = createConflictDraftsStore();
