import type { DiffEditMode, DiffEditSnapshot } from '@nest/shared';

/**
 * Unsaved drafts of the in-place diff editor, one entry per
 * `(taskId, path, mode)`, kept outside React for the whole app run.
 *
 * The reason the draft lives here and not in the panel: the panel unmounts
 * whenever the user switches task or tab, and the watcher re-reads the file
 * whenever an agent touches it, and a draft is the only thing the user made
 * that disk does not have. Every transition below is a pure function of an
 * entry, so the rules of the editor (silent refresh while clean, a banner and a
 * parked snapshot while dirty, no write over a moved file, no leak between
 * tasks, paths and modes) are testable without a DOM.
 */

export interface DiffDraftEntry {
  /** The baseline side of the diff: the index or the base ref. */
  originalText: string;
  /** The text that was last read from or written to disk. */
  savedText: string;
  /** The text the editor currently holds. */
  draftText: string;
  /** The SHA-256 of the working file the entry was read from; `null` until read. */
  fileHash: string | null;
  /** The git version (`refreshKey`) the entry was last read at; `null` until read. */
  loadedVersion: number | null;
  /**
   * A commit or a baseline move landed after the entry was read, so the text it
   * holds may already be history. A dirty entry is never marked stale: the
   * user's draft must not be hidden or lost.
   */
  stale: boolean;
  /** `draftText` differs from what disk holds. */
  dirty: boolean;
  /** The file or the baseline moved while the draft was dirty. */
  externalChange: boolean;
  /** The fresh read that made `externalChange` true, kept until the user decides. */
  pendingSnapshot: DiffEditSnapshot | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
  /** The last save lost the race (`diff_edit_stale`): disk moved underneath. */
  saveConflict: boolean;
}

/** Shared default of a path whose editor was never opened. */
export const EMPTY_DIFF_DRAFT: DiffDraftEntry = Object.freeze({
  originalText: '',
  savedText: '',
  draftText: '',
  fileHash: null,
  loadedVersion: null,
  stale: false,
  dirty: false,
  externalChange: false,
  pendingSnapshot: null,
  loading: false,
  saving: false,
  error: null,
  saveConflict: false,
});

/** One key per task, mode and path, so no draft can ever leak into another. */
export function diffDraftKey(taskId: string, path: string, mode: DiffEditMode): string {
  return `${taskId}\u0000${mode}\u0000${path}`;
}

/** The draft is what the editor shows and the user typed over the disk text. */
export function draftIsDirty(entry: DiffDraftEntry): boolean {
  return entry.fileHash !== null && entry.draftText !== entry.savedText;
}

/** A read is in flight; the editor shows its loading state, not an error. */
export function beginLoadDraft(entry: DiffDraftEntry): DiffDraftEntry {
  if (entry.loading && entry.error === null) return entry;
  return { ...entry, loading: true, error: null };
}

/**
 * Applies a read that nobody asked for (`git:changed`, `refreshKey`).
 *
 * A clean draft follows the file silently. A dirty one is never replaced: the
 * same `fileHash` only refreshes the baseline (the index may have moved while
 * the working file did not), a moved one raises the banner and parks the new
 * read until the user picks reload or overwrite.
 */
