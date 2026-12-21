import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FileContent } from '@nest/shared';
import type { ThemedToken } from 'shiki/core';
import {
  clampPreviewLine,
  CodeLineRow,
  computeVirtualPadding,
  FilePreview,
  MAX_ASK_EXCERPT_LINES,
  previewFileLines,
  previewLineExcerpt,
  splitLineTokensWithMatches,
} from './FilePreviewPanel';

function content(text: string, overrides: Partial<FileContent> = {}): FileContent {
  return {
    path: 'src/app.ts',
    text,
    size: text.length,
    binary: false,
    truncated: false,
    encoding: 'utf-8',
    ...overrides,
  };
}

function numberedLines(count: number): string {
  return Array.from({ length: count }, (_value, index) => `line ${index + 1}`).join('\n');
}

describe('computeVirtualPadding', () => {
  it('returns no padding for an empty window', () => {
    expect(computeVirtualPadding([], 0)).toEqual({ paddingTop: 0, paddingBottom: 0 });
    expect(computeVirtualPadding([], 500)).toEqual({ paddingTop: 0, paddingBottom: 0 });
  });

  it('keeps the top flush at the start of the list', () => {
    const items = [
      { start: 0, end: 17 },
      { start: 17, end: 34 },
    ];
    expect(computeVirtualPadding(items, 100)).toEqual({ paddingTop: 0, paddingBottom: 66 });
  });

  it('fills both sides in the middle of the list', () => {
    const items = [
      { start: 34, end: 51 },
      { start: 51, end: 68 },
    ];
    expect(computeVirtualPadding(items, 100)).toEqual({ paddingTop: 34, paddingBottom: 32 });
  });

  it('keeps the bottom flush at the end of the list', () => {
    const items = [
      { start: 66, end: 83 },
      { start: 83, end: 100 },
    ];
    expect(computeVirtualPadding(items, 100)).toEqual({ paddingTop: 66, paddingBottom: 0 });
  });

  it('adds no padding when the window is the whole list', () => {
    expect(computeVirtualPadding([{ start: 0, end: 100 }], 100)).toEqual({
      paddingTop: 0,
      paddingBottom: 0,
    });
  });

  it('never reports negative bottom padding', () => {
    expect(computeVirtualPadding([{ start: 0, end: 120 }], 100)).toEqual({
      paddingTop: 0,
      paddingBottom: 0,
    });
  });
});

describe('previewFileLines', () => {
  it('splits a trailing newline the way an editor does', () => {
    expect(previewFileLines(content('one\ntwo\nthree\n')).lines).toEqual(['one', 'two', 'three']);
    expect(previewFileLines(content('one\ntwo')).lines).toEqual(['one', 'two']);
  });

  it('normalizes CRLF and treats an empty file as no lines', () => {
    expect(previewFileLines(content('a\r\nb\r\n')).lines).toEqual(['a', 'b']);
    expect(previewFileLines(content(''))).toEqual({ lines: [], truncated: false });
  });

  it('returns no lines for a binary file', () => {
    expect(previewFileLines(content('\u0000\u0001', { binary: true }))).toEqual({
      lines: [],
      truncated: false,
    });
  });

  it('caps the preview and flags the truncation', () => {
    const { lines, truncated } = previewFileLines(content(numberedLines(5001)));
    expect(lines).toHaveLength(5000);
    expect(truncated).toBe(true);
  });
});

describe('clampPreviewLine', () => {
  it('returns null for absent or non-finite input', () => {
    expect(clampPreviewLine(null, 10)).toBeNull();
    expect(clampPreviewLine(undefined, 10)).toBeNull();
    expect(clampPreviewLine(Number.NaN, 10)).toBeNull();
    expect(clampPreviewLine(5, 0)).toBeNull();
  });

  it('clamps into the file and rounds to a line number', () => {
    expect(clampPreviewLine(0, 10)).toBe(1);
    expect(clampPreviewLine(-4, 10)).toBe(1);
    expect(clampPreviewLine(4.6, 10)).toBe(5);
    expect(clampPreviewLine(5, 10)).toBe(5);
    expect(clampPreviewLine(99, 10)).toBe(10);
  });
});

describe('previewLineExcerpt', () => {
  const lines = Array.from({ length: 250 }, (_value, index) => `line ${index + 1}`);

  it('quotes a plain range and accepts a reversed one', () => {
    expect(previewLineExcerpt(lines, 3, 4)).toBe('line 3\nline 4');
    expect(previewLineExcerpt(lines, 4, 3)).toBe('line 3\nline 4');
  });

  it('caps a long range and states how many lines were dropped', () => {
    const excerpt = previewLineExcerpt(lines, 1, 250);
    expect(excerpt.split('\n')).toHaveLength(MAX_ASK_EXCERPT_LINES + 1);
    expect(excerpt).toContain('50 more lines not included');
  });
});

describe('FilePreview search highlighting', () => {
  it('marks matches in a plain-text preview and singles out the active one', () => {
    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content: content('alpha beta\nalpha again\n'),
        path: 'src/app.txt',
        blame: undefined,
        searchMatches: [
          { lineIndex: 0, start: 0, end: 5 },
          { lineIndex: 1, start: 0, end: 5 },
        ],
        activeMatchIndex: 1,
      }),
    );
    expect(html).toContain('<mark class="in-file-match">alpha</mark>');
    expect(html).toContain('<mark class="in-file-match in-file-match-active">alpha</mark>');
  });

  it('renders no marks when no search matches are passed', () => {
    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content: content('alpha beta\n'),
        path: 'src/app.txt',
        blame: undefined,
      }),
    );
    expect(html).not.toContain('<mark');
  });
});

