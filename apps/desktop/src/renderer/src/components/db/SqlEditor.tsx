import { useEffect, useMemo, useRef } from 'react';
import type { ReactElement, RefObject } from 'react';
import { Compartment, EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { MSSQL, MySQL, PostgreSQL, sql } from '@codemirror/lang-sql';
import type { SQLNamespace } from '@codemirror/lang-sql';
import { autocompletion } from '@codemirror/autocomplete';
import type { DbKind } from '@nest/shared';
import { diffEditorTheme, diffHighlightStyle } from '../../diffEditor/theme';
import { formatSql } from './format';
import { resolveRunTarget, tokenRangeAt } from './runTarget';

/** Toolbar hook into the mounted editor: the Run button needs its selection and cursor. */
export interface SqlEditorHandle {
  /** Runs the selection when there is one, else the statement under the cursor. */
  run(): void;
  focus(): void;
}

export interface SqlEditorProps {
  value: string;
  onChange: (value: string) => void;
  dialect: DbKind;
  /** Cached schema for autocomplete; the language data provides the sources. */
  schema?: SQLNamespace;
  onRun: (sql: string) => void;
  onRunAll: () => void;
  onFormat: () => void;
  /** 1-based caret target for a failed statement; `nonce` changes on every jump so a repeat still moves. */
  errorTarget?: { line: number; column: number; nonce: number; focus?: boolean } | null;
  disabled?: boolean;
  /** Optional handle so the panel's Run button runs what the keybinding would. */
  handleRef?: RefObject<SqlEditorHandle | null>;
}

interface EditorHandlers {
  onChange: (value: string) => void;
  onRun: (sql: string) => void;
  onRunAll: () => void;
  onFormat: () => void;
  dialect: DbKind;
  schema?: SQLNamespace;
  disabled: boolean;
}

/** Replaces the underlined error token; `null` clears it and `{ from: to }` is empty. */
const setErrorToken = StateEffect.define<{ from: number; to: number } | null>();

const errorTokenMark = Decoration.mark({ class: 'db-error-token' });

function errorTokenDecorations(range: { from: number; to: number } | null): DecorationSet {
  if (range === null || range.to <= range.from) return Decoration.none;
  return Decoration.set([errorTokenMark.range(range.from, range.to)]);
}

const errorTokenField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setErrorToken)) return errorTokenDecorations(effect.value);
    }
    return value.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

const errorTokenTheme = EditorView.baseTheme({
  '.db-error-token': { textDecoration: 'underline wavy var(--red, #e5484d)' },
});

function dialectExtension(dialect: DbKind, schema?: SQLNamespace): Extension {
  const spec = dialect === 'postgres' ? PostgreSQL : dialect === 'mysql' ? MySQL : MSSQL;
  return sql({
    dialect: spec,
    upperCaseKeywords: true,
    ...(schema === undefined ? {} : { schema }),
  });
}

function readOnlyExtension(disabled: boolean): Extension[] {
  return [EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled)];
}

function runSelectionOrStatement(view: EditorView, handlers: EditorHandlers): void {
  const selection = view.state.selection.main;
  const range = selection.to > selection.from ? { from: selection.from, to: selection.to } : null;
  const target = resolveRunTarget(
    view.state.doc.toString(),
    range,
    selection.head,
    handlers.dialect,
  );
  if (target.trim() === '') return;
  handlers.onRun(target);
}

function insertTwoSpaces(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  const { from, to } = view.state.selection.main;
  view.dispatch({
    changes: { from, to, insert: '  ' },
    selection: { anchor: from + 2 },
    userEvent: 'input',
  });
  return true;
}

/**
 * The SQL editor of the Database tab: CodeMirror 6 with the dialect language in
 * a compartment, so switching the connection's SQL flavour reconfigures the
 * parser without rebuilding the view, the document or the undo history.
 */
