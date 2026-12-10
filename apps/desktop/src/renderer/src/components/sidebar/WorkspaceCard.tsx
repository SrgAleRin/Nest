import type { GitStatus, HarnessProfile, Session, Task, TaskWorkflowStatus } from '@nest/shared';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent as ReactDragEvent } from 'react';
import type { StartFailure } from '../../newTask';
import { SESSION_STATUS_LABEL } from '../../sessionLabels';
import { WORKFLOW_STATUS_LABELS, type TaskAgentState, type WorkspaceItem } from '../../sidebarPlan';
import type { SidebarShownProperties } from '../../sidebarView';
import { statusChangedCount } from '../../sourceControl';
import {
  BranchIcon,
  CheckIcon,
  ChevronIcon,
  FileTextIcon,
  GitMergeIcon,
  HarnessIcon,
  MoreHorizontalIcon,
} from '../Icons';
import { sessionDotClass, sessionTabLabels } from '../TerminalTabs';
import { TaskNotesPopover } from './TaskNotesPopover';
import { WorkflowStatusIcon, WorkspaceStatusSlot } from './WorkspaceStatusSlot';

export interface GitBadge {
  files: number;
  ahead: number;
  behind: number;
}

/**
 * Compact git facts of a card: unique changed paths plus the upstream distance.
 * A task without a fetched status simply has no chip. The count comes from the
 * exact `totalFiles` of the status, so a capped file list still badges the whole
 * change set.
 */
export function formatGitBadge(status: GitStatus | null | undefined): GitBadge | null {
  if (!status) return null;
  return {
    files: statusChangedCount(status),
    ahead: status.ahead,
    behind: status.behind,
  };
}

/**
 * Whether the branch chip adds anything to the title. A branch that only
 * restates the title (`fix login` / `fix-login`, or `nest/fix-login`) is a
 * duplicate, and a card that repeats itself is noise.
 */
export function shouldShowBranchMeta(title: string, branch: string): boolean {
  const trimmedBranch = branch.trim();
  if (trimmedBranch.length === 0) return false;
  const normalizedBranch = trimmedBranch.toLowerCase();
  const normalizedTitle = title.trim().toLowerCase();
  if (normalizedBranch === normalizedTitle) return false;
  const withoutPrefix = normalizedBranch.startsWith('nest/')
    ? normalizedBranch.slice('nest/'.length)
    : normalizedBranch;
  if (withoutPrefix === normalizedTitle) return false;
  return withoutPrefix !== normalizedTitle.replace(/\s+/g, '-');
}

export interface AgentStatusParts {
  /** The harness name, or the session count when several are live. */
  label: string;
  /** What the state portion says; `null` when the state is unknown. */
  stateText: string | null;
}

/**
 * The two halves of the agent label, so the card can style the state on its own
 * (`3 sessions · 1 running` instead of the vague `3 sessions · running`). A
 * partial count only means something when some of the live sessions are busy.
 */
export function formatAgentStatusParts(
  agentLabel: string | null,
  agentState: TaskAgentState | null,
  runningCount?: number,
  totalLiveCount?: number,
): AgentStatusParts | null {
  if (!agentLabel) return null;
  if (!agentState) return { label: agentLabel, stateText: null };
  const partialRunning =
    agentState === 'running' &&
    runningCount !== undefined &&
    totalLiveCount !== undefined &&
    totalLiveCount > 1 &&
    runningCount > 0 &&
    runningCount < totalLiveCount;
  return {
    label: agentLabel,
    stateText: partialRunning ? `${runningCount} running` : agentState,
  };
}

/** `claude · running`, `2 sessions · waiting`; a bare label without a state. */
export function formatAgentStatus(
  agentLabel: string | null,
  agentState: TaskAgentState | null,
  runningCount?: number,
  totalLiveCount?: number,
): string | null {
  const parts = formatAgentStatusParts(agentLabel, agentState, runningCount, totalLiveCount);
  if (!parts) return null;
  if (parts.stateText === null) return parts.label;
  return `${parts.label} · ${parts.stateText}`;
}

