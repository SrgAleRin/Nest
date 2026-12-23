import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightWhitespace,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap } from '@codemirror/commands';
import { search, searchKeymap } from '@codemirror/search';
import type { ConflictRange } from '@nest/shared';
import type { ConflictBlockChoice } from '../state/conflictDrafts';
import {
  conflictDecorationsExtension,
  conflictViewportRange,
  setConflictDecorationsEffect,
  setConflictViewportEffect,
  type ConflictWidgetContext,
} from '../diffEditor/conflictDecorations';
import { externalSyncAnnotation, isExternalSync } from '../diffEditor/externalSnapshot';
import { getLoadedDiffLanguage, loadDiffLanguage } from '../diffEditor/languages';
import { diffEditorTheme, diffHighlightStyle } from '../diffEditor/theme';

/**
 * The manual conflict result as a real CodeMirror editor.
 *
 * The draft store is the only source of truth: keystrokes go through
 * `onChange`, external edits arrive as `draftText` and replace the document
 * through one annotated transaction, and the component never keeps its own
 * text. CodeMirror's history is off; `Mod-z` delegates to `onUndo`, so the
 * coalesced undo stack of `conflictDrafts` is the only history.
 */

export interface ConflictResultEditorProps {
  taskId: string;
  path: string;
  draftText: string;
  ranges: readonly ConflictRange[];
  delegatedIds: readonly string[];
  onChange: (text: string) => void;
  onUndo: () => void;
  onSave: () => void;
  onAcceptBlock: (blockId: string, choice: ConflictBlockChoice) => void;
  onToggleDelegate: (blockId: string) => void;
  onCursorOffset?: (offset: number) => void;
  wordWrap: boolean;
  showWhitespace: boolean;
  ariaLabel: string;
}

export interface ConflictResultEditorHandle {
  /** Selects a 1-based line and scrolls it into view. */
  selectLine(line: number): void;
  /** Moves the cursor to the block's current side and focuses the editor. */
  focusBlock(blockId: string): void;
}

interface CursorMemory {
  anchor: number;
  head: number;
}

/** Last cursor of each opened path, so a remount restores it instead of line 1. */
const CURSOR_MEMORY_LIMIT = 128;
const cursorMemory = new Map<string, CursorMemory>();

function cursorKey(taskId: string, path: string): string {
  return `${taskId}\u0000${path}`;
}

function rememberCursor(key: string, cursor: CursorMemory): void {
  if (cursorMemory.has(key)) cursorMemory.delete(key);
  cursorMemory.set(key, cursor);
  if (cursorMemory.size <= CURSOR_MEMORY_LIMIT) return;
  const oldest = cursorMemory.keys().next().value;
  if (oldest !== undefined) cursorMemory.delete(oldest);
}

export const ConflictResultEditor = forwardRef<
  ConflictResultEditorHandle,
  ConflictResultEditorProps
