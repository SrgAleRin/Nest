import type { Project, ProjectBaseCheck } from '@nest/shared';
import type { CSSProperties, DragEvent as ReactDragEvent } from 'react';
import type { SidebarRow } from '../../sidebarPlan';
import {
  ChevronIcon,
  FolderIcon,
  GitMergeIcon,
  MoreHorizontalIcon,
  PinIcon,
  PlusIcon,
  RepoIcon,
} from '../Icons';
import { WorkflowStatusIcon } from './WorkspaceStatusSlot';

export type GroupHeaderRowData = Extract<
  SidebarRow,
  { kind: 'pinned-header' | 'folder-header' | 'group-header' }
>;

/** What a header stands for: a saved folder, a repository, a status or pinned. */
export type GroupHeaderKind = 'folder' | 'project' | 'status' | 'pinned';

/** The one class that tells each header kind apart in the stylesheet. */
const GROUP_HEADER_KIND_CLASSES: Record<GroupHeaderKind, string> = {
  folder: 'ws-folder-header',
  project: 'ws-project-header',
  status: 'ws-status-header',
  pinned: 'ws-pinned-header',
};

/** A composite root folder, a repository, a status group or the pinned section. */
export function groupHeaderKind(row: GroupHeaderRowData): GroupHeaderKind {
  if (row.kind === 'pinned-header') return 'pinned';
  if (row.kind === 'folder-header') return 'folder';
  return row.groupType === 'project' ? 'project' : 'status';
}

/** The semantic modifier class for a header row, so kinds never blur together. */
export function groupHeaderKindClass(row: GroupHeaderRowData): string {
  return GROUP_HEADER_KIND_CLASSES[groupHeaderKind(row)];
}

export interface GroupHeaderRowProps {
  row: GroupHeaderRowData;
  focused: boolean;
  /** Project headers can be dragged only while the order is manual. */
  manualProjectSortable?: boolean;
  onToggleCollapse: (key: string) => void;
  onNewTask?: (projectId: string) => void;
  onOpenProjectMenu?: (
    project: Project,
    anchor: { x: number; y: number },
    rootIds: string[],
  ) => void;
  /** A folder row has no project actions, only its own menu. */
  onOpenFolderMenu?: (row: GroupHeaderRowData, anchor: { x: number; y: number }) => void;
  onDragStartProject?: (projectId: string) => void;
  onDragOverProject?: (projectId: string) => void;
  onDropProject?: (projectId: string) => void;
  onDragEndProject?: () => void;
  dragOver?: boolean;
  /** The first top-level header keeps its space; the following ones separate. */
  firstGroup?: boolean;
  /** A nested header after an expanded sibling's rows gets its own inset divider. */
  subgroupSeparated?: boolean;
  /** Worktrees folded away as already merged into the main checkout. */
  mergedCount?: number;
  /** Project base check result; a mismatch marks the header with a small dot. */
  baseMismatch?: ProjectBaseCheck | null;
}

/**
 * A section header: pinned tasks, a saved composite folder, a project or a
 * workflow status. The whole row toggles its group; a project keeps its own
 * actions, a folder only opens its menu, and while a group is folded it still
 * shows what is waiting inside.
 */
