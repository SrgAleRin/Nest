import type { SessionStatus } from '@nest/shared';

/** How long a user must keep viewing a completed turn before it is acknowledged. */
export const READY_ACK_DELAY_MS = 2000;

export interface ReadyAcknowledgementInput {
  sessionId: string;
  status: SessionStatus;
  viewingSessionId: string | null;
  focused: boolean;
  visible: boolean;
}

/**
 * Whether a completed turn may be acknowledged. Only the exact session the
 * user is viewing, in `ready`, in a focused and visible window qualifies;
 * `needs_input` and every other status are never acknowledged.
 */
export function shouldAcknowledgeReady({
  sessionId,
  status,
  viewingSessionId,
  focused,
  visible,
}: ReadyAcknowledgementInput): boolean {
  return status === 'ready' && viewingSessionId === sessionId && focused && visible;
}
