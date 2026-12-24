import { isLiveSessionStatus, isShellHarnessId } from '@nest/shared';
import type {
  CommentOutsideReason,
  CommentView,
  DiffMode,
  NestClient,
  ReviewComment,
  Session,
} from '@nest/shared';
import { sessionSending } from './state/sessionSending';

/**
 * Notes that are real but not on the patch the Diff panel is showing. Core
 * decides the placement (it is the only side that may read git); this module
 * turns that into the groups, labels and messages the panel renders.
 *
 * The area is deliberately separate from the `stale` notes: a stale note lost
 * its text, an off-patch note did not — its content is simply on another side
 * (index, history, another comparison, another file).
 */

/** Most actionable group first. */
export const OUTSIDE_REASON_ORDER: readonly CommentOutsideReason[] = [
  'staged',
  'committed',
  'other_mode',
  'file_not_in_diff',
  'not_in_patch',
];

export interface OutsideGroup {
  reason: CommentOutsideReason;
  /** Group heading, short. */
  label: string;
  /** One line that says what the reason means in this view. */
  hint: string;
  comments: CommentView[];
}

const LABELS: Record<CommentOutsideReason, { label: string; hint: string }> = {
  staged: {
    label: 'Staged',
    hint: 'The change moved into the index; the Staged view shows the line.',
  },
  committed: {
    label: 'Committed',
    hint: 'Nothing is left locally: this hunk is in history or in the base.',
  },
  other_mode: {
    label: 'Other comparison',
    hint: 'Written against a different view of the diff; open it to switch.',
  },
  file_not_in_diff: {
    label: 'File not in this patch',
    hint: 'The file has no change on the compared side right now.',
  },
  not_in_patch: {
    label: 'Outside the hunks',
    hint: 'The line is unchanged context, outside the visible hunks.',
  },
};

export function outsideReasonLabel(reason: CommentOutsideReason): string {
  return LABELS[reason].label;
}

export function outsideReasonHint(reason: CommentOutsideReason): string {
  return LABELS[reason].hint;
}

/** An outside group with its heading; groups are ordered and never empty. */
export interface OutsideSection {
  reason: CommentOutsideReason;
  label: string;
  hint: string;
  count: number;
  comments: CommentView[];
}

/** Comments core placed outside the patch, grouped by reason with counts. */
export function groupOutsideComments(comments: readonly CommentView[]): OutsideSection[] {
  const byReason = new Map<CommentOutsideReason, CommentView[]>();
  for (const comment of comments) {
    if (comment.placement.kind !== 'outside') continue;
    const list = byReason.get(comment.placement.reason);
    if (list) list.push(comment);
    else byReason.set(comment.placement.reason, [comment]);
  }

  const sections: OutsideSection[] = [];
  for (const reason of OUTSIDE_REASON_ORDER) {
    const list = byReason.get(reason);
    if (!list || list.length === 0) continue;
    list.sort(
      (a, b) =>
        a.filePath.localeCompare(b.filePath) ||
        scopeRank(a) - scopeRank(b) ||
        a.line - b.line ||
        a.createdAt.localeCompare(b.createdAt),
    );
    sections.push({
      reason,
      label: outsideReasonLabel(reason),
      hint: outsideReasonHint(reason),
      count: list.length,
      comments: list,
    });
  }
  return sections;
}

/** Whole-file notes come before line notes within a file group. */
function scopeRank(comment: CommentView): number {
  return comment.scope === 'file' ? 0 : 1;
}

/** Notes the panel draws inline, on a visible row of the current patch. */
export function inlineComments(comments: readonly CommentView[]): CommentView[] {
  return comments.filter(
    (comment) => comment.placement.kind === 'inline' && comment.scope === 'line',
  );
}

/** Open notes about a whole file, drawn once on its header rather than a row. */
export function fileComments(comments: readonly CommentView[]): CommentView[] {
  return comments.filter(
    (comment) => comment.placement.kind === 'file' && comment.status === 'open',
  );
}