describe('splitLineTokensWithMatches', () => {
  const tokens = [
    { content: 'const ', offset: 0, color: '#111' },
    { content: 'alpha', offset: 6, color: '#222' },
    { content: ' = alpha;', offset: 11, color: '#333' },
  ] as unknown as ThemedToken[];

  it('splits a Shiki token around a match while keeping token groups', () => {
    expect(
      splitLineTokensWithMatches('const alpha = alpha;', tokens, [
        { start: 6, end: 11, globalIndex: 0 },
        { start: 14, end: 19, globalIndex: 1 },
      ]),
    ).toEqual([
      { token: tokens[0], segments: [{ text: 'const ', matchIndex: null }] },
      { token: tokens[1], segments: [{ text: 'alpha', matchIndex: 0 }] },
      {
        token: tokens[2],
        segments: [
          { text: ' = ', matchIndex: null },
          { text: 'alpha', matchIndex: 1 },
          { text: ';', matchIndex: null },
        ],
      },
    ]);
  });

  it('splits a match that spans two tokens', () => {
    expect(
      splitLineTokensWithMatches('const alpha = alpha;', tokens, [
        { start: 4, end: 8, globalIndex: 3 },
      ]),
    ).toEqual([
      {
        token: tokens[0],
        segments: [
          { text: 'cons', matchIndex: null },
          { text: 't ', matchIndex: 3 },
        ],
      },
      {
        token: tokens[1],
        segments: [
          { text: 'al', matchIndex: 3 },
          { text: 'pha', matchIndex: null },
        ],
      },
      { token: tokens[2], segments: [{ text: ' = alpha;', matchIndex: null }] },
    ]);
  });

  it('keeps a plain line in one null-token group', () => {
    expect(
      splitLineTokensWithMatches('cat cat', null, [
        { start: 0, end: 3, globalIndex: 0 },
        { start: 4, end: 7, globalIndex: 1 },
      ]),
    ).toEqual([
      {
        token: null,
        segments: [
          { text: 'cat', matchIndex: 0 },
          { text: ' ', matchIndex: null },
          { text: 'cat', matchIndex: 1 },
        ],
      },
    ]);
  });

  it('leaves tokens untouched when there are no matches', () => {
    expect(splitLineTokensWithMatches('const alpha = alpha;', tokens, [])).toEqual([
      { token: tokens[0], segments: [{ text: 'const ', matchIndex: null }] },
      { token: tokens[1], segments: [{ text: 'alpha', matchIndex: null }] },
      { token: tokens[2], segments: [{ text: ' = alpha;', matchIndex: null }] },
    ]);
  });
});

describe('CodeLineRow search highlighting', () => {
  const tokens = [
    { content: 'const ', offset: 0, color: '#111' },
    { content: 'alpha', offset: 6, color: '#222' },
    { content: ' = alpha;', offset: 11, color: '#333' },
  ] as unknown as ThemedToken[];

  it('wraps matched runs in marks inside the Shiki token spans', () => {
    const html = renderToStaticMarkup(
      createElement(CodeLineRow, {
        lineNumber: 1,
        text: 'const alpha = alpha;',
        tokens,
        highlighted: false,
        inRange: false,
        showBlame: false,
        blameRange: undefined,
        lineMatches: [
          { start: 6, end: 11, globalIndex: 0 },
          { start: 14, end: 19, globalIndex: 1 },
        ],
        activeMatchIndex: 1,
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

describe('FilePreview virtualization fallback', () => {
  it('renders every line of a large file when there is no DOM (SSR)', () => {
    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content: content(numberedLines(600)),
        path: 'src/app.ts',
        blame: undefined,
      }),
    );
    // Window-less render: the whole file reaches the markup, first and last line included.
    expect(html).toContain('class="code-line" data-line="1"');
    expect(html).toContain('class="code-line" data-line="600"');
    expect(html).toContain('line 600');
  });

  it('marks the target line and the selected range in a large file', () => {
    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content: content(numberedLines(600)),
        path: 'src/app.ts',
        blame: undefined,
        targetLine: 300,
        selectedRange: { start: 2, end: 3 },
      }),
    );
    expect(html).toContain('class="code-line code-line-target" data-line="300"');
    expect(html).toContain('code-line-ask-range');
  });

  it('shows the truncated footer from parsed lines', () => {
    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content: content('one\ntwo\n'),
        path: 'src/app.ts',
        blame: undefined,
        parsedLines: { lines: ['one', 'two'], truncated: true },
      }),
    );
    expect(html).toContain('Showing the first 5000 lines.');
  });

  it('still renders a small file directly with the per-line ask button', () => {
    const html = renderToStaticMarkup(
      createElement(FilePreview, {
        content: content('one\ntwo\nthree\n'),
        path: 'src/app.ts',
        blame: undefined,
        onAskLine: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="file-line-ask"');
    expect(html).toContain('data-line="2"');
    expect(html).toContain('class="code-line" data-line="1"');
  });
});
