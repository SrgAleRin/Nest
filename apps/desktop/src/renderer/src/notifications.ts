import type { Session, Task } from '@nest/shared';

export interface SessionEndInput {
  session: Pick<Session, 'id' | 'taskId' | 'title' | 'status' | 'exitCode'>;
  task: Pick<Task, 'title' | 'branch' | 'kind'> | null;
  /** Session the user is looking at right now. */
  viewingSessionId: string | null;
  /** Window is focused and visible, so a toast would be redundant. */
  focused: boolean;
}

export interface SessionEndEffect {
  markUnread: boolean;
  notification: { title: string; body: string; urgent: boolean } | null;
}

/**
 * Policy for a session that just ended: bump its unread badge when it is not
 * the open tab, and raise a system notification when the window is not focused.
 */
export function sessionEndEffect(input: SessionEndInput): SessionEndEffect {
  const { session, task, viewingSessionId, focused } = input;
  const failed = session.status === 'failed';
  const where = task ? (task.kind === 'checkout' ? 'main checkout' : task.title) : session.taskId;
  const title = failed
    ? `${session.title} failed${session.exitCode === null ? '' : ` (exit ${session.exitCode})`}`
    : `${session.title} finished`;

  return {
    markUnread: viewingSessionId !== session.id,
    notification: focused
      ? null
      : {
          title,
          body: task ? `${where} · ${task.branch}` : where,
          urgent: failed,
        },
  };
}

export interface SessionAttentionInput {
  session: Pick<Session, 'id' | 'taskId' | 'title' | 'status'>;
  task: Pick<Task, 'title' | 'branch' | 'kind'> | null;
  /** Window is focused and visible: the user already sees the tab, so no toast. */
  focused: boolean;
}

export interface SessionAttentionNotification {
  title: string;
  body: string;
  urgent: boolean;
}

/**
 * Policy for a session that just moved into `needs_input` or `ready`: a
 * background window raises a system toast so the user knows an agent waits for
 * an answer or finished a turn. Focused windows stay quiet; the card and the
 * tab already show the status.
 */
export function sessionAttentionEffect(
  input: SessionAttentionInput,
): SessionAttentionNotification | null {
  if (input.focused) return null;
  const { session, task } = input;
  const where = task ? (task.kind === 'checkout' ? 'main checkout' : task.title) : session.taskId;
  return {
    title:
      session.status === 'ready' ? `${session.title} is ready` : `${session.title} needs input`,
    body: task ? `${where} · ${task.branch}` : where,
    urgent: false,
  };
}

export function unreadTotal(unread: Record<string, number>): number {
  return Object.values(unread).reduce((sum, count) => sum + count, 0);
}