/**
 * Whether the row-1 badge cluster has anything to draw. An empty cluster still
 * costs a flex slot in a narrow panel, so it is not rendered at all.
 */
export function hasCardBadges(items: {
  unread: boolean;
  setup: boolean;
  retry: boolean;
  workflow?: boolean;
  time?: boolean;
}): boolean {
  return (
    items.unread || items.setup || items.retry || (items.workflow ?? false) || (items.time ?? false)
  );
}

/**
 * Whether the second row of a worktree card has anything to draw. The row
 * carries its own top margin, so an empty one would make cards uneven.
 */
export function hasWorktreeMeta(items: {
  branch: boolean;
  git: boolean;
  merged: boolean;
  agent: boolean;
  notes: boolean;
}): boolean {
  return items.branch || items.git || items.merged || items.agent || items.notes;
}

/**
 * Whether the row under the branch line has anything to draw. The branch owns a
 * full-width row of its own, so the meta row is decided without it.
 */
export function hasWorktreeSecondaryMeta(items: {
  git: boolean;
  merged: boolean;
  agent: boolean;
  notes: boolean;
}): boolean {
  return items.git || items.merged || items.agent || items.notes;
}

/** The branch a checkout card leads with: the fetched one, else the task's. */
export function checkoutDisplayBranch(
  task: Pick<Task, 'branch'>,
  gitStatus?: GitStatus | null,
): string {
  const branch = gitStatus?.branch;
  if (branch && branch.trim().length > 0) return branch;
  return task.branch;
}

/**
 * Array move for manual drag and drop: the dragged id lands on the target's
 * index and everything between shifts by one. Unknown ids leave the list alone.
 */
export function reorderIds(ids: string[], draggedId: string, targetId: string): string[] {
  const from = ids.indexOf(draggedId);
  const to = ids.indexOf(targetId);
  if (from === -1 || to === -1 || from === to) return ids;
  const next = [...ids];
  const moved = next.splice(from, 1)[0];
  if (moved === undefined) return ids;
  next.splice(to, 0, moved);
  return next;
}

/** Review flow order of the workflow picker and of a status cycle. */
export const WORKFLOW_STATUS_CYCLE: readonly TaskWorkflowStatus[] = [
  'todo',
  'in_progress',
  'in_review',
  'done',
];

/** The next stage in `todo -> in progress -> in review -> done -> todo`. */
export function nextWorkflowStatus(current: TaskWorkflowStatus): TaskWorkflowStatus {
  const index = WORKFLOW_STATUS_CYCLE.indexOf(current);
  return WORKFLOW_STATUS_CYCLE[(index + 1) % WORKFLOW_STATUS_CYCLE.length] ?? 'todo';
}