/** Notes whose anchored text is gone, kept apart from the off-patch ones. */
export function staleComments(comments: readonly CommentView[]): CommentView[] {
  return comments.filter((comment) => comment.placement.kind === 'stale');
}

/** Open notes of the off-patch area, the batch the "send open notes" button covers. */
export function openOutsideComments(comments: readonly CommentView[]): CommentView[] {
  return comments.filter(
    (comment) => comment.placement.kind === 'outside' && comment.status === 'open',
  );
}

/** Header of the outside area; counts stay visible while it is collapsed. */
export function outsideSummary(comments: readonly CommentView[]): string {
  const outside = comments.filter((comment) => comment.placement.kind === 'outside');
  if (outside.length === 0) return 'No notes outside this patch';
  const open = outside.filter((comment) => comment.status === 'open').length;
  const stale = comments.filter((comment) => comment.placement.kind === 'stale').length;
  const parts = [
    `${outside.length} note${outside.length === 1 ? '' : 's'} outside this patch`,
    `${open} open`,
  ];
  if (stale > 0) parts.push(`${stale} stale`);
  return parts.join(' · ');
}

export interface SendNotice {
  level: 'info' | 'warn' | 'error';
  message: string;
  /** The panel copies the formatted note instead of dropping it silently. */
  copy: boolean;
}

/**
 * What to say after a send attempt. A note without a live session is never
 * dropped: the text goes to the clipboard and the message says so
 * (product §5.4, step 8).
 */
export function sendFailureNotice(
  reason: string | undefined,
  sessionTitle: string | null,
): SendNotice {
  switch (reason) {
    case 'no_active_session':
      return {
        level: 'warn',
        message:
          'No running session for this task. Start a session to send it, ' +
          'or paste the note from the clipboard.',
        copy: true,
      };
    case 'session_not_running':
      return {
        level: 'warn',
        message: 'That session is not running. The note is on the clipboard instead.',
        copy: true,
      };
    case 'session_belongs_to_another_task':
      return {
        level: 'warn',
        message: 'That session belongs to another task. The note is on the clipboard instead.',
        copy: true,
      };
    default:
      return {
        level: 'info',
        message: sessionTitle ? `Sent to ${sessionTitle}` : 'Sent',
        copy: false,
      };
  }
}

/** One line for a batch send: how many notes left, how many did not. */
export function batchSendSummary(
  sent: number,
  failed: number,
  sessionTitle: string | null,
): string {
  const where = sessionTitle ? `to ${sessionTitle}` : 'to the session';
  const notes = (count: number): string => `${count} note${count === 1 ? '' : 's'}`;
  if (failed === 0) return `Sent ${notes(sent)} ${where}`;
  if (sent === 0) {
    return `No notes sent: no running session. ${notes(failed)} copied to the clipboard.`;
  }
  return `Sent ${sent} of ${sent + failed} notes ${where}; ${failed} copied to the clipboard.`;
}

/**
 * The session a send goes to: the selected one while it is live, otherwise the
 * first live session of the task. A stopped session is never a target — the
 * note would go nowhere.
 */
export function pickActiveSession(
  sessions: readonly Session[],
  selectedSessionId: string | null,
): Session | null {
  const live = sessions.filter(
    (session) => !isShellHarnessId(session.harnessId) && isLiveSessionStatus(session.status),
  );
  const selected = live.find((session) => session.id === selectedSessionId);
  return selected ?? live[0] ?? null;
}

