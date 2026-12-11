import { describe, expect, it } from 'vitest';
import type {
  CommentOutsideReason,
  CommentPlacement,
  CommentView,
  NestClient,
  Session,
} from '@nest/shared';
import {
  batchSendSummary,
  countNotes,
  defaultNotesTab,
  fileComments,
  filterNotesByTab,
  groupNotesByFile,
  groupOutsideComments,
  inlineComments,
  isStrayNote,
  needsModeSwitch,
  noteRelevanceBadge,
  notesToolbarLabel,
  noteWorkflowBadge,
  noteWorkflowState,
  openNoteNavigation,
  openOutsideComments,
  openTargetMode,
  OUTSIDE_REASON_ORDER,
  outsideReasonHint,
  outsideReasonLabel,
  outsideSummary,
  pickActiveSession,
  sendAllOpenComments,
  sendFailureNotice,
  sendNotesTargets,
  sendNotesToolbarLabel,
  staleComments,
  visibleInlineComments,
} from './commentPlacement';
import type { NoteSendFields, NoteView } from './commentPlacement';

function comment(
  patch: Partial<CommentView> & NoteSendFields & { placement?: CommentPlacement } = {},
): NoteView {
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
    placement: { kind: 'outside', reason: 'staged' },
    ...patch,
  };
}

function outside(
  reason: CommentOutsideReason,
  patch: Partial<CommentView> & NoteSendFields = {},
): NoteView {
  return comment({ placement: { kind: 'outside', reason }, ...patch });
}

describe('notes outside the patch', () => {
  it('groups by reason in a fixed order and keeps the counts', () => {
    const sections = groupOutsideComments([
      outside('committed', { id: 'c1', filePath: 'src/b.ts' }),
      outside('staged', { id: 'c2' }),
      outside('staged', { id: 'c3', filePath: 'src/a.ts', line: 4 }),
      comment({ id: 'inline', placement: { kind: 'inline' } }),
      comment({ id: 'stale', placement: { kind: 'stale' } }),
    ]);

    expect(sections.map((section) => section.reason)).toEqual(['staged', 'committed']);
    expect(sections.map((section) => section.count)).toEqual([2, 1]);
    // Inside a group, stable by file and line.
    expect(sections[0]?.comments.map((item) => item.id)).toEqual(['c3', 'c2']);
    // Notes that are not off-patch never leak into the area.
    expect(sections.flatMap((section) => section.comments.map((item) => item.id))).not.toContain(
      'inline',
    );
  });

  it('reports every reason the core can answer, with a label and a hint', () => {
    const sections = groupOutsideComments(
      OUTSIDE_REASON_ORDER.map((reason, index) => outside(reason, { id: `c${index}` })),
    );
    expect(sections).toHaveLength(OUTSIDE_REASON_ORDER.length);
    for (const reason of OUTSIDE_REASON_ORDER) {
      expect(outsideReasonLabel(reason)).not.toBe('');
      expect(outsideReasonHint(reason)).not.toBe('');
    }
  });

  it('keeps stale notes out of the off-patch area', () => {
    const comments = [
      comment({ id: 'stale', placement: { kind: 'stale' }, stale: true }),
      comment({ id: 'inline', placement: { kind: 'inline' } }),
      outside('file_not_in_diff', { id: 'outside' }),
    ];
    expect(staleComments(comments).map((item) => item.id)).toEqual(['stale']);
    expect(inlineComments(comments).map((item) => item.id)).toEqual(['inline']);
    expect(groupOutsideComments(comments).flatMap((s) => s.comments.map((c) => c.id))).toEqual([
      'outside',
    ]);
  });

  it('summarises the area with counts while it is collapsed', () => {
    expect(outsideSummary([])).toBe('No notes outside this patch');
    const summary = outsideSummary([
      outside('staged', { id: 'a' }),
      outside('committed', { id: 'b', status: 'resolved' }),
      comment({ id: 's', placement: { kind: 'stale' } }),
    ]);
    expect(summary).toContain('2 notes outside this patch');
    expect(summary).toContain('1 open');
    expect(summary).toContain('1 stale');
  });

  it('offers the open notes, not the resolved ones, for a batch send', () => {
    const comments = [
      outside('staged', { id: 'open' }),
      outside('committed', { id: 'resolved', status: 'resolved' }),
      comment({ id: 'inline', placement: { kind: 'inline' } }),
    ];
    expect(openOutsideComments(comments).map((item) => item.id)).toEqual(['open']);
  });
});

