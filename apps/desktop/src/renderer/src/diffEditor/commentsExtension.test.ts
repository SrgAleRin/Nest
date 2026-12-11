import { describe, expect, it } from 'vitest';
import type { RefObject } from 'react';
import { Chunk, unifiedMergeView } from '@codemirror/merge';
import { EditorState, Text } from '@codemirror/state';
import type { WidgetType } from '@codemirror/view';
import type { CommentView } from '@nest/shared';
import {
  commentSendActionLabel,
  commentSentBadgeLabel,
  createDiffCommentsExtension,
  diffCommentsDecorations,
  diffComposerDraft,
  rememberDiffComposerDraft,
  resetDiffComposerDrafts,
  resolveInlineCommentPosition,
} from './commentsExtension';
import type { DiffCommentComposerState, DiffCommentsCallbacks } from './commentsExtension';

/**
 * Real `Chunk.build` output and a real `EditorState`, not stubs: the anchor of
 * a note is a function of the merge view's own chunk geometry, and the block
 * widgets are validated by CodeMirror when the state is created — a wrong shape
 * throws `Block decorations may not be specified via plugins` there and nowhere
 * else.
 */

function comment(
  overrides: Pick<CommentView, 'line' | 'side'> & Partial<CommentView>,
): CommentView {
  return {
    id: `c-${overrides.line}-${overrides.side}`,
    taskId: 'task-1',
    filePath: 'src/app.ts',
    endLine: overrides.line,
    scope: 'line',
    body: 'This line looks wrong.',
    status: 'open',
    stale: false,
    excerpt: null,
    anchorMode: null,
    sentAt: null,
    sentSessionId: null,
    sentSessionTitle: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    placement: { kind: 'inline' },
    ...overrides,
  };
}

const callbacksRef: RefObject<DiffCommentsCallbacks> = {
  current: {
    activeSessionTitle: null,
    busy: false,
    canComment: true,
    onOpenComposer: () => {},
    onSubmitComposer: () => {},
    onCancelComposer: () => {},
    onSend: () => {},
    onResolve: () => {},
    onSaveEdit: () => {},
    onDelete: () => {},
  },
};

const composer: DiffCommentComposerState = {
  filePath: 'src/app.ts',
  id: 1,
  line: 2,
  endLine: 3,
  side: 'new',
  staged: false,
};

/** A state with a unified merge view, i.e. the one the editor mounts. */
function mergedState(
  original: readonly string[],
  edited: readonly string[],
  comments: readonly CommentView[],
  draft: DiffCommentComposerState | null,
): EditorState {
  return EditorState.create({
    doc: Text.of([...edited]),
    extensions: [
      unifiedMergeView({ original: Text.of([...original]).toString() }),
      createDiffCommentsExtension({ comments, composer: draft, callbacksRef }),
    ],
  });
}

/** The widgets a state's decoration field holds, in document order. */
function widgets(state: EditorState): WidgetType[] {
  const out: WidgetType[] = [];
  state.field(diffCommentsDecorations).between(0, state.doc.length, (_from, _to, value) => {
    const widget = value.spec.widget;
    if (widget !== undefined) out.push(widget);
  });
  return out;
}