export interface SendAllOptions {
  client: NestClient;
  taskId: string;
  /** Where the notes go; without one they are copied to the clipboard. */
  activeSession: Session | null;
  onNotify: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/**
 * Sends every open note of a task as one prompt or copies that prompt to the clipboard.
 */
export async function sendAllOpenComments(options: SendAllOptions): Promise<void> {
  const { client, taskId, activeSession, onNotify } = options;
  // Optimistically mark the target as sending until the IPC call resolves,
  // even before core's `session:sending` event reaches the renderer.
  const done = activeSession === null ? null : sessionSending.begin(activeSession.id);
  const result = await client
    .invoke('comments.sendAll', {
      taskId,
      ...(activeSession ? { sessionId: activeSession.id } : {}),
    })
    .finally(() => done?.());
  if (result.count === 0) {
    onNotify('info', 'No open review comments');
    return;
  }

  if (result.sent) {
    onNotify('info', batchSendSummary(result.count, 0, activeSession?.title ?? null));
    return;
  }

  await client.invoke('clipboard.write', { text: result.text });
  onNotify('warn', batchSendSummary(0, result.count, activeSession?.title ?? null));
}

/**
 * Where "Open" should take the user: the staged side once the hunk moved into
 * the index, otherwise the comparison the note was written against.
 */
export function openTargetMode(comment: CommentView, current: DiffMode): DiffMode {
  if (comment.placement.kind === 'outside' && comment.placement.reason === 'staged') {
    return 'staged';
  }
  // A branch-diff note has no working-diff view to open in: stay where we are.
  const mode = comment.anchorMode;
  return mode === null || mode === 'branch' ? current : mode;
}

/** True when "Open" has to switch the panel to another comparison. */
export function needsModeSwitch(comment: CommentView, current: DiffMode): boolean {
  return openTargetMode(comment, current) !== current;
}

/**
 * The unified Notes drawer: one list over every note of the task, split into
 * the tabs the user thinks in (`unsent`, `sent`, `open`, `resolved`) instead of
 * the places the diff happens to draw them.
 *
 * A note is classified twice. The workflow state says where it is in the send
 * loop; the relevance badge says whether the code it was written on is still
 * in front of the user. The two are independent: a sent note can still be
 * inline, and an unsent note can be off-patch.
 */

/** Tabs of the drawer, in the order they are shown. */
export type NotesFilterTab = 'unsent' | 'sent' | 'open' | 'resolved';

/** Where a note is in the send/review loop. */
export type NoteWorkflowState = 'unsent' | 'sent' | 'resolved';

/**
 * Send bookkeeping the drawer reads. Both fields are optional because a note
 * that was never sent carries neither; core adds them to the stored comment.
 */
export interface NoteSendFields {
  /** Timestamp of the last send; absent or `null` while the note is unsent. */
  sentAt?: string | null;
  /** Title of the session the note went to, shown in the badge. */
  sentSessionTitle?: string | null;
}

/** A note as the drawer sees it: the placed comment plus its send bookkeeping. */
export type NoteView = CommentView & NoteSendFields;

export interface NotesCounts {
  total: number;
  open: number;
  unsent: number;
  sent: number;
  resolved: number;
  /** Open notes whose anchored code changed (`stale`) or moved into history (`committed`). */
  strayOpen: number;
  /** All notes (open or resolved) that are `stale` or `committed`. */
  strayAll: number;
  /** Open notes outside the currently shown patch. */
  outsideOpen: number;
}

export interface NotesFileGroup {
  filePath: string;
  /** Short basename for compact headings; full path stays in `filePath`. */
  fileName: string;
  /** True when this group matches the single file currently open in the diff. */
  currentFile: boolean;
  comments: CommentView[];
}

export interface NoteBadge {
  label: string;
  tone: 'unsent' | 'sent' | 'resolved' | 'changed' | 'committed' | 'staged' | 'other';
  title?: string;
}

export interface NoteNavigationTarget {
  /** Comparison mode to show. */
  mode: DiffMode;
  /** True when the diff panel needs to change its `mode`. */
  switchMode: boolean;
  /**
   * File path to open in the diff selection, or `null` when the panel is in
   * all-files view (no single-file filter) or already on that file.
   */
  targetFilePath: string | null;
}

/** The send timestamp, or `null` for a note that was never sent. */
function sentAtOf(comment: NoteSendFields): string | null {
  return comment.sentAt ?? null;
}

/** Last segment of a path, whichever separator the platform uses. */
function baseName(filePath: string): string {
  const index = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return index === -1 ? filePath : filePath.slice(index + 1);
}

export function noteWorkflowState(
  comment: Pick<ReviewComment, 'status'> & NoteSendFields,
): NoteWorkflowState {
  if (comment.status === 'resolved') return 'resolved';
  return sentAtOf(comment) === null ? 'unsent' : 'sent';
}

/**
 * A note the panel cannot place where it was written: its text is gone, or the
 * hunk left the working tree for history. Kept reachable instead of hidden.
 */
export function isStrayNote(comment: CommentView): boolean {
  if (comment.stale || comment.placement.kind === 'stale') return true;
  return comment.placement.kind === 'outside' && comment.placement.reason === 'committed';
}

/** Every counter the drawer tabs and toolbar badges need, in one pass. */
export function countNotes(comments: readonly NoteView[]): NotesCounts {
  const counts: NotesCounts = {
    total: 0,
    open: 0,
    unsent: 0,
    sent: 0,
    resolved: 0,
    strayOpen: 0,
    strayAll: 0,
    outsideOpen: 0,
  };
  for (const comment of comments) {
    counts.total += 1;
    if (isStrayNote(comment)) counts.strayAll += 1;
    if (comment.status === 'resolved') {
      counts.resolved += 1;
      continue;
    }
    counts.open += 1;
    if (sentAtOf(comment) === null) counts.unsent += 1;
    else counts.sent += 1;
    if (isStrayNote(comment)) counts.strayOpen += 1;
    if (comment.placement.kind === 'outside') counts.outsideOpen += 1;
  }
  return counts;
}

/** The notes a tab shows; each tab is a stable slice of the same list. */
export function filterNotesByTab(
  comments: readonly NoteView[],
  tab: NotesFilterTab,
): CommentView[] {
  return comments.filter((comment) => {
    if (tab === 'resolved') return comment.status === 'resolved';
    if (comment.status !== 'open') return false;
    if (tab === 'open') return true;
    const unsent = sentAtOf(comment) === null;
    return tab === 'unsent' ? unsent : !unsent;
  });
}

/** Where the drawer opens: the work that still needs the user, else the archive. */
export function defaultNotesTab(counts: NotesCounts): NotesFilterTab {
  if (counts.unsent > 0) return 'unsent';
  if (counts.sent > 0) return 'sent';
  if (counts.resolved > 0) return 'resolved';
  return 'open';
}

/**
 * Groups the notes by file: the file the user is looking at comes first, the
 * rest stay alphabetical, and every list reads top to bottom of the file.
 */
export function groupNotesByFile(
  comments: readonly CommentView[],
  currentTargetPath: string | null,
): NotesFileGroup[] {
  const byFile = new Map<string, CommentView[]>();
  for (const comment of comments) {
    const list = byFile.get(comment.filePath);
    if (list) list.push(comment);
    else byFile.set(comment.filePath, [comment]);
  }

  const groups: NotesFileGroup[] = [];
  for (const [filePath, list] of byFile) {
    list.sort(
      (a, b) =>
        scopeRank(a) - scopeRank(b) || a.line - b.line || a.createdAt.localeCompare(b.createdAt),
    );
    groups.push({
      filePath,
      fileName: baseName(filePath),
      currentFile: currentTargetPath !== null && filePath === currentTargetPath,
      comments: list,
    });
  }

  groups.sort((a, b) => {
    if (a.currentFile !== b.currentFile) return a.currentFile ? -1 : 1;
    return a.filePath.localeCompare(b.filePath);
  });
  return groups;
}

/** The workflow half of a note's badge, for an inline thread and a drawer card. */
export function noteWorkflowBadge(
  comment: Pick<ReviewComment, 'status'> & NoteSendFields,
): NoteBadge {
  switch (noteWorkflowState(comment)) {
    case 'resolved':
      return { label: 'Resolved', tone: 'resolved' };
    case 'sent': {
      const sentAt = sentAtOf(comment);
      return {
        label: comment.sentSessionTitle ? `Sent · ${comment.sentSessionTitle}` : 'Sent',
        tone: 'sent',
        title: sentAt ? `Sent at ${sentAt}` : undefined,
      };
    }
    default:
      return { label: 'Unsent', tone: 'unsent' };
  }
}

/**
 * Why the note is not sitting on the visible patch, as a short badge. `null`
 * when it is inline: a badge on the visible row would only repeat itself.
 */
export function noteRelevanceBadge(comment: CommentView): NoteBadge | null {
  if (comment.stale || comment.placement.kind === 'stale') {
    return {
      label: 'Code changed',
      tone: 'changed',
      title: 'The anchored code was modified or removed; check if already addressed.',
    };
  }
  if (comment.placement.kind === 'inline' || comment.placement.kind === 'file') return null;

  const reason = comment.placement.reason;
  switch (reason) {
    case 'committed':
      return { label: 'Committed', tone: 'committed', title: outsideReasonHint(reason) };
    case 'staged':
      return { label: 'Staged', tone: 'staged', title: outsideReasonHint(reason) };
    case 'other_mode':
      return { label: 'Other side', tone: 'other', title: outsideReasonHint(reason) };
    case 'file_not_in_diff':
      return { label: 'Other file', tone: 'other', title: outsideReasonHint(reason) };
    case 'not_in_patch':
      return { label: 'Outside hunks', tone: 'other', title: outsideReasonHint(reason) };
  }
}

/**
 * Where clicking a note's path or `Open` goes: the comparison it was written
 * against, and the file to select when the panel is filtered to one file.
 */
export function openNoteNavigation(
  comment: CommentView,
  currentMode: DiffMode,
  currentTargetPath: string | null,
): NoteNavigationTarget {
  const mode = openTargetMode(comment, currentMode);
  return {
    mode,
    switchMode: mode !== currentMode,
    targetFilePath:
      currentTargetPath !== null && currentTargetPath !== comment.filePath
        ? comment.filePath
        : null,
  };
}

/** Notes the diff draws inline: resolved ones leave the rows once they are closed. */
export function visibleInlineComments(comments: readonly CommentView[]): CommentView[] {
  return comments.filter((comment) => comment.status === 'open' && comment.scope === 'line');
}

/**
 * What the drawer's send button covers: new notes only while any exist, the
 * whole open batch when everything was sent already, and nothing otherwise.
 */
export function sendNotesTargets(comments: readonly NoteView[]): {
  targets: CommentView[];
  unsentOnly: boolean;
  label: string;
} {
  const open = comments.filter((comment) => comment.status === 'open');
  const unsent = open.filter((comment) => sentAtOf(comment) === null);

  if (unsent.length > 0) {
    const label =
      unsent.length === open.length
        ? `Send all notes (${unsent.length})`
        : `Send unsent (${unsent.length})`;
    return { targets: unsent, unsentOnly: true, label };
  }
  if (open.length > 0) {
    return { targets: open, unsentOnly: false, label: `Resend open (${open.length})` };
  }
  return { targets: [], unsentOnly: false, label: 'Send all notes' };
}

/** Toolbar label of the send button; the target list decides the wording. */
export function sendNotesToolbarLabel(comments: readonly NoteView[]): string {
  return sendNotesTargets(comments).label;
}

/** Toolbar label of the Notes button: how much work the drawer still holds. */
export function notesToolbarLabel(counts: NotesCounts): string {
  if (counts.total === 0) return 'Notes';
  if (counts.open === 0) return `Notes · ${counts.resolved} resolved`;
  const parts = [`Notes · ${counts.open} open`];
  if (counts.unsent > 0) parts.push(`${counts.unsent} unsent`);
  if (counts.strayOpen > 0) parts.push(`${counts.strayOpen} to check`);
  return parts.join(' · ');
}
