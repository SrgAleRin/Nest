import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  CommentView,
  DiffFile,
  DiffHunk,
  DiffLine,
  GitDiff,
  GitFile,
  ReviewComment,
} from '@nest/shared';
import {
  buildRows,
  clearDiffSelection,
  CommentThread,
  countedNoun,
  DiffFileHeader,
  DiffHead,
  DiffLineContent,
  extractHistoryLineExcerpt,
  firstDiffLine,
  notesButtonLabel,
  renderCompareRow,
  shouldPrefetchDiffEdit,
  type DiffRow,
  type HistoryAskTargets,
} from './DiffPanel';
import type { NotesCounts } from '../commentPlacement';
import { fileUndoPermission } from '../diffUndo';
import type { DiffRequest } from '../diffTarget';
import {
  clampPreviewLine,
  FilePreview,
  MAX_ASK_EXCERPT_LINES,
  previewLineExcerpt,
} from './FilePreviewPanel';
import { createGitSnapshotStore } from '../state/gitSnapshot';

function store() {
  return createGitSnapshotStore({
    // Nothing in this file reads git: the selection is memory only.
    invoke: () => new Promise(() => {}),
  });
}

describe('show all files', () => {
  it('clears the single-file selection of the task memory', () => {
    const git = store();
    git.updateMemory('task-a', { selection: { path: 'src/app.ts', mode: 'staged' } });
    git.updateMemory('task-b', { selection: { path: 'src/other.ts', mode: 'unstaged' } });

    clearDiffSelection(git, 'task-a');

    expect(git.getMemory('task-a').selection).toBeNull();
    // The other task keeps its own selection: memory is per task.
    expect(git.getMemory('task-b').selection).toEqual({
      path: 'src/other.ts',
      mode: 'unstaged',
    });
  });

  it('leaves the rest of the memory alone', () => {
    const git = store();
    git.updateMemory('task-a', {
      draft: 'fix: something',
      amend: true,
      filter: 'app',
      view: 'list',
      selection: { path: 'src/app.ts', mode: 'unstaged' },
    });

    clearDiffSelection(git, 'task-a');

    expect(git.getMemory('task-a')).toEqual({
      draft: 'fix: something',
      amend: true,
      filter: 'app',
      view: 'list',
      selection: null,
    });
  });

  it('is a no-op for a task that was never selected in', () => {
    const git = store();
    clearDiffSelection(git, 'task-a');
    expect(git.getMemory('task-a').selection).toBeNull();
  });
});

describe('DiffLineContent whitespace display', () => {
  const line: DiffLine = {
    type: 'add',
    oldLine: null,
    newLine: 4,
    text: '\t  const x = 1 ',
  };

  it('keeps plain text without whitespace markers when showWhitespace is false', () => {
    const html = renderToStaticMarkup(
      createElement(DiffLineContent, { line, tokens: null, showWhitespace: false }),
    );
    expect(html).not.toContain('diff-ws-space');
    expect(html).not.toContain('diff-ws-tab');
    expect(html).toContain('\t  const x = 1 ');
  });

  it('wraps spaces and tabs in whitespace marker spans when showWhitespace is true', () => {
    const html = renderToStaticMarkup(
      createElement(DiffLineContent, { line, tokens: null, showWhitespace: true }),
    );
    expect(html).toContain('<span class="diff-ws-tab">\t</span>');
    expect(html).toContain('<span class="diff-ws-space"> </span>');
  });

  it('wraps a trailing carriage return in a whitespace marker span when showWhitespace is true', () => {
    const crLine: DiffLine = { type: 'add', oldLine: null, newLine: 4, text: 'const x = 1\r' };

    const shown = renderToStaticMarkup(
      createElement(DiffLineContent, { line: crLine, tokens: null, showWhitespace: true }),
    );
    expect(shown).toContain('<span class="diff-ws-cr">\r</span>');

    const hidden = renderToStaticMarkup(
      createElement(DiffLineContent, { line: crLine, tokens: null, showWhitespace: false }),
    );
    expect(hidden).not.toContain('diff-ws-cr');
  });

  it('renders a clickable line number button when onOpenLine is provided', () => {
    const without = renderToStaticMarkup(createElement(DiffLineContent, { line, tokens: null }));
    expect(without).not.toContain('data-testid="diff-line-open-file"');

    const withOpen = renderToStaticMarkup(
      createElement(DiffLineContent, { line, tokens: null, onOpenLine: () => undefined }),
    );
    expect(withOpen).toContain('data-testid="diff-line-open-file"');
    expect(withOpen).toContain('data-line="4"');
    expect(withOpen).toContain('Open file at line 4');
  });
});

