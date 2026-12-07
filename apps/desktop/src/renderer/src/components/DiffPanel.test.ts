import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { DiffFile, DiffLine } from '@nest/shared';
import { clearDiffSelection, DiffFileHeader, DiffLineContent, firstDiffLine } from './DiffPanel';
import { clampPreviewLine, FilePreview } from './FilePreviewPanel';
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