describe('resolveInlineCommentPosition', () => {
  it('anchors a new-side note at the end of its line', () => {
    const doc = Text.of(['a', 'b', 'c']);
    expect(resolveInlineCommentPosition(doc, Text.empty, [], { line: 2, side: 'new' })).toBe(
      doc.line(2).to,
    );
  });

  it('clamps a new-side note into the document', () => {
    const doc = Text.of(['a', 'b', 'c']);
    expect(resolveInlineCommentPosition(doc, Text.empty, [], { line: 0, side: 'new' })).toBe(
      doc.line(1).to,
    );
    expect(resolveInlineCommentPosition(doc, Text.empty, [], { line: 99, side: 'new' })).toBe(
      doc.line(3).to,
    );
  });

  it('clamps an old-side note into the baseline before mapping it', () => {
    const original = Text.of(['a', 'b', 'c']);
    const doc = Text.of(['a', 'B', 'c']);
    const chunks = Chunk.build(original, doc);
    // Clamped to the last baseline line, which no chunk covers and no chunk
    // follows: the note has nowhere to go but the top of the document.
    expect(resolveInlineCommentPosition(doc, original, chunks, { line: 42, side: 'old' })).toBe(
      doc.line(1).to,
    );
  });

  it('maps an old-side note onto the chunk that replaced its line', () => {
    const original = Text.of(['a', 'b', 'c']);
    const doc = Text.of(['a', 'B', 'c']);
    const chunks = Chunk.build(original, doc);
    // The replacement starts at a line start, so a `side: -1` widget sits right
    // above the changed line instead of after it.
    expect(resolveInlineCommentPosition(doc, original, chunks, { line: 2, side: 'old' })).toBe(
      doc.line(2).from,
    );
  });

  it('keeps an old-side note next to a pure deletion', () => {
    const original = Text.of(['a', 'b', 'c', 'd']);
    const doc = Text.of(['a', 'c', 'd']);
    const chunks = Chunk.build(original, doc);
    expect(resolveInlineCommentPosition(doc, original, chunks, { line: 2, side: 'old' })).toBe(
      doc.line(2).from,
    );
  });

  it('moves an old-side note forward to the next change', () => {
    const original = Text.of(['a', 'b', 'c', 'd', 'e']);
    const doc = Text.of(['a', 'b', 'c', 'D', 'e']);
    const chunks = Chunk.build(original, doc);
    expect(resolveInlineCommentPosition(doc, original, chunks, { line: 2, side: 'old' })).toBe(
      doc.line(4).from,
    );
  });

  it('falls back to the top of the document without chunks', () => {
    const doc = Text.of(['a', 'b', 'c']);
    expect(
      resolveInlineCommentPosition(doc, Text.of(['a', 'b', 'c']), [], { line: 3, side: 'old' }),
    ).toBe(doc.line(1).to);
  });
});