describe('firstDiffLine and FilePreview target line', () => {
  it('picks the first changed line of a diff file, falling back to context or null', () => {
    const emptyFile: DiffFile = {
      path: 'a.ts',
      oldPath: null,
      status: 'modified',
      staged: false,
      hunks: [],
      additions: 0,
      deletions: 0,
      raw: '',
      binary: false,
      modeChanged: false,
    };
    expect(firstDiffLine(emptyFile)).toBeNull();

    const changedFile: DiffFile = {
      ...emptyFile,
      hunks: [
        {
          header: '@@ -10,3 +10,4 @@',
          section: '',
          lines: [
            { type: 'context', oldLine: 10, newLine: 10, text: 'a' },
            { type: 'add', oldLine: null, newLine: 11, text: 'b' },
          ],
        },
      ],
    };
    expect(firstDiffLine(changedFile)).toBe(11);
  });

  it('clamps and highlights the target line in FilePreview', () => {
    expect(clampPreviewLine(null, 10)).toBeNull();
    expect(clampPreviewLine(0, 10)).toBe(1);
    expect(clampPreviewLine(5, 10)).toBe(5);
    expect(clampPreviewLine(99, 10)).toBe(10);

    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content: {
          path: 'src/app.ts',
          text: 'one\ntwo\nthree\n',
          size: 14,
          binary: false,
          truncated: false,
          encoding: 'utf-8',
        },
        path: 'src/app.ts',
        blame: undefined,
        targetLine: 2,
      }),
    );
    expect(html).toContain('class="code-line code-line-target" data-line="2"');
    expect(html).toContain('class="code-line" data-line="1"');
  });
});

describe('DiffFileHeader open file action', () => {
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [],
    additions: 2,
    deletions: 1,
    raw: '',
    binary: false,
    modeChanged: false,
  };

  it('renders Open file button only when onOpenFile is provided', () => {
    const without = renderToStaticMarkup(createElement(DiffFileHeader, { file, mode: 'both' }));
    expect(without).not.toContain('data-testid="diff-open-file"');

    const withAction = renderToStaticMarkup(
      createElement(DiffFileHeader, { file, mode: 'both', onOpenFile: () => undefined }),
    );
    expect(withAction).toContain('data-testid="diff-open-file"');
    expect(withAction).toContain('data-path="src/app.ts"');
    expect(withAction).toContain('Open file');
  });
});

describe('DiffFileHeader file note action', () => {
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [],
    additions: 2,
    deletions: 1,
    raw: '',
    binary: false,
    modeChanged: false,
  };

  it('renders the Note button only when onAddNote is provided', () => {
    const without = renderToStaticMarkup(createElement(DiffFileHeader, { file, mode: 'both' }));
    expect(without).not.toContain('data-testid="diff-file-note"');

    const withNote = renderToStaticMarkup(
      createElement(DiffFileHeader, { file, mode: 'both', onAddNote: () => undefined }),
    );
    expect(withNote).toContain('data-testid="diff-file-note"');
    expect(withNote).toContain('data-path="src/app.ts"');
    expect(withNote).toContain('Add a note on src/app.ts');
    expect(withNote).toContain('Note');
  });
});

describe('DiffFileHeader encoding', () => {
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [],
    additions: 2,
    deletions: 1,
    raw: '',
    binary: false,
    modeChanged: false,
  };

  it('renders no encoding label without an encoding', () => {
    const html = renderToStaticMarkup(createElement(DiffFileHeader, { file, mode: 'both' }));
    expect(html).not.toContain('data-testid="diff-file-encoding"');
  });

  it('renders the encoding label of the working-tree file', () => {
    const html = renderToStaticMarkup(
      createElement(DiffFileHeader, { file, mode: 'both', encoding: 'windows-1251' }),
    );
    expect(html).toContain('data-testid="diff-file-encoding"');
    expect(html).toContain('Windows-1251 (likely)');
  });
});