describe('note actions', () => {
  it('opens the comparison where the note actually lives', () => {
    // The hunk moved into the index: open the staged view.
    expect(openTargetMode(outside('staged', { anchorMode: 'unstaged' }), 'unstaged')).toBe(
      'staged',
    );
    expect(needsModeSwitch(outside('staged', { anchorMode: 'unstaged' }), 'unstaged')).toBe(true);
    // Written against another comparison: switch back to it.
    expect(openTargetMode(outside('other_mode', { anchorMode: 'base' }), 'staged')).toBe('base');
    // Already the right comparison: stay where the user is.
    expect(needsModeSwitch(outside('not_in_patch', { anchorMode: 'unstaged' }), 'unstaged')).toBe(
      false,
    );
    // A note from before the comparison was stored stays in the current view.
    expect(openTargetMode(outside('committed', { anchorMode: null }), 'both')).toBe('both');
  });

  it('turns a failed send into a message and a clipboard fallback', () => {
    const missing = sendFailureNotice('no_active_session', null);
    expect(missing).toMatchObject({ level: 'warn', copy: true });
    expect(missing.message).toContain('No running session');
    expect(missing.message).toContain('clipboard');

    expect(sendFailureNotice('session_not_running', 'Claude Code')).toMatchObject({
      copy: true,
    });
    expect(sendFailureNotice('session_belongs_to_another_task', null).copy).toBe(true);

    // A successful send never copies.
    expect(sendFailureNotice(undefined, 'Claude Code')).toEqual({
      level: 'info',
      message: 'Sent to Claude Code',
      copy: false,
    });
  });

  it('summarises a batch send', () => {
    expect(batchSendSummary(2, 0, 'Claude Code')).toBe('Sent 2 notes to Claude Code');
    expect(batchSendSummary(1, 0, null)).toBe('Sent 1 note to the session');
    expect(batchSendSummary(0, 2, null)).toContain('No notes sent');
    expect(batchSendSummary(1, 2, 'Claude Code')).toBe(
      'Sent 1 of 3 notes to Claude Code; 2 copied to the clipboard.',
    );
  });
});

function session(patch: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    taskId: 'task-1',
    harnessId: 'claude',
    title: 'review session',
    status: 'running',
    cwd: 'C:/repo',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-11-20T10:00:00.000Z',
    updatedAt: '2026-11-20T10:00:00.000Z',
    ...patch,
  };
}

interface SendCall {
  taskId: string;
  sessionId?: string;
}

