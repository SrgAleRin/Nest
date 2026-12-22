import type {
  GitStatus,
  HarnessProfile,
  Project,
  ProjectBaseCheck,
  ProjectRoot,
  Session,
  Task,
  TaskWorkflowStatus,
} from '@nest/shared';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  CSSProperties,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import {
  LEFT_PANEL_MIN_WIDTH,
  leftPanelMaxWidth,
  leftPanelWidthForKey,
  leftPanelWidthFromPointer,
} from '../leftPanelLayout';
import type { StartFailure } from '../newTask';
import {
  buildTaskActivitySummary,
  planSidebarRows,
  type SidebarRow,
  type WorkspaceItem,
} from '../sidebarPlan';
import {
  EMPTY_MULTI_SELECTION,
  applyMultiSelectClick,
  bulkActionableWorktrees,
  mergedWorktreesByProject,
  nextAttentionSession,
  pruneMultiSelection,
  type MultiSelectionState,
} from '../sidebarSelection';
import {
  areTaskSessionsExpanded,
  readSidebarView,
  revealTaskFilters,
  setGroupCollapsed,
  setInactiveGroupExpanded,
  toggleCollapsedGroup,
  toggleInactiveGroupExpanded,
  toggleTaskSessionsExpanded,
  writeSidebarView,
  type SidebarStorage,
  type SidebarTextSize,
  type SidebarViewState,
} from '../sidebarView';
import { canMoveTask, planTaskMove, type MoveDirection } from '../sidebarMove';
import { useGitSnapshotStore } from '../state/GitSnapshotProvider';
import type { TaskOperations } from '../state/taskOperations';
import { isRemoving, type TaskRemovals } from '../state/taskRemovals';
import {
  ArchiveIcon,
  ChevronIcon,
  EyeIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  TerminalIcon,
} from './Icons';
import { ArchivedTasksDrawer } from './sidebar/ArchivedTasksDrawer';
import { FolderContextMenu } from './sidebar/FolderContextMenu';
import { GroupHeaderRow } from './sidebar/GroupHeaderRow';
import { PendingTaskRow } from './sidebar/PendingTaskRow';
import { ProjectContextMenu } from './sidebar/ProjectContextMenu';
import { reorderIds, WorkspaceCard } from './sidebar/WorkspaceCard';
import { WorkspaceContextMenu } from './sidebar/WorkspaceContextMenu';
import { SidebarToolbar } from './sidebar/SidebarToolbar';

/** The manual move a key press asks for, or `null` when the key is not one. */
export function manualMoveKey(event: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): MoveDirection | null {
  if (!event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key === 'ArrowUp') return 'up';
  if (event.key === 'ArrowDown') return 'down';
  return null;
}

export interface SidebarProps {
  projects: Project[];
  /** Per-project base check; a false match shows the warning dot on the header. */
  projectBaseChecks?: Readonly<Record<string, ProjectBaseCheck>>;
  /** Saved composite roots: sidebar folders, not projects of their own. */
  roots: ProjectRoot[];
  tasks: Task[];
  sessions: Session[];
  harnesses: HarnessProfile[];
  selectedTaskId: string | null;
  selectedSessionId: string | null;
  /** Session id → unread output count. */
  unread: Record<string, number>;
  /** Creations in flight, shown as pending rows until they settle. */
  operations: TaskOperations;
  /** Worktree deletions in flight: their cards become pending rows. */
  removingTasks: TaskRemovals;
  /** Task id → why its harness did not start after the task was created. */
  startFailures: Record<string, StartFailure>;
  /** The panel is on screen: a column, or the narrow-window drawer. */
  open: boolean;
  /** A narrow window shows the panel over the terminal instead of beside it. */
  drawer: boolean;
  width: number;
  onWidthChange: (width: number) => void;
  onClose: () => void;
  onOpenPanel: () => void;
  /** The archive drawer replaces the workspace list inside the panel. */
  archiveOpen: boolean;
  onSetArchiveOpen: (open: boolean) => void;
  /** Bumped when the command palette asks for an inline rename. */
  renameNonce?: number;
  /** Bumped when the command palette asks to show the selected workspace. */
  revealNonce?: number;
  onSelectTask: (taskId: string) => void;
  onSelectSession: (session: Session) => void;
  onStartSession: (taskId: string, harnessId: string) => void;
  onStopTaskSessions: (task: Task) => void;
  onRetryStart: (taskId: string, harnessId: string) => void;
  onAbortOperation: (operationId: string) => void;
  onAddProject: () => void;
  /** A folder dropped on the panel: register it without the picker. */
  onAddProjectPath: (directoryPath: string) => void;
  onOpenCheckout: (projectId: string) => void;
  /** Registers the worktrees git reports for a project, or for all of them. */
  onRescanWorktrees: (projectId: string) => void;
  onUpdateProject: (project: Project, patch: { hidden?: boolean }) => void;
  onOpenProjectSettings: (project: Project) => void;
  onRemoveProject: (project: Project) => void;
  onRevealProject: (project: Project) => void;
  onReorderProjects: (projectIds: string[]) => void;
  /** Forgets a saved folder grouping; projects, tasks and disk stay. */
  onRemoveRoot: (rootIds: string[], label: string) => void;
  onNewTask: (projectId: string, baseRef?: string | null) => void;
  onUpdateTask: (
    task: Task,
    patch: {
      title?: string;
      workflowStatus?: Task['workflowStatus'];
      pinned?: boolean;
      notes?: string | null;
      unread?: boolean;
    },
  ) => void;
  onReorderTasks: (taskIds: string[]) => void;
  onArchiveTask: (task: Task) => void;
  /** Archives several selected worktrees at once; the checkout never leaves. */
  onArchiveTasks?: (tasks: Task[]) => void;
  onSetupTask: (task: Task) => void;
  onRestoreTask: (task: Task) => void;
  onDeleteTask: (task: Task) => void;
  onCleanUpArchived: (tasks: Task[]) => void;
  /** Removes the merged worktrees of the given tasks; the callback re-checks. */
  onCleanUpMerged?: (tasks: Task[]) => void;
  onRevealTask: (task: Task) => void;
  onCopyText: (value: string, label: string) => void;
  /** Shows a toast, e.g. when a manual move switches the sorting to `Manual`. */
  onNotify?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** Estimated heights; the virtualizer measures the real ones after a paint. */
const ROW_HEIGHT_HEADER = 34;
const ROW_HEIGHT_INACTIVE_TOGGLE = 28;
const ROW_HEIGHT_PENDING = 32;
const ROW_HEIGHT_CARD_COMPACT = 34;
const ROW_HEIGHT_CARD_CHECKOUT = 54;
const ROW_HEIGHT_CARD_DETAILED = 72;
/** One row of the expanded live session list: its padding, icon and gap. */
const ROW_HEIGHT_LIVE_SESSION = 28;
/**
 * The estimates follow the sidebar text size, so the list never jumps while it
 * scrolls: `large` rows are taller, `compact` ones shorter.
 */
const ROW_HEIGHT_SCALE: Record<SidebarTextSize, number> = {
  compact: 0.92,
  default: 1,
  large: 1.12,
};

/** One shared empty list: a task without sessions never allocates for a summary. */
const EMPTY_SESSIONS: Session[] = [];

/** Background git reads wait for the panel to settle, never for the first paint. */
const GIT_BATCH_DELAY_MS = 600;
/**
 * How often the cards of an open list are checked again outside the watcher.
 * It catches what `git:changed` missed: a remote update, or a `git push` whose
 * event landed while the user was switching branches.
 */
const GIT_BACKGROUND_REFRESH_MS = 45_000;

type SidebarContextMenu = {
  /** Where the menu opened; the menu itself is portalled and clamped. */
  anchor: { x: number; y: number };
} & (
  | { kind: 'workspace'; item: WorkspaceItem }
  | { kind: 'project'; project: Project; rootIds: string[] }
  | { kind: 'folder'; label: string; path: string; rootIds: string[] }
);

/** Manual drag and drop: a card carries its group, a header carries its id. */
type SidebarDragState =
  | { kind: 'task'; taskId: string; groupKey: string }
  | { kind: 'project'; projectId: string }
  | null;

function browserStorage(): SidebarStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function rowHeight(
  row: SidebarRow | undefined,
  view: SidebarViewState,
  selectedTaskId: string | null,
): number {
  const scale = ROW_HEIGHT_SCALE[view.textSize];
  if (!row) return Math.round(ROW_HEIGHT_CARD_COMPACT * scale);
  if (row.kind === 'pending-task') return Math.round(ROW_HEIGHT_PENDING * scale);
  if (row.kind === 'inactive-toggle') return Math.round(ROW_HEIGHT_INACTIVE_TOGGLE * scale);
  if (row.kind !== 'workspace-card') return Math.round(ROW_HEIGHT_HEADER * scale);
  const { item } = row;
  // A detailed worktree card spends rows on title, branch and meta; a detailed
  // checkout skips the branch line; a compact card is a single row.
  const base =
    view.cardLayout === 'compact'
      ? ROW_HEIGHT_CARD_COMPACT
      : item.task.kind === 'checkout'
        ? ROW_HEIGHT_CARD_CHECKOUT
        : ROW_HEIGHT_CARD_DETAILED;
  const scaledBase = Math.round(base * scale);
  // Only an expanded list adds rows, and the expansion follows the sidebar
  // view: every card is open by default, or only the selected one when the
  // view asks for that; a per-task override wins in both modes.
  const sessions = areTaskSessionsExpanded(view, item.task.id, item.task.id === selectedTaskId)
    ? item.summary.liveSessions.length
    : 0;
  if (sessions < 2) return scaledBase;
  return scaledBase + 3 + sessions * Math.round(ROW_HEIGHT_LIVE_SESSION * scale);
}

/** Failed sessions come first: they are the ones a user has to answer. */
function attentionWeight(session: Session): number {
  if (session.status === 'failed') return 0;
  if (session.status === 'exited') return 1;
  return 2;
}

/** Why a session is waiting: a failure, an exit, or just unseen output. */
function attentionReason(session: Session): string {
  if (session.status === 'failed') return 'Failed';
  if (session.status === 'exited') return 'Finished';
  return 'Agent notification';
}

/** Attribute selectors need quotes and backslashes escaped; row keys hold neither. */
function escapeSelectorValue(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

/** `file:///D:/work/repo` → `D:\work\repo` on Windows, `/home/me/repo` elsewhere. */
function fileUriToPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    const parsed = new URL(uri);
    const decoded = decodeURIComponent(parsed.pathname);
    return decoded.replace(/^\/([A-Za-z]:)/, '$1');
  } catch {
    return null;
  }
}

