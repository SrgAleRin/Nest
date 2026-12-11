import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CommentView } from '@nest/shared';
import { NotesDrawer, type NotesDrawerProps } from './NotesDrawer';

/**
 * The notes drawer as markup: the tabs, the batch buttons and the compact cards
 * it draws for the state it is handed.
 *
 * The filter, grouping and badge rules live in `commentPlacement` and are
 * checked there; this file only checks that the drawer renders them.
 */

function comment(patch: Partial<CommentView> = {}): CommentView {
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
    excerpt: 'const value = 1;',
    anchorMode: 'unstaged',
    sentAt: null,
    sentSessionId: null,
    sentSessionTitle: null,
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
    placement: { kind: 'inline' },
    ...patch,
  };
}

function props(patch: Partial<NotesDrawerProps> = {}): NotesDrawerProps {
  return {
    comments: [],
    currentTargetPath: null,
    tab: 'open',
    busy: false,
    activeSession: null,
    onTabChange: () => undefined,
    onClose: () => undefined,
    onOpen: () => undefined,
    onSend: () => undefined,
    onSendBatch: () => undefined,
    onResolve: () => undefined,
    onSaveEdit: () => undefined,
    onDelete: () => undefined,
    onBulkAction: () => undefined,
    ...patch,
  };
}

function render(patch: Partial<NotesDrawerProps> = {}): string {
  return renderToStaticMarkup(<NotesDrawer {...props(patch)} />);
}

/** The full element of one tagged control, so inner text can be checked. */
function element(html: string, testId: string): string {
  const index = html.indexOf(`data-testid="${testId}"`);
  if (index === -1) return '';
  const start = html.lastIndexOf('<', index);
  const end = html.indexOf('</button>', index);
  return html.slice(start, end === -1 ? undefined : end + '</button>'.length);
}

/** One note card by its comment id, up to the next card. */
function card(html: string, id: string): string {
  const marker = `data-comment-id="${id}"`;
  const start = html.indexOf(marker);
  if (start === -1) return '';
  const next = html.indexOf('data-testid="notes-card"', start + marker.length);
  return html.slice(start, next === -1 ? undefined : next);
}

describe('notes drawer tabs', () => {
  it('renders the four tabs in order with accurate counts', () => {
    const html = render({
      comments: [
        comment({ id: 'u1' }),
        comment({ id: 'u2' }),
        comment({ id: 's1', sentAt: '2026-11-20T11:00:00.000Z' }),
        comment({ id: 'r1', status: 'resolved' }),
      ],
    });

    const unsent = element(html, 'notes-tab-unsent');
    const sent = element(html, 'notes-tab-sent');
    const open = element(html, 'notes-tab-open');
    const resolved = element(html, 'notes-tab-resolved');

    expect(unsent).toContain('Unsent');
    expect(unsent).toContain('>2</span>');
    expect(sent).toContain('Sent');
    expect(sent).toContain('>1</span>');
    expect(open).toContain('All open');
    expect(open).toContain('>3</span>');
    expect(resolved).toContain('Resolved');
    expect(resolved).toContain('>1</span>');

    // Left to right, exactly the order the user reads them.
    expect(html.indexOf('notes-tab-unsent')).toBeLessThan(html.indexOf('notes-tab-sent'));
    expect(html.indexOf('notes-tab-sent')).toBeLessThan(html.indexOf('notes-tab-open'));
    expect(html.indexOf('notes-tab-open')).toBeLessThan(html.indexOf('notes-tab-resolved'));
  });
});

describe('notes drawer badges', () => {
  it('draws the workflow badge of every note', () => {
    const open = render({
      comments: [
        comment({ id: 'u', placement: { kind: 'inline' } }),
        comment({
          id: 's',
          sentAt: '2026-11-20T11:00:00.000Z',
          sentSessionTitle: 'pi #1',
        }),
      ],
    });
    expect(card(open, 'u')).toContain('Unsent');
    expect(card(open, 's')).toContain('Sent · pi #1');

    const resolved = render({
      tab: 'resolved',
      comments: [comment({ id: 'r', status: 'resolved' })],
    });
    expect(card(resolved, 'r')).toContain('Resolved');
  });

  it('draws the relevance badge of off-patch and changed notes', () => {
    const html = render({
      comments: [
        comment({ id: 'changed', placement: { kind: 'stale' }, stale: true }),
        comment({ id: 'committed', placement: { kind: 'outside', reason: 'committed' } }),
        comment({ id: 'staged', placement: { kind: 'outside', reason: 'staged' } }),
        comment({ id: 'other', placement: { kind: 'outside', reason: 'file_not_in_diff' } }),
      ],
    });
    expect(card(html, 'changed')).toContain('Code changed');
    expect(card(html, 'committed')).toContain('Committed');
    expect(card(html, 'staged')).toContain('Staged');
    expect(card(html, 'other')).toContain('Other file');
  });
});

