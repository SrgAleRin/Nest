import { describe, expect, it } from 'vitest';
import { diffEditorEscapeAction } from './escape';

/**
 * The `Escape` contract of the diff editor: the search panel first, then the
 * tab only when there is no draft to lose.
 */

describe('diffEditorEscapeAction', () => {
  it('closes an open search panel in both modes', () => {
    expect(diffEditorEscapeAction(false, true)).toBe('close-search-and-stop');
    expect(diffEditorEscapeAction(true, true)).toBe('close-search-and-stop');
  });

  it('keeps an editable draft tab open', () => {
    expect(diffEditorEscapeAction(false, false)).toBe('stop');
  });

  it('lets a read-only external snapshot bubble up to close its tab', () => {
    expect(diffEditorEscapeAction(true, false)).toBe('pass');
  });
});