describe('DiffFileHeader copy actions', () => {
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [],
    additions: 2,
    deletions: 1,
    raw: '',
    binary: false,
    modeChanged: false,
  };

  it('renders no copy buttons when the handlers are absent', () => {
    const html = renderToStaticMarkup(createElement(DiffFileHeader, { file, mode: 'both' }));
    expect(html).not.toContain('data-testid="diff-copy-name"');
    expect(html).not.toContain('data-testid="diff-copy-path"');
  });

  it('renders both copy buttons with the name and the path labels', () => {
    const html = renderToStaticMarkup(
      createElement(DiffFileHeader, {
        file,
        mode: 'both',
        onCopyName: () => undefined,
        onCopyPath: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="diff-copy-name"');
    expect(html).toContain('data-testid="diff-copy-path"');
    expect(html).toContain('data-path="src/app.ts"');
    expect(html).toContain('aria-label="Copy file name app.ts"');
    expect(html).toContain('aria-label="Copy file path src/app.ts"');
    expect(html).toContain('title="Copy file name (app.ts)"');
    expect(html).toContain('title="Copy file path (src/app.ts)"');
  });

  it('passes copy actions to a compared file row only when a copy callback is given', () => {
    const row: DiffRow = { kind: 'file', key: 'file:0', file };
    const without = renderToStaticMarkup(renderCompareRow(row, new Map(), false, null));
    expect(without).not.toContain('data-testid="diff-copy-name"');
    expect(without).not.toContain('data-testid="diff-copy-path"');

    const withCopy = renderToStaticMarkup(
      renderCompareRow(row, new Map(), false, null, undefined, undefined, () => undefined),
    );
    expect(withCopy).toContain('data-testid="diff-copy-name"');
    expect(withCopy).toContain('data-testid="diff-copy-path"');
  });
});

describe('buildRows file-scoped notes', () => {
  const hunk: DiffHunk = {
    header: '@@ -1,1 +1,2 @@',
    section: '',
    lines: [
      { type: 'context', oldLine: 1, newLine: 1, text: 'kept' },
      { type: 'add', oldLine: null, newLine: 2, text: 'added' },
    ],
  };

  function file(path: string, staged = false): DiffFile {
    return {
      path,
      oldPath: null,
      status: 'modified',
      staged,
      hunks: [hunk],
      additions: 1,
      deletions: 0,
      raw: '',
    };
  }

  function note(patch: Partial<CommentView> = {}): CommentView {
    return {
      id: 'file-1',
      taskId: 'task-1',
      filePath: 'src/a.ts',
      line: 1,
      endLine: 1,
      side: 'new',
      scope: 'file',
      body: 'The whole file needs work',
      status: 'open',
      stale: false,
      excerpt: null,
      anchorMode: null,
      sentAt: null,
      sentSessionId: null,
      sentSessionTitle: null,
      createdAt: '2026-11-20T10:00:00.000Z',
      updatedAt: '2026-11-20T10:00:00.000Z',
      placement: { kind: 'file' },
      ...patch,
    };
  }

  function diff(files: DiffFile[]): GitDiff {
    return {
      descriptor: {
        mode: 'both',
        baseRef: null,
        workspaceIncludesIndex: false,
        anchorSide: 'worktree',
      },
      files,
    };
  }

  const rowDiff = diff([file('src/a.ts'), file('src/b.ts')]);

  it('draws a note of a path right under the header of that file', () => {
    const rows = buildRows(rowDiff, [], null, false, undefined, [
      note(),
      note({ id: 'file-2', filePath: 'src/b.ts' }),
    ]);

    const headerA = rows.findIndex((row) => row.kind === 'file' && row.file.path === 'src/a.ts');
    expect(rows[headerA + 1]).toMatchObject({ kind: 'comment', comment: { id: 'file-1' } });

    const headerB = rows.findIndex((row) => row.kind === 'file' && row.file.path === 'src/b.ts');
    expect(rows[headerB + 1]).toMatchObject({ kind: 'comment', comment: { id: 'file-2' } });
  });

  it('leaves a note of a path that is not in the patch out', () => {
    const rows = buildRows(rowDiff, [], null, false, undefined, [
      note({ filePath: 'src/missing.ts' }),
    ]);
    expect(rows.some((row) => row.kind === 'comment')).toBe(false);
  });

  it('draws the file composer once, under the first row of a path', () => {
    const both = diff([file('src/a.ts', true), file('src/a.ts', false)]);
    const composer = {
      filePath: 'src/a.ts',
      id: 1,
      line: 1,
      endLine: 1,
      side: 'new' as const,
      staged: true,
      scope: 'file' as const,
    };

    const rows = buildRows(both, [], composer);
    const composers = rows.filter((row) => row.kind === 'composer');
    expect(composers).toHaveLength(1);
    expect(rows.indexOf(composers[0]!)).toBe(1);
    expect(composers[0]?.key).toBe('file-composer:0');
  });

  it('keeps a line composer on its own line and off the header row', () => {
    const composer = {
      filePath: 'src/a.ts',
      id: 2,
      line: 2,
      endLine: 2,
      side: 'new' as const,
      staged: false,
      scope: 'line' as const,
    };

    const rows = buildRows(rowDiff, [], composer);
    const composers = rows.filter((row) => row.kind === 'composer');
    expect(composers).toHaveLength(1);
    expect(composers[0]?.key).toBe('composer:0:0:1');
  });
});

describe('extractHistoryLineExcerpt', () => {
  const hunk: DiffHunk = {
    header: '@@ -10,4 +10,5 @@',
    section: '',
    lines: [
      { type: 'context', oldLine: 10, newLine: 10, text: 'context' },
      { type: 'del', oldLine: 11, newLine: null, text: 'old line' },
      { type: 'add', oldLine: null, newLine: 11, text: 'new line' },
      { type: 'context', oldLine: 12, newLine: 12, text: 'tail' },
    ],
  };
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [hunk],
    additions: 1,
    deletions: 1,
    raw: '',
  };

  it('quotes the new side with the prefix git printed', () => {
    expect(extractHistoryLineExcerpt(file, 'new', 11, 12)).toBe('+new line\n tail');
    expect(extractHistoryLineExcerpt(file, 'new', 10, 10)).toBe(' context');
  });

  it('quotes the old side, deleted lines included', () => {
    expect(extractHistoryLineExcerpt(file, 'old', 11, 12)).toBe('-old line\n tail');
  });

  it('accepts a reversed range and returns nothing outside the hunks', () => {
    expect(extractHistoryLineExcerpt(file, 'new', 12, 11)).toBe('+new line\n tail');
    expect(extractHistoryLineExcerpt(file, 'new', 100, 120)).toBe('');
  });
});

describe('FilePreview line ask', () => {
  const content = {
    path: 'src/app.ts',
    text: 'one\ntwo\nthree\n',
    size: 14,
    binary: false,
    truncated: false,
    encoding: 'utf-8' as const,
  };

  it('renders a per-line ask button only when onAskLine is provided', () => {
    const without = renderToStaticMarkup(
      createElement(FilePreview, { content, path: 'src/app.ts', blame: undefined }),
    );
    expect(without).not.toContain('data-testid="file-line-ask"');

    const withAsk = renderToStaticMarkup(
      createElement(FilePreview, {
        content,
        path: 'src/app.ts',
        blame: undefined,
        onAskLine: () => undefined,
      }),
    );
    expect(withAsk).toContain('data-testid="file-line-ask"');
    expect(withAsk).toContain('data-line="2"');
    expect(withAsk).toContain('Ask agent about line 2');
    expect(withAsk).toContain('class="code-ask-btn"');
  });

  it('marks the selected line range and caps a long excerpt', () => {
    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content,
        path: 'src/app.ts',
        blame: undefined,
        onAskLine: () => undefined,
        selectedRange: { start: 2, end: 3 },
      }),
    );
    expect(html).toContain('code-line-ask-range');

    const lines = Array.from({ length: 250 }, (_value, index) => `line ${index + 1}`);
    const excerpt = previewLineExcerpt(lines, 1, 250);
    expect(excerpt.split('\n')).toHaveLength(MAX_ASK_EXCERPT_LINES + 1);
    expect(excerpt).toContain('50 more lines not included');
    expect(previewLineExcerpt(lines, 3, 4)).toBe('line 3\nline 4');
  });
});