export function loadedDiffDraft(
  entry: DiffDraftEntry,
  snapshot: DiffEditSnapshot,
  version?: number,
): DiffDraftEntry {
  // A read without a version keeps the one the entry already recorded: older
  // callers still load text, they just cannot say which commit it belongs to.
  const loadedVersion = version === undefined ? entry.loadedVersion : version;
  if (!entry.dirty) {
    const unchanged =
      entry.originalText === snapshot.originalText &&
      entry.savedText === snapshot.text &&
      entry.draftText === snapshot.text &&
      entry.fileHash === snapshot.fileHash &&
      entry.loadedVersion === loadedVersion &&
      !entry.stale &&
      !entry.loading &&
      entry.error === null &&
      !entry.externalChange &&
      entry.pendingSnapshot === null &&
      !entry.saveConflict;
    if (unchanged) return entry;
    return {
      ...entry,
      originalText: snapshot.originalText,
      savedText: snapshot.text,
      draftText: snapshot.text,
      fileHash: snapshot.fileHash,
      loadedVersion,
      stale: false,
      dirty: false,
      externalChange: false,
      pendingSnapshot: null,
      loading: false,
      error: null,
      saveConflict: false,
    };
  }

  if (snapshot.fileHash === entry.fileHash) {
    if (
      entry.originalText === snapshot.originalText &&
      entry.loadedVersion === loadedVersion &&
      !entry.stale &&
      !entry.externalChange &&
      entry.pendingSnapshot === null &&
      !entry.loading &&
      entry.error === null
    ) {
      return entry;
    }
    return {
      ...entry,
      originalText: snapshot.originalText,
      loadedVersion,
      stale: false,
      externalChange: false,
      pendingSnapshot: null,
      loading: false,
      error: null,
    };
  }

  return {
    ...entry,
    loadedVersion,
    stale: false,
    externalChange: true,
    pendingSnapshot: snapshot,
    loading: false,
    error: null,
  };
}

/** The read failed: the editor keeps the draft and shows the message. */
export function failedDiffDraft(entry: DiffDraftEntry, message: string): DiffDraftEntry {
  if (!entry.loading && entry.error === message) return entry;
  return { ...entry, loading: false, error: message };
}

/**
 * The editor text. Before the first successful read there is no hash to write
 * against, so such an entry never becomes dirty.
 */
export function editedDiffDraft(entry: DiffDraftEntry, text: string): DiffDraftEntry {
  if (text === entry.draftText) return entry;
  return { ...entry, draftText: text, dirty: entry.fileHash !== null && text !== entry.savedText };
}

/** `Ctrl+S` started: the header shows a saving state until the answer lands. */
export function savingDiffDraft(entry: DiffDraftEntry): DiffDraftEntry {
  if (entry.saving && entry.error === null) return entry;
  return { ...entry, saving: true, error: null };
}

/**
 * The save went through and disk now holds `savedText`. Typing during the
 * request is not thrown away: the draft stays dirty against the new baseline.
 */
export function savedDiffDraft(
  entry: DiffDraftEntry,
  savedText: string,
  fileHash: string,
): DiffDraftEntry {
  return {
    ...entry,
    savedText,
    fileHash,
    // A save answers the read that produced the draft: what the editor holds is
    // the current disk text again, so nothing about it is stale.
    stale: false,
    dirty: entry.draftText !== savedText,
    saving: false,
    error: null,
    saveConflict: false,
    externalChange: false,
    pendingSnapshot: null,
  };
}

/** The save failed; `stale` marks the `diff_edit_stale` case the banner handles. */
export function saveFailedDraft(
  entry: DiffDraftEntry,
  message: string,
  stale: boolean,
): DiffDraftEntry {
  return { ...entry, saving: false, error: message, saveConflict: stale };
}

/**
 * The user moved the editor to the disk state: the parked read if there is one
 * (reload / discard over a fresh snapshot), otherwise the last saved text.
 */
export function resetDiffDraft(entry: DiffDraftEntry): DiffDraftEntry {
  const snapshot = entry.pendingSnapshot;
  if (snapshot === null) {
    const unchanged =
      entry.draftText === entry.savedText &&
      !entry.dirty &&
      !entry.externalChange &&
      !entry.saveConflict &&
      !entry.saving &&
      entry.error === null;
    if (unchanged) return entry;
    return {
      ...entry,
      draftText: entry.savedText,
      dirty: false,
      externalChange: false,
      saveConflict: false,
      error: null,
      saving: false,
    };
  }
  return {
    ...entry,
    originalText: snapshot.originalText,
    savedText: snapshot.text,
    draftText: snapshot.text,
    fileHash: snapshot.fileHash,
    dirty: false,
    externalChange: false,
    pendingSnapshot: null,
    saveConflict: false,
    error: null,
    loading: false,
    saving: false,
  };
}