/**
 * The folder a drop carries. Electron exposes the real path on `File.path`, the
 * URI list is what an OS drag provides first, and a plain text drag may hold a
 * path the user copied from a terminal.
 */
function droppedDirectoryPath(data: DataTransfer): string | null {
  const uriList = data.getData('text/uri-list');
  if (uriList) {
    for (const line of uriList.split(/\r?\n/)) {
      const entry = line.trim();
      if (!entry || entry.startsWith('#')) continue;
      const path = fileUriToPath(entry);
      if (path) return path;
    }
  }

  const file = data.files[0] as (File & { path?: string }) | undefined;
  if (file?.path) return file.path;

  const plain = data.getData('text/plain').trim();
  return plain.length > 0 ? plain : null;
}

/**
 * What is merged per project, as a string: two maps with the same signature
 * hold the same projects and the same merged tasks, so one can stand for the
 * other and its consumers keep their references.
 */
function mergedSignature(groups: Map<string, Task[]>): string {
  let signature = '';
  for (const [projectId, merged] of groups) {
    signature += `${projectId}\u0000${merged.map((task) => task.id).join('\u0001')}\u0002`;
  }
  return signature;
}

/**
 * The nearest header above a row that contains it. A collapsed header focuses
 * it with ArrowLeft, so the tree is walkable without a pointer.
 */
function parentHeaderKey(rows: SidebarRow[], row: SidebarRow): string | null {
  const index = rows.findIndex((candidate) => candidate.key === row.key);
  if (index === -1) return null;
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const candidate = rows[cursor];
    if (!candidate) continue;
    if (candidate.kind === 'pending-task' || candidate.kind === 'workspace-card') continue;
    if (candidate.depth < row.depth) return candidate.key;
  }
  return null;
}

/**
 * The left panel: a virtualized list of workspace cards grouped by project or
 * workflow stage, with search, view options, inline editors, context menus,
 * manual reordering, drag-and-drop of folders and an archive drawer.
 *
 * The row list is computed by `planSidebarRows`; this component only renders it
 * and routes every mutation back to the app, which owns projects and tasks.
 */
