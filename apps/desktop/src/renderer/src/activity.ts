import { isShellHarnessId, type Session } from '@nest/shared';

export type ActivityKind = 'working' | 'idle' | 'finished';

export interface ActivityItem {
  kind: ActivityKind;
  session: Session;
}

export interface ActivityGroups {
  working: ActivityItem[];
  idle: ActivityItem[];
  finished: ActivityItem[];
}

/**
 * Sessions that deserve attention in the sidebar.
 *
 * - `working`: a turn is in progress; the agent has not gone quiet yet.
 * - `idle`: an agent went quiet while still alive, including one that reported
 *   `needs_input` (it waits on the user, which reads as idle in this list) or
 *   `ready` (it finished a turn and waits for the next instruction). Without a
 *   harness hook or a program-status report we cannot always tell a pending
 *   question from a finished turn, so the group is labelled "Idle" rather than
 *   claiming the user is waited on. The open tab and plain shells are skipped,
 *   since the user is already looking at the former and the latter never asks
 *   anything.
 * - `finished`: the process ended while the user was elsewhere.
 */
export function collectActivity(input: {
  sessions: Session[];
  unread: Record<string, number>;
  selectedSessionId: string | null;
}): ActivityGroups {
  const working: ActivityItem[] = [];
  const idle: ActivityItem[] = [];
  const finished: ActivityItem[] = [];

  for (const session of input.sessions) {
    if (session.status === 'starting' || session.status === 'running') {
      working.push({ kind: 'working', session });
      continue;
    }

    if (
      (session.status === 'idle' ||
        session.status === 'needs_input' ||
        session.status === 'ready') &&
      session.id !== input.selectedSessionId &&
      !isShellHarnessId(session.harnessId)
    ) {
      idle.push({ kind: 'idle', session });
      continue;
    }

    if (
      (session.status === 'exited' || session.status === 'failed') &&
      (input.unread[session.id] ?? 0) > 0
    ) {
      finished.push({ kind: 'finished', session });
    }
  }

  const newestFirst = (left: ActivityItem, right: ActivityItem): number =>
    right.session.updatedAt.localeCompare(left.session.updatedAt);

  return {
    working: working.sort(newestFirst),
    idle: idle.sort(newestFirst),
    finished: finished.sort(newestFirst),
  };
}
