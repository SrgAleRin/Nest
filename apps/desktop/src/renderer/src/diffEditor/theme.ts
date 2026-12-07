import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

/**
 * Nests's look for the in-place diff editor.
 *
 * Every colour is a Nest CSS custom property, never a literal: the theme then
 * follows `dark`, `dim`, `light` and any user accent without a second theme
 * object and without a re-render — switching `data-theme` repaints CodeMirror
 * exactly like the surrounding diff. Sizes multiply by `--density` for the same
 * reason.
 */
export const diffEditorTheme: Extension = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--bg)',
    color: 'var(--text)',
    fontFamily: 'var(--diff-font, var(--mono))',
    fontSize: 'calc(var(--diff-font-size, 13px) * var(--density))',
    lineHeight: 'var(--diff-line-height, 1.4)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: 'inherit',
    overflow: 'auto',
  },
  '.cm-content': {
    caretColor: 'var(--text)',
    padding: '4px 0',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--surface-input)',
    color: 'var(--muted)',
    borderRight: '1px solid var(--border-soft)',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 6px',
    cursor: 'pointer',
  },
  '.cm-lineNumbers .cm-gutterElement:hover': {
    color: 'var(--blue)',
    textDecoration: 'underline',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--blue) 7%, transparent)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'color-mix(in srgb, var(--blue) 12%, transparent)',
    color: 'var(--text)',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--blue) 28%, transparent)',
  },
  '&.cm-focused .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--blue) 34%, transparent)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--text)',
    borderLeftWidth: '2px',
  },
  '.cm-panels': {
    backgroundColor: 'var(--panel)',
    color: 'var(--text)',
    borderBottom: '1px solid var(--border)',
  },
  '.cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--border)',
    borderBottom: 'none',
  },
  '.cm-search': {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 8px',
    fontSize: 'calc(11.5px * var(--density))',
  },
  '.cm-search label': {
    color: 'var(--muted)',
  },
  '.cm-textfield': {
    backgroundColor: 'var(--surface-input)',
    color: 'var(--text)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    padding: '2px 6px',
    fontFamily: 'inherit',
  },
  '.cm-textfield:focus': {
    borderColor: 'var(--blue)',
    outline: 'none',
  },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'var(--surface-input)',
    color: 'var(--text)',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    padding: '2px 8px',
    fontSize: 'calc(11px * var(--density))',
    cursor: 'pointer',
  },
  '.cm-button:hover': {
    borderColor: 'var(--blue)',
    color: 'var(--text)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--amber) 30%, transparent)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--amber) 55%, transparent)',
  },
  /*
   * Merge view: changed, deleted and collapsed regions read like the diff.
   *
   * `@codemirror/merge` paints its own marks in `baseTheme`, and its light-mode
   * rules (`&light.cm-merge-b .cm-changedText`, `&light .cm-collapsedLines`)
   * carry one class more than a plain descendant selector. Naming the editor in
   * the selector clears that bar, so no gradient underline survives on changed
   * or deleted text and the collapsed-lines row follows the panel instead of
   * the hard-coded `#f3f3f3`.
   */
  '.cm-changedLine': {
    backgroundColor: 'color-mix(in srgb, var(--green) var(--diff-change-fill, 22%), transparent)',
    boxShadow: 'inset var(--diff-change-edge, 3px) 0 0 var(--green)',
  },
  '&.cm-editor.cm-merge-b .cm-changedText, &.cm-editor .cm-changedText': {
    backgroundColor: 'color-mix(in srgb, var(--green) 28%, transparent)',
    backgroundImage: 'none',
  },
  '.cm-deletedChunk': {
    backgroundColor: 'color-mix(in srgb, var(--red) var(--diff-change-fill, 22%), transparent)',
    boxShadow: 'inset var(--diff-change-edge, 3px) 0 0 var(--red)',
    padding: '2px 0',
    paddingLeft: '0',
  },
  '&.cm-editor.cm-merge-b .cm-deletedText, &.cm-editor .cm-deletedChunk .cm-deletedText': {
    backgroundColor: 'color-mix(in srgb, var(--red) 28%, transparent)',
    backgroundImage: 'none',
  },
  '&.cm-editor .cm-collapsedLines, .cm-collapsedLines': {
    backgroundColor: 'var(--panel)',
    backgroundImage: 'none',
    color: 'var(--muted)',
    borderTop: '1px solid var(--border-soft)',
    borderBottom: '1px solid var(--border-soft)',
    padding: '3px 10px',
    fontSize: 'calc(11px * var(--density))',
    cursor: 'pointer',
  },
  '.cm-collapsedLines:hover': {
    color: 'var(--text)',
  },
});

/**
 * Token colours, in Nest's variables so they work on the dark and the light
 * editor background alike. Lezer takes any CSS colour string, including
 * `var(...)`, so no per-theme copy of the style is needed.
 */
export const diffHighlightStyle = syntaxHighlighting(
  HighlightStyle.define([
    {
      tag: [tags.comment, tags.lineComment, tags.blockComment],
      color: 'var(--muted)',
      fontStyle: 'italic',
    },
    {
      tag: [
        tags.keyword,
        tags.controlKeyword,
        tags.definitionKeyword,
        tags.moduleKeyword,
        tags.operatorKeyword,
        tags.self,
        tags.modifier,
      ],
      color: 'var(--blue)',
    },
    { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: 'var(--muted)' },
    {
      tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character],
      color: 'var(--green)',
    },
    {
      tag: [tags.number, tags.bool, tags.null, tags.atom, tags.constant(tags.variableName)],
      color: 'var(--amber)',
    },
    { tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--amber)' },
    {
      tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
      color: 'var(--blue)',
    },
    { tag: [tags.variableName, tags.propertyName], color: 'var(--text)' },
    {
      tag: [tags.definition(tags.variableName), tags.definition(tags.propertyName)],
      color: 'var(--text)',
    },
    { tag: [tags.standard(tags.variableName), tags.labelName], color: 'var(--green)' },
    { tag: [tags.macroName, tags.meta, tags.annotation], color: 'var(--muted)' },
    { tag: [tags.tagName, tags.deleted], color: 'var(--red)' },
    { tag: tags.attributeName, color: 'var(--amber)' },
    { tag: tags.inserted, color: 'var(--green)' },
    { tag: [tags.heading, tags.strong], color: 'var(--text)', fontWeight: '600' },
    { tag: tags.emphasis, fontStyle: 'italic' },
    { tag: [tags.link, tags.url], color: 'var(--blue)', textDecoration: 'underline' },
    { tag: tags.invalid, color: 'var(--red)' },
  ]),
);