export type DiffDraftsMap = Readonly<Record<string, DiffDraftEntry>>;

/** The prefix that holds every draft of one task, whatever its path or mode. */
function taskPrefix(taskId: string): string {
  return `${taskId}\u0000`;
}

/**
 * Whether some draft of `taskId` holds text disk does not have. Closing the
 * `Diff` tab loses every one of them, so the guard asks once for the whole task
 * instead of walking the open file's own entry.
 */
export function taskHasDirtyDraft(state: DiffDraftsMap, taskId: string): boolean {
  const prefix = taskPrefix(taskId);
  return Object.entries(state).some(([key, entry]) => key.startsWith(prefix) && entry.dirty);
}

/**
 * How many drafts of `taskId` hold text disk does not have. A whole-comparison
 * undo says how many open editors it drops, so it needs the number, not the
 * yes/no answer the tab close guard asks for.
 */
export function countTaskDirtyDrafts(state: DiffDraftsMap, taskId: string): number {
  const prefix = taskPrefix(taskId);
  let count = 0;
  for (const [key, entry] of Object.entries(state)) {
    if (key.startsWith(prefix) && entry.dirty) count += 1;
  }
  return count;
}

/**
 * The entry was read at `version` and nothing marked it stale since: its text is
 * the worktree as of that git version, so opening it needs no read. Whether the
 * draft is dirty is a separate decision the editor makes, because a dirty draft
 * is the user's text even when the entry is no longer current.
 */
export function diffDraftIsCurrent(entry: DiffDraftEntry, version: number): boolean {
  return entry.fileHash !== null && !entry.stale && entry.loadedVersion === version;
}

export function invalidateTaskDrafts(state: DiffDraftsMap, taskId: string): DiffDraftsMap {
  const prefix = taskPrefix(taskId);
  let next: Record<string, DiffDraftEntry> | null = null;
  for (const [key, entry] of Object.entries(state)) {
    if (!key.startsWith(prefix)) continue;
    // An unsaved draft is what the user typed, not what a commit replaced: it
    // stays exactly as it is so the editor can keep showing it.
    if (entry.dirty || entry.fileHash === null || entry.stale) continue;
    next ??= { ...state };
    next[key] = { ...entry, stale: true };
  }
  return next ?? state;
}

export function unavailableDiffDrafts(
  state: DiffDraftsMap,
  taskId: string,
  mode: DiffEditMode,
  targetPath: string | null,
  editablePaths: ReadonlySet<string>,
): { path: string; text: string }[] {
  const prefix = `${taskPrefix(taskId)}${mode}\u0000`;
  const entries =
    targetPath === null
      ? Object.entries(state)
      : ([
          [diffDraftKey(taskId, targetPath, mode), state[diffDraftKey(taskId, targetPath, mode)]],
        ] as const);
  return entries.flatMap(([key, entry]) => {
    if (!entry?.dirty || !key.startsWith(prefix)) return [];
    const path = key.slice(prefix.length);
    return editablePaths.has(path) ? [] : [{ path, text: entry.draftText }];
  });
}

/**
 * Every dirty draft of `taskId` moved back to the disk text. The map is the
 * argument and the result, and an unchanged map is returned as it is when
 * nothing was dirty, so the store can skip the emit.
 */
export function resetTaskDrafts(state: DiffDraftsMap, taskId: string): DiffDraftsMap {
  const prefix = taskPrefix(taskId);
  let next: Record<string, DiffDraftEntry> | null = null;
  for (const [key, entry] of Object.entries(state)) {
    if (!key.startsWith(prefix) || !entry.dirty) continue;
    next ??= { ...state };
    next[key] = resetDiffDraft(entry);
  }
  return next ?? state;
}