export function Sidebar(props: SidebarProps) {
  const {
    projects,
    projectBaseChecks,
    roots,
    tasks,
    sessions,
    harnesses,
    selectedTaskId,
    selectedSessionId,
    unread,
    operations,
    removingTasks,
    startFailures,
    open,
    drawer,
    width,
    archiveOpen,
    renameNonce,
    revealNonce,
    onClose,
    onOpenPanel,
    onSetArchiveOpen,
    onNewTask,
    onAddProject,
    onSelectTask,
    onSelectSession,
    onReorderTasks,
    onReorderProjects,
    onUpdateTask,
    onRetryStart,
    onAbortOperation,
  } = props;

  const [view, setView] = useState<SidebarViewState>(() => readSidebarView(browserStorage()));
  useEffect(() => {
    writeSidebarView(browserStorage(), view);
  }, [view]);

  const [searchQuery, setSearchQuery] = useState('');
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const [editingNotesTaskId, setEditingNotesTaskId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<SidebarContextMenu | null>(null);
  const [hiddenMenuOpen, setHiddenMenuOpen] = useState(false);
  const [dragState, setDragState] = useState<SidebarDragState>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [fileDragOver, setFileDragOver] = useState(false);
  /** A workspace that must be scrolled to as soon as its row exists. */
  const [pendingScrollTaskId, setPendingScrollTaskId] = useState<string | null>(null);
  /** Cards the user picked with `Ctrl/Cmd+Click` or `Shift+Click`. */
  const [multiSelection, setMultiSelection] = useState<MultiSelectionState>(EMPTY_MULTI_SELECTION);
  /** The compact attention bar only lists its sessions once the user asks. */
  const [attentionExpanded, setAttentionExpanded] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const railButtonRef = useRef<HTMLButtonElement | null>(null);
  const hiddenMenuRef = useRef<HTMLDivElement | null>(null);
  const previousOpen = useRef(open);
  const handledRevealNonce = useRef(0);
  const handledRenameNonce = useRef(0);

  const gitStore = useGitSnapshotStore();
  // Card view only: a keystroke in a commit box or in the change filter writes
  // memory, and a `loading` flip or a branch/log answer changes nothing a card
  // shows, so none of them re-renders the sidebar.
  const gitCards = useSyncExternalStore(gitStore.subscribeCards, gitStore.getCards);

  const plan = useMemo(
    () =>
      planSidebarRows({
        projects,
        tasks,
        sessions,
        unread,
        operations,
        startFailures,
        roots,
        view,
        searchQuery,
        selectedTaskId,
      }),
    [
      operations,
      projects,
      roots,
      searchQuery,
      selectedTaskId,
      sessions,
      startFailures,
      tasks,
      unread,
      view,
    ],
  );

  const rows = plan.rows;
  const selectedTask = tasks.find((task) => task.id === selectedTaskId) ?? null;
  const hiddenProjects = plan.hiddenProjects;
  const maxWidth = leftPanelMaxWidth(typeof window === 'undefined' ? 1440 : window.innerWidth);

  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  /** Sessions of each task in one pass: a summary costs a lookup, not a scan. */
  const sessionsByTaskId = useMemo(() => {
    const byTaskId = new Map<string, Session[]>();
    for (const session of sessions) {
      const group = byTaskId.get(session.taskId);
      if (group) group.push(session);
      else byTaskId.set(session.taskId, [session]);
    }
    return byTaskId;
  }, [sessions]);

  /** The visible cards in list order; a `Shift+Click` range follows this order. */
  const orderedCardIds = useMemo(
    () => rows.flatMap((row) => (row.kind === 'workspace-card' ? [row.item.task.id] : [])),
    [rows],
  );

  // A task hidden by a search, a filter or a folded group must not stay in the
  // selection: a bulk action would then touch a card the user cannot see.
  const effectiveMultiSelection = useMemo(
    () => pruneMultiSelection(multiSelection, new Set(orderedCardIds)),
    [multiSelection, orderedCardIds],
  );

  const actionableBulkTasks = useMemo(
    () => bulkActionableWorktrees(effectiveMultiSelection.ids, tasksById),
    [effectiveMultiSelection.ids, tasksById],
  );

  /** One set for every card: a look-up per row instead of a scan per row. */
  const multiSelectedIds = useMemo(
    () => new Set(effectiveMultiSelection.ids),
    [effectiveMultiSelection.ids],
  );

  /**
   * Merged worktrees per project, for the header badge and the project menu.
   *
   * `gitCards` moves only when a card's data, error or stale changes; a
   * `loading` flip, a revision bump or a branch/log answer never reaches it.
   * The map is rebuilt (one pass over the tasks) but the previous one is kept
   * when it reads the same, so no consumer sees a new reference for news that
   * is not about merges.
   */
  const mergedMemo = useRef<{ signature: string; tasks: Task[]; groups: Map<string, Task[]> }>({
    signature: '',
    tasks: [],
    groups: new Map(),
  });
  const mergedByProject = useMemo(() => {
    const gitStatusByTaskId: Record<string, GitStatus | null> = {};
    for (const [taskId, card] of Object.entries(gitCards)) {
      gitStatusByTaskId[taskId] = card.data;
    }
    const groups = mergedWorktreesByProject(tasks, gitStatusByTaskId);
    const signature = mergedSignature(groups);
    const previous = mergedMemo.current;
    // The same tasks at the same merges: the previous map holds the same Task
    // objects, so it can stand in for the new one.
    if (previous.tasks === tasks && previous.signature === signature) return previous.groups;
    mergedMemo.current = { signature, tasks, groups };
    return groups;
  }, [gitCards, tasks]);

  /** The first top-level header keeps its spacing; the ones after it separate. */
  const firstTopLevelHeaderKey = useMemo(
    () =>
      rows.find(
        (row) =>
          row.depth === 0 &&
          (row.kind === 'pinned-header' ||
            row.kind === 'folder-header' ||
            row.kind === 'group-header'),
      )?.key ?? null,
    [rows],
  );

  const archivedTasks = useMemo(
    () =>
      tasks
        .filter((task) => task.status === 'archived')
        .sort((left, right) =>
          (right.archivedAt ?? right.updatedAt).localeCompare(left.archivedAt ?? left.updatedAt),
        ),
    [tasks],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => rowHeight(rows[index], view, selectedTaskId),
    getItemKey: (index) => rows[index]?.key ?? index,
    overscan: 10,
  });

  const updateView = useCallback(
    (updater: (previous: SidebarViewState) => SidebarViewState) => setView(updater),
    [],
  );

  const toggleSessionsExpanded = useCallback(
    (taskId: string) => {
      updateView((previous) =>
        toggleTaskSessionsExpanded(
          previous,
          taskId,
          areTaskSessionsExpanded(previous, taskId, taskId === selectedTaskId),
        ),
      );
    },
    [selectedTaskId, updateView],
  );

  const defaultProject =
    projects.find((project) => project.id === selectedTask?.projectId) ??
    projects.find((project) => !project.hidden) ??
    projects[0] ??
    null;

  const newTaskDefault = useCallback(() => {
    if (defaultProject) onNewTask(defaultProject.id);
    else onAddProject();
  }, [defaultProject, onAddProject, onNewTask]);

  const selectTask = useCallback(
    (taskId: string) => {
      setFocusedKey(`card:${taskId}`);
      onSelectTask(taskId);
      if (drawer) onClose();
    },
    [drawer, onClose, onSelectTask],
  );

  const selectSession = useCallback(
    (session: Session) => {
      onSelectSession(session);
      if (drawer) onClose();
    },
    [drawer, onClose, onSelectSession],
  );

  /**
   * A card click either picks a single workspace or, with a modifier held,
   * adds to the multi-selection without navigating away from the open one.
   */
  const handleCardClick = useCallback(
    (taskId: string, modifiers: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => {
      if (modifiers.ctrlKey || modifiers.metaKey || modifiers.shiftKey) {
        setMultiSelection((previous) =>
          applyMultiSelectClick(previous, {
            taskId,
            orderedCardIds,
            ctrlOrMeta: modifiers.ctrlKey || modifiers.metaKey,
            shiftKey: modifiers.shiftKey,
            currentSelectedTaskId: selectedTaskId,
          }),
        );
        return;
      }
      setMultiSelection(EMPTY_MULTI_SELECTION);
      selectTask(taskId);
    },
    [orderedCardIds, selectTask, selectedTaskId],
  );

  // Escape leaves the multi-selection before it closes a drawer; the capture
  // phase runs first, and `preventDefault` stops the drawer handler below.
  useEffect(() => {
    if (effectiveMultiSelection.ids.length === 0) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setMultiSelection(EMPTY_MULTI_SELECTION);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [effectiveMultiSelection.ids.length]);

  // Closing the panel puts the focus on the rail button that opens it again.
  useEffect(() => {
    if (previousOpen.current && !open && !drawer) railButtonRef.current?.focus();
    previousOpen.current = open;
  }, [drawer, open]);

  // A drawer is dismissed with Escape, unless a menu, a dialog or an inline
  // editor is the thing that should close first.
  useEffect(() => {
    if (!drawer) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (contextMenu || archiveOpen || hiddenMenuOpen || renamingTaskId || editingNotesTaskId) {
        return;
      }
      if (document.querySelector('.modal-overlay')) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [
    archiveOpen,
    contextMenu,
    drawer,
    editingNotesTaskId,
    hiddenMenuOpen,
    onClose,
    renamingTaskId,
  ]);

  useEffect(() => {
    if (!hiddenMenuOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (hiddenMenuRef.current?.contains(event.target as Node)) return;
      setHiddenMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setHiddenMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [hiddenMenuOpen]);

  /** The cards the list shows, in list order. */
  const visibleTaskIds = useMemo(
    () => plan.visibleItems.map((item) => item.task.id),
    [plan.visibleItems],
  );

  // The listed cards are watched in the background: a watcher event for a
  // workspace the user is not looking at refreshes its counters on its own, so
  // a `git push` in a terminal of another branch shows up without a click.
  // This runs before the initial warming effect below, so the queue already
  // knows which cards it may read.
  useEffect(() => {
    if (!open || archiveOpen || !view.shownProperties.gitChanges) {
      gitStore.setBackgroundTasks([]);
      return;
    }
    gitStore.setBackgroundTasks(visibleTaskIds);
  }, [archiveOpen, gitStore, open, view.shownProperties.gitChanges, visibleTaskIds]);

  // Unmounting the list drops its background watch with it.
  useEffect(() => () => gitStore.setBackgroundTasks([]), [gitStore]);

  // Git facts of the list are a background nicety: only a list that actually
  // shows them asks for statuses, and only after the first paint. The main
  // checkout card and the merged indicator read the same snapshot. The cards
  // queue into the store's throttled background queue instead of spawning one
  // `git status` per card at once; the selected task is already read in the
  // foreground by its `retain`.
  useEffect(() => {
    if (!open || archiveOpen) return;
    if (!view.shownProperties.gitChanges) return;

    const missing: string[] = [];
    for (const item of plan.visibleItems) {
      if (item.task.id === selectedTaskId) continue;
      const card = gitCards[item.task.id];
      if (card?.data || card?.error) continue;
      missing.push(item.task.id);
    }
    if (missing.length === 0) return;

    const timer = window.setTimeout(() => {
      gitStore.scheduleBackgroundRefresh(missing);
    }, GIT_BATCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [
    archiveOpen,
    gitCards,
    gitStore,
    open,
    plan.visibleItems,
    selectedTaskId,
    view.shownProperties.gitChanges,
  ]);

  // The slow fallback reads the newest list and snapshots through a ref, so the
  // timer survives the status answers it causes instead of restarting on each.
  const backgroundRefreshSource = useRef({ items: plan.visibleItems, gitCards, selectedTaskId });
  useEffect(() => {
    backgroundRefreshSource.current = { items: plan.visibleItems, gitCards, selectedTaskId };
  }, [gitCards, plan.visibleItems, selectedTaskId]);

  useEffect(() => {
    if (!open || archiveOpen || !view.shownProperties.gitChanges) return;
    const refresh = (onlyStale: boolean): void => {
      if (document.hidden) return;
      const source = backgroundRefreshSource.current;
      const ids: string[] = [];
      for (const item of source.items) {
        if (item.task.id === source.selectedTaskId) continue;
        const card = source.gitCards[item.task.id];
        const status = card?.data;
        const stale = card?.stale === true;
        if (onlyStale && !stale) continue;
        const worthReading =
          stale ||
          item.summary.liveSessions.length > 0 ||
          (status?.ahead ?? 0) > 0 ||
          (status?.behind ?? 0) > 0;
        if (worthReading) ids.push(item.task.id);
      }
      if (ids.length > 0) gitStore.scheduleBackgroundRefresh(ids);
    };
    const timer = window.setInterval(() => refresh(false), GIT_BACKGROUND_REFRESH_MS);
    const onFocus = (): void => refresh(true);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [archiveOpen, gitStore, open, view.shownProperties.gitChanges]);

  /** The activity summary the filters and the attention bar read for a task. */
  const summaryOfTask = useCallback(
    (task: Task) =>
      buildTaskActivitySummary({
        task,
        sessions: sessionsByTaskId.get(task.id) ?? EMPTY_SESSIONS,
        unread,
        startFailure: startFailures[task.id],
      }),
    [sessionsByTaskId, startFailures, unread],
  );

  // The card callbacks below receive the card back, so they must not be built
  // per render: a new lambda for every row defeats `React.memo` on the card and
  // makes every row re-render whenever anything in the panel changes.
  const toggleUnread = useCallback(
    (target: Task) => onUpdateTask(target, { unread: !summaryOfTask(target).hasUnread }),
    [onUpdateTask, summaryOfTask],
  );

  const setWorkflowStatus = useCallback(
    (target: Task, workflowStatus: TaskWorkflowStatus) => onUpdateTask(target, { workflowStatus }),
    [onUpdateTask],
  );

  const commitRename = useCallback(
    (target: Task, title: string) => {
      setRenamingTaskId(null);
      onUpdateTask(target, { title });
    },
    [onUpdateTask],
  );

  const cancelRename = useCallback(() => setRenamingTaskId(null), []);

  const beginEditNotes = useCallback((taskId: string) => {
    setRenamingTaskId(null);
    setEditingNotesTaskId(taskId);
  }, []);

  const saveNotes = useCallback(
    (target: Task, notes: string | null) => {
      setEditingNotesTaskId(null);
      onUpdateTask(target, { notes });
    },
    [onUpdateTask],
  );

  const cancelNotes = useCallback(() => setEditingNotesTaskId(null), []);

  const openWorkspaceContextMenu = useCallback(
    (target: WorkspaceItem, anchor: { x: number; y: number }) =>
      setContextMenu({ kind: 'workspace', item: target, anchor }),
    [],
  );

  const groupKeyForTask = useCallback(
    (task: Task): string => {
      if (task.pinned) return 'pinned';
      if (view.groupBy === 'project') return `project:${task.projectId}`;
      if (view.groupBy === 'status') return `status:${task.workflowStatus}`;
      return 'flat';
    },
    [view.groupBy],
  );

  /**
   * Drops whatever hides a task: the search text, the filter rules, the quick
   * filter and the folded groups it sits in, including the inactive worktrees
   * a project folded automatically. The row is scrolled to once it exists again.
   */
  const revealTask = useCallback(
    (task: Task, clearSearch = true) => {
      if (clearSearch) setSearchQuery('');
      const summary = summaryOfTask(task);
      const hasAttention = summary.status === 'unread' || summary.status === 'failed';
      updateView((previous) => {
        const unfiltered = revealTaskFilters(previous, task, summary.isInactive, hasAttention);
        const unfolded = setInactiveGroupExpanded(unfiltered, `project:${task.projectId}`, true);
        return setGroupCollapsed(unfolded, groupKeyForTask(task), false);
      });
      setPendingScrollTaskId(task.id);
    },
    [groupKeyForTask, summaryOfTask, updateView],
  );

  // The palette asks for the selected workspace: drop whatever hides it. The
  // nonce is consumed once, so later task updates do not reveal it again.
  useEffect(() => {
    if (!revealNonce || revealNonce === handledRevealNonce.current || !selectedTask) return;
    handledRevealNonce.current = revealNonce;
    revealTask(selectedTask);
  }, [revealNonce, revealTask, selectedTask]);

  // The palette asks for an inline rename of the selected worktree.
  useEffect(() => {
    if (!renameNonce || renameNonce === handledRenameNonce.current) return;
    handledRenameNonce.current = renameNonce;
    if (!selectedTask || selectedTask.kind !== 'worktree') return;
    setRenamingTaskId(selectedTask.id);
    setPendingScrollTaskId(selectedTask.id);
  }, [renameNonce, selectedTask]);

  useEffect(() => {
    if (!pendingScrollTaskId) return;
    const index = rows.findIndex(
      (row) => row.kind === 'workspace-card' && row.item.task.id === pendingScrollTaskId,
    );
    if (index === -1) return;
    setPendingScrollTaskId(null);
    virtualizer.scrollToIndex(index, { align: 'auto' });
  }, [pendingScrollTaskId, rows, virtualizer]);

  /** Moves the roving focus to a row, scrolling it into view first. */
  const focusRow = useCallback(
    (key: string) => {
      setFocusedKey(key);
      const index = rows.findIndex((row) => row.key === key);
      if (index === -1) return;
      virtualizer.scrollToIndex(index, { align: 'auto' });
      requestAnimationFrame(() => {
        const selector = `[data-row-key="${escapeSelectorValue(key)}"]`;
        const wrapper = scrollRef.current?.querySelector<HTMLElement>(selector);
        const focusable = wrapper?.querySelector<HTMLElement>(
          '.ws-card, .ws-group-header, .ws-inactive-toggle',
        );
        (focusable ?? wrapper)?.focus();
      });
    },
    [rows, virtualizer],
  );

  const cardGroupKeyOf = useCallback(
    (item: WorkspaceItem): string => {
      if (item.task.pinned) return 'pinned';
      if (view.groupBy === 'project') return `project:${item.task.projectId}`;
      if (view.groupBy === 'status') return `status:${item.task.workflowStatus}`;
      return 'flat';
    },
    [view.groupBy],
  );

  /** The displayed order of the group a card belongs to, for manual moves. */
  const taskIdsInGroup = useCallback(
    (groupKey: string): string[] =>
      plan.visibleItems
        .filter((other) => cardGroupKeyOf(other) === groupKey)
        .map((other) => other.task.id),
    [cardGroupKeyOf, plan.visibleItems],
  );

  /**
   * The group of every visible card. Drag handlers only get a task id back, so
   * they look the group up instead of closing over their own row.
   */
  const groupKeyByTaskId = useMemo(() => {
    const byTaskId = new Map<string, string>();
    for (const item of plan.visibleItems) byTaskId.set(item.task.id, cardGroupKeyOf(item));
    return byTaskId;
  }, [cardGroupKeyOf, plan.visibleItems]);

  const endDrag = useCallback(() => {
    setDragState(null);
    setDragOverKey(null);
  }, []);

  const startDragCard = useCallback(
    (taskId: string) => {
      const groupKey = groupKeyByTaskId.get(taskId);
      if (groupKey === undefined) return;
      setDragState({ kind: 'task', taskId, groupKey });
      setDragOverKey(null);
    },
    [groupKeyByTaskId],
  );

  const dragOverCard = useCallback(
    (targetTaskId: string) => {
      const dragged = dragState;
      if (dragged?.kind !== 'task' || dragged.taskId === targetTaskId) return;
      const groupKey = groupKeyByTaskId.get(targetTaskId);
      if (groupKey === undefined || dragged.groupKey !== groupKey) return;
      setDragOverKey(`card:${targetTaskId}`);
    },
    [dragState, groupKeyByTaskId],
  );

  const dropOnCard = useCallback(
    (targetTaskId: string) => {
      const dragged = dragState;
      endDrag();
      if (!dragged || dragged.kind !== 'task') return;
      const groupKey = groupKeyByTaskId.get(targetTaskId);
      if (groupKey === undefined || dragged.groupKey !== groupKey) return;
      const ordered = taskIdsInGroup(groupKey);
      const next = reorderIds(ordered, dragged.taskId, targetTaskId);
      if (next !== ordered) onReorderTasks(next);
    },
    [dragState, endDrag, groupKeyByTaskId, onReorderTasks, taskIdsInGroup],
  );

  /**
   * Moves a card one step in the order it is displayed right now. The order
   * only persists in `Manual` sorting, so the first move switches to it; a
   * main checkout stays where it is.
   */
  const moveTask = useCallback(
    (taskId: string, direction: MoveDirection): void => {
      const groupKey = groupKeyByTaskId.get(taskId);
      if (groupKey === undefined) return;
      const candidates = taskIdsInGroup(groupKey).map((id) => ({
        id,
        isCheckout: tasksById.get(id)?.kind === 'checkout',
      }));
      const next = planTaskMove(candidates, taskId, direction);
      if (next === null) return;
      if (view.sortBy !== 'manual') {
        updateView((previous) => ({ ...previous, sortBy: 'manual' }));
        props.onNotify?.('info', 'Sorting switched to Manual');
      }
      props.onReorderTasks(next);
    },
    [groupKeyByTaskId, props, taskIdsInGroup, tasksById, updateView, view.sortBy],
  );

  const projectIdsInOrder = useMemo(
    () =>
      rows.flatMap((row) => (row.kind === 'group-header' && row.project ? [row.project.id] : [])),
    [rows],
  );

  /** The rendered project header of every repository, for sibling-scoped moves. */
  const projectRows = useMemo(() => {
    const byProjectId = new Map<string, Extract<SidebarRow, { kind: 'group-header' }>>();
    for (const row of rows) {
      if (row.kind === 'group-header' && row.project) byProjectId.set(row.project.id, row);
    }
    return byProjectId;
  }, [rows]);

  const dropOnProject = useCallback(
    (targetProjectId: string) => {
      const dragged = dragState;
      endDrag();
      if (!dragged || dragged.kind !== 'project') return;
      const draggedRow = projectRows.get(dragged.projectId);
      const targetRow = projectRows.get(targetProjectId);
      if (!draggedRow || !targetRow) return;
      // A repository reorders beside its own siblings only: same parent header
      // and same depth, so a drag never crosses into another folder.
      if (draggedRow.depth !== targetRow.depth) return;
      if (parentHeaderKey(rows, draggedRow) !== parentHeaderKey(rows, targetRow)) return;
      const next = reorderIds(projectIdsInOrder, dragged.projectId, targetProjectId);
      if (next !== projectIdsInOrder) onReorderProjects(next);
    },
    [dragState, endDrag, onReorderProjects, projectIdsInOrder, projectRows, rows],
  );

  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // A header toggles itself with Enter; handling it here as well would undo it.
    if (event.defaultPrevented) return;
    const target = event.target as HTMLElement;
    // The folding row is a real button, yet the list still has to navigate away
    // from it and toggle it with Space, so it is let through below.
    const onInactiveToggle = target.dataset['testid'] === 'inactive-toggle';
    // An inline editor or a focused control owns its own keys; the list only
    // navigates while the row itself (or the row wrapper) has the focus.
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
    if (
      !onInactiveToggle &&
      target !== event.currentTarget &&
      target.closest('button, a, select, [role="menu"]')
    ) {
      return;
    }

    const effectiveFocusedKey = focusedKey ?? (selectedTaskId ? `card:${selectedTaskId}` : null);

    // Alt+Arrow moves the focused card instead of the focus, so it runs before
    // the plain arrow navigation below. Headers, pending rows and the folding
    // toggle keep their own keys.
    const manualMove = manualMoveKey(event);
    if (manualMove !== null) {
      const row = rows.find((candidate) => candidate.key === effectiveFocusedKey);
      if (row?.kind !== 'workspace-card') return;
      event.preventDefault();
      moveTask(row.item.task.id, manualMove);
      return;
    }

    const navigable = rows.flatMap((row, index) => (row.kind === 'pending-task' ? [] : [index]));
    const currentIndex =
      effectiveFocusedKey === null ? -1 : rows.findIndex((row) => row.key === effectiveFocusedKey);

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (navigable.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const position = navigable.indexOf(currentIndex);
      const next =
        position === -1
          ? delta === 1
            ? 0
            : navigable.length - 1
          : Math.min(navigable.length - 1, Math.max(0, position + delta));
      const index = navigable[next];
      if (index === undefined) return;
      event.preventDefault();
      const row = rows[index];
      if (row) focusRow(row.key);
      return;
    }

    if (event.key === 'Home' || event.key === 'End') {
      const index = event.key === 'Home' ? navigable[0] : navigable[navigable.length - 1];
      if (index === undefined) return;
      event.preventDefault();
      const row = rows[index];
      if (row) focusRow(row.key);
      return;
    }

    const row = rows.find((candidate) => candidate.key === effectiveFocusedKey);
    if (!row) return;

    // The smart folding row is a real control: Enter and Space toggle it, and
    // ArrowLeft walks back up to the header that owns it.
    if (row.kind === 'inactive-toggle') {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        updateView((previous) => toggleInactiveGroupExpanded(previous, row.groupKey));
        return;
      }
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        focusRow(row.groupKey);
      }
      return;
    }

    if (event.key === 'ArrowLeft') {
      if (row.kind === 'pending-task') return;
      if (row.kind === 'workspace-card') {
        const parentKey =
          row.section === 'pinned'
            ? 'pinned'
            : view.groupBy === 'project'
              ? `project:${row.item.task.projectId}`
              : view.groupBy === 'status'
                ? `status:${row.item.task.workflowStatus}`
                : null;
        if (!parentKey) return;
        event.preventDefault();
        focusRow(parentKey);
        return;
      }
      // An expanded header folds; a folded one walks up to its parent header.
      if (!row.collapsed) {
        event.preventDefault();
        updateView((previous) => setGroupCollapsed(previous, row.key, true));
        return;
      }
      const parentKey = parentHeaderKey(rows, row);
      if (!parentKey) return;
      event.preventDefault();
      focusRow(parentKey);
      return;
    }

    if (event.key === 'ArrowRight') {
      if (row.kind === 'pending-task' || row.kind === 'workspace-card') return;
      if (row.collapsed) {
        event.preventDefault();
        updateView((previous) => setGroupCollapsed(previous, row.key, false));
        return;
      }
      // Already expanded: ArrowRight steps into the first child.
      const index = rows.findIndex((candidate) => candidate.key === row.key);
      const child = index === -1 ? undefined : rows[index + 1];
      if (!child || child.depth <= row.depth) return;
      event.preventDefault();
      focusRow(child.key);
      return;
    }

    if (event.key === 'Enter') {
      if (row.kind === 'pending-task') return;
      event.preventDefault();
      if (row.kind === 'workspace-card') selectTask(row.item.task.id);
      else updateView((previous) => toggleCollapsedGroup(previous, row.key));
      return;
    }

    if (event.key === 'F2') {
      if (row.kind !== 'workspace-card' || row.item.task.kind !== 'worktree') return;
      event.preventDefault();
      setRenamingTaskId(row.item.task.id);
      return;
    }

    if (event.key === 'Delete') {
      if (row.kind !== 'workspace-card' || row.item.task.kind !== 'worktree') return;
      event.preventDefault();
      props.onDeleteTask(row.item.task);
    }
  };

  const onResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const next = leftPanelWidthForKey(width, event.key, window.innerWidth);
    if (next === null) return;
    event.preventDefault();
    props.onWidthChange(next);
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent): void => {
      props.onWidthChange(
        leftPanelWidthFromPointer(width + moveEvent.clientX - startX, window.innerWidth),
      );
    };
    const stop = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('lostpointercapture', stop);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('lostpointercapture', stop);
  };

  const onFolderDragOver = (event: ReactDragEvent<HTMLElement>): void => {
    const types = event.dataTransfer.types;
    if (!types.includes('Files') && !types.includes('text/uri-list')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setFileDragOver(true);
  };

  const onFolderDrop = (event: ReactDragEvent<HTMLElement>): void => {
    setFileDragOver(false);
    const types = event.dataTransfer.types;
    const isFolderDrop = types.includes('Files') || types.includes('text/uri-list');
    const path = droppedDirectoryPath(event.dataTransfer);
    if (!isFolderDrop && !path) return;
    // The panel owns the drop: the window must never navigate to the folder.
    event.preventDefault();
    if (path) props.onAddProjectPath(path);
  };

  const renderContextMenu = () => {
    if (!contextMenu) return null;
    if (contextMenu.kind === 'folder') {
      const folder = contextMenu;
      return (
        <FolderContextMenu
          label={folder.label}
          path={folder.path}
          anchor={folder.anchor}
          onClose={() => setContextMenu(null)}
          onCopyPath={() => props.onCopyText(folder.path, 'Path')}
          onRemoveGrouping={() => {
            setContextMenu(null);
            props.onRemoveRoot(folder.rootIds, folder.label);
          }}
        />
      );
    }
    if (contextMenu.kind === 'project') {
      const project = contextMenu.project;
      const rootIds = contextMenu.rootIds;
      const mergedTasks = mergedByProject.get(project.id) ?? [];
      return (
        <ProjectContextMenu
          project={project}
          anchor={contextMenu.anchor}
          onClose={() => setContextMenu(null)}
          mergedCount={mergedTasks.length}
          {...(mergedTasks.length > 0
            ? {
                onCleanUpMerged: () => {
                  setContextMenu(null);
                  props.onCleanUpMerged?.(mergedTasks);
                },
              }
            : {})}
          onNewTask={() => props.onNewTask(project.id)}
          onOpenCheckout={() => props.onOpenCheckout(project.id)}
          onRescanWorktrees={() => {
            setContextMenu(null);
            props.onRescanWorktrees(project.id);
          }}
          onOpenSettings={() => props.onOpenProjectSettings(project)}
          onReveal={() => props.onRevealProject(project)}
          onCopyPath={() => props.onCopyText(project.path, 'Path')}
          onHideProject={() => props.onUpdateProject(project, { hidden: true })}
          onRemoveProject={() => props.onRemoveProject(project)}
          {...(rootIds.length > 0
            ? {
                onRemoveGrouping: () => {
                  setContextMenu(null);
                  props.onRemoveRoot(rootIds, project.name);
                },
              }
            : {})}
        />
      );
    }

    const { item } = contextMenu;
    const task = item.task;
    const moveCandidates = taskIdsInGroup(groupKeyForTask(task)).map((id) => ({
      id,
      isCheckout: tasksById.get(id)?.kind === 'checkout',
    }));
    return (
      <WorkspaceContextMenu
        task={task}
        project={item.project}
        harnesses={harnesses}
        hasLiveSessions={item.summary.liveSessions.length > 0}
        hasUnread={item.summary.hasUnread}
        anchor={contextMenu.anchor}
        onClose={() => setContextMenu(null)}
        onNewSession={(harnessId) => props.onStartSession(task.id, harnessId)}
        onTogglePin={() => props.onUpdateTask(task, { pinned: !task.pinned })}
        onSetStatus={(workflowStatus) => props.onUpdateTask(task, { workflowStatus })}
        onToggleUnread={() => props.onUpdateTask(task, { unread: !item.summary.hasUnread })}
        onRename={() => setRenamingTaskId(task.id)}
        onEditNotes={() => setEditingNotesTaskId(task.id)}
        onNewTaskFromBranch={() => props.onNewTask(task.projectId, task.branch)}
        onRerunSetup={() => props.onSetupTask(task)}
        onStopSessions={() => props.onStopTaskSessions(task)}
        onReveal={() => props.onRevealTask(task)}
        onCopy={(value) => props.onCopyText(value, 'Copied')}
        onArchive={() => props.onArchiveTask(task)}
        onDelete={() => props.onDeleteTask(task)}
        canMoveUp={canMoveTask(moveCandidates, task.id, 'up')}
        canMoveDown={canMoveTask(moveCandidates, task.id, 'down')}
        onMove={(direction) => moveTask(task.id, direction)}
      />
    );
  };

  const renderRow = (row: SidebarRow, index: number) => {
    if (row.kind === 'inactive-toggle') {
      return (
        <button
          type="button"
          className={`ws-inactive-toggle ${focusedKey === row.key ? 'focused' : ''}`.trim()}
          data-testid="inactive-toggle"
          style={{ '--tree-depth': row.depth } as CSSProperties}
          tabIndex={focusedKey === row.key ? 0 : -1}
          onClick={() =>
            updateView((previous) => toggleInactiveGroupExpanded(previous, row.groupKey))
          }
        >
          Show {row.hiddenCount} more inactive…
        </button>
      );
    }
    if (row.kind === 'pending-task') {
      return (
        <PendingTaskRow operation={row.operation} depth={row.depth} onAbort={onAbortOperation} />
      );
    }

    if (row.kind === 'workspace-card') {
      const item = row.item;
      const task = item.task;
      // A removal takes a while: the card becomes a non-interactive row, so the
      // user sees the workspace is going away and cannot open it meanwhile.
      if (isRemoving(removingTasks, task.id)) {
        return (
          <div
            className="task-row pending"
            data-testid="removing-task"
            style={{ '--tree-depth': row.depth } as CSSProperties}
          >
            <span className="task-spinner" aria-hidden="true" />
            <span className="task-name">{task.title}</span>
            <span className="task-step">Deleting…</span>
          </div>
        );
      }
      return (
        <WorkspaceCard
          item={item}
          selected={task.id === selectedTaskId}
          focused={focusedKey === row.key}
          compact={view.cardLayout === 'compact'}
          shownProperties={view.shownProperties}
          showProjectPrefix={row.showProjectPrefix}
          projectLabel={row.projectLabel}
          depth={row.depth}
          manualSortable={view.sortBy === 'manual'}
          startFailure={startFailures[task.id]}
          gitStatus={gitCards[task.id]?.data ?? null}
          selectedSessionId={selectedSessionId}
          unread={unread}
          sessionsExpanded={areTaskSessionsExpanded(view, task.id, task.id === selectedTaskId)}
          onToggleSessionsExpanded={toggleSessionsExpanded}
          renaming={renamingTaskId === task.id}
          editingNotes={editingNotesTaskId === task.id}
          multiSelected={multiSelectedIds.has(task.id)}
          onCardClick={handleCardClick}
          onSelectTask={selectTask}
          onSelectSession={selectSession}
          onRetryStart={onRetryStart}
          onToggleUnread={toggleUnread}
          onSetWorkflowStatus={setWorkflowStatus}
          onBeginRename={setRenamingTaskId}
          onCommitRename={commitRename}
          onCancelRename={cancelRename}
          onEditNotes={beginEditNotes}
          onSaveNotes={saveNotes}
          onCancelNotes={cancelNotes}
          onOpenContextMenu={openWorkspaceContextMenu}
          onDragStartCard={startDragCard}
          onDragOverCard={dragOverCard}
          onDropCard={dropOnCard}
          onDragEndCard={endDrag}
          dragOver={dragOverKey === row.key}
        />
      );
    }

    const previousRow = index > 0 ? rows[index - 1] : undefined;
    return (
      <GroupHeaderRow
        row={row}
        focused={focusedKey === row.key}
        firstGroup={row.key === firstTopLevelHeaderKey}
        subgroupSeparated={
          row.depth > 0 && previousRow !== undefined && previousRow.depth > row.depth
        }
        mergedCount={
          row.kind === 'group-header' && row.project
            ? (mergedByProject.get(row.project.id)?.length ?? 0)
            : 0
        }
        baseMismatch={
          row.kind === 'group-header' && row.project
            ? (projectBaseChecks?.[row.project.id] ?? null)
            : null
        }
        manualProjectSortable={view.groupBy === 'project' && view.projectOrderBy === 'manual'}
        onToggleCollapse={(key) => {
          setFocusedKey(key);
          updateView((previous) => toggleCollapsedGroup(previous, key));
        }}
        onNewTask={(projectId) => props.onNewTask(projectId)}
        onOpenProjectMenu={(project, anchor, rootIds) =>
          setContextMenu({ kind: 'project', project, rootIds, anchor })
        }
        onOpenFolderMenu={(folder, anchor) => {
          if (folder.kind !== 'folder-header') return;
          setContextMenu({
            kind: 'folder',
            label: folder.label,
            path: folder.path,
            rootIds: folder.rootIds,
            anchor,
          });
        }}
        onDragStartProject={(projectId) => {
          setDragState({ kind: 'project', projectId });
          setDragOverKey(null);
        }}
        onDragOverProject={(projectId) => {
          if (dragState?.kind !== 'project' || dragState.projectId === projectId) return;
          setDragOverKey(row.key);
        }}
        onDropProject={(projectId) => dropOnProject(projectId)}
        onDragEndProject={endDrag}
        dragOver={dragOverKey === row.key}
      />
    );
  };

  const unreadSessions = useMemo(
    () =>
      sessions
        .flatMap((session) => {
          if (!unread[session.id]) return [];
          const task = tasksById.get(session.taskId);
          return task ? [{ task, session }] : [];
        })
        .sort((left, right) => attentionWeight(left.session) - attentionWeight(right.session)),
    [sessions, tasksById, unread],
  );

  // A collapsed attention bar is the resting state: an empty list cannot keep
  // it open, so a later unread session starts compact again.
  useEffect(() => {
    if (unreadSessions.length === 0) setAttentionExpanded(false);
  }, [unreadSessions.length]);

  /** The session `Next` opens: forward from the open one, wrapping around. */
  const attentionTarget = nextAttentionSession(unreadSessions, selectedSessionId);
  /**
   * The entry behind `attentionTarget`, with its whole task: the helper narrows
   * a task to its id, while the bar names the workspace it would open.
   */
  const attentionEntry =
    attentionTarget === null
      ? null
      : (unreadSessions.find((entry) => entry.session.id === attentionTarget.session.id) ?? null);

  const unreadSection = unreadSessions.length > 0 && (
    <section className="ws-unread-sessions" aria-label="Unread sessions">
      <div className="ws-attention-bar">
        <button
          type="button"
          className="ws-attention-jump"
          title={
            attentionEntry
              ? `Jump to ${attentionEntry.task.title} / ${attentionEntry.session.title}`
              : 'Jump to next unread session'
          }
          onClick={() => {
            if (attentionTarget) selectSession(attentionTarget.session);
          }}
        >
          <span className="unread-badge">
            {unreadSessions.length > 99 ? '99+' : unreadSessions.length}
          </span>
          {attentionEntry && unreadSessions.length === 1 ? (
            <span className="ws-attention-text">
              {attentionEntry.task.title} / {attentionEntry.session.title} ·{' '}
              {attentionReason(attentionEntry.session)}
            </span>
          ) : (
            <>
              <span className="ws-attention-text">
                {unreadSessions.length} waiting for attention
              </span>
              <span className="ws-attention-next">Next →</span>
            </>
          )}
        </button>
        {unreadSessions.length > 1 ? (
          <button
            type="button"
            className="ws-attention-toggle"
            aria-expanded={attentionExpanded}
            aria-label="Toggle unread sessions list"
            title={attentionExpanded ? 'Hide unread sessions' : 'Show unread sessions'}
            onClick={() => setAttentionExpanded((previous) => !previous)}
          >
            <ChevronIcon size={12} />
          </button>
        ) : null}
      </div>
      {attentionExpanded && unreadSessions.length > 1
        ? unreadSessions.map(({ task, session }) => {
            const reason = attentionReason(session);
            return (
              <button
                key={session.id}
                type="button"
                className="ws-unread-session"
                title={`${task.title} / ${session.title}: ${reason}`}
                onClick={() => selectSession(session)}
              >
                <TerminalIcon size={13} />
                <span className="ws-unread-session-text">
                  <span>
                    {task.title} / {session.title}
                  </span>
                  <small>{reason}</small>
                </span>
              </button>
            );
          })
        : null}
    </section>
  );

  const hiddenBanner = plan.isSelectedTaskHidden && selectedTask ? (
    <div className="ws-hidden-banner" role="status">
      <span>
        {plan.selectedTaskHiddenReason === 'search'
          ? 'Current workspace is hidden by search'
          : plan.selectedTaskHiddenReason === 'filters'
            ? 'Current workspace is hidden by filters'
            : 'Current workspace is hidden by search and filters'}
      </span>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() =>
          revealTask(
            selectedTask,
            plan.selectedTaskHiddenReason === 'search' ||
              plan.selectedTaskHiddenReason === 'both',
          )
        }
      >
        Reveal
      </button>
    </div>
  ) : null;

  const rail = (
    <aside
      className="sidebar sidebar-rail"
      aria-label="Workspaces collapsed"
      data-region="left"
    >
      <button
        ref={railButtonRef}
        type="button"
        className="left-rail-toggle"
        title="Expand sidebar (Ctrl+Shift+B)"
        aria-label="Expand sidebar"
        aria-expanded={false}
        onClick={onOpenPanel}
      >
        <PanelLeftOpenIcon size={15} />
      </button>
      <button
        type="button"
        className="rail-action"
        title="New task"
        aria-label="New task"
        onClick={newTaskDefault}
      >
        <PlusIcon size={15} />
      </button>
      {unreadSessions.length > 0 ? (
        <button
          type="button"
          className="rail-action"
          title={`${unreadSessions.length} unread sessions`}
          aria-label={`Show unread sessions (${unreadSessions.length})`}
          onClick={() => {
            setAttentionExpanded(true);
            onSetArchiveOpen(false);
            onOpenPanel();
          }}
        >
          <span className="rail-badge">
            {unreadSessions.length > 99 ? '99+' : unreadSessions.length}
          </span>
        </button>
      ) : null}
      <button
        type="button"
        className="rail-action"
        title="Archived workspaces"
        aria-label="Archived workspaces"
        onClick={() => {
          onSetArchiveOpen(true);
          onOpenPanel();
        }}
      >
        <ArchiveIcon size={15} />
      </button>
    </aside>
  );

  if (!open) return rail;

  const panel = (
    <aside
      className={['sidebar', drawer ? 'left-drawer' : '', fileDragOver ? 'sidebar-drop-active' : '']
        .filter(Boolean)
        .join(' ')}
      aria-label="Workspaces"
      data-region="left"
      data-text-size={view.textSize}
      onDragOver={onFolderDragOver}
      onDragLeave={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && event.currentTarget.contains(next)) return;
        setFileDragOver(false);
      }}
      onDrop={onFolderDrop}
    >
      {drawer ? null : (
        <div
          className="left-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize left sidebar"
          aria-valuemin={LEFT_PANEL_MIN_WIDTH}
          aria-valuemax={maxWidth}
          aria-valuenow={width}
          title="Drag or use the arrow keys to resize"
          onPointerDown={startResize}
          onKeyDown={onResizeKeyDown}
        />
      )}

      {archiveOpen ? (
        <div className="sidebar-notice-area">
          {unreadSection ? (
            <div className="panel-notices sidebar-notices">{unreadSection}</div>
          ) : null}
          <ArchivedTasksDrawer
            tasks={archivedTasks}
            projects={projects}
            onBack={() => onSetArchiveOpen(false)}
            onRestore={props.onRestoreTask}
            onDelete={props.onDeleteTask}
            onCleanUpAll={() => props.onCleanUpArchived(archivedTasks)}
          />
        </div>
      ) : (
        <>
          <SidebarToolbar
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            searchInputRef={searchInputRef}
            view={view}
            projects={projects}
            activeFilters={plan.activeFilterCount}
            onUpdateView={updateView}
            onCollapse={onClose}
            onNewTaskDefault={newTaskDefault}
            counts={plan.counts}
          />

          <div className="sidebar-notice-area">
            {unreadSection || hiddenBanner ? (
              <div className="panel-notices sidebar-notices">
                {unreadSection}
                {hiddenBanner}
              </div>
            ) : null}
            <div
              className="sidebar-scroll"
              ref={scrollRef}
              role="listbox"
              aria-label="Workspaces"
              tabIndex={0}
              onKeyDown={onListKeyDown}
            >
              {rows.length === 0 ? (
                <p className="sidebar-empty">
                  {projects.length === 0
                    ? 'No projects yet. Add a git repository to start.'
                    : 'No workspace matches the current search and filters.'}
                </p>
              ) : (
                <div
                  className="sidebar-rows"
                  style={{ height: `${virtualizer.getTotalSize()}px` }}
                >
                  {virtualizer.getVirtualItems().map((virtualRow) => {
                    const row = rows[virtualRow.index];
                    if (!row) return null;
                    return (
                      <div
                        key={virtualRow.key}
                        ref={virtualizer.measureElement}
                        data-index={virtualRow.index}
                        data-row-key={row.key}
                        className={[
                          'ws-virtual-row',
                          focusedKey === row.key ||
                          (row.kind === 'workspace-card' && row.item.task.id === editingNotesTaskId)
                            ? 'ws-virtual-row-raised'
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        style={{ transform: `translateY(${virtualRow.start}px)` }}
                        tabIndex={-1}
                      >
                        {renderRow(row, virtualRow.index)}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {effectiveMultiSelection.ids.length > 0 ? (
            <div className="ws-bulk-bar" role="toolbar" aria-label="Bulk workspace actions">
              <span className="ws-bulk-count">{effectiveMultiSelection.ids.length} selected</span>
              <div className="ws-bulk-actions">
                <button
                  type="button"
                  className="ws-bulk-btn"
                  disabled={actionableBulkTasks.length === 0}
                  title={
                    actionableBulkTasks.length === 0
                      ? 'The main checkout cannot be archived; select a worktree'
                      : `Archive ${actionableBulkTasks.length} workspace${
                          actionableBulkTasks.length === 1 ? '' : 's'
                        }`
                  }
                  onClick={() => {
                    if (props.onArchiveTasks) props.onArchiveTasks(actionableBulkTasks);
                    else for (const task of actionableBulkTasks) props.onArchiveTask(task);
                    setMultiSelection(EMPTY_MULTI_SELECTION);
                  }}
                >
                  Archive
                </button>
                <button
                  type="button"
                  className="ws-bulk-btn"
                  title="Clear the selection"
                  onClick={() => setMultiSelection(EMPTY_MULTI_SELECTION)}
                >
                  Clear
                </button>
              </div>
            </div>
          ) : null}

          <footer className="sidebar-foot">
            <button type="button" className="sidebar-foot-btn" onClick={props.onAddProject}>
              <PlusIcon size={14} /> Add project
            </button>
            <button
              type="button"
              className="sidebar-foot-btn"
              title="Archived workspaces"
              onClick={() => onSetArchiveOpen(true)}
            >
              <ArchiveIcon size={14} />{' '}
              {archivedTasks.length > 0 ? `Archived · ${archivedTasks.length}` : 'Archived'}
            </button>
            {hiddenProjects.length > 0 ? (
              <div className="sidebar-hidden-wrap" ref={hiddenMenuRef}>
                <button
                  type="button"
                  className="sidebar-foot-btn"
                  aria-expanded={hiddenMenuOpen}
                  title="Projects hidden from the sidebar"
                  onClick={() => setHiddenMenuOpen((previous) => !previous)}
                >
                  <EyeIcon size={14} /> Hidden · {hiddenProjects.length}
                </button>
                {hiddenMenuOpen ? (
                  <div
                    className="sidebar-hidden-popover"
                    role="dialog"
                    aria-label="Hidden projects"
                  >
                    {hiddenProjects.map((project) => (
                      <div className="sidebar-hidden-row" key={project.id}>
                        <span className="sidebar-hidden-name" title={project.path}>
                          {project.name}
                        </span>
                        <button
                          type="button"
                          className="sidebar-hidden-show"
                          onClick={() => props.onUpdateProject(project, { hidden: false })}
                        >
                          Show
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </footer>
        </>
      )}
    </aside>
  );

  if (!drawer) {
    return (
      <>
        {panel}
        {renderContextMenu()}
      </>
    );
  }

  // A drawer floats over the terminal; the rail stays in the column behind it,
  // so closing the drawer lands the focus back on the button that opened it.
  return (
    <>
      {rail}
      <div className="left-drawer-layer">
        <div
          className="left-drawer-backdrop"
          role="presentation"
          data-testid="left-drawer-backdrop"
          onClick={onClose}
        />
        {panel}
      </div>
      {renderContextMenu()}
    </>
  );
}
