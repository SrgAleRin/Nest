import type { Project } from '@nest/shared';
import type { CSSProperties, DragEvent as ReactDragEvent } from 'react';
import type { SidebarRow } from '../../sidebarPlan';
import { ChevronIcon, FolderIcon, MoreHorizontalIcon, PinIcon, PlusIcon } from '../Icons';
import { WorkflowStatusIcon } from './WorkspaceStatusSlot';

export type GroupHeaderRowData = Extract<
  SidebarRow,
  { kind: 'pinned-header' | 'folder-header' | 'group-header' }
>;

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
}: GroupHeaderRowProps) {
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
    folder ? 'ws-folder-header' : '',
    row.collapsed ? 'collapsed' : 'expanded',
    focused ? 'focused' : '',
    dragOver ? 'drag-over' : '',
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
        {row.kind === 'pinned-header' ? (
          <PinIcon size={12} />
        ) : workflowStatus ? (
          <WorkflowStatusIcon status={workflowStatus} size={12} />
        ) : (
          <FolderIcon size={12} />
        )}
      </span>
      <span className="ws-group-label">
        {row.kind === 'pinned-header' ? (
          'Pinned'
        ) : row.kind === 'group-header' && row.groupType === 'project' ? (
          <span className="project-name">{row.label}</span>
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

      {row.collapsed ? (
        <span className="ws-group-summary">
          {row.failedCount > 0 ? (
            <span className="ws-group-dot ws-dot-failed" title="Failed" />
          ) : null}
          {row.activeCount > 0 ? (
            <span className="ws-group-active" title="Active">
              <span className="ws-group-dot ws-dot-working" />
              {row.activeCount}
            </span>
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
