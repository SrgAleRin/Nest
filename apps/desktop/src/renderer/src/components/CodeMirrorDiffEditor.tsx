import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightWhitespace,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { closeSearchPanel, search, searchKeymap, searchPanelOpen } from '@codemirror/search';
import { getChunks, goToNextChunk, goToPreviousChunk, unifiedMergeView } from '@codemirror/merge';
import type { CommentView, DiffEditMode, NestClient } from '@nest/shared';
import { Button } from '@nest/ui';
import { diffDrafts, diffDraftIsCurrent } from '../state/diffDrafts';
import { createCoalescedRead } from '../state/coalescedRead';
import {
  buildChunkOverviewMarks,
  chunkNavigationState,
  sameDiffChunksInfo,
} from '../diffEditor/chunks';
import type { DiffChunksSnapshot } from '../diffEditor/chunks';
import { createDiffCommentsExtension } from '../diffEditor/commentsExtension';
import type {
  DiffCommentComposerState,
  DiffCommentsCallbacks,
} from '../diffEditor/commentsExtension';
import { diffEditorEscapeAction } from '../diffEditor/escape';
import {
  externalDiffEntry,
  externalSnapshotNeedsScroll,
  externalSyncAnnotation,
  isExternalSync,
} from '../diffEditor/externalSnapshot';
import { getLoadedDiffLanguage, loadDiffLanguage } from '../diffEditor/languages';
import { editorDiffConfig } from '../diffEditor/lineDiff';
import { lineSelectionOf, type CodeMirrorLineSelection } from '../diffEditor/selection';
import { diffEditorTheme, diffHighlightStyle } from '../diffEditor/theme';
import { errorCode, errorMessage, shortPath } from '../utils';

export type { CodeMirrorLineSelection } from '../diffEditor/selection';

/**
 * The in-place diff editor: one `EditorView` over the working file, with the
 * baseline side drawn as deleted chunks by `@codemirror/merge`.
 *
 * The component owns no file state of its own. Everything the user types goes
 * to `diffDrafts` on the next transaction, and everything drawn comes back from
 * there, so the panel can unmount the editor on a tab switch, the watcher can
 * re-read the file in the background, and the draft survives both. The view
 * itself is created once per `(taskId, path, mode)` and kept across re-reads:
 * rebuilding it would throw away undo history and the cursor while the user is
 * editing.
 *
 * The same editor draws a diff the caller already read (`externalSnapshot`, a
 * branch diff for one): the two sides reach the view through the same
 * compartments, but nothing is read from git, nothing is drafted and the bar
 * with Save/Discard is hidden, because there is no file behind it to write.
 */

/** What the overview strip and the change buttons need, recomputed per update. */
export type CodeMirrorDiffChunksInfo = DiffChunksSnapshot;

/** Escape hatch for the toolbar, the overview strip and the panel around it. */
export interface CodeMirrorDiffHandle {
  /** Moves the cursor to the chunk before it; `false` when there is none. */
  previousChange(): boolean;
  /** Moves the cursor to the chunk after it; `false` when there is none. */
  nextChange(): boolean;
  /** Scrolls the first visible line of `lineNumber` into view. */
  scrollToLine(lineNumber: number): void;
  /** 1-based line number of the editor cursor, or `null` when unmounted. */
  currentLine(): number | null;
  /** The main selection as a line range; `null` while it is empty. */
  currentSelection(): CodeMirrorLineSelection | null;
  /** `Ctrl+S`: writes the draft, honouring `expectedHash`. */
  save(): Promise<void>;
  focus(): void;
}

/** Codes the panel answers with a read-only view instead of an error banner. */
const UNSUPPORTED_CODES = new Set([
  'diff_edit_too_large',
  'diff_edit_unsupported',
  'diff_edit_conflict',
  'diff_edit_unavailable',
]);

