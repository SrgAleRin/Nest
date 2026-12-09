import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitCommit, NestClient } from '@nest/shared';
import { CommitDetailView } from './CommitDetail';

/**
 * The two shapes of the commit detail: the History view with its short hash and
 * the graph inspector with the full one. Both offer a copy of the message, and
 * the hash button carries the same clipboard icon the rest of the app uses.
 */

const noop = (): void => undefined;

const client = {
  invoke: vi.fn(async () => null),
} as unknown as NestClient;

function commit(patch: Partial<GitCommit> = {}): GitCommit {
  return {
    hash: 'abcdef1234567890abcdef1234567890abcdef12',
    parents: ['1111111111111111111111111111111111111111'],
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authoredAt: '2026-01-01T00:00:00Z',
    committedAt: '2026-01-01T00:00:00Z',
    subject: 'copy the branch name',
    body: 'The body keeps its own lines.',
    refs: ['HEAD -> main', 'tag: v1.0'],
    ...patch,
  };
}

function render(
  patch: {
    commit?: GitCommit;
    inspector?: boolean;
    onOpenRef?: (ref: string) => void;
  } = {},
): string {
  const detail = { commit: patch.commit ?? commit(), files: [] };
  return renderToStaticMarkup(
    <CommitDetailView
      client={client}
      detail={detail}
      {...(patch.inspector ? { onOpenFile: noop, onOpenCommitDiff: noop } : {})}
      {...(patch.onOpenRef ? { onOpenRef: patch.onOpenRef } : {})}
      onNotify={noop}
    />,
  );
}

/** The markup of the copy-message button, so its label can be read alone. */
function messageButton(html: string): string {
  const start = html.indexOf('data-testid="commit-copy-message"');
  if (start === -1) return '';
  const open = html.lastIndexOf('<button', start);
  const end = html.indexOf('</button>', start);
  return html.slice(open, end === -1 ? html.length : end);
}

describe('commit message copy', () => {
  it('copies the whole message from the history view', () => {
    const html = render();
    expect(html).toContain('class="commit-detail-head"');
    expect(html).toContain('data-testid="commit-copy-message"');
    expect(html).toContain('title="Copy commit message"');
    expect(html).toContain('aria-label="Copy commit message"');
    // A labelled control, not a second bare clipboard beside the hash.
    expect(html).toContain('class="mini-btn graph-copy-message"');
    expect(messageButton(html)).toContain('Message');
    // The hash button keeps its own clipboard glyph.
    expect(html).toContain('class="commit-detail-hash"');
  });

  it('copies the whole message from the graph inspector, beside the full hash', () => {
    const html = render({ inspector: true });
    expect(html).toContain('data-testid="commit-copy-message"');
    expect(html).toContain('class="graph-copy-row"');
    expect(html).toContain('graph-copy-hash');
    expect(html).toContain('abcdef1234567890abcdef1234567890abcdef12');
    // The label is what tells this button apart from `Copy commit hash`.
    expect(html).toContain('class="mini-btn graph-copy-message"');
    expect(messageButton(html)).toContain('Message');
  });

  it('disables the copy when the commit has no message at all', () => {
    const html = render({ commit: commit({ subject: '', body: '' }) });
    expect(html).toContain('data-testid="commit-copy-message"');
    expect(html).toMatch(/data-testid="commit-copy-message"[^>]*disabled/);
  });

  it('copies a ref name on a right click instead of opening it', () => {
    const onOpenRef = vi.fn();
    const html = render({ inspector: true, onOpenRef });
    // The badge hints the gesture and the left click still opens the ref.
    expect(html).toContain('main — right-click to copy the name');
    expect(html).toContain('>v1.0<');
    expect(onOpenRef).not.toHaveBeenCalled();
  });

  it('lists the refs of the history view without a copy hint', () => {
    const html = render();
    expect(html).toContain('class="commit-ref ');
    expect(html).not.toContain('right-click to copy the name');
  });
});
