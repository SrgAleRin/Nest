import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DiffFile, DiffHunk, DiffLine, GitFile } from '@nest/shared';
import {
  clearDiffSelection,
  DiffFileHeader,
  DiffLineContent,
  extractHistoryLineExcerpt,
  firstDiffLine,
  renderCompareRow,
  shouldPrefetchDiffEdit,
  type DiffRow,
  type HistoryAskTargets,
} from './DiffPanel';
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