export interface WorkspaceCardProps {
  item: WorkspaceItem;
  selected: boolean;
  focused: boolean;
  compact: boolean;
  shownProperties: SidebarShownProperties;
  showProjectPrefix: boolean;
  /** Qualified repository label for the alternate views (`Suite / services/api`). */
  projectLabel: string;
  /** Depth of the row in the sidebar tree; 0 for a top-level row. */
  depth: number;
  /** Manual sorting is the only mode where a card can be dragged. */
  manualSortable: boolean;
  /** Starting a session lives in the terminal tabs and the menus, not here. */
  harnesses?: HarnessProfile[];
  startFailure?: StartFailure;
  gitStatus?: GitStatus | null;
  selectedSessionId: string | null;
  /** Session id → unread output count, for the rows of the expanded session list. */
  unread?: Record<string, number>;
  /**
   * The live session list is open. The sidebar owns the flag because a card is
   * virtualized away and back, and the row estimate has to know about it.
   */
  sessionsExpanded?: boolean;
  onToggleSessionsExpanded?: (taskId: string) => void;
  renaming: boolean;
  editingNotes: boolean;
  /** Part of a multi-selection, so the row reads as one of several chosen. */
  multiSelected?: boolean;
  onSelectTask: (taskId: string) => void;
  /**
   * Card click with the modifier keys, for multi-select. Without it a click
   * falls back to a plain single selection.
   */
  onCardClick?: (
    taskId: string,
    modifiers: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
  ) => void;
  onSelectSession: (session: Session) => void;
  onStartSession?: (taskId: string, harnessId: string) => void;
  onRetryStart: (taskId: string, harnessId: string) => void;
  onToggleUnread: (task: Task) => void;
  onSetWorkflowStatus: (task: Task, status: TaskWorkflowStatus) => void;
  onBeginRename: (taskId: string) => void;
  onCommitRename: (task: Task, title: string) => void;
  onCancelRename: () => void;
  onEditNotes: (taskId: string) => void;
  onSaveNotes: (task: Task, notes: string | null) => void;
  onCancelNotes: () => void;
  onOpenContextMenu: (item: WorkspaceItem, anchor: { x: number; y: number }) => void;
  onDragStartCard?: (taskId: string) => void;
  onDragOverCard?: (taskId: string) => void;
  onDropCard?: (targetTaskId: string) => void;
  onDragEndCard?: () => void;
  dragOver?: boolean;
}

interface RenameInputProps {
  task: Task;
  onCommit: (title: string) => void;
  onCancel: () => void;
}

/** In-place rename field: selects the current title and settles exactly once. */
function RenameInput({ task, onCommit, onCancel }: RenameInputProps) {
  const [value, setValue] = useState(task.title);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const settled = useRef(false);

  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.focus();
    node.select();
  }, []);

  const finish = (keep: boolean) => {
    if (settled.current) return;
    settled.current = true;
    const title = value.trim();
    if (keep && title.length > 0 && title !== task.title) onCommit(title);
    else onCancel();
  };

  return (
    <input
      ref={inputRef}
      className="ws-rename-input"
      value={value}
      aria-label="Task title"
      onClick={(event) => event.stopPropagation()}
      onBlur={() => finish(true)}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          finish(true);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          finish(false);
        }
      }}
    />
  );
}

/**
 * One workspace row: runtime status, title, attention badges, the facts the
 * view asks for, and the inline editors for rename and notes. A worktree card
 * puts the branch on a full-width line of its own and the remaining facts under
 * it; a checkout card leads with its branch and, in the detailed layout, keeps
 * git facts and agent activity on a second row. Purely presentational: every
 * mutation leaves through a prop.
 *
 * Memoized: the sidebar renders every visible row on each of its own renders,
 * and a card only changes when its own task, selection or git status does. The
 * sidebar hands it stable callbacks, so the comparison is a plain prop check.
 */