export function SqlEditor({
  value,
  onChange,
  dialect,
  schema,
  onRun,
  onRunAll,
  onFormat,
  errorTarget = null,
  disabled = false,
  handleRef,
}: SqlEditorProps): ReactElement {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const initialValueRef = useRef(value);
  const handlersRef = useRef<EditorHandlers>({
    onChange,
    onRun,
    onRunAll,
    onFormat,
    dialect,
    schema,
    disabled,
  });
  const appliedRef = useRef({ dialect, schema, disabled });

  const languageCompartment = useMemo(() => new Compartment(), []);
  const readOnlyCompartment = useMemo(() => new Compartment(), []);

  useEffect(() => {
    handlersRef.current = { onChange, onRun, onRunAll, onFormat, dialect, schema, disabled };
  });

  const handle = useMemo<SqlEditorHandle>(
    () => ({
      run(): void {
        const view = viewRef.current;
        if (view === null) return;
        runSelectionOrStatement(view, handlersRef.current);
      },
      focus(): void {
        viewRef.current?.focus();
      },
    }),
    [],
  );

  useEffect(() => {
    if (handleRef === undefined) return;
    handleRef.current = handle;
    return () => {
      if (handleRef.current === handle) handleRef.current = null;
    };
  }, [handleRef, handle]);

  // One view per mount. StrictMode mounts, unmounts and mounts again, so the
  // cleanup destroys the view and clears the ref: the second mount builds the
  // only remaining editor instead of stacking two hosts on the same node.
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;
    appliedRef.current = {
      dialect: handlersRef.current.dialect,
      schema: handlersRef.current.schema,
      disabled: handlersRef.current.disabled,
    };
    let alive = true;

    const formatSelection = (view: EditorView): void => {
      const selection = view.state.selection.main;
      if (selection.to <= selection.from) {
        handlersRef.current.onFormat();
        return;
      }
      const selected = view.state.doc.sliceString(selection.from, selection.to);
      if (selected.trim() === '') {
        handlersRef.current.onFormat();
        return;
      }
      const currentDialect = handlersRef.current.dialect;
      const docBefore = view.state.doc;
      void formatSql(selected, currentDialect).then((formatted) => {
        if (
          !alive ||
          formatted === selected ||
          viewRef.current !== view ||
          view.state.doc !== docBefore
        ) {
          return;
        }
        view.dispatch({
          changes: { from: selection.from, to: selection.to, insert: formatted },
        });
      });
    };

    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        lineNumbers(),
        history(),
        drawSelection(),
        highlightActiveLine(),
        diffEditorTheme,
        diffHighlightStyle,
        errorTokenField,
        errorTokenTheme,
        autocompletion({ activateOnTyping: true }),
        languageCompartment.of(
          dialectExtension(handlersRef.current.dialect, handlersRef.current.schema),
        ),
        readOnlyCompartment.of(readOnlyExtension(handlersRef.current.disabled)),
        Prec.highest(
          keymap.of([
            {
              key: 'Mod-Enter',
              preventDefault: true,
              run: (view) => {
                runSelectionOrStatement(view, handlersRef.current);
                return true;
              },
            },
            {
              key: 'Mod-Shift-Enter',
              preventDefault: true,
              run: () => {
                handlersRef.current.onRunAll();
                return true;
              },
            },
            {
              key: 'Shift-Alt-f',
              preventDefault: true,
              run: (view) => {
                formatSelection(view);
                return true;
              },
            },
            { key: 'Tab', preventDefault: true, run: insertTwoSpaces },
          ]),
        ),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) handlersRef.current.onChange(update.state.doc.toString());
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      alive = false;
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
  }, [languageCompartment, readOnlyCompartment]);

  // Another value (a draft swap, a format or a restore) replaces the document;
  // the user's own typing already matches, so the cursor stays where it is.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (view.state.doc.toString() === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (appliedRef.current.dialect === dialect && appliedRef.current.schema === schema) return;
    appliedRef.current.dialect = dialect;
    appliedRef.current.schema = schema;
    view.dispatch({
      effects: languageCompartment.reconfigure(dialectExtension(dialect, schema)),
    });
  }, [dialect, schema, languageCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null || appliedRef.current.disabled === disabled) return;
    appliedRef.current.disabled = disabled;
    view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(disabled)) });
  }, [disabled, readOnlyCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (errorTarget === null) {
      view.dispatch({ effects: setErrorToken.of(null) });
      return;
    }
    const doc = view.state.doc;
    const lineNumber = Math.min(Math.max(1, Math.round(errorTarget.line)), doc.lines);
    const line = doc.line(lineNumber);
    const column = Math.min(Math.max(1, Math.round(errorTarget.column)), line.length + 1);
    const offset = line.from + column - 1;
    const token = tokenRangeAt(doc.toString(), offset + 1);
    if (errorTarget.focus === false) {
      view.dispatch({ effects: setErrorToken.of(token) });
      return;
    }
    view.dispatch({
      selection: { anchor: offset },
      effects: [EditorView.scrollIntoView(offset, { y: 'center' }), setErrorToken.of(token)],
    });
    view.focus();
  }, [errorTarget]);

  return (
    <div
      className={`db-editor${disabled ? ' db-editor-disabled' : ''}`}
      ref={hostRef}
      data-testid="db-editor"
    />
  );
}