/** The drafts of every task, path and mode, with the transitions above as methods. */
export interface DiffDraftsStore {
  /** For `useSyncExternalStore`; the map is replaced on every change. */
  subscribe(listener: () => void): () => void;
  /**
   * One entry only, for the editors mounted side by side in `All files` mode:
   * a keystroke in one of them must not re-render the others. Fires only when
   * the entry of this exact `(taskId, path, mode)` changed or was dropped.
   */
  subscribeEntry(
    taskId: string,
    path: string,
    mode: DiffEditMode,
    listener: () => void,
  ): () => void;
  getSnapshot(): DiffDraftsMap;
  /** The entry of one file, or the shared default when it was never read. */
  getEntry(taskId: string, path: string, mode: DiffEditMode): DiffDraftEntry;
  beginLoad(taskId: string, path: string, mode: DiffEditMode): void;
  /**
   * A read nobody asked for: silent while clean, a banner while dirty. The
   * optional `version` is the `refreshKey` the read was made at, recorded so a
   * switch back to the file can tell fresh text from committed history.
   */
  applyLoaded(
    taskId: string,
    path: string,
    mode: DiffEditMode,
    snapshot: DiffEditSnapshot,
    version?: number,
  ): void;
  /**
   * A commit or a baseline move: clean entries of the task are marked stale and
   * will be re-read before they are shown again. Dirty entries are untouched.
   */
  invalidateTask(taskId: string): void;
  applyLoadError(taskId: string, path: string, mode: DiffEditMode, message: string): void;
  setDraftText(taskId: string, path: string, mode: DiffEditMode, text: string): void;
  beginSave(taskId: string, path: string, mode: DiffEditMode): void;
  applySaved(
    taskId: string,
    path: string,
    mode: DiffEditMode,
    savedText: string,
    fileHash: string,
  ): void;
  applySaveError(
    taskId: string,
    path: string,
    mode: DiffEditMode,
    message: string,
    stale: boolean,
  ): void;
  /** `Reload from disk`: the parked read replaces the draft. */
  acceptExternalReload(taskId: string, path: string, mode: DiffEditMode): void;
  /** `Discard changes`: the draft goes back to what disk holds. */
  discardDraft(taskId: string, path: string, mode: DiffEditMode): void;
  /** Drops one draft, e.g. when the user agrees to lose it. */
  clear(taskId: string, path: string, mode: DiffEditMode): void;
  /** Any draft of the task that was never saved: the tab close guard asks this. */
  hasDirtyForTask(taskId: string): boolean;
  /** How many drafts of the task hold unsaved text; a whole undo says the number. */
  countDirtyForTask(taskId: string): number;
  /** `Discard and close`: every dirty draft of the task goes back to disk text. */
  discardDirtyForTask(taskId: string): void;
  /** Drops every draft of a task, e.g. when its worktree is removed. */
  clearTask(taskId: string): void;
}

/**
 * One store for the whole renderer: the panel is the only writer, but it is
 * remounted constantly (task switch, tab switch, watcher refresh), and the
 * draft has to outlive every one of those.
 */
