import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap } from '@codemirror/commands';
import { search, searchKeymap } from '@codemirror/search';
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
  onChange: (text: string) => void;
  onUndo: () => void;
  onSave: () => void;
  ariaLabel: string;
}

export interface ConflictResultEditorHandle {
  /** Selects a 1-based line and scrolls it into view. */
  selectLine(line: number): void;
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
  { taskId, path, draftText, onChange, onUndo, onSave, ariaLabel },
  ref,
) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  /** The draft text the view is known to hold, updated on every own edit. */
  const syncedDraftRef = useRef('');
  const onChangeRef = useRef(onChange);
  const onUndoRef = useRef(onUndo);
  const onSaveRef = useRef(onSave);
  onChangeRef.current = onChange;
  onUndoRef.current = onUndo;
  onSaveRef.current = onSave;
  const langCompartment = useMemo(() => new Compartment(), []);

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

  useImperativeHandle(ref, () => ({ selectLine }), [selectLine]);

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
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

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
      view.destroy();
      viewRef.current = null;
    };
  }, [taskId, path, langCompartment]);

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

  return <div className="conflict-result-editor-mount" ref={hostRef} />;
});
