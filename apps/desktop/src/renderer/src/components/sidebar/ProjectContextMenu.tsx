import type { Project } from '@nest/shared';
import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import {
  FolderOpenIcon,
  GearIcon,
  GitMergeIcon,
  PlusIcon,
  RefreshIcon,
  SlidersIcon,
  TrashIcon,
} from '../Icons';

/**
 * The cleanup item's label: `null` when there is nothing to clean, singular for
 * one merged worktree and plural otherwise.
 */
export function mergedCleanupLabel(count: number): string | null {
  if (count <= 0) return null;
  if (count === 1) return 'Clean up 1 merged worktree…';
  return `Clean up ${count} merged worktrees…`;
}

export interface ProjectContextMenuProps {
  project: Project;
  /** Viewport position of the right click. */
  anchor: { x: number; y: number };
  onClose: () => void;
  onNewTask: () => void;
  onOpenCheckout: () => void;
  onOpenSettings: () => void;
  onReveal: () => void;
  onCopyPath: () => void;
  onHideProject: () => void;
  onRemoveProject: () => void;
  /** Present only when this repository also carries a saved folder grouping. */
  onRemoveGrouping?: () => void;
  /** Worktrees folded away as already merged into the main checkout. */
  mergedCount?: number;
  /** Removes the merged worktrees; shown only while `mergedCount > 0`. */
  onCleanUpMerged?: () => void;
  /** Registers worktrees created outside Nest for this repository. */
  onRescanWorktrees?: () => void;
}

/**
 * The right-click menu of a project header: create work, open the main
 * checkout, rescan its worktrees, change the project's own settings, or take
 * the project out of the sidebar without touching anything on disk.
 */
export function ProjectContextMenu({
  project,
  anchor,
  onClose,
  onNewTask,
  onOpenCheckout,
  onOpenSettings,
  onReveal,
  onCopyPath,
  onHideProject,
  onRemoveProject,
  onRemoveGrouping,
  mergedCount = 0,
  onCleanUpMerged,
  onRescanWorktrees,
}: ProjectContextMenuProps) {
  const cleanupLabel = mergedCleanupLabel(mergedCount);
  const items: ContextMenuItem[] = [
    {
      label: 'New task…',
      icon: <PlusIcon size={12} />,
      shortcut: 'Ctrl+N',
      onSelect: onNewTask,
    },
    {
      label: 'Open main checkout',
      icon: <FolderOpenIcon size={12} />,
      onSelect: onOpenCheckout,
    },
    ...(onRescanWorktrees
      ? [
          {
            label: 'Rescan worktrees',
            icon: <RefreshIcon size={12} />,
            onSelect: onRescanWorktrees,
          },
        ]
      : []),
    ...(cleanupLabel && onCleanUpMerged
      ? [
          {
            label: cleanupLabel,
            icon: <GitMergeIcon size={12} />,
            onSelect: onCleanUpMerged,
          },
        ]
      : []),
    {
      label: 'Project settings…',
      icon: <SlidersIcon size={12} />,
      onSelect: onOpenSettings,
    },
    { kind: 'separator' },
    {
      label: 'Reveal in Explorer',
      icon: <FolderOpenIcon size={12} />,
      onSelect: onReveal,
    },
    {
      label: 'Copy path',
      detail: project.path,
      onSelect: onCopyPath,
    },
    { kind: 'separator' },
    {
      label: 'Hide project from sidebar',
      icon: <GearIcon size={12} />,
      onSelect: onHideProject,
    },
    ...(onRemoveGrouping
      ? [
          {
            label: 'Remove grouping',
            icon: <TrashIcon size={12} />,
            onSelect: onRemoveGrouping,
          },
        ]
      : []),
    {
      label: 'Remove project from Nest…',
      icon: <TrashIcon size={12} />,
      danger: true,
      onSelect: onRemoveProject,
    },
  ];

  return (
    <ContextMenu
      anchor={anchor}
      items={items}
      onClose={onClose}
      label={`${project.name} actions`}
    />
  );
}