describe('historical diff line ask', () => {
  const hunk: DiffHunk = {
    header: '@@ -10,2 +10,2 @@',
    section: '',
    lines: [
      { type: 'context', oldLine: 10, newLine: 10, text: 'context' },
      { type: 'add', oldLine: null, newLine: 11, text: 'added' },
    ],
  };
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [hunk],
    additions: 1,
    deletions: 0,
    raw: '',
  };
  const row: DiffRow = {
    kind: 'line',
    key: 'line-11',
    file,
    hunk,
    line: hunk.lines[1]!,
    lineIndex: 1,
    side: 'new',
    anchor: 11,
    comments: [],
  };
  const ask: HistoryAskTargets = {
    onFile: () => undefined,
    onHunk: () => undefined,
    onLine: () => undefined,
  };

  it('renders the ask button only when the history asks for it', () => {
    const without = renderToStaticMarkup(renderCompareRow(row, new Map(), false, null));
    expect(without).not.toContain('data-testid="history-line-ask"');
    expect(without).toContain('class="diff-line diff-add"');

    const withAsk = renderToStaticMarkup(renderCompareRow(row, new Map(), false, ask));
    expect(withAsk).toContain('data-testid="history-line-ask"');
    expect(withAsk).toContain('data-line="11"');
    expect(withAsk).toContain('data-side="new"');
    expect(withAsk).toContain('Ask agent about new line 11');
    expect(withAsk).toContain('diff-line-askable');
  });

  it('leaves a hunk meta line without an ask button', () => {
    const metaRow: DiffRow = {
      ...row,
      key: 'meta',
      line: { type: 'meta', oldLine: null, newLine: null, text: 'no newline at end of file' },
      lineIndex: 2,
      anchor: null,
    };
    const html = renderToStaticMarkup(renderCompareRow(metaRow, new Map(), false, ask));
    expect(html).not.toContain('data-testid="history-line-ask"');
  });
});

describe('diff toolbar notes toggle', () => {
  function counts(patch: Partial<NotesCounts> = {}): NotesCounts {
    return {
      total: 0,
      open: 0,
      unsent: 0,
      sent: 0,
      resolved: 0,
      strayOpen: 0,
      strayAll: 0,
      outsideOpen: 0,
      ...patch,
    };
  }

  function head(patch: Record<string, unknown> = {}) {
    return renderToStaticMarkup(
      createElement(DiffHead, {
        descriptor: null,
        count: 1,
        mode: 'both',
        counts: { staged: 0, unstaged: 1 },
        loading: false,
        showWhitespace: false,
        onToggleWhitespace: () => undefined,
        wordWrap: false,
        onToggleWordWrap: () => undefined,
        onMode: () => undefined,
        onRefresh: () => undefined,
        ...patch,
      }),
    );
  }

  it('keeps the label to one compact token', () => {
    expect(notesButtonLabel(counts())).toBe('Notes');
    expect(notesButtonLabel(counts({ total: 3, open: 2, unsent: 1 }))).toBe('Notes (2)');
    expect(notesButtonLabel(counts({ total: 2, resolved: 2 }))).toBe('Notes (2 resolved)');
  });

  it('draws the toggle only when the panel hands it the counts', () => {
    expect(head()).not.toContain('data-testid="diff-notes-toggle"');

    const closed = head({ notesDrawer: { counts: counts({ total: 2, open: 2 }), open: false } });
    expect(closed).toContain('data-testid="diff-notes-toggle"');
    expect(closed).toContain('aria-pressed="false"');
    expect(closed).toContain('Notes (2)');
    expect(closed).not.toContain('has-unsent');
    expect(closed).not.toContain('diff-notes-toggle selected');
    expect(closed).toContain('Notes · 2 open');
  });

  it('marks open and unsent states of the toggle', () => {
    const open = head({
      notesDrawer: {
        counts: counts({ total: 2, open: 1, unsent: 1, sent: 0, resolved: 1 }),
        open: true,
      },
    });
    expect(open).toContain('aria-pressed="true"');
    expect(open).toContain('has-unsent');
    expect(open).toContain('diff-notes-toggle selected');
    expect(open).toContain('Notes (1)');
    expect(open).toContain('1 unsent');
  });

  it('prints the send label the batch decided', () => {
    const html = head({
      sendNotes: { count: 1, label: 'Send unsent (1)', busy: false, run: () => undefined },
    });
    expect(html).toContain('Send unsent (1)');
    expect(html).not.toContain('Send all notes (1)');
  });
});