export function createDiffDraftsStore(): DiffDraftsStore {
  let state: DiffDraftsMap = {};
  const listeners = new Set<() => void>();
  const entryListeners = new Map<string, Set<() => void>>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  /** The listeners of one entry, if any editor is subscribed to it. */
  function emitEntry(key: string): void {
    const keyed = entryListeners.get(key);
    if (keyed === undefined) return;
    for (const listener of keyed) listener();
  }

  /**
   * The per-entry emits of a task-wide transition: only the keys whose entry
   * reference actually changed (a mutated entry or a dropped one) are told.
   * Nothing else may re-render, that is the whole point of the subscription.
   */
  function emitChangedEntries(previous: DiffDraftsMap, next: DiffDraftsMap): void {
    if (entryListeners.size === 0) return;
    for (const key of Object.keys(next)) {
      if (previous[key] !== next[key]) emitEntry(key);
    }
    for (const key of Object.keys(previous)) {
      if (next[key] === undefined) emitEntry(key);
    }
  }

  /** Runs a pure transition; an unchanged result neither writes nor emits. */
  function apply(
    taskId: string,
    path: string,
    mode: DiffEditMode,
    transition: (current: DiffDraftEntry) => DiffDraftEntry,
  ): void {
    const key = diffDraftKey(taskId, path, mode);
    const current = state[key] ?? EMPTY_DIFF_DRAFT;
    const next = transition(current);
    if (next === current) return;
    state = { ...state, [key]: next };
    emit();
    emitEntry(key);
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeEntry(taskId, path, mode, listener) {
      const key = diffDraftKey(taskId, path, mode);
      const keyed = entryListeners.get(key);
      if (keyed === undefined) entryListeners.set(key, new Set([listener]));
      else keyed.add(listener);
      return () => {
        const current = entryListeners.get(key);
        if (current === undefined) return;
        current.delete(listener);
        if (current.size === 0) entryListeners.delete(key);
      };
    },
    getSnapshot() {
      return state;
    },
    getEntry(taskId, path, mode) {
      return state[diffDraftKey(taskId, path, mode)] ?? EMPTY_DIFF_DRAFT;
    },
    beginLoad(taskId, path, mode) {
      apply(taskId, path, mode, beginLoadDraft);
    },
    applyLoaded(taskId, path, mode, snapshot, version) {
      apply(taskId, path, mode, (current) => loadedDiffDraft(current, snapshot, version));
    },
    invalidateTask(taskId) {
      const previous = state;
      const next = invalidateTaskDrafts(previous, taskId);
      if (next === previous) return;
      state = next;
      emit();
      emitChangedEntries(previous, next);
    },
    applyLoadError(taskId, path, mode, message) {
      apply(taskId, path, mode, (current) => failedDiffDraft(current, message));
    },
    setDraftText(taskId, path, mode, text) {
      apply(taskId, path, mode, (current) => editedDiffDraft(current, text));
    },
    beginSave(taskId, path, mode) {
      apply(taskId, path, mode, savingDiffDraft);
    },
    applySaved(taskId, path, mode, savedText, fileHash) {
      apply(taskId, path, mode, (current) => savedDiffDraft(current, savedText, fileHash));
    },
    applySaveError(taskId, path, mode, message, stale) {
      apply(taskId, path, mode, (current) => saveFailedDraft(current, message, stale));
    },
    acceptExternalReload(taskId, path, mode) {
      apply(taskId, path, mode, resetDiffDraft);
    },
    discardDraft(taskId, path, mode) {
      apply(taskId, path, mode, resetDiffDraft);
    },
    clear(taskId, path, mode) {
      const key = diffDraftKey(taskId, path, mode);
      if (!(key in state)) return;
      const next: Record<string, DiffDraftEntry> = { ...state };
      delete next[key];
      state = next;
      emit();
      emitEntry(key);
    },
    hasDirtyForTask(taskId) {
      return taskHasDirtyDraft(state, taskId);
    },
    countDirtyForTask(taskId) {
      return countTaskDirtyDrafts(state, taskId);
    },
    discardDirtyForTask(taskId) {
      const previous = state;
      const next = resetTaskDrafts(previous, taskId);
      if (next === previous) return;
      state = next;
      emit();
      emitChangedEntries(previous, next);
    },
    clearTask(taskId) {
      const prefix = taskPrefix(taskId);
      const keys = Object.keys(state).filter((key) => key.startsWith(prefix));
      if (keys.length === 0) return;
      const previous = state;
      const next: Record<string, DiffDraftEntry> = { ...state };
      for (const key of keys) delete next[key];
      state = next;
      emit();
      emitChangedEntries(previous, next);
    },
  };
}

/** The one store the diff editor reads and writes. */
export const diffDrafts = createDiffDraftsStore();
