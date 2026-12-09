import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitCommit } from '@nest/shared';
import { CommitRow } from './CommitList';

/**
 * A commit row of the Compare panel: the row stays one button and the two copy
 * controls sit beside it, never inside it. They must read as two different
 * things — a document for the message and the clipboard for the hash — because
 * two identical icons side by side say nothing about which one copies what.
 */

const noop = (): void => undefined;

const commit: GitCommit = {
  hash: 'abcdef1234567890abcdef1234567890abcdef12',
  parents: [],
  authorName: 'Ada',
  authorEmail: 'ada@example.com',
  authoredAt: '2026-01-01T00:00:00Z',
  committedAt: '2026-01-01T00:00:00Z',
  subject: 'copy the branch name',
  body: '',
  refs: ['main'],
};

function render(copy: { message?: boolean; hash?: boolean } = {}): string {
  return renderToStaticMarkup(
    <CommitRow
      commit={commit}
      compact
      onSelect={noop}
      {...(copy.message ? { onCopyMessage: noop } : {})}
      {...(copy.hash ? { onCopyHash: noop } : {})}
    />,
  );
}

/** The markup of one copy button, read from its `data-testid` onwards. */
function copyButton(html: string, testId: string): string {
  const start = html.indexOf(`data-testid="${testId}"`);
  if (start === -1) return '';
  const open = html.lastIndexOf('<button', start);
  const end = html.indexOf('</button>', start);
  return html.slice(open, end === -1 ? html.length : end);
}

describe('commit row copy controls', () => {
  it('renders no copy control for a row that only selects', () => {
    const html = render();
    expect(html).not.toContain('commit-row-wrap');
    expect(html).not.toContain('data-testid="commit-row-copy');
  });

  it('gives the message and the hash two different glyphs', () => {
    const html = render({ message: true, hash: true });
    const message = copyButton(html, 'commit-row-copy-message');
    const hash = copyButton(html, 'commit-row-copy-hash');

    expect(message).toContain('Copy commit message');
    expect(hash).toContain('Copy commit hash');
    // The document glyph of `FileTextIcon` against the sheets of `CopyIcon`.
    expect(message).toContain('M4 2.5h5l3 3v8H4z');
    expect(hash).toContain('<rect x="5.5" y="5.5"');
    expect(message).not.toBe(hash);
  });

  it('keeps the two controls beside the row button, never inside it', () => {
    const html = render({ message: true, hash: true });
    expect(html).toContain('class="commit-row-wrap"');
    // The row button closes before the first copy control opens.
    expect(html.indexOf('</button>')).toBeLessThan(html.indexOf('commit-row-copy'));
  });

  it('draws only the copy the panel asked for', () => {
    expect(render({ message: true })).not.toContain('commit-row-copy-hash');
    expect(render({ hash: true })).not.toContain('commit-row-copy-message');
  });
});