describe('DiffFileHeader undo action', () => {
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [],
    additions: 2,
    deletions: 1,
    raw: '',
    binary: false,
    modeChanged: false,
  };

  /** The opening tag of the per-file undo button. */
  function undoTag(html: string): string {
    return /<button[^>]*data-testid="diff-file-undo"[^>]*>/.exec(html)?.[0] ?? '';
  }

  it('renders the undo button only when onUndoFile is provided', () => {
    const without = renderToStaticMarkup(createElement(DiffFileHeader, { file, mode: 'both' }));
    expect(without).not.toContain('data-testid="diff-file-undo"');

    const withUndo = renderToStaticMarkup(
      createElement(DiffFileHeader, { file, mode: 'both', onUndoFile: () => undefined }),
    );
    expect(withUndo).toContain('data-testid="diff-file-undo"');
    expect(withUndo).toContain('data-path="src/app.ts"');
    expect(withUndo).toContain('Undo changes in src/app.ts');
    expect(withUndo).toContain('Undo every change of this file');
    expect(undoTag(withUndo)).not.toContain('disabled=""');
  });

  it('disables the undo button and prints the reason as its title', () => {
    const reason = 'Unstage the file first; there is no HEAD commit to restore from';
    const html = renderToStaticMarkup(
      createElement(DiffFileHeader, {
        file,
        mode: 'both',
        onUndoFile: () => undefined,
        undoPermission: { allowed: false, reason },
      }),
    );
    expect(html).toContain('data-testid="diff-file-undo"');
    expect(undoTag(html)).toContain('disabled=""');
    expect(undoTag(html)).toContain(`title="${reason}"`);
  });

  it('keeps the button enabled when the permission allows it', () => {
    const html = renderToStaticMarkup(
      createElement(DiffFileHeader, {
        file,
        mode: 'unstaged',
        onUndoFile: () => undefined,
        undoPermission: { allowed: true, reason: null },
      }),
    );
    expect(html).not.toContain('disabled=""');
    expect(html).toContain('Undo every change of this file');
  });

  it('disables the button of a conflicted path with the conflict reason', () => {
    const html = renderToStaticMarkup(
      createElement(DiffFileHeader, {
        file,
        mode: 'both',
        onUndoFile: () => undefined,
        undoPermission: fileUndoPermission({
          conflict: true,
          untracked: false,
          hasHead: true,
        }),
      }),
    );
    expect(undoTag(html)).toContain('disabled=""');
    expect(undoTag(html)).toContain('title="Resolve the conflict before undoing this file"');
  });
});

describe('undo notices', () => {
  it('speaks of one and of many files without a plural marker', () => {
    expect(countedNoun(0, 'file')).toBe('0 files');
    expect(countedNoun(1, 'file')).toBe('1 file');
    expect(countedNoun(3, 'file')).toBe('3 files');
    expect(countedNoun(1, 'conflicted file')).toBe('1 conflicted file');
    expect(countedNoun(2, 'conflicted file')).toBe('2 conflicted files');
    expect(countedNoun(2, 'file')).not.toContain('(s)');
  });
});