/** A client that answers the calls a batch send makes. */
function fakeClient(result: { count: number; sent: boolean; text: string }) {
  const sent: SendCall[] = [];
  const clipboard: string[] = [];
  const client = {
    invoke: async (method: string, params: unknown) => {
      if (method === 'comments.sendAll') {
        sent.push(params as SendCall);
        return result;
      }
      if (method === 'clipboard.write') {
        clipboard.push((params as { text: string }).text);
        return undefined;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  return { client: client as unknown as NestClient, sent, clipboard };
}

describe('pickActiveSession', () => {
  it('prefers the selected session while it is live', () => {
    const selected = session({ id: 'b' });
    expect(pickActiveSession([session({ id: 'a' }), selected], 'b')?.id).toBe('b');
    expect(pickActiveSession([session({ id: 'a' }), selected], null)?.id).toBe('a');
  });

  it('skips stopped sessions and a selection that is not live', () => {
    const sessions = [
      session({ id: 'exited', status: 'exited' }),
      session({ id: 'idle', status: 'idle' }),
      session({ id: 'failed', status: 'failed' }),
    ];
    expect(pickActiveSession(sessions, 'exited')?.id).toBe('idle');
    expect(pickActiveSession([], 'exited')).toBeNull();
    expect(pickActiveSession([session({ id: 'exited', status: 'exited' })], null)).toBeNull();
  });

  it('does not target a selected shell', () => {
    const shell = session({ id: 'shell', harnessId: 'shell' });
    expect(pickActiveSession([shell, session({ id: 'agent' })], 'shell')?.id).toBe('agent');
    expect(pickActiveSession([shell], 'shell')).toBeNull();
  });
});

describe('sendAllOpenComments', () => {
  it('sends one request for every open note of the workspace to the active session', async () => {
    const { client, sent, clipboard } = fakeClient({
      count: 2,
      sent: true,
      text: 'first\n\nsecond',
    });
    const notices: [string, string][] = [];
    await sendAllOpenComments({
      client,
      taskId: 'task-1',
      activeSession: session({ id: 'session-1' }),
      onNotify: (level, message) => notices.push([level, message]),
    });

    expect(sent).toEqual([{ taskId: 'task-1', sessionId: 'session-1' }]);
    expect(clipboard).toEqual([]);
    expect(notices).toEqual([['info', 'Sent 2 notes to review session']]);
  });

  it('says so when there is nothing to send', async () => {
    const { client, clipboard } = fakeClient({ count: 0, sent: false, text: '' });
    const notices: [string, string][] = [];
    await sendAllOpenComments({
      client,
      taskId: 'task-1',
      activeSession: session(),
      onNotify: (level, message) => notices.push([level, message]),
    });
    expect(clipboard).toEqual([]);
    expect(notices).toEqual([['info', 'No open review comments']]);
  });

  it('copies the full batch and warns when it did not reach a session', async () => {
    const { client, sent, clipboard } = fakeClient({
      count: 2,
      sent: false,
      text: 'first\n\nsecond',
    });
    const notices: [string, string][] = [];
    await sendAllOpenComments({
      client,
      taskId: 'task-1',
      activeSession: null,
      onNotify: (level, message) => notices.push([level, message]),
    });

    expect(sent).toEqual([{ taskId: 'task-1' }]);
    expect(clipboard).toEqual(['first\n\nsecond']);
    expect(notices).toEqual([
      ['warn', 'No notes sent: no running session. 2 notes copied to the clipboard.'],
    ]);
  });
});

/** An inline, open, never-sent note: the common case in these tests. */
function fresh(patch: Partial<CommentView> & NoteSendFields = {}): NoteView {
  return comment({ placement: { kind: 'inline' }, ...patch });
}

describe('noteWorkflowState', () => {
  it('separates unsent, sent and resolved notes', () => {
    expect(noteWorkflowState(fresh())).toBe('unsent');
    expect(noteWorkflowState(fresh({ sentAt: '2026-11-20T11:00:00.000Z' }))).toBe('sent');
    expect(noteWorkflowState({ status: 'resolved', sentAt: '2026-11-20T11:00:00.000Z' })).toBe(
      'resolved',
    );
    expect(noteWorkflowState({ status: 'resolved' })).toBe('resolved');
  });

  it('treats a missing or null timestamp as unsent', () => {
    expect(noteWorkflowState({ status: 'open', sentAt: null })).toBe('unsent');
    expect(noteWorkflowState({ status: 'open', sentAt: undefined })).toBe('unsent');
    expect(noteWorkflowState({ status: 'open' })).toBe('unsent');
  });
});

describe('noteWorkflowBadge', () => {
  it('labels an unsent note', () => {
    expect(noteWorkflowBadge(fresh())).toEqual({ label: 'Unsent', tone: 'unsent' });
  });

  it('labels a sent note with the session and the send time', () => {
    const sentAt = '2026-11-20T11:00:00.000Z';
    expect(noteWorkflowBadge(fresh({ sentAt, sentSessionTitle: 'Claude Code' }))).toEqual({
      label: 'Sent · Claude Code',
      tone: 'sent',
      title: `Sent at ${sentAt}`,
    });
    // No session title recorded: the plain label, the timestamp still in the title.
    expect(noteWorkflowBadge({ status: 'open', sentAt })).toEqual({
      label: 'Sent',
      tone: 'sent',
      title: `Sent at ${sentAt}`,
    });
    // A note that was never sent never claims to be sent.
    expect(noteWorkflowBadge({ status: 'open' })).toEqual({ label: 'Unsent', tone: 'unsent' });
  });

  it('labels a resolved note regardless of the send state', () => {
    const badge = noteWorkflowBadge({ status: 'resolved', sentAt: '2026-11-20T11:00:00.000Z' });
    expect(badge).toEqual({ label: 'Resolved', tone: 'resolved' });
  });
});

describe('noteRelevanceBadge', () => {
  it('draws no badge for a note sitting on the visible diff', () => {
    expect(noteRelevanceBadge(fresh())).toBeNull();
  });

  it('marks a note whose anchored code changed', () => {
    const badge = noteRelevanceBadge(fresh({ stale: true }));
    expect(badge).toMatchObject({ label: 'Code changed', tone: 'changed' });
    expect(badge?.title).toContain('anchored code');
    expect(noteRelevanceBadge(comment({ placement: { kind: 'stale' } }))).toMatchObject({
      label: 'Code changed',
    });
  });

  it('marks the reason the note is off-patch', () => {
    const cases: [CommentOutsideReason, string, string][] = [
      ['committed', 'Committed', 'committed'],
      ['staged', 'Staged', 'staged'],
      ['other_mode', 'Other side', 'other'],
      ['file_not_in_diff', 'Other file', 'other'],
      ['not_in_patch', 'Outside hunks', 'other'],
    ];
    for (const [reason, label, tone] of cases) {
      const badge = noteRelevanceBadge(outside(reason));
      expect(badge).toEqual({ label, tone, title: outsideReasonHint(reason) });
    }
  });
});

describe('countNotes', () => {
  it('counts every tab and every stray or off-patch note', () => {
    const comments = [
      fresh({ id: 'unsent-inline' }),
      outside('staged', { id: 'unsent-staged' }),
      fresh({ id: 'sent', sentAt: '2026-11-20T11:00:00.000Z' }),
      fresh({ id: 'resolved', status: 'resolved' }),
      comment({
        id: 'stale-sent',
        placement: { kind: 'stale' },
        sentAt: '2026-11-20T11:00:00.000Z',
      }),
      outside('committed', { id: 'committed-open' }),
      outside('committed', { id: 'committed-resolved', status: 'resolved' }),
      outside('not_in_patch', { id: 'outside-unsent' }),
    ];

    expect(countNotes(comments)).toEqual({
      total: 8,
      open: 6,
      unsent: 4,
      sent: 2,
      resolved: 2,
      strayOpen: 2,
      strayAll: 3,
      outsideOpen: 3,
    });
  });

  it('reports zeros for an empty list', () => {
    expect(countNotes([])).toEqual({
      total: 0,
      open: 0,
      unsent: 0,
      sent: 0,
      resolved: 0,
      strayOpen: 0,
      strayAll: 0,
      outsideOpen: 0,
    });
  });

  it('counts a stale note through the flag even when it is placed inline', () => {
    expect(isStrayNote(fresh({ stale: true }))).toBe(true);
    expect(isStrayNote(outside('committed', { stale: true }))).toBe(true);
    expect(isStrayNote(outside('staged'))).toBe(false);
    expect(isStrayNote(fresh())).toBe(false);
    expect(countNotes([fresh({ stale: true, status: 'resolved' })])).toMatchObject({
      strayOpen: 0,
      strayAll: 1,
      resolved: 1,
    });
  });
});

describe('filterNotesByTab', () => {
  const comments = [
    fresh({ id: 'unsent' }),
    fresh({ id: 'sent', sentAt: '2026-11-20T11:00:00.000Z' }),
    fresh({ id: 'resolved', status: 'resolved' }),
    outside('staged', { id: 'unsent-staged' }),
    outside('committed', { id: 'sent-committed', sentAt: '2026-11-20T11:00:00.000Z' }),
    comment({ id: 'stale', placement: { kind: 'stale' }, status: 'resolved' }),
  ];

  it('splits the notes by tab', () => {
    expect(filterNotesByTab(comments, 'unsent').map((item) => item.id)).toEqual([
      'unsent',
      'unsent-staged',
    ]);
    expect(filterNotesByTab(comments, 'sent').map((item) => item.id)).toEqual([
      'sent',
      'sent-committed',
    ]);
    expect(filterNotesByTab(comments, 'open').map((item) => item.id)).toEqual([
      'unsent',
      'sent',
      'unsent-staged',
      'sent-committed',
    ]);
    expect(filterNotesByTab(comments, 'resolved').map((item) => item.id)).toEqual([
      'resolved',
      'stale',
    ]);
  });

  it('never shows a note on two tabs and keeps the counts matching the slices', () => {
    const counts = countNotes(comments);
    const unsent = filterNotesByTab(comments, 'unsent');
    const sent = filterNotesByTab(comments, 'sent');
    const resolved = filterNotesByTab(comments, 'resolved');
    expect(unsent.length).toBe(counts.unsent);
    expect(sent.length).toBe(counts.sent);
    expect(resolved.length).toBe(counts.resolved);
    expect(unsent.length + sent.length + resolved.length).toBe(counts.total);
  });
});

describe('defaultNotesTab', () => {
  it('opens where the work is', () => {
    const counts = (
      patch: Partial<ReturnType<typeof countNotes>>,
    ): ReturnType<typeof countNotes> => ({ ...countNotes([]), ...patch });
    expect(defaultNotesTab(counts({ total: 1, open: 1, unsent: 1 }))).toBe('unsent');
    expect(defaultNotesTab(counts({ total: 2, open: 2, sent: 1, unsent: 1 }))).toBe('unsent');
    expect(defaultNotesTab(counts({ total: 1, open: 1, sent: 1 }))).toBe('sent');
    expect(defaultNotesTab(counts({ total: 1, resolved: 1 }))).toBe('resolved');
    expect(defaultNotesTab(counts({}))).toBe('open');
  });
});
describe('groupNotesByFile', () => {
  it('pins the open file first and keeps the rest alphabetical', () => {
    const groups = groupNotesByFile(
      [
        fresh({ id: 'c', filePath: 'src/z.ts' }),
        fresh({ id: 'b', filePath: 'src/b.ts' }),
        fresh({ id: 'a', filePath: 'src/a.ts' }),
      ],
      'src/z.ts',
    );
    expect(groups.map((group) => group.filePath)).toEqual(['src/z.ts', 'src/a.ts', 'src/b.ts']);
    expect(groups.map((group) => group.currentFile)).toEqual([true, false, false]);
    expect(groups.map((group) => group.fileName)).toEqual(['z.ts', 'a.ts', 'b.ts']);
  });

  it('sorts notes by line, then by creation time', () => {
    const groups = groupNotesByFile(
      [
        fresh({ id: 'late', line: 40 }),
        fresh({ id: 'first', line: 4, createdAt: '2026-11-20T10:00:00.000Z' }),
        fresh({ id: 'second', line: 4, createdAt: '2026-11-20T12:00:00.000Z' }),
      ],
      null,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.comments.map((item) => item.id)).toEqual(['first', 'second', 'late']);
  });

  it('takes the basename from either separator', () => {
    const groups = groupNotesByFile(
      [
        fresh({ id: 'posix', filePath: 'packages/core/src/db/migrations.ts' }),
        fresh({ id: 'win', filePath: 'apps\\desktop\\src\\main\\ipc.ts' }),
        fresh({ id: 'bare', filePath: 'README.md' }),
      ],
      null,
    );
    const names = groups.map((group) => group.fileName);
    expect(names).toContain('migrations.ts');
    expect(names).toContain('ipc.ts');
    expect(names).toContain('README.md');
    expect(groups.every((group) => group.currentFile === false)).toBe(true);
  });

  it('keeps every note of a file together and returns nothing for an empty list', () => {
    expect(groupNotesByFile([], 'src/a.ts')).toEqual([]);
    const single = groupNotesByFile([fresh({ id: 'a' }), fresh({ id: 'b', line: 30 })], 'src/a.ts');
    expect(single[0]?.comments.map((item) => item.id)).toEqual(['a', 'b']);
  });
});

describe('openNoteNavigation', () => {
  it('switches the file when a single file is open on another one', () => {
    const navigation = openNoteNavigation(fresh({ filePath: 'src/a.ts' }), 'unstaged', 'src/b.ts');
    expect(navigation).toEqual({
      mode: 'unstaged',
      switchMode: false,
      targetFilePath: 'src/a.ts',
    });
  });

  it('stays on the file when it is already open, and keeps the all-files view', () => {
    expect(openNoteNavigation(fresh({ filePath: 'src/a.ts' }), 'unstaged', 'src/a.ts')).toEqual({
      mode: 'unstaged',
      switchMode: false,
      targetFilePath: null,
    });
    expect(openNoteNavigation(fresh({ filePath: 'src/a.ts' }), 'unstaged', null)).toEqual({
      mode: 'unstaged',
      switchMode: false,
      targetFilePath: null,
    });
  });

  it('switches the comparison for a note written on another side', () => {
    const staged = openNoteNavigation(
      outside('staged', { anchorMode: 'unstaged' }),
      'unstaged',
      null,
    );
    expect(staged).toEqual({ mode: 'staged', switchMode: true, targetFilePath: null });

    const other = openNoteNavigation(
      outside('other_mode', { anchorMode: 'base', filePath: 'src/a.ts' }),
      'staged',
      'src/other.ts',
    );
    expect(other).toEqual({ mode: 'base', switchMode: true, targetFilePath: 'src/a.ts' });
  });
});

describe('visibleInlineComments', () => {
  it('hides resolved notes from the diff rows', () => {
    const comments = [
      fresh({ id: 'open' }),
      fresh({ id: 'resolved', status: 'resolved' }),
      outside('staged', { id: 'outside-resolved', status: 'resolved' }),
    ];
    expect(visibleInlineComments(comments).map((item) => item.id)).toEqual(['open']);
    expect(visibleInlineComments([])).toEqual([]);
  });

  it('keeps open line notes of every placement and drops file notes', () => {
    const comments = [
      fresh({ id: 'inline' }),
      comment({ id: 'stale', placement: { kind: 'stale' }, stale: true }),
      outside('not_in_patch', { id: 'off-patch' }),
      fileNote({ id: 'file' }),
    ];
    expect(visibleInlineComments(comments).map((item) => item.id)).toEqual([
      'inline',
      'stale',
      'off-patch',
    ]);
  });
});

/** An open note about a whole file: sentinel line and `file` placement. */
function fileNote(patch: Partial<CommentView> & NoteSendFields = {}): NoteView {
  return comment({
    line: 1,
    endLine: 1,
    scope: 'file',
    placement: { kind: 'file' },
    excerpt: null,
    ...patch,
  });
}

describe('whole-file notes', () => {
  it('keeps file notes out of the inline rows and returns them from fileComments', () => {
    const comments = [
      fresh({ id: 'inline' }),
      fileNote({ id: 'file' }),
      fileNote({ id: 'file-resolved', status: 'resolved' }),
    ];
    expect(inlineComments(comments).map((item) => item.id)).toEqual(['inline']);
    expect(fileComments(comments).map((item) => item.id)).toEqual(['file']);
  });

  it('draws no relevance badge for a file note on the patch', () => {
    expect(noteRelevanceBadge(fileNote())).toBeNull();
  });

  it('puts file notes before line notes inside an outside group', () => {
    const sections = groupOutsideComments([
      outside('staged', { id: 'line', line: 4 }),
      comment({
        id: 'file',
        scope: 'file',
        line: 1,
        endLine: 1,
        placement: { kind: 'outside', reason: 'staged' },
      }),
    ]);
    expect(sections[0]?.comments.map((item) => item.id)).toEqual(['file', 'line']);
  });

  it('puts file notes before line notes inside a file group', () => {
    const groups = groupNotesByFile(
      [fresh({ id: 'line', line: 4 }), fileNote({ id: 'file' })],
      null,
    );
    expect(groups[0]?.comments.map((item) => item.id)).toEqual(['file', 'line']);
  });

  it('counts a file note like any other note', () => {
    const comments = [fresh({ id: 'inline' }), fileNote({ id: 'file' })];
    expect(countNotes(comments)).toMatchObject({ total: 2, open: 2, unsent: 2 });
    expect(filterNotesByTab(comments, 'open').map((item) => item.id)).toEqual(['inline', 'file']);
  });
});

describe('sendNotesTargets', () => {
  it('sends the whole batch while every open note is new', () => {
    const comments = [fresh({ id: 'a' }), fresh({ id: 'b', status: 'resolved' })];
    const result = sendNotesTargets(comments);
    expect(result.unsentOnly).toBe(true);
    expect(result.label).toBe('Send all notes (1)');
    expect(result.targets.map((item) => item.id)).toEqual(['a']);
    expect(sendNotesToolbarLabel(comments)).toBe('Send all notes (1)');
  });

  it('sends only the new notes when some were already sent', () => {
    const comments = [
      fresh({ id: 'old', sentAt: '2026-11-20T11:00:00.000Z' }),
      fresh({ id: 'new-1' }),
      fresh({ id: 'new-2' }),
    ];
    const result = sendNotesTargets(comments);
    expect(result.unsentOnly).toBe(true);
    expect(result.label).toBe('Send unsent (2)');
    expect(result.targets.map((item) => item.id)).toEqual(['new-1', 'new-2']);
  });

  it('resends the open batch when everything was sent already', () => {
    const comments = [
      fresh({ id: 'a', sentAt: '2026-11-20T11:00:00.000Z' }),
      fresh({ id: 'b', sentAt: '2026-11-20T11:00:00.000Z' }),
    ];
    const result = sendNotesTargets(comments);
    expect(result.unsentOnly).toBe(false);
    expect(result.label).toBe('Resend open (2)');
    expect(result.targets.map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('offers nothing when every note is resolved', () => {
    const comments = [fresh({ id: 'a', status: 'resolved' })];
    expect(sendNotesTargets(comments)).toEqual({
      targets: [],
      unsentOnly: false,
      label: 'Send all notes',
    });
    expect(sendNotesTargets([]).label).toBe('Send all notes');
  });
});

describe('notesToolbarLabel', () => {
  it('summarises the drawer in the toolbar', () => {
    expect(notesToolbarLabel(countNotes([]))).toBe('Notes');
    expect(
      notesToolbarLabel(
        countNotes([
          fresh({ id: 'a' }),
          fresh({ id: 'b' }),
          comment({ id: 'c', placement: { kind: 'stale' } }),
        ]),
      ),
    ).toBe('Notes · 3 open · 3 unsent · 1 to check');
    expect(notesToolbarLabel(countNotes([fresh({ id: 'a', status: 'resolved' })]))).toBe(
      'Notes · 1 resolved',
    );
    expect(
      notesToolbarLabel(countNotes([fresh({ id: 'a', sentAt: '2026-11-20T11:00:00.000Z' })])),
    ).toBe('Notes · 1 open');
  });
});