export function GroupHeaderRow({
  row,
  focused,
  manualProjectSortable = false,
  onToggleCollapse,
  onNewTask,
  onOpenProjectMenu,
  onOpenFolderMenu,
  onDragStartProject,
  onDragOverProject,
  onDropProject,
  onDragEndProject,
  dragOver = false,
  firstGroup = false,
  subgroupSeparated = false,
  mergedCount = 0,
  baseMismatch = null,
}: GroupHeaderRowProps) {
  const kind = groupHeaderKind(row);
  const project =
    row.kind === 'group-header' && row.groupType === 'project' ? row.project : undefined;
  const workflowStatus = row.kind === 'group-header' ? row.workflowStatus : undefined;
  const folder = row.kind === 'folder-header' ? row : undefined;
  /** A project that merged with a saved root can drop that grouping. */
  const projectRootIds = row.kind === 'group-header' ? row.rootIds : [];

  const dragProps =
    project && manualProjectSortable
      ? {
          draggable: true,
          onDragStart: (event: ReactDragEvent<HTMLDivElement>) => {
            event.dataTransfer.setData('text/plain', project.id);
            event.dataTransfer.effectAllowed = 'move';
            onDragStartProject?.(project.id);
          },
          onDragOver: (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            onDragOverProject?.(project.id);
          },
          onDrop: (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            onDropProject?.(project.id);
          },
          onDragEnd: () => {
            onDragEndProject?.();
          },
        }
      : {};

  const className = [
    'ws-group-header',
    groupHeaderKindClass(row),
    row.collapsed ? 'collapsed' : 'expanded',
    focused ? 'focused' : '',
    dragOver ? 'drag-over' : '',
    !firstGroup && row.depth === 0 ? 'ws-group-separated' : '',
    subgroupSeparated && row.depth > 0 ? 'ws-subgroup-separated' : '',
  ]
    .filter(Boolean)
    .join(' ');

  // A folder row's tooltip is its absolute path; a project row keeps the path
  // it was registered from, so a renamed project still reveals where it lives.
  const title = folder
    ? folder.path
    : row.kind === 'group-header'
      ? (row.fullPath ?? row.label)
      : undefined;

  const openMenu = (anchor: { x: number; y: number }): void => {
    if (project) onOpenProjectMenu?.(project, anchor, projectRootIds);
    else if (folder) onOpenFolderMenu?.(folder, anchor);
  };

  const hasMenu = Boolean(project ?? folder);

  return (
    <div
      className={className}
      role="button"
      tabIndex={focused ? 0 : -1}
      title={title}
      data-group-kind={kind}
      aria-expanded={!row.collapsed}
      style={{ '--tree-depth': row.depth } as CSSProperties}
      onClick={() => onToggleCollapse(row.key)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onToggleCollapse(row.key);
      }}
      onContextMenu={
        hasMenu
          ? (event) => {
              event.preventDefault();
              openMenu({ x: event.clientX, y: event.clientY });
            }
          : undefined
      }
      {...dragProps}
    >
      <span className="ws-group-chevron" aria-hidden="true">
        <ChevronIcon size={11} />
      </span>
      <span className="ws-group-icon" aria-hidden="true">
        {kind === 'pinned' ? (
          <PinIcon size={12} />
        ) : kind === 'folder' ? (
          <FolderIcon size={11} />
        ) : kind === 'project' ? (
          <RepoIcon size={12} />
        ) : workflowStatus ? (
          <WorkflowStatusIcon status={workflowStatus} size={12} />
        ) : null}
      </span>
      <span className="ws-group-label">
        {row.kind === 'pinned-header' ? (
          'Pinned'
        ) : row.kind === 'group-header' && row.groupType === 'project' ? (
          <>
            <span className="project-name">{row.label}</span>
            {baseMismatch && !baseMismatch.matches ? (
              <span
                className="ws-group-base-warn"
                data-testid="project-base-mismatch-dot"
                title={`Project base ${baseMismatch.defaultBaseRef ?? '—'} is not the base of: ${baseMismatch.mismatchedBranches.join(', ')}`}
                aria-label="Project base does not fit a project branch"
              />
            ) : null}
          </>
        ) : (
          row.label
        )}
      </span>
      {row.kind !== 'pinned-header' && row.qualifier ? (
        <span className="ws-group-qualifier" title={row.qualifier}>
          {row.qualifier}
        </span>
      ) : null}
      <span className="ws-group-count">{folder ? folder.projectCount : row.count}</span>

      {project && mergedCount > 0 && !row.collapsed ? (
        <span className="ws-group-merged" title={`${mergedCount} merged worktrees`}>
          <GitMergeIcon size={10} />
          {mergedCount}
        </span>
      ) : null}

      {row.collapsed ? (
        <span className="ws-group-summary">
          {row.failedCount > 0 ? (
            <span className="ws-group-dot ws-dot-failed" title="Failed" />
          ) : null}
          {row.unreadCount > 0 ? <span className="unread-badge">{row.unreadCount}</span> : null}
        </span>
      ) : null}

      {project ? (
        <span className="ws-group-actions" onClick={(event) => event.stopPropagation()}>
          <button
            type="button"
            className="ws-group-action"
            aria-label="New task"
            title="New task"
            onClick={() => onNewTask?.(project.id)}
          >
            <PlusIcon size={14} />
          </button>
          <button
            type="button"
            className="ws-group-action"
            aria-label="Project actions"
            title="Project actions"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onOpenProjectMenu?.(project, { x: rect.left, y: rect.bottom }, projectRootIds);
            }}
          >
            <MoreHorizontalIcon size={14} />
          </button>
        </span>
      ) : null}

      {folder ? (
        <span className="ws-group-actions" onClick={(event) => event.stopPropagation()}>
          <button
            type="button"
            className="ws-group-action"
            aria-label="Folder actions"
            title="Folder actions"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onOpenFolderMenu?.(folder, { x: rect.left, y: rect.bottom });
            }}
          >
            <MoreHorizontalIcon size={14} />
          </button>
        </span>
      ) : null}
    </div>
  );
}