describe('diff toolbar undo all', () => {
  function head(patch: Record<string, unknown> = {}) {
    return renderToStaticMarkup(
      createElement(DiffHead, {
        descriptor: null,
        count: 1,
        mode: 'both',
        counts: { staged: 0, unstaged: 1 },
        loading: false,
        showWhitespace: false,
        onToggleWhitespace: () => undefined,
        wordWrap: false,
        onToggleWordWrap: () => undefined,
        onMode: () => undefined,
        onRefresh: () => undefined,
        ...patch,
      }),
    );
  }

  /** The opening tag of the undo-all button; other toolbar buttons may be disabled. */
  function undoAllTag(html: string): string {
    return /<button[^>]*data-testid="diff-undo-all"[^>]*>/.exec(html)?.[0] ?? '';
  }

  it('draws the button only when the panel hands it the action', () => {
    expect(head()).not.toContain('data-testid="diff-undo-all"');
    expect(
      head({ undoAll: { count: 2, disabled: false, busy: false, onRun: () => undefined } }),
    ).toContain('data-testid="diff-undo-all"');
  });

  it('carries the count in the label when there is one', () => {
    const html = head({
      undoAll: { count: 3, disabled: false, busy: false, onRun: () => undefined },
    });
    expect(html).toContain('Undo all (3)');

    const empty = head({
      undoAll: { count: 0, disabled: true, busy: false, onRun: () => undefined },
    });
    expect(empty).toContain('Undo all<');
    expect(empty).not.toContain('Undo all (');
  });

  it('disables the button when the comparison has nothing to drop or the action may not run', () => {
    const empty = head({
      undoAll: { count: 0, disabled: true, busy: false, onRun: () => undefined },
    });
    expect(undoAllTag(empty)).toContain('disabled=""');

    const forbidden = head({
      undoAll: { count: 2, disabled: true, busy: false, onRun: () => undefined },
    });
    expect(undoAllTag(forbidden)).toContain('disabled=""');

    const busy = head({
      undoAll: { count: 2, disabled: false, busy: true, onRun: () => undefined },
    });
    expect(undoAllTag(busy)).toContain('disabled=""');

    const ready = head({
      undoAll: { count: 2, disabled: false, busy: false, onRun: () => undefined },
    });
    expect(undoAllTag(ready)).not.toContain('disabled=""');
  });
});

describe('filtered diff read-only views', () => {
  it('keeps history and compare headers free of the undo actions', () => {
    const file: DiffFile = {
      path: 'src/app.ts',
      oldPath: null,
      status: 'modified',
      staged: false,
      hunks: [],
      additions: 1,
      deletions: 1,
      raw: '',
    };
    const row: DiffRow = {
      kind: 'file',
      key: 'file:0',
      file,
    };
    const html = renderToStaticMarkup(renderCompareRow(row, new Map(), false, null));
    expect(html).toContain('src/app.ts');
    expect(html).not.toContain('data-testid="diff-file-undo"');
  });
});

describe('inline comment thread sent state', () => {
  function comment(patch: Partial<ReviewComment> = {}): ReviewComment {
    return {
      id: 'comment-1',
      taskId: 'task-1',
      filePath: 'src/a.ts',
      line: 12,
      endLine: 12,
      side: 'new',
      scope: 'line',
      body: 'Body',
      status: 'open',
      stale: false,
      excerpt: null,
      anchorMode: 'unstaged',
      sentAt: null,
      sentSessionId: null,
      sentSessionTitle: null,
      createdAt: '2026-11-20T10:00:00.000Z',
      updatedAt: '2026-11-20T10:00:00.000Z',
      ...patch,
    };
  }

  function thread(patch: Partial<ReviewComment> = {}): string {
    return renderToStaticMarkup(
      createElement(CommentThread, {
        comment: comment(patch),
        activeSession: null,
        busy: false,
        onSend: () => undefined,
        onResolve: () => undefined,
        onSaveEdit: () => undefined,
        onDelete: () => undefined,
      }),
    );
  }

  it('shows no sent badge and the plain send label before delivery', () => {
    const html = thread();
    expect(html).not.toContain('comment-sent-badge');
    expect(html).toContain('Send to agent…');
    expect(html).not.toContain('Resend…');
  });

  it('names the session a sent note reached and offers a resend', () => {
    const html = thread({
      sentAt: '2026-11-20T11:00:00.000Z',
      sentSessionId: 'session-1',
      sentSessionTitle: 'pi #1',
    });
    expect(html).toContain('comment-sent-badge');
    expect(html).toContain('Sent · pi #1');
    expect(html).toContain('Sent at 2026-11-20T11:00:00.000Z');
    expect(html).toContain('Resend…');
    expect(html).not.toContain('Send to agent…');
  });

  it('writes a sent-aware stale message only on an open sent note', () => {
    expect(thread({ stale: true })).toContain(
      'The anchored line was removed or changed; this note may no longer apply.',
    );
    expect(thread({ stale: true, sentAt: '2026-11-20T11:00:00.000Z' })).toContain(
      'Code changed since this note was sent — it may already be addressed.',
    );
    expect(
      thread({ stale: true, status: 'resolved', sentAt: '2026-11-20T11:00:00.000Z' }),
    ).toContain('The anchored line was removed or changed; this note may no longer apply.');
  });

  it('never badges a resolved note as sent', () => {
    const html = thread({ status: 'resolved', sentAt: '2026-11-20T11:00:00.000Z' });
    expect(html).not.toContain('comment-sent-badge');
    expect(html).toContain('Send to agent…');
  });

  it('prints a file note as its path and no line range', () => {
    const html = thread({ scope: 'file', line: 1, endLine: 1 });
    expect(html).toContain('src/a.ts (file)');
    expect(html).not.toContain('src/a.ts:1');
  });
});