/** Read-only adds nothing to the bar: the editor cannot produce a draft anyway. */
function readOnlyExtension(readOnly: boolean): Extension[] {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

/** What the comment widgets call before the panel has passed its own handlers. */
const NO_COMMENT_CALLBACKS: DiffCommentsCallbacks = {
  activeSessionTitle: null,
  busy: false,
  canComment: false,
  onOpenComposer: () => {},
  onSubmitComposer: () => {},
  onCancelComposer: () => {},
  onSend: () => {},
  onResolve: () => {},
  onSaveEdit: () => {},
  onDelete: () => {},
};

/** The handler set of this render, with the two values the editor owns itself. */
function commentCallbacksOf(
  callbacks: Omit<DiffCommentsCallbacks, 'canComment'> | undefined,
  canComment: boolean,
): DiffCommentsCallbacks {
  return {
    activeSessionTitle: callbacks?.activeSessionTitle ?? null,
    busy: callbacks?.busy ?? false,
    canComment,
    onOpenComposer: callbacks?.onOpenComposer ?? NO_COMMENT_CALLBACKS.onOpenComposer,
    onSubmitComposer: callbacks?.onSubmitComposer ?? NO_COMMENT_CALLBACKS.onSubmitComposer,
    onCancelComposer: callbacks?.onCancelComposer ?? NO_COMMENT_CALLBACKS.onCancelComposer,
    onSend: callbacks?.onSend ?? NO_COMMENT_CALLBACKS.onSend,
    onResolve: callbacks?.onResolve ?? NO_COMMENT_CALLBACKS.onResolve,
    onSaveEdit: callbacks?.onSaveEdit ?? NO_COMMENT_CALLBACKS.onSaveEdit,
    onDelete: callbacks?.onDelete ?? NO_COMMENT_CALLBACKS.onDelete,
  };
}

/**
 * `Undo` next to a changed chunk, no `Accept`.
 *
 * The working file *is* side B, so accepting would mean writing side B into
 * side B: the only useful direction is reverting the change in the buffer, and
 * `Ctrl+Z` still takes it back.
 */
function renderMergeControls(
  type: 'reject' | 'accept',
  action: (event: MouseEvent) => void,
): HTMLElement {
  if (type === 'accept') {
    const hidden = document.createElement('span');
    hidden.hidden = true;
    return hidden;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cm-merge-revert';
  button.title = 'Undo this change in the editor';
  button.textContent = 'Undo';
  button.addEventListener('mousedown', (event) => {
    event.preventDefault();
    action(event);
  });
  return button;
}

/**
 * The merge extension, rebuilt whenever the baseline or the mode changes.
 *
 * `diffConfig` replaces the character diff of `@codemirror/merge`, which
 * reports a whole file as one change once its edits are far enough apart.
 */
function buildMergeExtension(
  original: string,
  collapseUnchanged: boolean,
  readOnly: boolean,
): Extension[] {
  return unifiedMergeView({
    original,
    diffConfig: editorDiffConfig,
    highlightChanges: true,
    gutter: true,
    syntaxHighlightDeletions: true,
    collapseUnchanged: collapseUnchanged ? { margin: 4, minSize: 6 } : undefined,
    mergeControls: readOnly ? false : renderMergeControls,
  });
}

/** Puts the first change at the top of the view and the cursor on it. */
function scrollToFirstChunk(view: EditorView): boolean {
  const first = getChunks(view.state)?.chunks[0];
  if (first === undefined) return false;
  // The selection lands on the change, so `chunkNavigationState` reports the
  // cursor standing on it: with a single change both buttons stay disabled
  // instead of `Next change` offering a jump to the line the cursor is on.
  view.dispatch({
    selection: { anchor: first.fromB },
    effects: EditorView.scrollIntoView(first.fromB, { y: 'start', yMargin: 40 }),
  });
  return true;
}

/**
 * A diff the caller already read (a branch diff, for one), drawn by the same
 * editor as the in-place working diff but never written back anywhere.
 */
export interface ExternalDiffSnapshot {
  /** Baseline text (side A). */
  oldText: string;
  /** Current/target text (side B). */
  newText: string;
  /** Optional identity key (e.g. `${base}:${head}:${path}`) to reset initial scroll on file switch. */
  cacheKey?: string;
}

export interface CodeMirrorDiffEditorProps {
  client: NestClient;
  taskId: string;
  path: string;
  oldPath?: string | null;
  mode: DiffEditMode;
  /** Bumped by the watcher and every git operation; re-reads the file. */
  refreshKey: number;
  readOnly?: boolean;
  /**
   * Draws an already-read pair of sides instead of the working file: no
   * `git.readDiffEdit`, no draft and no save bar. Commenting is controlled by
   * `commentCallbacks`, so an external snapshot with them still gets the `+`
   * gutter. The editor still reconfigures the same view, so switching
   * snapshots keeps the scroll position and the grammar.
   */
  externalSnapshot?: ExternalDiffSnapshot;
  /** Hides the bar with the path, the status and Save/Discard. */
  hideBar?: boolean;
  /** Called with the selected line range, `null` while the selection is empty. */
  onSelectionChange?: (selection: CodeMirrorLineSelection | null) => void;
  wordWrap?: boolean;
  showWhitespace?: boolean;
  collapseUnchanged?: boolean;
  /**
   * One section of a list of files: sizes itself to its content, leaves the
   * path to the file header above it and keeps its scroll position instead of
   * jumping to the first change, so mounting it does not move the list.
   */
  embedded?: boolean;
  /** Draws the path in the bar; defaults to `!embedded`. */
  showPath?: boolean;
  extraExtensions?: readonly Extension[];
  editorHandleRef?: RefObject<CodeMirrorDiffHandle | null>;
  /** Saved notes of this file, inline ones and stale ones alike. */
  comments?: readonly CommentView[];
  /** The draft note the panel is writing, when it belongs to this file. */
  composer?: DiffCommentComposerState | null;
  /**
   * Everything a note does. Without it the editor draws no `+` gutter and no
   * threads, which is what a read-only mount wants.
   */
  commentCallbacks?: Omit<DiffCommentsCallbacks, 'canComment'>;
  /** Notes whose anchored text is gone, drawn above the editor by the panel. */
  renderStaleComments?: (stale: readonly CommentView[]) => ReactNode;
  onSaved?: () => void;
  /** Opens this file at `lineNumber` and reveals it in the Files tree. */
  onOpenAtLine?: (lineNumber: number) => void;
  /** The file cannot be edited in place: the panel falls back to a plain diff. */
  onUnsupported?: (code: string | null, message: string) => void;
  onChunksChange?: (info: CodeMirrorDiffChunksInfo) => void;
}

export function CodeMirrorDiffEditor({
  client,
  taskId,
  path,
  oldPath = null,
  mode,
  refreshKey,
  readOnly: readOnlyProp = false,
  externalSnapshot,
  hideBar: hideBarProp,
  onSelectionChange,
  wordWrap = false,
  showWhitespace = false,
  collapseUnchanged = true,
  embedded = false,
  showPath = !embedded,
  extraExtensions,
  editorHandleRef,
  comments,
  composer = null,
  commentCallbacks,
  renderStaleComments,
  onSaved,
  onOpenAtLine,
  onUnsupported,
  onChunksChange,
}: CodeMirrorDiffEditorProps) {
  /** A snapshot from the caller is read-only context, never an editable file. */
  const external = externalSnapshot !== undefined;
  /** Read-only in every mode that must not write the buffer back to a draft. */
  const readOnly = readOnlyProp || external;
  const hideBar = hideBarProp ?? external;
  /**
   * The external snapshot in the entry shape the editor already speaks: side A
   * is the baseline, side B is the document. It is never registered in
   * `diffDrafts`, so a branch diff cannot leave a draft behind, cannot be saved
   * over the worktree and does not share the working file's identity.
   */
  const externalEntry = useMemo(
    () => (externalSnapshot === undefined ? null : externalDiffEntry(externalSnapshot)),
    [externalSnapshot],
  );
  /**
   * One entry only: in `All files` mode every open file mounts its own editor,
   * and a keystroke in one of them must not re-render the rest. An external
   * snapshot has no entry to subscribe to.
   */
  const subscribeEntry = useMemo(
    () =>
      external
        ? () => () => {}
        : (listener: () => void) => diffDrafts.subscribeEntry(taskId, path, mode, listener),
    [external, taskId, path, mode],
  );
  const readEntry = (): ReturnType<typeof diffDrafts.getEntry> =>
    externalEntry ?? diffDrafts.getEntry(taskId, path, mode);
  const entry = useSyncExternalStore(subscribeEntry, readEntry, readEntry);
  /**
   * The entry holds the worktree as of the current git version: no re-read is
   * needed and its text is safe to show. A dirty draft is not covered here; the
   * mount rule below lets it through on its own.
   */
  const upToDate = diffDraftIsCurrent(entry, refreshKey);
  /** A dirty draft is the user's own text, whatever git did in the meantime. */
  const ready = external || (entry.fileHash !== null && (entry.dirty || upToDate));
  /**
   * Whether an `EditorView` may exist for this file. It goes up once and never
   * back down while this mount lives: a watcher tick marks the clean entry
   * `stale` in place, and throwing the open view away for a `Loading file...`
   * flash on every tick is exactly the flicker this keeps out. A *new* mount of
   * an entry that is already stale is the one case that has to wait for the
   * fresh read before it draws anything.
   */
  const [hydrated, setHydrated] = useState(ready);
  /** Another task, path or mode is another entry: hydration starts over. */
  const identityRef = useRef({ taskId, path, mode });
  if (
    identityRef.current.taskId !== taskId ||
    identityRef.current.path !== path ||
    identityRef.current.mode !== mode
  ) {
    identityRef.current = { taskId, path, mode };
    setHydrated(ready);
  }
  // Latched during render, not in an effect: a read that lands makes `mounted`
  // true on that very render instead of one commit later.
  if (!hydrated && ready) setHydrated(true);
  const mounted = hydrated || ready;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);
  /** The first change is scrolled into view once per opened file. */
  const initialScrolledRef = useRef(embedded);
  /** The baseline and the options the current merge extension was built from. */
  const originalRef = useRef('');
  const mergeOptionsRef = useRef({ collapseUnchanged, readOnly });
  /** What the view was built with, so a reconfiguration only runs on a change. */
  const appliedRef = useRef<{
    readOnly: boolean;
    wordWrap: boolean;
    showWhitespace: boolean;
    extra: readonly Extension[];
  }>({
    readOnly,
    wordWrap,
    showWhitespace,
    extra: [],
  });
  const [discard, setDiscard] = useState(false);
  /** The update listener outlives renders, so it reads the mode from a ref. */
  const externalRef = useRef(external);
  externalRef.current = external;
  const externalKey = externalSnapshot?.cacheKey ?? null;
  /** The snapshot identity whose first change is already in view. */
  const scrolledKeyRef = useRef<string | null>(externalKey);

  const saveRef = useRef<(overwrite: boolean) => Promise<void>>(async () => {});
  /** The file read: one at a time, and a watcher tick never discards a running one. */
  const reads = useMemo(() => createCoalescedRead(), []);
  /** The newest git version; a read is recorded at the version it runs for. */
  const versionRef = useRef(refreshKey);
  versionRef.current = refreshKey;
  const chunksListenerRef = useRef(onChunksChange);
  /**
   * The last snapshot handed to the panel: an update that would publish the
   * same strip and the same button state is skipped, so moving the cursor
   * inside a chunk does not re-render the panel.
   */
  const lastPublishedChunksRef = useRef<CodeMirrorDiffChunksInfo | null>(null);
  /** The draft text the view is known to hold, updated on every own edit. */
  const syncedDraftRef = useRef<string>('');
  /** The last selection sent to the panel, so an unchanged one is not resent. */
  const lastSelectionRef = useRef<CodeMirrorLineSelection | null>(null);
  const savedListenerRef = useRef(onSaved);
  const openAtLineRef = useRef(onOpenAtLine);
  const unsupportedRef = useRef(onUnsupported);
  const selectionListenerRef = useRef(onSelectionChange);
  /** Line numbers of a note must match the disk, so a dirty file has no `+`. */
  const canComment = commentCallbacks !== undefined && !entry.dirty && (external || !readOnly);
  /**
   * The widgets of the comment extension read their handlers from here, so a
   * re-render of the panel never rebuilds the DOM of a thread the user is
   * reading. Replaced by the effect below on every render.
   */
  const commentCallbacksRef = useRef<DiffCommentsCallbacks>(NO_COMMENT_CALLBACKS);

  useEffect(() => {
    commentCallbacksRef.current = commentCallbacksOf(commentCallbacks, canComment);
  });

  useEffect(() => {
    chunksListenerRef.current = onChunksChange;
    savedListenerRef.current = onSaved;
    openAtLineRef.current = onOpenAtLine;
    unsupportedRef.current = onUnsupported;
    selectionListenerRef.current = onSelectionChange;
  });

  // Compartments keep undo history, selection and scroll position while the
  // baseline, the mode, the wrapping or the panel's extensions change.
  const langCompartment = useMemo(() => new Compartment(), []);
  const mergeCompartment = useMemo(() => new Compartment(), []);
  const readOnlyCompartment = useMemo(() => new Compartment(), []);
  const wrapCompartment = useMemo(() => new Compartment(), []);
  const whitespaceCompartment = useMemo(() => new Compartment(), []);
  const extraCompartment = useMemo(() => new Compartment(), []);

  // Notes of this file, split once: the editor draws the inline ones as block
  // widgets, the panel draws the stale ones above the body.
  const inlineComments = useMemo(
    () => (comments ?? []).filter((comment) => comment.placement.kind === 'inline'),
    [comments],
  );
  const staleComments = useMemo(
    () => (comments ?? []).filter((comment) => comment.placement.kind === 'stale'),
    [comments],
  );
  const commentsEnabled = commentCallbacks !== undefined;
  const commentSessionTitle = commentCallbacks?.activeSessionTitle ?? null;
  const commentBusy = commentCallbacks?.busy ?? false;

  /**
   * The comment surface, rebuilt when the notes, the draft or a flag its
   * widgets compare themselves with changes. The compartment below then
   * reconfigures the mounted view: the document, the cursor and the undo
   * history stay where they are.
   */
  const commentExtension = useMemo<Extension | null>(() => {
    if (!commentsEnabled) return null;
    return createDiffCommentsExtension({
      comments: inlineComments,
      composer,
      callbacksRef: commentCallbacksRef,
    });
  }, [commentsEnabled, inlineComments, composer, canComment, commentBusy, commentSessionTitle]);

  /** The panel's extensions plus the comment surface, as one list. */
  const extra = useMemo<readonly Extension[]>(() => {
    const list: Extension[] = extraExtensions === undefined ? [] : [...extraExtensions];
    if (commentExtension !== null) list.push(commentExtension);
    return list;
  }, [extraExtensions, commentExtension]);

  /**
   * Publishes the change map up and scrolls to the first change of a new file.
   * Stable, because the update listener of the view closes over it for its
   * whole life and the view outlives every render.
   */
  const publishChunks = useCallback((view: EditorView) => {
    if (!initialScrolledRef.current) {
      // Raised before the dispatch: the scroll re-enters this function through
      // the update listener, and an unraised flag would restart it forever.
      initialScrolledRef.current = true;
      if (!scrollToFirstChunk(view)) initialScrolledRef.current = false;
    }
    // Without a listener (every embedded editor of `All files` mode) nothing
    // is drawn from this callback, so the strip geometry is not built at all.
    const listener = chunksListenerRef.current;
    if (listener === undefined) return;
    // Reads the state after the scroll, so the emitted navigation already
    // reflects the selection that landed on the first chunk.
    const chunks = getChunks(view.state)?.chunks ?? [];
    const navigation = chunkNavigationState(chunks, view.state.selection.main.head);
    const next: CodeMirrorDiffChunksInfo = {
      hasPrevious: navigation.hasPrevious,
      hasNext: navigation.hasNext,
      marks: buildChunkOverviewMarks(chunks, view.state.doc),
      chunkCount: chunks.length,
    };
    if (sameDiffChunksInfo(lastPublishedChunksRef.current, next)) return;
    lastPublishedChunksRef.current = next;
    listener(next);
  }, []);

  const save = useCallback(
    async (overwrite = false): Promise<void> => {
      // An external snapshot has no file behind it to write.
      if (external) return;
      const current = diffDrafts.getEntry(taskId, path, mode);
      if (current.fileHash === null || current.saving) return;
      if (!current.dirty && !overwrite) return;

      // An overwrite was asked for because the file moved: writing needs the
      // hash of the newer read, or the write loses the same race again.
      const expectedHash =
        overwrite && current.pendingSnapshot !== null
          ? current.pendingSnapshot.fileHash
          : current.fileHash;
      const text = current.draftText;
      diffDrafts.beginSave(taskId, path, mode);
      try {
        const result = await client.invoke('git.saveDiffEdit', {
          taskId,
          path,
          mode,
          expectedHash,
          text,
        });
        diffDrafts.applySaved(taskId, path, mode, text, result.fileHash);
        savedListenerRef.current?.();
      } catch (error) {
        const stale = errorCode(error) === 'diff_edit_stale';
        diffDrafts.applySaveError(taskId, path, mode, errorMessage(error), stale);
        if (!stale) return;
        // Park the fresh read on the draft: the banner then offers both
        // `Reload from disk` and `Overwrite file` against the moved file.
        void client
          .invoke('git.readDiffEdit', { taskId, path, mode, ...(oldPath ? { oldPath } : {}) })
          .then(
            (snapshot) => diffDrafts.applyLoaded(taskId, path, mode, snapshot, refreshKey),
            () => undefined,
          );
      }
    },
    [client, external, taskId, path, oldPath, mode, refreshKey],
  );

  useEffect(() => {
    saveRef.current = save;
  }, [save]);

  const handle = useMemo<CodeMirrorDiffHandle>(
    () => ({
      previousChange() {
        const view = viewRef.current;
        return view === null ? false : goToPreviousChunk(view);
      },
      nextChange() {
        const view = viewRef.current;
        return view === null ? false : goToNextChunk(view);
      },
      scrollToLine(lineNumber) {
        const view = viewRef.current;
        if (view === null) return;
        const line = view.state.doc.line(
          Math.min(Math.max(1, Math.round(lineNumber)), view.state.doc.lines),
        );
        view.dispatch({
          selection: { anchor: line.from },
          effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 40 }),
        });
      },
      currentLine() {
        const view = viewRef.current;
        if (view === null) return null;
        return view.state.doc.lineAt(view.state.selection.main.head).number;
      },
      currentSelection() {
        const view = viewRef.current;
        if (view === null) return null;
        return lineSelectionOf(view.state);
      },
      save: () => saveRef.current(false),
      focus() {
        viewRef.current?.focus();
      },
    }),
    [],
  );

  useEffect(() => {
    if (editorHandleRef === undefined) return;
    editorHandleRef.current = handle;
    return () => {
      if (editorHandleRef.current === handle) editorHandleRef.current = null;
    };
  }, [editorHandleRef, handle]);

  /**
   * The read. A clean entry is re-read silently on every watcher tick; a dirty
   * one is re-read too, and `loadedDiffDraft` decides whether that only
   * refreshes the baseline or raises the conflict banner. An entry already
   * loaded at the current version is up to date, so coming back to a file that
   * git has not touched costs no IPC at all.
   *
   * A tick that arrives while a read is running does not discard that read: it
   * queues one more read behind it, so a watcher burst cannot leave the editor
   * waiting for a file that is never delivered.
   */
  useEffect(() => {
    // The caller already read both sides: there is nothing to read or draft.
    if (external) return;
    if (diffDraftIsCurrent(diffDrafts.getEntry(taskId, path, mode), refreshKey)) return;
    // The handler of this render: a late answer for another file must not report
    // itself through the handler of the file that is open now.
    const unsupported = unsupportedRef.current;
    reads.request(`${taskId}\u0000${mode}\u0000${path}`, () => {
      const current = diffDrafts.getEntry(taskId, path, mode);
      const version = versionRef.current;
      if (diffDraftIsCurrent(current, version)) return Promise.resolve();
      if (current.fileHash === null) diffDrafts.beginLoad(taskId, path, mode);
      return client
        .invoke('git.readDiffEdit', { taskId, path, mode, ...(oldPath ? { oldPath } : {}) })
        .then(
          (snapshot) => diffDrafts.applyLoaded(taskId, path, mode, snapshot, version),
          (error: unknown) => {
            const message = errorMessage(error);
            const failed = diffDrafts.getEntry(taskId, path, mode);
            // A file that was editable a commit ago can become binary, too large
            // or unavailable: that fallback matters even when a hash is known.
            if (failed.fileHash === null || (failed.stale && !failed.dirty)) {
              const code = errorCode(error);
              if (UNSUPPORTED_CODES.has(code)) {
                if (unsupported !== undefined) {
                  unsupported(code, message);
                  return;
                }
              }
            }
            diffDrafts.applyLoadError(taskId, path, mode, message);
          },
        );
    });
  }, [client, external, taskId, path, oldPath, mode, refreshKey, reads]);

  // The view itself: created once the file is known, destroyed with the editor
  // or when another file, task or mode takes its place.
  useEffect(() => {
    if (!mounted) return;
    const host = hostRef.current;
    if (host === null) return;

    initialScrolledRef.current = embedded;
    scrolledKeyRef.current = externalKey;
    lastPublishedChunksRef.current = null;
    lastSelectionRef.current = null;
    const initial = externalEntry ?? diffDrafts.getEntry(taskId, path, mode);
    syncedDraftRef.current = initial.draftText;
    originalRef.current = initial.originalText;
    mergeOptionsRef.current = { collapseUnchanged, readOnly };
    appliedRef.current = { readOnly, wordWrap, showWhitespace, extra };
    // A grammar that a previous editor already imported is put in the state
    // itself: mounting with highlighting beats a reconfigure one frame later.
    const initialLang = getLoadedDiffLanguage(path);

    /**
     * The one `Escape` rule of this editor, shared by the view handler and the
     * host guard so the two can never disagree: the search panel closes first,
     * an editable draft keeps the tab open, and a read-only snapshot lets the
     * key bubble up to `CenterPane`, which then closes the Branch Diff tab.
     */
    const applyEscape = (event: KeyboardEvent, view: EditorView): boolean => {
      if (event.key !== 'Escape') return false;
      const action = diffEditorEscapeAction(externalRef.current, searchPanelOpen(view.state));
      if (action === 'pass') return false;
      if (action === 'close-search-and-stop') closeSearchPanel(view);
      event.preventDefault();
      event.stopPropagation();
      return true;
    };

    const state = EditorState.create({
      doc: initial.draftText,
      extensions: [
        lineNumbers({
          domEventHandlers: {
            click: (view, line) => {
              const open = openAtLineRef.current;
              if (!open) return false;
              const lineNumber = view.state.doc.lineAt(line.from).number;
              open(lineNumber);
              return true;
            },
          },
        }),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        search({ top: true }),
        diffEditorTheme,
        diffHighlightStyle,
        langCompartment.of(initialLang ?? []),
        mergeCompartment.of(buildMergeExtension(initial.originalText, collapseUnchanged, readOnly)),
        readOnlyCompartment.of(readOnlyExtension(readOnly)),
        wrapCompartment.of(wordWrap ? EditorView.lineWrapping : []),
        whitespaceCompartment.of(showWhitespace ? highlightWhitespace() : []),
        extraCompartment.of([...extra]),
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              void saveRef.current(false);
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          const ownSync = update.transactions.some(isExternalSync);
          if (update.docChanged && !ownSync && !externalRef.current) {
            const text = update.state.doc.toString();
            syncedDraftRef.current = text;
            diffDrafts.setDraftText(taskId, path, mode, text);
          }
          const onSelection = selectionListenerRef.current;
          if (onSelection !== undefined && (update.docChanged || update.selectionSet)) {
            const nextSel = lineSelectionOf(update.state);
            const prevSel = lastSelectionRef.current;
            const unchanged =
              prevSel === nextSel ||
              (prevSel !== null &&
                nextSel !== null &&
                prevSel.startLine === nextSel.startLine &&
                prevSel.endLine === nextSel.endLine &&
                prevSel.text === nextSel.text);
            if (!unchanged) {
              lastSelectionRef.current = nextSel;
              onSelection(nextSel);
            }
          }
          const changed =
            update.docChanged ||
            update.selectionSet ||
            update.transactions.some((tr) => tr.effects.length > 0);
          if (changed) publishChunks(update.view);
        }),
        EditorView.domEventHandlers({
          keydown: (event, view) => applyEscape(event, view),
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    // `CenterPane` closes the Diff tab from a bubble-phase listener on
    // `document`. CodeMirror's own handlers (the search panel among them) run
    // on the way up, so a listener on the host sees the key after they had
    // their chance and stops it before it can reach the document. A read-only
    // external snapshot passes the key through when its search panel is closed,
    // which is what closes a Branch Diff tab; a composer or edit box inside the
    // editor still sees the key first and cancels itself.
    const onHostKeyDown = (event: KeyboardEvent): void => {
      const view = viewRef.current;
      if (view === null) return;
      applyEscape(event, view);
    };
    host.addEventListener('keydown', onHostKeyDown);

    let active = true;
    if (initialLang === null) {
      void loadDiffLanguage(path).then((language) => {
        if (!active || language === null) return;
        view.dispatch({ effects: langCompartment.reconfigure(language) });
      });
    }

    publishChunks(view);

    return () => {
      active = false;
      host.removeEventListener('keydown', onHostKeyDown);
      // A line selection of this view must not outlive it: without this the
      // `Ask Agent` pill of the previous file would stay on screen when the
      // view is destroyed for another file.
      lastPublishedChunksRef.current = null;
      lastSelectionRef.current = null;
      selectionListenerRef.current?.(null);
      view.destroy();
      viewRef.current = null;
    };
  }, [
    mounted,
    taskId,
    path,
    mode,
    embedded,
    langCompartment,
    mergeCompartment,
    readOnlyCompartment,
    wrapCompartment,
    whitespaceCompartment,
    extraCompartment,
    publishChunks,
  ]);

  // The draft is the truth: a reload, a discard or another panel's write moves
  // the document too. The annotation keeps the round trip from writing it back.
  // `syncedDraftRef` already holds what this editor wrote itself, so the
  // document is not serialised again on every keystroke.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (entry.draftText === syncedDraftRef.current) return;
    syncedDraftRef.current = entry.draftText;
    if (view.state.doc.toString() === entry.draftText) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: entry.draftText },
      annotations: externalSyncAnnotation.of(true),
    });
  }, [entry.draftText]);

  // The baseline moved (the index or the base ref changed): only the deleted
  // side of the diff is rebuilt, the user's text, its undo history and the
  // cursor stay. `collapseUnchanged` and `readOnly` live in the same extension,
  // so they ride along.
  useEffect(() => {
    const options = mergeOptionsRef.current;
    if (
      originalRef.current === entry.originalText &&
      options.collapseUnchanged === collapseUnchanged &&
      options.readOnly === readOnly
    ) {
      return;
    }
    originalRef.current = entry.originalText;
    mergeOptionsRef.current = { collapseUnchanged, readOnly };
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({
      effects: mergeCompartment.reconfigure(
        buildMergeExtension(entry.originalText, collapseUnchanged, readOnly),
      ),
    });
  }, [entry.originalText, collapseUnchanged, readOnly, mergeCompartment]);

  /**
   * Another snapshot of the same file (the base or the head ref moved): put the
   * first change back at the top of the view instead of leaving the user at a
   * scroll position that belonged to the previous comparison.
   *
   * Declared after the document and baseline effects on purpose: effects run in
   * declaration order, so by the time this one scrolls, the view already holds
   * the new side B and the new side A, and `publishChunks` reports the chunks
   * of the new comparison rather than the previous one. A new file recreates
   * the view and the mount effect sets `scrolledKeyRef`, so this only fires for
   * another comparison of the same view.
   */
  useEffect(() => {
    if (!externalSnapshotNeedsScroll(scrolledKeyRef.current, externalKey, embedded)) return;
    scrolledKeyRef.current = externalKey;
    const view = viewRef.current;
    if (view === null) return;
    initialScrolledRef.current = false;
    publishChunks(view);
    if (!initialScrolledRef.current) {
      // The new comparison has no change to land on: drop the selection that
      // belonged to the previous one instead of leaving a stale line range for
      // `Ask Agent`.
      view.dispatch({ selection: { anchor: 0 } });
      lastSelectionRef.current = null;
      selectionListenerRef.current?.(null);
    }
  }, [embedded, externalKey, publishChunks]);

  useEffect(() => {
    if (appliedRef.current.readOnly === readOnly) return;
    appliedRef.current = { ...appliedRef.current, readOnly };
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(readOnly)) });
  }, [readOnly, readOnlyCompartment]);

  useEffect(() => {
    if (appliedRef.current.wordWrap === wordWrap) return;
    appliedRef.current = { ...appliedRef.current, wordWrap };
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({
      effects: wrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap, wrapCompartment]);

  useEffect(() => {
    if (appliedRef.current.showWhitespace === showWhitespace) return;
    appliedRef.current = { ...appliedRef.current, showWhitespace };
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({
      effects: whitespaceCompartment.reconfigure(showWhitespace ? highlightWhitespace() : []),
    });
  }, [showWhitespace, whitespaceCompartment]);

  useEffect(() => {
    if (appliedRef.current.extra === extra) return;
    appliedRef.current = { ...appliedRef.current, extra };
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({ effects: extraCompartment.reconfigure([...extra]) });
  }, [extra, extraCompartment]);

  useEffect(() => {
    if (discard) keepEditingRef.current?.focus();
  }, [discard]);

  const dirty = entry.dirty;
  const saving = entry.saving;
  const status = saving ? 'Saving...' : dirty ? 'Unsaved changes' : 'Saved';
  const conflict = entry.externalChange || entry.saveConflict;

  return (
    <div
      className={`diff-cm-editor${embedded ? ' diff-cm-editor-embedded' : ''}`}
      onKeyDown={(event) => {
        // The inline `Discard unsaved changes?` prompt owns Escape while it is
        // up, exactly like the old line editor: cancel the prompt, keep the
        // draft, and never let the key reach the document listener that closes
        // the Diff tab.
        if (!discard || event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        setDiscard(false);
        viewRef.current?.focus();
      }}
    >
      {hideBar ? null : (
        <div className="diff-cm-bar">
          {showPath ? (
            <span className="diff-cm-path" title={path}>
              {shortPath(path)}
            </span>
          ) : null}
          <span role="status" className="diff-cm-status">
            {mounted ? status : entry.error === null ? '' : 'Not editable'}
          </span>
          <div className="diff-cm-actions">
            {!discard && onOpenAtLine !== undefined && mounted ? (
              <Button
                size="sm"
                variant="ghost"
                title="Open file at cursor line and reveal in Files"
                onClick={() => onOpenAtLine(handle.currentLine() ?? 1)}
              >
                Open at line
              </Button>
            ) : null}
            {discard ? (
              <>
                <span role="status">Discard unsaved changes?</span>
                <button
                  ref={keepEditingRef}
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setDiscard(false)}
                >
                  Keep editing
                </button>
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => {
                    setDiscard(false);
                    diffDrafts.discardDraft(taskId, path, mode);
                  }}
                >
                  Discard draft
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!dirty || saving}
                  onClick={() => setDiscard(true)}
                >
                  Discard
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!dirty || saving}
                  title="Save file (Ctrl+S)"
                  onClick={() => void save(false)}
                >
                  Save
                </Button>
              </>
            )}
          </div>
        </div>
      )}
      {conflict ? (
        <div role="alert" className="diff-cm-banner">
          <span>The file changed on disk while you had unsaved edits.</span>
          <span className="diff-cm-actions">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => diffDrafts.acceptExternalReload(taskId, path, mode)}
            >
              Reload from disk
            </Button>
            <Button size="sm" variant="danger" onClick={() => void save(true)}>
              Overwrite file
            </Button>
          </span>
        </div>
      ) : entry.error !== null && mounted ? (
        <div role="alert" className="diff-cm-banner">
          {entry.error}
        </div>
      ) : null}
      {staleComments.length > 0 && renderStaleComments !== undefined ? (
        <div className="diff-cm-stale">
          <div className="diff-cm-stale-head">Outdated notes</div>
          {renderStaleComments(staleComments)}
        </div>
      ) : null}
      {mounted ? (
        <div className="diff-cm-host" ref={hostRef} />
      ) : (
        <p role={entry.error === null ? 'status' : 'alert'} className="diff-cm-empty">
          {entry.error === null ? 'Loading file...' : entry.error}
        </p>
      )}
    </div>
  );
}
