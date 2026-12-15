import { describe, expect, it } from 'vitest';
import { EditorState, Text } from '@codemirror/state';
import { lineSelectionOf } from './selection';

/**
 * The line range the editor reports to `Ask Agent`.
 *
 * The cases that matter are the boundaries: a selection that ends exactly at a
 * line start must not claim the line below it, a backwards drag is the same
 * range as a forwards one, and a caret with nothing selected is no selection
 * at all.
 */

const doc = Text.of(['one', 'two', 'three', 'four']);

/** Offsets come from the real document, so line breaks are counted correctly. */
function select(fromLine: number, fromCol: number, toLine: number, toCol: number): EditorState {
  const from = doc.line(fromLine).from + fromCol;
  const to = doc.line(toLine).from + toCol;
  return EditorState.create({ doc, selection: { anchor: from, head: to } });
}

describe('lineSelectionOf', () => {
  it('reports nothing while the selection is empty', () => {
    expect(lineSelectionOf(select(2, 1, 2, 1))).toBeNull();
  });

  it('reports a selection inside one line', () => {
    expect(lineSelectionOf(select(2, 1, 2, 3))).toEqual({
      startLine: 2,
      endLine: 2,
      text: 'wo',
    });
  });

  it('keeps a whole-line selection on its own line', () => {
    // Line 2 plus its line break: the selection ends at the start of line 3.
    expect(lineSelectionOf(select(2, 0, 3, 0))).toEqual({
      startLine: 2,
      endLine: 2,
      text: 'two\n',
    });
  });

  it('counts a line that the selection reaches into', () => {
    expect(lineSelectionOf(select(2, 1, 3, 2))).toEqual({
      startLine: 2,
      endLine: 3,
      text: 'wo\nth',
    });
  });

  it('reads a backwards drag as the same range', () => {
    expect(lineSelectionOf(select(3, 2, 2, 1))).toEqual(lineSelectionOf(select(2, 1, 3, 2)));
  });

  it('selects up to the end of the document without inventing a line', () => {
    expect(lineSelectionOf(select(4, 0, 4, 4))).toEqual({
      startLine: 4,
      endLine: 4,
      text: 'four',
    });
  });

  it('reports a one-character selection at the last line start', () => {
    expect(lineSelectionOf(select(4, 0, 4, 1))).toEqual({
      startLine: 4,
      endLine: 4,
      text: 'f',
    });
  });
});
