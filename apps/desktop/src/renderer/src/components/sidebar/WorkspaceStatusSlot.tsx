import type { Task, TaskWorkflowStatus } from '@nest/shared';
import type { ComponentType } from 'react';
import type { TaskAgentState, TaskCardStatus } from '../../sidebarPlan';
import { BranchIcon, CheckCircleIcon, CircleIcon, ClockIcon, EyeIcon, HomeIcon } from '../Icons';

const WORKFLOW_ICONS: Record<TaskWorkflowStatus, ComponentType<{ size?: number }>> = {
  todo: CircleIcon,
  in_progress: ClockIcon,
  in_review: EyeIcon,
  done: CheckCircleIcon,
};

export interface WorkflowStatusIconProps {
  status: TaskWorkflowStatus;
  size?: number;
}

/** Stage icon shared by the optional workflow chip and a status header. */
export function WorkflowStatusIcon({ status, size = 12 }: WorkflowStatusIconProps) {
  const Icon = WORKFLOW_ICONS[status];
  return <Icon size={size} />;
}

export interface WorkspaceStatusSlotProps {
  status: TaskCardStatus;
  /** Runtime state of the live agent; only `live` uses it, as a dot modifier. */
  agentState: TaskAgentState | null;
  /** Workspace kind, so an inactive row still says checkout or worktree. */
  taskKind: Task['kind'];
  unreadCount: number;
  onToggleUnread?: () => void;
}

/**
 * The left slot of a card: attention first (failed, unread), then life (a live
 * agent), and finally the quiet workspace kind. Workflow clocks live elsewhere,
 * because the status grouping and the card menu already carry the stage.
 */
export function WorkspaceStatusSlot({
  status,
  agentState,
  taskKind,
  unreadCount,
  onToggleUnread,
}: WorkspaceStatusSlotProps) {
  if (status === 'unread') {
    const waiting = agentState === 'waiting';
    return (
      <span className="ws-status-slot">
        <button
          type="button"
          className="ws-status-btn ws-status-unread"
          title={waiting ? 'Waiting for input — click to mark as read' : 'Mark as read'}
          aria-label={unreadCount > 1 ? `Mark as read (${unreadCount} unread)` : 'Mark as read'}
          onClick={(event) => {
            event.stopPropagation();
            onToggleUnread?.();
          }}
        >
          <span className={`ws-status-dot ${waiting ? 'ws-dot-waiting' : 'ws-dot-unread'}`} />
        </button>
      </span>
    );
  }

  if (status === 'failed') {
    return (
      <span className="ws-status-slot">
        <span className="ws-status-dot ws-dot-failed" title="Failed" />
      </span>
    );
  }

  if (status === 'live') {
    // A live agent that asked a question outranks its runtime state: the amber
    // dot is the same cue an unread card shows.
    if (agentState === 'waiting') {
      return (
        <span className="ws-status-slot">
          <span className="ws-status-dot ws-dot-live ws-dot-waiting" title="Waiting for input" />
        </span>
      );
    }
    const modifier =
      agentState === 'running'
        ? ' ws-dot-running'
        : agentState === 'ready'
          ? ' ws-dot-ready'
          : agentState === 'idle'
            ? ' ws-dot-idle'
            : '';
    const title =
      agentState === 'running'
        ? 'Running session'
        : agentState === 'ready'
          ? 'Ready for the next instruction'
          : agentState === 'idle'
            ? 'Idle session'
            : 'Live session';
    return (
      <span className="ws-status-slot">
        <span className={`ws-status-dot ws-dot-live${modifier}`} title={title} />
      </span>
    );
  }

  return (
    <span className="ws-status-slot">
      {taskKind === 'checkout' ? (
        <span className="ws-kind-icon ws-kind-checkout" title="Main checkout">
          <HomeIcon size={12} />
        </span>
      ) : (
        <span className="ws-kind-icon ws-kind-worktree" title="Worktree">
          <BranchIcon size={12} />
        </span>
      )}
    </span>
  );
}