>(function ConflictResultEditor(
  {
    taskId,
    path,
    draftText,
    ranges,
    delegatedIds,
    onChange,
    onUndo,
    onSave,
    onAcceptBlock,
    onToggleDelegate,
    onCursorOffset,
    wordWrap,
    showWhitespace,
    ariaLabel,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  /** The draft text the view is known to hold, updated on every own edit. */
  const syncedDraftRef = useRef('');
  const onChangeRef = useRef(onChange);
  const onUndoRef = useRef(onUndo);
  const onSaveRef = useRef(onSave);
  const onCursorOffsetRef = useRef(onCursorOffset);
  onChangeRef.current = onChange;
  onUndoRef.current = onUndo;
  onSaveRef.current = onSave;
  onCursorOffsetRef.current = onCursorOffset;
  const rangesRef = useRef(ranges);
  const delegatedIdsRef = useRef(delegatedIds);
  rangesRef.current = ranges;
  delegatedIdsRef.current = delegatedIds;
  const appliedRangesRef = useRef<readonly ConflictRange[] | null>(null);
  const appliedDelegatedRef = useRef<readonly string[] | null>(null);
  const viewportRef = useRef<{ from: number; to: number } | null>(null);
  const appliedLayoutRef = useRef({ wordWrap, showWhitespace });
  const langCompartment = useMemo(() => new Compartment(), []);
  const wrapCompartment = useMemo(() => new Compartment(), []);
  const whitespaceCompartment = useMemo(() => new Compartment(), []);
  const widgetContextRef = useRef<ConflictWidgetContext>({
    delegatedIds: [],
    onAcceptBlock: () => undefined,
    onToggleDelegate: () => undefined,
  });
  widgetContextRef.current = { delegatedIds, onAcceptBlock, onToggleDelegate };
  const decorationsExtension = useMemo(() => conflictDecorationsExtension(widgetContextRef), []);

  const selectLine = useCallback((line: number): void => {
    const view = viewRef.current;
    if (view === null) return;
    const clamped = Math.min(Math.max(1, Math.round(line)), view.state.doc.lines);
    const target = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: target.from, head: target.to },
      effects: EditorView.scrollIntoView(target.from, { y: 'center' }),
    });
    view.focus();
  }, []);

  const focusBlock = useCallback((blockId: string): void => {
    const view = viewRef.current;
    if (view === null) return;
    const range = rangesRef.current.find((candidate) => candidate.block.id === blockId);
    if (range === undefined) return;
    const offset = range.current.start < range.current.end ? range.current.start : range.start;
    const clamped = Math.min(Math.max(0, offset), view.state.doc.length);
    const line = view.state.doc.lineAt(clamped);
    view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
    view.focus();
  }, []);

  useImperativeHandle(ref, () => ({ selectLine, focusBlock }), [selectLine, focusBlock]);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;

    syncedDraftRef.current = draftText;
    const initialLang = getLoadedDiffLanguage(path);
    const key = cursorKey(taskId, path);
    const remembered = cursorMemory.get(key);
    const selection =
      remembered === undefined
        ? undefined
        : {
            anchor: Math.min(Math.max(0, remembered.anchor), draftText.length),
            head: Math.min(Math.max(0, remembered.head), draftText.length),
          };
    const state = EditorState.create({
      doc: draftText,
      ...(selection === undefined ? {} : { selection }),
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        drawSelection(),
        search({ top: true }),
        diffEditorTheme,
        diffHighlightStyle,
        decorationsExtension,
        langCompartment.of(initialLang ?? []),
        keymap.of([
          {
            key: 'Mod-z',
            preventDefault: true,
            run: () => {
              onUndoRef.current();
              return true;
            },
          },
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
          ...defaultKeymap,
          ...searchKeymap,
        ]),
        EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
        EditorView.updateListener.of((update) => {
          const external = update.transactions.some(isExternalSync);
          if (update.docChanged && !external) {
            const text = update.state.doc.toString();
            syncedDraftRef.current = text;
            onChangeRef.current(text);
          }
          if (update.selectionSet) {
            onCursorOffsetRef.current?.(update.state.selection.main.head);
          }
          if (update.viewportChanged) {
            const next = conflictViewportRange(update.view);
            const previous = viewportRef.current;
            if (previous === null || previous.from !== next.from || previous.to !== next.to) {
              viewportRef.current = next;
              update.view.dispatch({ effects: setConflictViewportEffect.of(next) });
            }
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    appliedRangesRef.current = rangesRef.current;
    appliedDelegatedRef.current = delegatedIdsRef.current;
    const initialViewport = conflictViewportRange(view);
    viewportRef.current = initialViewport;
    view.dispatch({
      effects: [
        setConflictDecorationsEffect.of({
          ranges: rangesRef.current,
          delegatedIds: delegatedIdsRef.current,
        }),
        setConflictViewportEffect.of(initialViewport),
      ],
    });

    let active = true;
    if (initialLang === null) {
      void loadDiffLanguage(path).then((language) => {
        if (!active || language === null) return;
        view.dispatch({ effects: langCompartment.reconfigure(language) });
      });
    }

    return () => {
      active = false;
      const main = view.state.selection.main;
      const length = view.state.doc.length;
      rememberCursor(key, {
        anchor: Math.min(Math.max(0, main.anchor), length),
        head: Math.min(Math.max(0, main.head), length),
      });
      viewportRef.current = null;
      view.destroy();
      viewRef.current = null;
    };
  }, [taskId, path, langCompartment, wrapCompartment, whitespaceCompartment, decorationsExtension]);

  useEffect(() => {
    if (appliedLayoutRef.current.wordWrap === wordWrap) return;
    appliedLayoutRef.current = { ...appliedLayoutRef.current, wordWrap };
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({
      effects: wrapCompartment.reconfigure(wordWrap ? EditorView.lineWrapping : []),
    });
  }, [wordWrap, wrapCompartment]);

  useEffect(() => {
    if (appliedLayoutRef.current.showWhitespace === showWhitespace) return;
    appliedLayoutRef.current = { ...appliedLayoutRef.current, showWhitespace };
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({
      effects: whitespaceCompartment.reconfigure(showWhitespace ? highlightWhitespace() : []),
    });
  }, [showWhitespace, whitespaceCompartment]);

  // The store is the truth: accept, undo, reload and silent refreshes replace
  // the document with one external transaction, which is never written back.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (draftText === syncedDraftRef.current) return;
    syncedDraftRef.current = draftText;
    if (view.state.doc.toString() === draftText) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: draftText },
      annotations: externalSyncAnnotation.of(true),
    });
  }, [draftText]);

  // New ranges or delegated ids arrive as one effect: the fields rebuild their
  // sets then, while typing only maps the existing decorations through changes.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (appliedRangesRef.current === ranges && appliedDelegatedRef.current === delegatedIds) {
      return;
    }
    appliedRangesRef.current = ranges;
    appliedDelegatedRef.current = delegatedIds;
    view.dispatch({
      effects: setConflictDecorationsEffect.of({ ranges, delegatedIds }),
    });
  }, [ranges, delegatedIds]);

  return <div className="conflict-result-editor-mount" ref={hostRef} />;
});
