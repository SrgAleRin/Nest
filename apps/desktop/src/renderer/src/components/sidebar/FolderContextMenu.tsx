import { ContextMenu, type ContextMenuItem } from './ContextMenu';
import { FolderIcon, TrashIcon } from '../Icons';

export interface FolderContextMenuProps {
  /** Display label of the folder row. */
  label: string;
  /** Absolute path of the saved root. */
  path: string;
  /** Viewport position of the right click. */
  anchor: { x: number; y: number };
  onClose: () => void;
  onCopyPath: () => void;
  /** Forgets the grouping only: projects, tasks and disk files stay. */
  onRemoveGrouping: () => void;
}

/**
 * The right-click menu of a composite folder: copy its path, or forget the
 * grouping. A folder owns nothing, so removing it never deletes a project, a
 * task or a directory on disk.
 */
export function FolderContextMenu({
  label,
  path,
  anchor,
  onClose,
  onCopyPath,
  onRemoveGrouping,
}: FolderContextMenuProps) {
  const items: ContextMenuItem[] = [
    {
      label: 'Copy path',
      detail: path,
      icon: <FolderIcon size={12} />,
      onSelect: onCopyPath,
    },
    { kind: 'separator' },
    {
      label: 'Remove grouping',
      icon: <TrashIcon size={12} />,
      danger: true,
      onSelect: onRemoveGrouping,
    },
  ];

  return <ContextMenu anchor={anchor} items={items} onClose={onClose} label={`${label} actions`} />;
}