describe('shouldPrefetchDiffEdit', () => {
  function gitFile(overrides: Partial<GitFile> & { path: string }): GitFile {
    return {
      oldPath: null,
      copied: false,
      indexStatus: ' ',
      worktreeStatus: 'M',
      conflict: false,
      staged: false,
      unstaged: true,
      untracked: false,
      additions: 1,
      deletions: 0,
      stagedAdditions: 0,
      stagedDeletions: 0,
      unstagedAdditions: 1,
      unstagedDeletions: 0,
      ...overrides,
    };
  }

  function request(overrides: Partial<DiffRequest> = {}): DiffRequest {
    return { taskId: 'task-1', mode: 'unstaged', path: 'src/app.ts', ...overrides };
  }

  it('prefetches nothing for the whole tree, the staged side or a fresh draft', () => {
    const files = [gitFile({ path: 'src/app.ts' })];
    expect(shouldPrefetchDiffEdit(request({ path: null }), files, false)).toBeNull();
    expect(shouldPrefetchDiffEdit(request({ mode: 'staged' }), files, false)).toBeNull();
    expect(shouldPrefetchDiffEdit(request(), files, true)).toBeNull();
  });

  it('prefetches optimistically while the status has not loaded', () => {
    expect(shouldPrefetchDiffEdit(request(), null, false)).toEqual({ oldPath: null });
    expect(shouldPrefetchDiffEdit(request({ mode: 'base' }), null, false)).toEqual({
      oldPath: null,
    });
  });

  it('skips a conflicted or worktree-deleted file: neither draws an editor', () => {
    const conflicted = [gitFile({ path: 'src/app.ts', conflict: true })];
    expect(shouldPrefetchDiffEdit(request(), conflicted, false)).toBeNull();

    const deleted = [gitFile({ path: 'src/app.ts', worktreeStatus: 'D', unstaged: true })];
    expect(shouldPrefetchDiffEdit(request(), deleted, false)).toBeNull();
  });

  it('skips a staged-only file in the unstaged and both views', () => {
    const stagedOnly = [gitFile({ path: 'src/app.ts', staged: true, unstaged: false })];
    expect(shouldPrefetchDiffEdit(request({ mode: 'unstaged' }), stagedOnly, false)).toBeNull();
    expect(shouldPrefetchDiffEdit(request({ mode: 'both' }), stagedOnly, false)).toBeNull();
  });

  it('prefetches a modified, an untracked and a renamed unstaged file', () => {
    const modified = [gitFile({ path: 'src/app.ts', worktreeStatus: 'M' })];
    expect(shouldPrefetchDiffEdit(request(), modified, false)).toEqual({ oldPath: null });

    const untracked = [
      gitFile({ path: 'src/new.ts', worktreeStatus: '?', untracked: true, unstaged: true }),
    ];
    expect(shouldPrefetchDiffEdit(request({ path: 'src/new.ts' }), untracked, false)).toEqual({
      oldPath: null,
    });

    const renamed = [gitFile({ path: 'src/new.ts', oldPath: 'src/old.ts', worktreeStatus: 'R' })];
    expect(shouldPrefetchDiffEdit(request({ path: 'src/new.ts' }), renamed, false)).toEqual({
      oldPath: 'src/old.ts',
    });
  });

  it('prefetches a base-mode file that the working-tree status does not list', () => {
    const otherFile = [gitFile({ path: 'src/other.ts' })];
    expect(shouldPrefetchDiffEdit(request({ mode: 'base' }), otherFile, false)).toEqual({
      oldPath: null,
    });
  });

  it('skips a file the working-tree status does not list outside base mode', () => {
    const otherFile = [gitFile({ path: 'src/other.ts' })];
    expect(shouldPrefetchDiffEdit(request({ mode: 'unstaged' }), otherFile, false)).toBeNull();
    expect(shouldPrefetchDiffEdit(request({ mode: 'both' }), otherFile, false)).toBeNull();
  });
});

describe('DiffLineContent in-file search highlighting', () => {
  const line: DiffLine = {
    type: 'add',
    oldLine: null,
    newLine: 4,
    text: 'alpha beta alpha',
  };

  it('marks plain-text matches and singles out the active one', () => {
    const html = renderToStaticMarkup(
      createElement(DiffLineContent, {
        line,
        tokens: null,
        searchMatches: [
          { start: 0, end: 5, globalIndex: 0 },
          { start: 11, end: 16, globalIndex: 1 },
        ],
        activeSearchMatchIndex: 1,
      }),
    );
    expect(html).toContain('<mark class="in-file-match">alpha</mark>');
    expect(html).toContain('<mark class="in-file-match in-file-match-active">alpha</mark>');
  });

  it('renders no marks without matches and keeps whitespace markers inside a match', () => {
    const plain = renderToStaticMarkup(createElement(DiffLineContent, { line, tokens: null }));
    expect(plain).not.toContain('<mark');

    const spaced: DiffLine = { type: 'add', oldLine: null, newLine: 5, text: 'one alpha two' };
    const html = renderToStaticMarkup(
      createElement(DiffLineContent, {
        line: spaced,
        tokens: null,
        showWhitespace: true,
        searchMatches: [{ start: 4, end: 9, globalIndex: 0 }],
        activeSearchMatchIndex: 0,
      }),
    );
    expect(html).toContain('<span class="diff-ws-space"> </span>');
    expect(html).toContain('<mark class="in-file-match in-file-match-active">alpha</mark>');
  });

  it('marks a match inside the Shiki token that holds it', () => {
    const tokens = [
      { content: 'const ', offset: 0, color: '#111' },
      { content: 'alpha', offset: 6, color: '#222' },
      { content: ' = alpha;', offset: 11, color: '#333' },
    ] as unknown as Parameters<typeof DiffLineContent>[0]['tokens'];
    const html = renderToStaticMarkup(
      createElement(DiffLineContent, {
        line: { type: 'add', oldLine: null, newLine: 1, text: 'const alpha = alpha;' },
        tokens,
        searchMatches: [
          { start: 6, end: 11, globalIndex: 0 },
          { start: 14, end: 19, globalIndex: 1 },
        ],
        activeSearchMatchIndex: 1,
      }),
    );
    expect(html).toContain(
      '<span style="color:#222"><mark class="in-file-match">alpha</mark></span>',
    );
    expect(html).toContain(
      '<span style="color:#333"> = <mark class="in-file-match in-file-match-active">alpha</mark>;</span>',
    );
  });
});