const WorkspaceCardRow = ({
  item,
  selected,
  focused,
  compact,
  shownProperties,
  showProjectPrefix,
  projectLabel,
  depth,
  manualSortable,
  startFailure,
  gitStatus,
  selectedSessionId,
  unread = {},
  sessionsExpanded,
  onToggleSessionsExpanded,
  renaming,
  editingNotes,
  multiSelected = false,
  onSelectTask,
  onCardClick,
  onSelectSession,
  onRetryStart,
  onToggleUnread,
  onSetWorkflowStatus,
  onBeginRename,
  onCommitRename,
  onCancelRename,
  onEditNotes,
  onSaveNotes,
  onCancelNotes,
  onOpenContextMenu,
  onDragStartCard,
  onDragOverCard,
  onDropCard,
  onDragEndCard,
  dragOver = false,
}: WorkspaceCardProps) => {
  const { task, project, summary } = item;
  const isCheckout = task.kind === 'checkout';
  const [workflowPickerOpen, setWorkflowPickerOpen] = useState(false);
  /** Fallback for a standalone card; the sidebar passes the lifted flag instead. */
  const [localSessionsOpen, setLocalSessionsOpen] = useState(true);
  const liveSessionsOpen = sessionsExpanded ?? localSessionsOpen;
  const workflowRef = useRef<HTMLSpanElement | null>(null);

  const toggleLiveSessions = (): void => {
    if (onToggleSessionsExpanded) onToggleSessionsExpanded(task.id);
    else setLocalSessionsOpen((open) => !open);
  };

  useEffect(() => {
    if (!workflowPickerOpen) return;

    function onPointerDown(event: PointerEvent): void {
      const target = event.target as Node;
      if (workflowRef.current?.contains(target)) return;
      setWorkflowPickerOpen(false);
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setWorkflowPickerOpen(false);
    }

    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [workflowPickerOpen]);

  const dragProps = manualSortable
    ? {
        draggable: true,
        onDragStart: (event: ReactDragEvent<HTMLDivElement>) => {
          event.dataTransfer.setData('text/plain', task.id);
          event.dataTransfer.effectAllowed = 'move';
          onDragStartCard?.(task.id);
        },
        onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
          event.preventDefault();
          onDragOverCard?.(task.id);
        },
        onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
          event.preventDefault();
          onDropCard?.(task.id);
        },
        onDragEnd: () => {
          onDragEndCard?.();
        },
      }
    : {};

  const checkoutBranch = isCheckout ? checkoutDisplayBranch(task, gitStatus) : task.branch;
  // Counting the changed paths reads every file of the status, so it runs only
  // when the status itself changes, not on every card render.
  const gitBadge = useMemo(
    () => (shownProperties.gitChanges ? formatGitBadge(gitStatus) : null),
    [shownProperties.gitChanges, gitStatus],
  );
  const hasGitFacts =
    gitBadge !== null && (gitBadge.files > 0 || gitBadge.ahead > 0 || gitBadge.behind > 0);

  const cardClass = [
    'ws-card',
    isCheckout ? 'ws-card-checkout' : '',
    selected ? 'selected' : '',
    focused ? 'focused' : '',
    compact ? 'compact' : '',
    multiSelected ? 'multi-selected' : '',
    dragOver ? 'drag-over' : '',
    /* Attention outranks activity: a waiting card is not painted as running. */
    summary.agentState === 'running' ? 'is-running' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const statusSlot = (
    <WorkspaceStatusSlot
      status={summary.status}
      agentState={summary.agentState}
      taskKind={task.kind}
      unreadCount={summary.unreadCount}
      onToggleUnread={() => onToggleUnread(task)}
    />
  );

  const projectPrefix = showProjectPrefix ? (
    <span className="ws-project-prefix" title={project.path}>
      {projectLabel} /
    </span>
  ) : null;

  const unreadBadge =
    summary.unreadCount > 0 ? <span className="unread-badge">{summary.unreadCount}</span> : null;

  const setupBadge = task.setupError ? (
    <span className="task-warn" title={task.setupError}>
      setup
    </span>
  ) : null;

  const retryBadge = startFailure ? (
    <button
      type="button"
      className="task-warn task-warn-action"
      title={startFailure.message}
      onClick={(event) => {
        event.stopPropagation();
        onRetryStart(task.id, startFailure.harnessId);
      }}
    >
      retry
    </button>
  ) : null;

  const gitFacts =
    hasGitFacts && gitBadge ? (
      <span className="ws-git" title={`${gitBadge.files} changed files`}>
        {gitBadge.files > 0 ? <span className="ws-git-files">{`• ${gitBadge.files}`}</span> : null}
        {gitBadge.ahead > 0 ? <span className="ws-git-ahead">{`↑${gitBadge.ahead}`}</span> : null}
        {gitBadge.behind > 0 ? (
          <span className="ws-git-behind">{`↓${gitBadge.behind}`}</span>
        ) : null}
      </span>
    ) : null;

  const showBranchMeta = shownProperties.branch && shouldShowBranchMeta(task.title, task.branch);
  const showMerged = shownProperties.gitChanges && gitStatus?.mergedIntoBase === true;
  const showNotes = Boolean(shownProperties.notes && task.notes);
  /* The timestamp is opt-in: row 1 stays calm unless the user asks for it. */
  const showRelativeTime = shownProperties.relativeTime && summary.relativeTime !== null;

  const agentStatusParts = formatAgentStatusParts(
    summary.agentLabel,
    summary.agentState,
    summary.runningSessionCount,
    summary.liveSessions.length,
  );
  /* The joined form still feeds `title` and the compact toggle. */
  const agentStatus = formatAgentStatus(
    summary.agentLabel,
    summary.agentState,
    summary.runningSessionCount,
    summary.liveSessions.length,
  );
  const agentStatusLabel = agentStatusParts ? (
    <>
      {agentStatusParts.label}
      {agentStatusParts.stateText !== null ? (
        <>
          {' · '}
          <span className="ws-agents-state" data-agent-state={summary.agentState ?? undefined}>
            {agentStatusParts.stateText}
          </span>
        </>
      ) : null}
    </>
  ) : null;
  const hasManySessions = summary.liveSessions.length > 1;
  /* The multi-session indicator is one control: the label and the chevron open
     the list of harnesses running on this workspace. */
  const agentPill =
    shownProperties.agentActivity && agentStatus ? (
      hasManySessions ? (
        <span className="ws-agents" title={agentStatus}>
          <button
            type="button"
            className="ws-agents-trigger"
            aria-label="Toggle live sessions"
            aria-expanded={liveSessionsOpen}
            onClick={(event) => {
              event.stopPropagation();
              toggleLiveSessions();
            }}
          >
            <span className="ws-agents-label">{agentStatusLabel}</span>
            <ChevronIcon size={12} />
          </button>
        </span>
      ) : (
        <span className="ws-agents" title={agentStatus}>
          <span className="ws-agents-label">{agentStatusLabel}</span>
        </span>
      )
    ) : null;

  /* A compact card hides the meta row, yet the running harnesses stay one click
     away: the count and the chevron sit in the badge cluster of row 1. */
  const compactSessionsToggle =
    compact && shownProperties.agentActivity && hasManySessions ? (
      <button
        type="button"
        className="ws-agents-trigger ws-agents-trigger-compact"
        title={agentStatus ?? `${summary.liveSessions.length} sessions`}
        aria-label="Toggle live sessions"
        aria-expanded={liveSessionsOpen}
        onClick={(event) => {
          event.stopPropagation();
          toggleLiveSessions();
        }}
      >
        <span className="ws-agents-label">{summary.liveSessions.length}</span>
        <ChevronIcon size={12} />
      </button>
    ) : null;

  /* The workflow clock is opt-in: by default it appears nowhere on a card. */
  const workflowChip = shownProperties.workflowStatus ? (
    <span className="ws-wf-chip-wrap" ref={workflowRef}>
      <button
        type="button"
        className="ws-wf-chip"
        title={WORKFLOW_STATUS_LABELS[task.workflowStatus]}
        aria-label={`Workflow status: ${WORKFLOW_STATUS_LABELS[task.workflowStatus]}`}
        aria-expanded={workflowPickerOpen}
        onClick={(event) => {
          event.stopPropagation();
          setWorkflowPickerOpen((open) => !open);
        }}
      >
        <WorkflowStatusIcon status={task.workflowStatus} size={14} />
      </button>
      {workflowPickerOpen ? (
        <div
          className="ws-wf-picker"
          role="menu"
          aria-label="Workflow status"
          onClick={(event) => event.stopPropagation()}
        >
          {WORKFLOW_STATUS_CYCLE.map((status) => (
            <button
              key={status}
              type="button"
              role="menuitemradio"
              aria-checked={status === task.workflowStatus}
              className={`ws-wf-option ${status === task.workflowStatus ? 'active' : ''}`.trim()}
              onClick={() => {
                setWorkflowPickerOpen(false);
                onSetWorkflowStatus(task, status);
              }}
            >
              <WorkflowStatusIcon status={status} size={13} />
              <span>{WORKFLOW_STATUS_LABELS[status]}</span>
              {status === task.workflowStatus ? <CheckIcon size={13} /> : null}
            </button>
          ))}
        </div>
      ) : null}
    </span>
  ) : null;

  /* An empty badge cluster or meta row still draws its gap, so neither is
     rendered when every item inside it is absent. */
  const hasBadges = hasCardBadges({
    unread: summary.unreadCount > 0,
    setup: Boolean(task.setupError),
    retry: Boolean(startFailure),
    workflow: !isCheckout && shownProperties.workflowStatus,
    time: !isCheckout && showRelativeTime,
  });
  const hasMeta = hasWorktreeMeta({
    branch: showBranchMeta,
    git: hasGitFacts,
    merged: showMerged,
    agent: agentPill !== null,
    notes: showNotes,
  });
  /* The row under the branch line: everything but the branch itself. */
  const hasSecondaryMeta = hasWorktreeSecondaryMeta({
    git: hasGitFacts,
    merged: showMerged,
    agent: agentPill !== null,
    notes: showNotes,
  });

  const liveSessionLabels = sessionTabLabels(summary.liveSessions);

  const cardActions = (
    <div className="ws-card-actions">
      <button
        type="button"
        className="ws-card-action"
        aria-label="Workspace actions"
        title="Workspace actions"
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onOpenContextMenu(item, { x: rect.left, y: rect.bottom });
        }}
      >
        <MoreHorizontalIcon size={14} />
      </button>
    </div>
  );

  const titleNode = isCheckout ? (
    <span className="ws-title ws-checkout-branch" title={`Main checkout (${checkoutBranch})`}>
      {checkoutBranch}
    </span>
  ) : renaming ? (
    <RenameInput
      task={task}
      onCommit={(title) => onCommitRename(task, title)}
      onCancel={onCancelRename}
    />
  ) : (
    <span
      className="ws-title"
      /* The branch line is off by default, so the tooltip carries the branch
         whenever the card body does not: it stays one hover away. */
      title={
        showBranchMeta || task.branch.trim().length === 0
          ? task.title
          : `${task.title} (${task.branch})`
      }
      onDoubleClick={() => {
        if (selected) onBeginRename(task.id);
      }}
    >
      {task.title}
    </span>
  );

  return (
    <div
      className={cardClass}
      data-testid="workspace-card"
      data-task-id={task.id}
      data-task-kind={task.kind}
      data-status={summary.status}
      data-agent-state={summary.agentState ?? undefined}
      data-multi-selected={multiSelected ? 'true' : undefined}
      style={{ '--tree-depth': depth } as CSSProperties}
      role="option"
      aria-selected={selected}
      tabIndex={focused ? 0 : -1}
      onClick={(event) => {
        const modifiers = {
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
        };
        if (onCardClick) onCardClick(task.id, modifiers);
        else onSelectTask(task.id);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenContextMenu(item, { x: event.clientX, y: event.clientY });
      }}
      {...dragProps}
    >
      {isCheckout ? (
        <>
          <div className="ws-card-top">
            {statusSlot}
            <div className="ws-card-title">
              {projectPrefix}
              {titleNode}
              <span className="ws-checkout-tag">checkout</span>
            </div>
            {/* A compact checkout stays one row, yet keeps its git facts and
                the toggle that opens its running harnesses. */}
            {compact ? gitFacts : null}
            {compact ? (compactSessionsToggle ?? agentPill) : null}
            {hasBadges ? (
              <div className="ws-card-badges">
                {unreadBadge}
                {setupBadge}
                {retryBadge}
              </div>
            ) : null}
            {cardActions}
          </div>

          {!compact && (hasGitFacts || agentPill !== null) ? (
            <div className="ws-card-meta">
              {gitFacts}
              {agentPill}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div className="ws-card-top">
            {statusSlot}
            <div className="ws-card-title">
              {projectPrefix}
              {titleNode}
            </div>
            {hasBadges || compactSessionsToggle !== null ? (
              <div className="ws-card-badges">
                {unreadBadge}
                {setupBadge}
                {retryBadge}
                {compactSessionsToggle}
                {workflowChip}
                {showRelativeTime ? <span className="ws-time">{summary.relativeTime}</span> : null}
              </div>
            ) : null}
            {cardActions}
          </div>

          {!compact && hasMeta ? (
            <>
              {showBranchMeta ? (
                <div className="ws-card-branch-row">
                  <span className="ws-branch" title={task.branch}>
                    <BranchIcon size={10} />
                    <span>{task.branch}</span>
                  </span>
                </div>
              ) : null}

              {hasSecondaryMeta ? (
                <div className="ws-card-meta">
                  {gitFacts}

                  {showMerged ? (
                    <span className="ws-merged-chip" title="Merged into the base branch">
                      <GitMergeIcon size={10} />
                      <span>merged</span>
                    </span>
                  ) : null}

                  {agentPill}

                  {showNotes && task.notes ? (
                    <button
                      type="button"
                      className="ws-notes-chip"
                      title={task.notes}
                      aria-label="Edit notes"
                      onClick={(event) => {
                        event.stopPropagation();
                        onEditNotes(task.id);
                      }}
                    >
                      <FileTextIcon size={12} />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </>
      )}

      {liveSessionsOpen && summary.liveSessions.length > 1 ? (
        <div className="ws-live-sessions">
          {summary.liveSessions.map((session, index) => {
            const unreadCount = unread[session.id] ?? 0;
            /* Unread output and an explicit question are attention, so they
               outrank the running state of the same session. */
            const isSessionWaiting = unreadCount > 0 || session.status === 'needs_input';
            const isSessionRunning =
              (session.status === 'running' || session.status === 'starting') && !isSessionWaiting;
            const sessionClass = [
              'ws-live-session',
              isSessionRunning ? 'is-running' : '',
              isSessionWaiting ? 'is-waiting' : '',
              !isSessionWaiting && session.status === 'idle' ? 'is-idle' : '',
              session.id === selectedSessionId ? 'selected' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={session.id}
                type="button"
                className={sessionClass}
                data-session-status={isSessionWaiting ? 'waiting' : session.status}
                title={`${session.harnessId} · ${session.status}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelectSession(session);
                }}
              >
                <span className={sessionDotClass(session.status, unreadCount)} />
                <HarnessIcon id={session.harnessId} size={12} />
                <span className="ws-live-session-title">
                  {liveSessionLabels[index] ?? session.title}
                </span>
                {unreadCount > 0 ? (
                  <span className="unread-badge ws-live-session-unread">{unreadCount}</span>
                ) : (
                  <span className="ws-live-session-status" data-session-status={session.status}>
                    {SESSION_STATUS_LABEL[session.status]}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      ) : null}

      {editingNotes ? (
        <TaskNotesPopover
          task={task}
          onSave={(notes) => onSaveNotes(task, notes)}
          onCancel={onCancelNotes}
        />
      ) : null}
    </div>
  );
};

/**
 * The card as the sidebar mounts it. `React.memo` compares the props the
 * sidebar passes; because the sidebar hands out stable callbacks and the same
 * `gitStatus.data` object while a status only flips its `loading` flag, a git
 * update of one task re-renders that task's card and no other.
 */
export const WorkspaceCard = memo(WorkspaceCardRow);