describe('notes drawer file notes', () => {
  it('shows a compact anchor for a line note and Whole file for a file note', () => {
    const html = render({
      comments: [
        comment({
          id: 'file',
          scope: 'file',
          line: 1,
          endLine: 1,
          placement: { kind: 'file' },
        }),
        comment({ id: 'line', line: 41, endLine: 41, placement: { kind: 'inline' } }),
      ],
    });

    const fileCard = card(html, 'file');
    expect(fileCard).toContain('Whole file');
    expect(fileCard).not.toContain('L1');

    const lineCard = card(html, 'line');
    expect(lineCard).toContain('L41');
    expect(lineCard).not.toContain('note-scope-badge');
    expect(lineCard).not.toContain('Whole file');
  });
});

describe('notes drawer file groups', () => {
  it('groups by file, pins the current file first and marks it Current', () => {
    const html = render({
      currentTargetPath: 'src/a.ts',
      comments: [
        comment({ id: 'b1', filePath: 'src/b.ts' }),
        comment({ id: 'a1', filePath: 'src/a.ts' }),
      ],
    });

    expect(html).toContain('notes-current-pill');
    expect(html).toContain('>Current</span>');
    // The current file's group comes before the other one.
    expect(html.indexOf('notes-file-name">a.ts')).toBeLessThan(
      html.indexOf('notes-file-name">b.ts'),
    );
    // The directory part stays while the basename heads the group.
    expect(html).toContain('notes-file-dir');
  });
});

describe('notes drawer batch send labels', () => {
  it('offers Send unsent when sent and unsent notes are mixed', () => {
    const html = render({
      comments: [comment({ id: 'u' }), comment({ id: 's', sentAt: '2026-11-20T11:00:00.000Z' })],
    });
    expect(element(html, 'notes-drawer-send-batch')).toContain('Send unsent (1)');
  });

  it('offers Send all notes when every open note is unsent', () => {
    const html = render({ comments: [comment({ id: 'u1' }), comment({ id: 'u2' })] });
    expect(element(html, 'notes-drawer-send-batch')).toContain('Send all notes (2)');
  });

  it('offers Resend open when every open note was already sent', () => {
    const html = render({
      comments: [
        comment({ id: 's1', sentAt: '2026-11-20T11:00:00.000Z' }),
        comment({ id: 's2', sentAt: '2026-11-20T11:00:00.000Z' }),
      ],
    });
    expect(element(html, 'notes-drawer-send-batch')).toContain('Resend open (2)');
  });
});

describe('notes drawer bulk cleanup', () => {
  it('offers Resolve changed for open stray notes', () => {
    const html = render({
      comments: [comment({ id: 'c', placement: { kind: 'outside', reason: 'committed' } })],
    });
    expect(element(html, 'notes-resolve-stale')).toContain('Resolve changed (1)');
  });

  it('offers Clear resolved when resolved notes exist', () => {
    const html = render({
      tab: 'resolved',
      comments: [comment({ id: 'r', status: 'resolved' })],
    });
    expect(element(html, 'notes-clear-resolved')).toContain('Clear resolved (1)');
  });

  it('shows a clean empty state per tab', () => {
    expect(render({ tab: 'unsent', comments: [] })).toContain('No unsent notes.');
    expect(render({ tab: 'sent', comments: [] })).toContain('No notes sent to an agent yet.');
    expect(render({ tab: 'open', comments: [] })).toContain('No open review notes.');
    expect(render({ tab: 'resolved', comments: [] })).toContain('No resolved notes.');
    expect(render({ tab: 'open', comments: [] })).toContain('data-testid="notes-drawer-empty"');
  });
});

describe('notes drawer individual send', () => {
  it('labels the card button Resend for a sent open note and Send for an unsent one', () => {
    const html = render({
      comments: [
        comment({ id: 'sent', sentAt: '2026-11-20T11:00:00.000Z' }),
        comment({ id: 'unsent' }),
      ],
    });
    expect(card(html, 'sent')).toContain('Resend</button>');
    expect(card(html, 'unsent')).toContain('Send</button>');
    expect(card(html, 'unsent')).not.toContain('Resend</button>');
  });
});