describe('renderCompareRow in-file search', () => {
  const hunk: DiffHunk = {
    header: '@@ -10,1 +10,1 @@',
    section: '',
    lines: [{ type: 'add', oldLine: null, newLine: 11, text: 'alpha beta alpha' }],
  };
  const file: DiffFile = {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    staged: false,
    hunks: [hunk],
    additions: 1,
    deletions: 0,
    raw: '',
  };
  const row: DiffRow = {
    kind: 'line',
    key: 'line-11',
    file,
    hunk,
    line: hunk.lines[0]!,
    lineIndex: 0,
    side: 'new',
    anchor: 11,
    comments: [],
  };

  it('forwards the row matches and the active match index to the line', () => {
    const html = renderToStaticMarkup(
      renderCompareRow(
        row,
        new Map(),
        false,
        null,
        undefined,
        undefined,
        undefined,
        [
          { start: 0, end: 5, globalIndex: 0 },
          { start: 11, end: 16, globalIndex: 1 },
        ],
        1,
      ),
    );
    expect(html).toContain('<mark class="in-file-match">alpha</mark>');
    expect(html).toContain('<mark class="in-file-match in-file-match-active">alpha</mark>');
  });

  it('leaves a line without matches unmarked', () => {
    const html = renderToStaticMarkup(renderCompareRow(row, new Map(), false, null));
    expect(html).not.toContain('<mark');
  });
});

describe('diff toolbar find toggle', () => {
  function head(patch: Record<string, unknown> = {}) {
    return renderToStaticMarkup(
      createElement(DiffHead, {
        descriptor: null,
        count: 1,
        mode: 'both',
        counts: { staged: 0, unstaged: 1 },
        loading: false,
        showWhitespace: false,
        onToggleWhitespace: () => undefined,
        wordWrap: false,
        onToggleWordWrap: () => undefined,
        onMode: () => undefined,
        onRefresh: () => undefined,
        ...patch,
      }),
    );
  }

  /** The opening tag of the find toggle, so `aria-pressed` is read on it alone. */
  function findTag(html: string): string {
    return /<button[^>]*data-testid="diff-find-toggle"[^>]*>/.exec(html)?.[0] ?? '';
  }

  it('draws the button only when the panel searches its own rows', () => {
    expect(head()).not.toContain('data-testid="diff-find-toggle"');
    expect(head({ find: { open: false, onToggle: () => undefined } })).toContain(
      'data-testid="diff-find-toggle"',
    );
  });

  it('marks the toggle pressed while the find bar is open', () => {
    const closed = findTag(head({ find: { open: false, onToggle: () => undefined } }));
    expect(closed).toContain('aria-pressed="false"');
    expect(closed).toContain('aria-label="Find in diff"');
    expect(closed).toContain('title="Find in diff (Ctrl+F)"');

    const open = findTag(head({ find: { open: true, onToggle: () => undefined } }));
    expect(open).toContain('aria-pressed="true"');
  });
});

describe('DiffHead word wrap', () => {
  function head(patch: Record<string, unknown> = {}) {
    return renderToStaticMarkup(
      createElement(DiffHead, {
        descriptor: null,
        count: 1,
        mode: 'both',
        counts: { staged: 0, unstaged: 1 },
        loading: false,
        showWhitespace: false,
        onToggleWhitespace: () => undefined,
        wordWrap: false,
        onToggleWordWrap: () => undefined,
        onMode: () => undefined,
        onRefresh: () => undefined,
        ...patch,
      }),
    );
  }

  it('marks the wrap toggle pressed and primary only while wrapping', () => {
    const on = head({ wordWrap: true });
    expect(on).toContain('data-testid="diff-wrap-toggle"');
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain('primary');
    expect(on).toContain('Wrap');

    const off = head({ wordWrap: false });
    expect(off).toContain('data-testid="diff-wrap-toggle"');
    expect(off).toContain('aria-pressed="false"');
    expect(off).not.toContain('primary');
  });
});