describe('createDiffCommentsExtension', () => {
  it('mounts headlessly in a unified merge view', () => {
    const state = mergedState(['a', 'b', 'c'], ['a', 'B', 'c'], [], null);
    expect(state.field(diffCommentsDecorations).size).toBe(0);
  });

  it('draws one thread per note, on both sides of the diff', () => {
    const state = mergedState(
      ['a', 'b', 'c'],
      ['a', 'B', 'c'],
      [
        comment({ line: 2, side: 'new', id: 'new-2' }),
        comment({ line: 2, side: 'old', id: 'old-2' }),
      ],
      null,
    );
    expect(state.field(diffCommentsDecorations).size).toBe(2);
  });

  it('draws the composer and highlights its range', () => {
    const state = mergedState(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd'], [], composer);
    // Two highlighted lines plus the composer widget itself.
    expect(state.field(diffCommentsDecorations).size).toBe(3);
  });

  it('allows two notes and the composer on one line', () => {
    const state = mergedState(
      ['a', 'b', 'c'],
      ['a', 'B', 'c'],
      [
        comment({ line: 2, side: 'new', id: 'first' }),
        comment({ line: 2, side: 'new', id: 'second' }),
      ],
      { ...composer, line: 2, endLine: 2 },
    );
    expect(state.field(diffCommentsDecorations).size).toBe(4);
  });

  it('only highlights the range of a new-side composer', () => {
    const state = mergedState(['a', 'b', 'c'], ['a', 'B', 'c'], [], { ...composer, side: 'old' });
    expect(state.field(diffCommentsDecorations).size).toBe(1);
  });
});

describe('file notes', () => {
  /**
   * A note about the whole file carries the sentinel `line: 1`, so the only
   * thing that keeps it off a line is its `scope`.
   */
  function fileComment(overrides: Partial<CommentView> = {}): CommentView {
    return {
      ...comment({ line: 1, side: 'new' }),
      scope: 'file',
      placement: { kind: 'file' },
      ...overrides,
    };
  }

  it('draws no widget for a file note', () => {
    const state = mergedState(['a', 'b', 'c'], ['a', 'B', 'c'], [fileComment()], null);
    expect(state.field(diffCommentsDecorations).size).toBe(0);
    expect(widgets(state)).toHaveLength(0);
  });

  it('still draws the line notes next to a file note', () => {
    const state = mergedState(
      ['a', 'b', 'c'],
      ['a', 'B', 'c'],
      [fileComment(), comment({ line: 2, side: 'new', id: 'on-a-line' })],
      null,
    );
    expect(state.field(diffCommentsDecorations).size).toBe(1);
    expect(widgets(state)).toHaveLength(1);
  });
});

describe('CommentThreadWidget eq', () => {
  it('redraws when the note becomes sent or its session title changes', () => {
    const base = comment({ line: 2, side: 'new', id: 'note' });
    const unsent = mergedState(['a', 'b', 'c'], ['a', 'B', 'c'], [base], null);
    const unsentAgain = mergedState(['a', 'b', 'c'], ['a', 'B', 'c'], [base], null);
    const sent = mergedState(
      ['a', 'b', 'c'],
      ['a', 'B', 'c'],
      [{ ...base, sentAt: '2026-01-02T00:00:00.000Z', sentSessionTitle: null }],
      null,
    );
    const sentTitled = mergedState(
      ['a', 'b', 'c'],
      ['a', 'B', 'c'],
      [{ ...base, sentAt: '2026-01-02T00:00:00.000Z', sentSessionTitle: 'pi #1' }],
      null,
    );

    const [first] = widgets(unsent);
    const [second] = widgets(unsentAgain);
    const [becameSent] = widgets(sent);
    const [titled] = widgets(sentTitled);

    // Same content: the DOM survives a rebuild.
    expect(first?.eq(second as WidgetType)).toBe(true);
    // A new `sentAt` or `sentSessionTitle` must redraw the widget at once.
    expect(first?.eq(becameSent as WidgetType)).toBe(false);
    expect(becameSent?.eq(titled as WidgetType)).toBe(false);
  });
});

describe('comment sent labels', () => {
  it('marks only an open note that was delivered', () => {
    expect(commentSentBadgeLabel(comment({ line: 2, side: 'new' }))).toBeNull();
    expect(
      commentSentBadgeLabel(comment({ line: 2, side: 'new', sentAt: '2026-01-02T00:00:00.000Z' })),
    ).toBe('Sent');
    expect(
      commentSentBadgeLabel(
        comment({
          line: 2,
          side: 'new',
          sentAt: '2026-01-02T00:00:00.000Z',
          sentSessionTitle: 'pi #1',
        }),
      ),
    ).toBe('Sent · pi #1');
    // A resolved note reads as resolved, not as sent.
    expect(
      commentSentBadgeLabel(
        comment({
          line: 2,
          side: 'new',
          status: 'resolved',
          sentAt: '2026-01-02T00:00:00.000Z',
          sentSessionTitle: 'pi #1',
        }),
      ),
    ).toBeNull();
  });

  it('labels the send action Resend only for an open delivered note', () => {
    expect(commentSendActionLabel(comment({ line: 2, side: 'new' }))).toBe('Send to agent…');
    expect(
      commentSendActionLabel(comment({ line: 2, side: 'new', sentAt: '2026-01-02T00:00:00.000Z' })),
    ).toBe('Resend…');
    expect(
      commentSendActionLabel(
        comment({
          line: 2,
          side: 'new',
          status: 'resolved',
          sentAt: '2026-01-02T00:00:00.000Z',
        }),
      ),
    ).toBe('Send to agent…');
  });
});

describe('composer drafts', () => {
  it('hands the text back to the session that typed it', () => {
    resetDiffComposerDrafts();
    rememberDiffComposerDraft(composer, 'line five note');
    expect(diffComposerDraft(composer)).toBe('line five note');
  });

  it('never shows the text of an earlier composer on the same file and side', () => {
    resetDiffComposerDrafts();
    rememberDiffComposerDraft(composer, 'line five note');
    // A brand-new `+` on line ten is a new session, not a continuation.
    const lineTen: DiffCommentComposerState = { ...composer, id: 2, line: 10, endLine: 10 };
    expect(diffComposerDraft(lineTen)).toBe('');
    // And the stale entry is gone with it.
    expect(diffComposerDraft(composer)).toBe('');
  });

  it('keeps the newer text plus the extended range of the same session', () => {
    resetDiffComposerDrafts();
    rememberDiffComposerDraft(composer, 'range note');
    const extended: DiffCommentComposerState = { ...composer, endLine: 5 };
    expect(diffComposerDraft(extended)).toBe('range note');
  });

  it('stays separate per file and per side', () => {
    resetDiffComposerDrafts();
    rememberDiffComposerDraft(composer, 'new side');
    expect(diffComposerDraft({ ...composer, filePath: 'src/other.ts' })).toBe('');
    expect(diffComposerDraft({ ...composer, side: 'old' })).toBe('');
    expect(diffComposerDraft(composer)).toBe('new side');
  });

  it('drops everything when the panel goes away', () => {
    resetDiffComposerDrafts();
    rememberDiffComposerDraft(composer, 'half typed');
    resetDiffComposerDrafts();
    expect(diffComposerDraft(composer)).toBe('');
  });
});
