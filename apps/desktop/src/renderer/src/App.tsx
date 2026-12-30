import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  AppSettings,
  CommentView,
  NestClient,
  PluginCommandArgs,
  Session,
} from '@nest/shared';
import {
  DEFAULT_TERMINAL_PREFERENCES,
  isLiveSessionStatus,
  resolveTerminalPalette,
} from '@nest/shared';
import { Badge, IconButton } from '@nest/ui';
import { BootSkeleton, FatalScreen } from './components/Boot';
import { CenterPane } from './components/CenterPane';
import type { GraphActions } from './components/GitGraphPanel';
import { GearIcon } from './components/Icons';
import { LEFT_PANEL_RAIL_WIDTH, useLeftPanelLayout } from './leftPanelLayout';
import { RightPanel, pluginTabOf, type RightTab } from './components/RightPanel';
import { StatusBar } from './components/StatusBar';
import { UpdateInstallOverlay } from './components/UpdateInstallOverlay';
import { Sidebar } from './components/Sidebar';
import { applyAppearance, useAppBootstrap, type NoticeAction } from './hooks/useAppBootstrap';
import { usePaletteCommands } from './hooks/usePaletteCommands';
import { useProjectBaseChecks } from './hooks/useProjectBaseChecks';
import { useSessionLifecycle } from './hooks/useSessionLifecycle';
import { useTaskLifecycle } from './hooks/useTaskLifecycle';
import { useUsage } from './hooks/useUsage';
import { createClient } from './rpc/client';
import { branchLabel, branchSnapshot, type BranchSnapshot } from './state/branch';
import { shouldAutoFocusTerminal } from './terminalFocus';
import {
  createCenterTabsStore,
  forgetTaskViews,
  type BranchDiffTarget,
  type CenterSurface,
  type CompareDiffTarget,
  type FilePreviewTarget,
  type GraphFocus,
  type HistoryDiffTarget,
} from './state/centerTabs';
import { conflictDrafts } from './state/conflictDrafts';
import { dbQueryTabs } from './state/dbQueryTabs';
import { dbTabs } from './state/dbTabsStore';
import { diffCache } from './state/diffCache';
import { diffDrafts } from './state/diffDrafts';
import { filesViewActions } from './state/filesView';
import { graphMemory } from './state/graphMemory';
import { harnessHistoryCache } from './state/harnessHistoryCache';
import { createGitSnapshotStore, type GitSnapshotStore } from './state/gitSnapshot';
import { GitSnapshotProvider, useGitSnapshotFor } from './state/GitSnapshotProvider';
import { applyOperationProgress, settleOperation } from './state/taskOperations';
import { createTaskVersionStore } from './state/gitVersions';
import { upsertSession } from './state/sessions';
import { sessionSending, useSendingSessionIds } from './state/sessionSending';
import {
  pluginSnapshot,
  usePluginCommands,
  usePluginPanels,
  usePluginSafeMode,
  usePluginStatusBarItems,
} from './state/pluginSnapshot';
import { emitSessionReset, eventSessionData } from './state/terminalBus';
import { sessionAttentionEffect, sessionEndEffect } from './notifications';
import {
  RIGHT_PANEL_RAIL_WIDTH,
  revealCenterForTool,
  useRightPanelLayout,
} from './rightPanelLayout';
import { rightPanelActions, useTaskRightTab } from './state/rightPanelState';
import { statusChangedCount } from './sourceControl';
import { resolveShortcut } from './shortcuts';
import {
  REGION_ATTRIBUTE,
  REGION_ORDER,
  focusRegion,
  nextRegion,
  regionOf,
  regionRoots,
} from './regions';
import { errorMessage, upsert } from './utils';
import { parseFileReference } from './fileReference';
import { resolveWorkspacePath } from './fileReferenceResolve';

// Dialogs open only on demand: each one lives in its own chunk so the shell
// does not pull its UI and dependencies into the startup bundle.
const CommandPalette = lazy(() =>
  import('./components/CommandPalette').then((module) => ({ default: module.CommandPalette })),
);
const NewTaskDialog = lazy(() =>
  import('./components/NewTaskDialog').then((module) => ({ default: module.NewTaskDialog })),
);
const SettingsDialog = lazy(() =>
  import('./components/SettingsDialog').then((module) => ({ default: module.SettingsDialog })),
);
const UsageStatsDialog = lazy(() =>
  import('./components/UsageStatsDialog').then((module) => ({
    default: module.UsageStatsDialog,
  })),
);
const DeleteTaskDialog = lazy(() =>
  import('./components/sidebar/DeleteTaskDialog').then((module) => ({
    default: module.DeleteTaskDialog,
  })),
);
const ImportProjectsDialog = lazy(() =>
  import('./components/sidebar/ImportProjectsDialog').then((module) => ({
    default: module.ImportProjectsDialog,
  })),
);
const RemoveProjectDialog = lazy(() =>
  import('./components/sidebar/RemoveProjectDialog').then((module) => ({
    default: module.RemoveProjectDialog,
  })),
);
const ProjectSettingsDialog = lazy(() =>
  import('./components/sidebar/ProjectSettingsDialog').then((module) => ({
    default: module.ProjectSettingsDialog,
  })),
);

interface Toast {
  id: number;
  level: 'info' | 'warn' | 'error';
  message: string;
  action?: NoticeAction;
}

export function App() {
  const client = useMemo(createClient, []);
  // One owner for the git status of every task: the header badge, the status
  // bar and the right panel read the same snapshot instead of asking git again.
  const gitStore = useMemo(
    () => createGitSnapshotStore({ invoke: (method, params) => client.invoke(method, params) }),
    [client],
  );

  return (
    <GitSnapshotProvider store={gitStore}>
      <AppShell client={client} gitStore={gitStore} />
    </GitSnapshotProvider>
  );
}

/**
 * The shell composes the slices: bootstrap (data), session lifecycle, task
 * lifecycle and the palette. What is left here is the layout state, the single
 * event subscription and the render tree.
 */
function AppShell({ client, gitStore }: { client: NestClient; gitStore: GitSnapshotStore }) {
  const [toast, setToast] = useState<Toast | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [usageStatsOpen, setUsageStatsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const rightLayout = useRightPanelLayout();
  // `Describe` in the Database tab needs the right column's width: fold Git/Diff while
  // it is open and give the column back when it closes. The callback is stable so the
  // panel's mount/unmount effect never re-fires on an unrelated layout change.
  const rightLayoutRef = useRef(rightLayout);
  rightLayoutRef.current = rightLayout;
  const describeFoldedRef = useRef(false);
  const onDbDescribeChange = useCallback((open: boolean) => {
    const layout = rightLayoutRef.current;
    if (layout.narrow) return;
    if (open) {
      if (layout.collapsed) return;
      describeFoldedRef.current = true;
      layout.setCollapsed(true);
      return;
    }
    if (!describeFoldedRef.current) return;
    describeFoldedRef.current = false;
    layout.setCollapsed(false);
  }, []);
  // The left column is a preference, not project data: width, collapsed rail and
  // the narrow-window drawer all live in this layout hook.
  const leftLayout = useLeftPanelLayout();
  /** The archive drawer replaces the workspace list inside the left panel. */
  const [archiveOpen, setArchiveOpen] = useState(false);
  /** Palette triggers: an inline rename, and showing the selected workspace. */
  const [renameNonce, setRenameNonce] = useState(0);
  /** Palette trigger: the inline rename of the selected session tab. */
  const [renameSessionNonce, setRenameSessionNonce] = useState(0);
  const [revealNonce, setRevealNonce] = useState(0);
  /** `Inspect branch…` from the palette focuses the graph's ref picker. */
  const [graphPickerNonce, setGraphPickerNonce] = useState(0);
  // Every task keeps its own git revision, but only the selected one is read:
  // a background `git:changed` bumps a counter in this store without waking the
  // shell, so the sidebar, the terminals and the right panel stay as they are.
  const gitVersions = useMemo(createTaskVersionStore, []);

  const notify = useCallback(
    (level: 'info' | 'warn' | 'error', message: string, action?: NoticeAction) => {
      setToast({ id: Date.now(), level, message, action });
    },
    [],
  );

  const reportError = useCallback((message: string) => notify('error', message), [notify]);

  const {
    info,
    projects,
    setProjects,
    roots,
    setRoots,
    tasks,
    setTasks,
    tasksRef,
    setSessionState,
    sessions,
    settings,
    setSettings,
    extensions,
    activeExtensionThemes,
    refreshExtensions,
    refreshPlugins,
    selectedTaskId,
    setSelectedTaskId,
    loading,
    loadError,
    updateStatus,
    setUpdateStatus,
    visibleHarnesses,
    resumableHarnesses,
    allHarnessesDisabled,
    loadInitial,
    refreshAll,
    refreshHarnesses,
  } = useAppBootstrap(client, notify);

  // The plugin slots are read per slice from their own store: a status bar tick
  // that leaves the panels alone does not re-render their readers.
  const pluginPanels = usePluginPanels();
  const pluginStatusBarItems = usePluginStatusBarItems();
  const pluginCommands = usePluginCommands();
  const pluginSafeMode = usePluginSafeMode();

  // One base check per project for the sidebar header dot: read on start and
  // whenever a project base or a main checkout branch changes. The active
  // project is checked first, so its dot settles before the rest.
  const priorityProjectId = tasks.find((task) => task.id === selectedTaskId)?.projectId ?? null;
  const projectBaseChecks = useProjectBaseChecks(client, projects, tasks, { priorityProjectId });

  // The right column has three top-level sections; `compare` is a view inside
  // `Source Control`. Patches and history live in the center workbench.
  // The section belongs to the task, not to the shell: switching workspace must
  // not carry `compare` over and start a branch comparison nobody asked for.
  const rightTab = useTaskRightTab(selectedTaskId);
  const setRightTab = useCallback(
    (tab: RightTab) => {
      // With no workspace the column keeps a tab of its own: a plugin panel
      // installed into an empty window still has to open.
      rightPanelActions.setTab(selectedTaskId, tab);
    },
    [selectedTaskId],
  );

  // Provider quotas are decoration on the bottom bar: read them once the shell
  // is usable, never as part of the first paint.
  const {
    usage,
    loading: usageLoading,
    refresh: refreshUsage,
  } = useUsage(client, { enabled: !loading && !loadError });

  // The xterm palette follows the terminal settings and, when linked, the
  // chrome theme. One answer for every terminal, computed from the same
  // resolver the settings preview uses.
  const resolvedTerminalTheme = useMemo(
    () =>
      resolveTerminalPalette(
        settings?.terminal ?? DEFAULT_TERMINAL_PREFERENCES,
        settings?.uiTheme ?? 'dark',
        settings?.uiThemeId,
        activeExtensionThemes,
      ),
    [settings, activeExtensionThemes],
  );

  // Which surface of the center workbench each task shows. The terminals are
  // never part of it: they stay mounted under every surface.
  const centerTabs = useMemo(createCenterTabsStore, []);
  const centerState = useSyncExternalStore(centerTabs.subscribe, () =>
    centerTabs.getTask(selectedTaskId),
  );
  // The open query tabs are global: the center `Database` surface shows the
  // active one, whichever task is selected.
  const queryTabs = useSyncExternalStore(
    dbQueryTabs.subscribe,
    dbQueryTabs.getSnapshot,
    dbQueryTabs.getSnapshot,
  );
  const dbTabId = queryTabs.activeId;
  // Sessions that currently receive a prompt: their tab shows a spinner and
  // their terminal pauses keystrokes until the paste settles.
  const sendingSessionIds = useSendingSessionIds();

  const {
    setSessionTabs,
    unread,
    setUnread,
    busy,
    setActivateSessionId,
    selectedSessionId,
    viewingSessionIdRef,
    sessionStatusRef,
    selectedSessions,
    selectedSession,
    startSession,
    openConversation,
    restartSession,
    resumeSession,
    stopSession,
    closeSession,
    renameSession,
    reorderSessions,
    selectSession,
    selectSessionTab,
    focusTerminal,
    stopTaskSessions,
  } = useSessionLifecycle({
    client,
    notify,
    sessions,
    setSessionState,
    selectedTaskId,
    terminalVisible: centerState.active === 'terminal',
    setSelectedTaskId,
    centerTabs,
  });

  // The exit overlay of a terminal draws these two buttons, so their identity
  // reaches `TerminalView`'s props: a fresh arrow every render would repaint
  // every warm terminal. The wrappers only discard the promise.
  const resumeSessionAction = useCallback(
    (session: Session) => void resumeSession(session),
    [resumeSession],
  );
  const restartSessionAction = useCallback(
    (session: Session) => void restartSession(session),
    [restartSession],
  );
  // One stable "show this surface" callback: the quick-send flow in the center
  // bundles it into a callback the terminal views compare by reference.
  const activateCenterSurface = useCallback(
    (surface: CenterSurface) => {
      if (!selectedTaskId) return;
      centerTabs.activateCenterSurface(selectedTaskId, surface);
    },
    [centerTabs, selectedTaskId],
  );

  const {
    operations,
    setOperations,
    startFailures,
    newTaskProjectId,
    newTaskProject,
    newTaskBusy,
    newTaskError,
    newTaskRetry,
    newTaskBaseRef,
    newTaskStep,
    newTaskWarning,
    deleteTaskTarget,
    setDeleteTaskTarget,
    removingTasks,
    removeProjectTarget,
    setRemoveProjectTarget,
    removeProjectBusy,
    projectSettingsTarget,
    setProjectSettingsTarget,
    projectSettingsBusy,
    projectSettingsError,
    setProjectSettingsError,
    importProjects,
    addProjectPath,
    addProject,
    confirmImport,
    addEnclosingRepository,
    closeImportDialog,
    removeRoot,
    confirmRemoveProject,
    saveProjectSettings,
    openNewTask,
    closeNewTask,
    cancelNewTask,
    createTask,
    retryNewTaskStart,
    retryStartInTask,
    confirmDeleteTask,
    selectTask,
    updateTask,
    archiveTask,
    archiveTasks,
    setupTask,
    restoreTask,
    cleanUpArchived,
    cleanUpMerged,
    reorderTasks,
    reorderProjects,
    updateProject,
    openCheckout,
    revealTask,
    copyText,
    abortOperation,
    rescanWorktrees,
  } = useTaskLifecycle({
    client,
    notify,
    projects,
    setProjects,
    roots,
    setRoots,
    setTasks,
    tasksRef,
    selectedTaskId,
    setSelectedTaskId,
    setSessionState,
    setSessionTabs,
    refreshAll,
    gitStore,
    centerTabs,
  });

  // A workspace that is being removed must not be polled: a `git status` child
  // with its working directory inside the worktree keeps the folder handle open
  // on Windows, so the removal would fail with `EBUSY`. The store drops the
  // snapshot of a task that enters the set and skips every read of it.
  useEffect(() => {
    gitStore.setRemovingTasks(Object.keys(removingTasks));
  }, [gitStore, removingTasks]);

  const selectedTask = tasks.find((task) => task.id === selectedTaskId) ?? null;
  // Re-render only when the selected task's counter moves; a bump for any other
  // task stays in the store and never reaches this listener.
  const gitVersion = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        selectedTaskId === null ? () => {} : gitVersions.subscribe(selectedTaskId, listener),
      [gitVersions, selectedTaskId],
    ),
    () => (selectedTaskId === null ? 0 : gitVersions.get(selectedTaskId)),
  );
  // Header badge and status bar read the store's snapshot; the persisted task
  // branch stays as the fallback while the first read is in flight or when the
  // workspace is gone.
  const gitSnapshot = useGitSnapshotFor(gitStore, selectedTaskId);
  const gitStatus = gitSnapshot?.status.data ?? null;
  const gitBranch: BranchSnapshot | null =
    selectedTaskId && gitStatus ? branchSnapshot(selectedTaskId, gitStatus) : null;
  const currentBranch = branchLabel(selectedTask, gitBranch);
  // The `Source Control` badge counts changed paths, not rows: a partially
  // staged file is one path with two rows. `totalFiles` is exact and O(1), so a
  // capped list of 61k files still badges 61000; the rows are the fallback.
  const changeCount = useMemo(() => statusChangedCount(gitStatus), [gitStatus]);
  const selectedProject =
    projects.find((project) => project.id === selectedTask?.projectId) ?? null;

  const openPalette = useCallback(() => {
    // Another modal owns the keyboard while it is open.
    if (settingsOpen || newTaskProject) return;
    setPaletteOpen(true);
  }, [newTaskProject, settingsOpen]);

  /**
   * `F6` / `Shift+F6`: moves the focus to the next column, left to right.
   *
   * A collapsed panel still counts as a region: its rail button takes the
   * focus, and Enter opens the column. The reading is done on the DOM, so no
   * layout state has to be threaded through the shortcut table.
   */
  const cycleRegion = useCallback((step: 1 | -1) => {
    const current = regionOf(
      (document.activeElement as HTMLElement | null)
        ?.closest(`[${REGION_ATTRIBUTE}]`)
        ?.getAttribute(REGION_ATTRIBUTE) ?? null,
    );
    const roots = Object.fromEntries(
      REGION_ORDER.map((region) => [region, regionRoots(document, region)]),
    ) as Record<(typeof REGION_ORDER)[number], ParentNode[]>;
    const target = nextRegion(
      current,
      REGION_ORDER.filter((region) => roots[region].length > 0),
      step,
    );
    if (target === null) return;
    focusRegion(roots[target], target);
  }, []);

  const bumpGit = useCallback(() => {
    if (!selectedTaskId) return;
    gitVersions.bump(selectedTaskId);
    // The diff drafts and the diff cache belong to the previous git state: the
    // drafts go stale and the versioned diff entries miss on the next read.
    diffDrafts.invalidateTask(selectedTaskId);
    diffCache.invalidateTask(selectedTaskId);
    // A local operation re-reads the same snapshot the header and the panel
    // show; invalidate coalesces it with a watcher event for the same tick.
    gitStore.invalidate(selectedTaskId);
  }, [gitStore, gitVersions, selectedTaskId]);

  /**
   * Runs a command a plugin contributed. The renderer never sends code: only
   * the extension id and the command id the host already knows.
   */
  const runPluginCommand = useCallback(
    async (extensionId: string, command: string, args?: PluginCommandArgs) => {
      try {
        await client.invoke('plugins.runCommand', { extensionId, command, args });
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify],
  );

  /**
   * Tells the host which plugin panel is on screen, so a plugin that samples the
   * machine can stop while nobody looks. A failure here costs live numbers, not
   * the panel, so it stays silent.
   */
  const reportPluginPanelVisibility = useCallback(
    (extensionId: string, panelId: string, visible: boolean) => {
      void client
        .invoke('plugins.setPanelVisibility', { extensionId, panelId, visible })
        .catch(() => undefined);
    },
    [client],
  );

  /**
   * Stable callbacks for the plugin status bar items: they are memoized, and an
   * inline arrow per render would defeat that on every shell re-render.
   */
  const runPluginStatusCommand = useCallback(
    (extensionId: string, command: string) => void runPluginCommand(extensionId, command),
    [runPluginCommand],
  );
  /** A status item that names a panel opens it in the right split by tab id. */
  const openPluginPanel = useCallback(
    (extensionId: string, panelId: string) => {
      setRightTab(pluginTabOf({ fullId: `${extensionId}/${panelId}` }));
      rightLayout.openPanel();
    },
    [setRightTab, rightLayout.openPanel],
  );

  // A plugin that is disabled or removed takes its tab with it: the column
  // falls back to Source Control instead of keeping a tab nothing draws.
  useEffect(() => {
    if (!rightTab.startsWith('plugin:')) return;
    if (pluginPanels.some((panel) => pluginTabOf(panel) === rightTab)) return;
    setRightTab('source-control');
  }, [pluginPanels, rightTab, setRightTab]);

  /**
   * Opens a center tool. A wide column keeps its width and its tab; in a narrow
   * window the right panel is a drawer over the center, so it closes and the
   * tool is visible at once.
   */
  const showCenterTool = useCallback(() => {
    revealCenterForTool(rightLayout);
  }, [rightLayout]);

  /** The task's own patch, on the file the change list selected. */
  const openWorkingDiff = useCallback(() => {
    if (!selectedTaskId) return;
    centerTabs.openWorkingDiff(selectedTaskId);
    showCenterTool();
  }, [centerTabs, selectedTaskId, showCenterTool]);

  /**
   * `Open diff` and the palette mean the whole patch of the task: the file the
   * list remembered is dropped, so the click always opens every changed file.
   */
  const openWholeDiff = useCallback(() => {
    if (!selectedTaskId) return;
    gitStore.updateMemory(selectedTaskId, { selection: null });
    openWorkingDiff();
  }, [gitStore, openWorkingDiff, selectedTaskId]);

  /** A working-diff note opened from the Branch Diff notes drawer. */
  const openWorkingNote = useCallback(
    (comment: CommentView) => {
      if (!selectedTaskId) return;
      gitStore.updateMemory(selectedTaskId, {
        selection: {
          path: comment.filePath,
          mode: comment.anchorMode === 'staged' ? 'staged' : 'unstaged',
        },
      });
      openWorkingDiff();
    },
    [gitStore, openWorkingDiff, selectedTaskId],
  );

  /** `Branch diff`: the whole branch against its base, in the center workbench. */
  const openBranchDiff = useCallback(() => {
    if (!selectedTaskId) return;
    centerTabs.openBranchDiff(selectedTaskId);
    showCenterTool();
  }, [centerTabs, selectedTaskId, showCenterTool]);

  /** Persists base, commit or file changes made inside the `Branch Diff` tab. */
  const updateBranchDiff = useCallback(
    (partial: Partial<BranchDiffTarget>) => {
      if (!selectedTaskId) return;
      centerTabs.updateBranchDiff(selectedTaskId, partial);
    },
    [centerTabs, selectedTaskId],
  );

  /** The git graph, optionally focused on a range, a ref or one commit. */
  const openGraph = useCallback(
    (focus?: GraphFocus) => {
      if (!selectedTaskId) return;
      centerTabs.openGraph(selectedTaskId, focus);
      showCenterTool();
    },
    [centerTabs, selectedTaskId, showCenterTool],
  );

  /** Shows the `Database` section of the right column: connections and open query tabs. */
  const showDatabasePanel = useCallback(() => {
    rightLayout.openPanel();
    setRightTab('database');
  }, [rightLayout, setRightTab]);

  /** Opens a new empty query tab and shows it in the center Database surface. */
  const newQuery = useCallback(() => {
    if (!selectedTaskId) return;
    dbQueryTabs.open();
    centerTabs.openDatabase(selectedTaskId);
    showCenterTool();
  }, [centerTabs, selectedTaskId, showCenterTool]);

  /** Brings one query tab to the center Database surface of the current task. */
  const openQueryTab = useCallback(
    (tabId: string) => {
      if (!selectedTaskId) return;
      dbQueryTabs.setActive(tabId);
      centerTabs.openDatabase(selectedTaskId);
      showCenterTool();
    },
    [centerTabs, selectedTaskId, showCenterTool],
  );

  /** `×` on a query tab: main cancels the query, rolls back and closes the session. */
  const closeQueryTab = useCallback(
    (tabId: string) => {
      const next = dbQueryTabs.close(tabId);
      dbTabs.closeTab(tabId);
      // Only the selected task loses its centre tab; the other tasks keep their
      // `Database` tool tab, which then shows the `No open query` placeholder.
      if (next === null && selectedTaskId) centerTabs.closeCenterTab(selectedTaskId, 'database');
    },
    [centerTabs, selectedTaskId],
  );

  /** A read-only comparison of two revisions, in the center patch. */
  const openCompareDiff = useCallback(
    (target: CompareDiffTarget) => {
      if (!selectedTaskId) return;
      centerTabs.openCompareDiff(selectedTaskId, target);
      showCenterTool();
    },
    [centerTabs, selectedTaskId, showCenterTool],
  );

  /** One commit's patch in the center, read-only; a file or the whole commit. */
  const openHistoryDiff = useCallback(
    (target: HistoryDiffTarget) => {
      if (!selectedTaskId) return;
      centerTabs.openHistoryDiff(selectedTaskId, target);
      showCenterTool();
    },
    [centerTabs, selectedTaskId, showCenterTool],
  );

  /** `Back to graph`: the graph tab is still open, so it takes the center. */
  const backToGraph = useCallback(() => {
    if (!selectedTaskId) return;
    centerTabs.backToGraph(selectedTaskId);
    showCenterTool();
  }, [centerTabs, selectedTaskId, showCenterTool]);

  const openFilePreview = useCallback(
    (target: FilePreviewTarget) => {
      if (!selectedTaskId) return;
      centerTabs.openFilePreview(selectedTaskId, target);
      showCenterTool();
    },
    [centerTabs, selectedTaskId, showCenterTool],
  );

  /** Stamps repeated jumps to the same file and line so the preview re-scrolls. */
  const fileJumpNonce = useRef(0);

  /**
   * Opens a file from a diff view and positions the right `Files` tree on it.
   * When the right panel is a narrow drawer it stays closed so the opened file
   * stays visible; when it is a docked column it switches to `Files` and opens.
   */
  const openFileFromDiff = useCallback(
    (target: FilePreviewTarget) => {
      if (!selectedTaskId) return;
      filesViewActions.revealFile(selectedTaskId, target.path, target.ref ?? null);
      setRightTab('files');
      if (!rightLayout.narrow) rightLayout.openPanel();
      const nextTarget: FilePreviewTarget =
        target.line !== undefined && target.line !== null
          ? { ...target, lineNonce: (fileJumpNonce.current += 1) }
          : target;
      centerTabs.openFilePreview(selectedTaskId, nextTarget);
      showCenterTool();
    },
    [centerTabs, rightLayout, selectedTaskId, setRightTab, showCenterTool],
  );

  /**
   * Ctrl+click on a `path:line` reference in a terminal: resolve it against the
   * selected task's files and open the match at that line.
   */
  const openFileReference = useCallback(
    async (reference: string): Promise<void> => {
      const taskId = selectedTaskId;
      if (!taskId) return;
      const parsed = parseFileReference(reference);
      if (!parsed) return;
      try {
        const listing =
          filesViewActions.getCachedListing(taskId, null) ??
          (await client.invoke('files.list', { taskId }));
        const match = resolveWorkspacePath(
          parsed.path,
          listing.files.map((file) => file.path),
        );
        if (match.kind === 'missing') {
          notify('warn', `${parsed.path} was not found in this workspace`);
          return;
        }
        if (match.kind === 'ambiguous') {
          notify(
            'warn',
            `${parsed.path} matches ${match.candidates.length} files — open the file from the Files panel`,
          );
          return;
        }
        openFileFromDiff({ path: match.path, ref: null, line: parsed.line });
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, openFileFromDiff, selectedTaskId],
  );

  /**
   * A conflict row of `Source Control` opens its own editor, never the unstaged
   * patch: the patch would show markers as text with no way to resolve them.
   */
  const openConflict = useCallback(
    (path: string) => {
      if (!selectedTaskId) return;
      centerTabs.openConflict(selectedTaskId, path);
      showCenterTool();
    },
    [centerTabs, selectedTaskId, showCenterTool],
  );

  /**
   * `Inspect branch…`: the graph opens with the ref picker focused, so the user
   * chooses a branch without checking anything out.
   */
  const inspectBranch = useCallback(() => {
    setGraphPickerNonce((nonce) => nonce + 1);
    openGraph();
  }, [openGraph]);

  const graphActions = useMemo<GraphActions>(
    () => ({
      onScope: (scope) => {
        if (selectedTaskId) centerTabs.openGraph(selectedTaskId, { scope });
      },
      onOpenRef: (ref) => {
        if (selectedTaskId) centerTabs.openGraph(selectedTaskId, { ref });
      },
      onSelectCommit: (hash) => {
        if (selectedTaskId) centerTabs.openGraph(selectedTaskId, { commitHash: hash });
      },
      onSelection: (selection) => {
        if (selectedTaskId) centerTabs.setCommitSelection(selectedTaskId, selection);
      },
      onOpenCommitDiff: (hash, path = null, oldPath = null, commitHashes) => {
        if (!selectedTaskId) return;
        centerTabs.openHistoryDiff(
          selectedTaskId,
          { hash, path, oldPath, commitHashes },
          { fromGraph: true },
        );
        showCenterTool();
      },
      onCompareWithHead: (ref) => openCompareDiff({ base: 'HEAD', head: ref, path: null }),
      onBrowseFiles: (ref) => {
        // The `Files` panel reads the revision from the shared store, so setting
        // it and showing the panel is the whole handoff; no checkout happens.
        if (selectedTaskId) filesViewActions.setInspectedRef(selectedTaskId, ref);
        setRightTab('files');
        rightLayout.openPanel();
      },
      onNewTaskFromRef: (ref) => {
        if (selectedTask) openNewTask(selectedTask.projectId, ref);
      },
      onOpenConflict: openConflict,
    }),
    [
      centerTabs,
      openCompareDiff,
      openConflict,
      openNewTask,
      rightLayout,
      selectedTask,
      selectedTaskId,
      setRightTab,
      showCenterTool,
    ],
  );

  const paletteCommands = usePaletteCommands({
    client,
    notify,
    tasks,
    projects,
    sessions,
    selectedTask,
    selectedProject,
    selectedSession,
    selectedSessions,
    selectedSessionId,
    visibleHarnesses,
    resumableHarnesses,
    currentBranch,
    updateStatus,
    leftLayout,
    rightLayout,
    setRightTab,
    setArchiveOpen,
    setSettingsOpen,
    openUsageStats: () => setUsageStatsOpen(true),
    setPaletteOpen,
    setRenameNonce,
    setRenameSessionNonce,
    setRevealNonce,
    bumpGit,
    selectTask,
    selectSession,
    startSession,
    stopSession,
    resumeSession,
    openNewTask,
    addProject,
    rescanWorktrees,
    updateTask,
    archiveTask,
    setupTask,
    openWholeDiff,
    openBranchDiff,
    openGraph,
    newQuery,
    inspectBranch,
    pluginCommands,
    onRunPluginCommand: (extensionId, command) => void runPluginCommand(extensionId, command),
  });

  // The Database tab's sessions live in the main process: the store reads them
  // through this client even while the panel is unmounted.
  useEffect(() => {
    dbTabs.attach(client);
    // main keeps the server sessions across a renderer reload: the query tabs
    // it still knows come back, with whatever ran in them.
    client
      .invoke('db.sessions.list', {})
      .then((sessions) => {
        for (const summary of sessions) {
          dbQueryTabs.adopt(summary.tabId);
          dbTabs.adoptSession(summary);
        }
      })
      .catch(() => undefined);
    return () => dbTabs.attach(null);
  }, [client]);

  useEffect(() => {
    return client.on((event) => {
      switch (event.type) {
        case 'db:session':
        case 'db:query:done':
          dbTabs.handleEvent(event);
          return;
        case 'session:data':
          eventSessionData(event);
          return;
        case 'session:attention':
          if (
            viewingSessionIdRef.current !== event.sessionId ||
            !document.hasFocus() ||
            document.hidden
          ) {
            setUnread((prev) => (prev[event.sessionId] ? prev : { ...prev, [event.sessionId]: 1 }));
          }
          return;
        case 'session:sending':
          sessionSending.setServerSending(event.sessionId, event.active);
          return;
        case 'session:reset':
          sessionSending.clear(event.sessionId);
          emitSessionReset(event.sessionId);
          return;
        case 'session:status': {
          const session = event.session;
          const previous = sessionStatusRef.current.get(session.id);
          sessionStatusRef.current.set(session.id, session.status);
          setSessionState((prev) => upsertSession(prev, session));

          const ended = session.status === 'exited' || session.status === 'failed';
          if (ended) sessionSending.clear(session.id);
          const wasLive = previous !== undefined && isLiveSessionStatus(previous);
          // A session that just appeared or just finished changes what the saved
          // conversations list of its task shows, so the cached list is stale.
          if ((ended && wasLive) || previous === undefined) {
            harnessHistoryCache.invalidate(session.taskId);
          }
          if (ended && wasLive) {
            const effect = sessionEndEffect({
              session,
              task: tasksRef.current.find((task) => task.id === session.taskId) ?? null,
              viewingSessionId: viewingSessionIdRef.current,
              focused: document.hasFocus() && !document.hidden,
            });
            if (effect.markUnread) {
              setUnread((prev) => ({
                ...prev,
                [session.id]: (prev[session.id] ?? 0) + 1,
              }));
            }
            if (effect.notification) {
              void client
                .invoke('notifications.show', {
                  ...effect.notification,
                  sessionId: session.id,
                })
                .catch(() => {});
            }
          }
          // An agent that starts waiting for an answer or finishes a turn
          // raises a toast while the window is in the background. The unread
          // badge comes from the `session:attention` event, so the card keeps
          // saying `needs_input` / `ready` even after the user reads it.
          if (
            (session.status === 'needs_input' || session.status === 'ready') &&
            previous !== session.status
          ) {
            // Same policy as `sessionEndEffect`: a focused window never raises
            // an OS toast, because the card and the tab already say it.
            const attention = sessionAttentionEffect({
              session,
              task: tasksRef.current.find((task) => task.id === session.taskId) ?? null,
              focused: document.hasFocus() && !document.hidden,
            });
            if (attention) {
              void client
                .invoke('notifications.show', {
                  ...attention,
                  sessionId: session.id,
                })
                .catch(() => {});
            }
          }
          return;
        }
        case 'task:updated':
          setTasks((prev) => upsert(prev, event.task));
          return;
        case 'project:updated':
          setProjects((prev) => upsert(prev, event.project));
          return;
        case 'task:progress':
          setOperations((prev) => applyOperationProgress(prev, event));
          return;
        case 'task:operation':
          setOperations((prev) => settleOperation(prev, event.operationId));
          // A cancelled operation that had already created its task removes it
          // again; the row goes away with the worktree.
          if (event.state === 'aborted' && event.taskId) {
            const taskId = event.taskId;
            setTasks((prev) => prev.filter((task) => task.id !== taskId));
            forgetTaskViews(
              {
                git: gitStore,
                center: centerTabs,
                files: filesViewActions,
                graph: graphMemory,
                history: harnessHistoryCache,
                drafts: diffDrafts,
                diffCache,
                rightPanel: rightPanelActions,
                conflicts: conflictDrafts,
              },
              taskId,
            );
            // The task is gone, so its git revision counter goes with it.
            gitVersions.forget(taskId);
          }
          return;
        case 'git:changed':
          // Changes are reported per task: watching every workspace must not
          // refetch the panels of the task the user is looking at. The store
          // marks the task stale and coalesces the reload; the version keeps the
          // panel's own refresh working unchanged. A bump for a task that is not
          // selected only touches the version store, so the shell does not
          // re-render for a change the user cannot see.
          diffDrafts.invalidateTask(event.taskId);
          diffCache.invalidateTask(event.taskId);
          gitStore.invalidate(event.taskId);
          gitVersions.bump(event.taskId);
          return;
        case 'notification':
          notify(event.level, event.message);
          return;
        case 'notification:activated':
          if (event.sessionId) setActivateSessionId(event.sessionId);
          return;
        case 'updates:status':
          setUpdateStatus(event.status);
          return;
        case 'extensions:changed':
          // Installing, toggling or removing a package changes the themes the
          // Appearance and Terminal pickers may offer, and the slots the plugin
          // host contributes.
          void refreshExtensions();
          void refreshPlugins();
          return;
        case 'plugins:updated':
          // The plugin host re-sends its whole slot state: panels, status bar
          // items and commands always come from one consistent snapshot. The
          // slices live in a store of their own, so only the readers of a slice
          // that actually changed identity re-render.
          pluginSnapshot.set(event.snapshot);
          return;
        default:
          return;
      }
    });
  }, [
    centerTabs,
    client,
    gitStore,
    gitVersions,
    notify,
    refreshExtensions,
    refreshPlugins,
    sessionStatusRef,
    setActivateSessionId,
    setOperations,
    setProjects,
    setSessionState,
    setTasks,
    setUpdateStatus,
    viewingSessionIdRef,
    setUnread,
    tasksRef,
  ]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Shortcut actions are read from a ref: the listener is registered once, yet
  // it always sees the current tab, task and modal state.
  const shortcutsRef = useRef({
    openPalette,
    focusTerminal,
    cycleRegion,
    toggleLeftPanel: leftLayout.toggle,
    modalOpen: false,
    selectedProjectId: selectedProject?.id ?? null,
    selectedSessionId,
    terminalVisible: centerState.active === 'terminal',
    tabs: selectedSessions,
    closeSession,
    selectSession,
    openNewTask,
  });
  shortcutsRef.current = {
    openPalette,
    focusTerminal,
    cycleRegion,
    toggleLeftPanel: leftLayout.toggle,
    // Any dialog owns the keyboard while it is on screen, and so does the
    // update overlay: nothing may be started behind it.
    modalOpen:
      settingsOpen ||
      paletteOpen ||
      updateStatus?.state === 'installing' ||
      Boolean(newTaskProjectId) ||
      Boolean(deleteTaskTarget) ||
      Boolean(removeProjectTarget) ||
      Boolean(projectSettingsTarget) ||
      Boolean(importProjects),
    selectedProjectId: selectedProject?.id ?? null,
    selectedSessionId,
    terminalVisible: centerState.active === 'terminal',
    tabs: selectedSessions,
    closeSession,
    selectSession,
    openNewTask,
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // The terminal owns its shell bindings: Ctrl+N and Ctrl+W stay with the
      // PTY while focus is inside xterm (see shortcuts.ts).
      const terminalFocused = Boolean(
        (document.activeElement as HTMLElement | null)?.closest('.terminal-view'),
      );
      const shortcut = resolveShortcut(event, { terminalFocused });
      if (!shortcut) return;
      const actions = shortcutsRef.current;

      if (shortcut === 'palette') {
        event.preventDefault();
        actions.openPalette();
        return;
      }
      // Every other shortcut belongs to the app only while no modal owns the
      // keyboard.
      if (actions.modalOpen) return;

      switch (shortcut) {
        case 'toggle-left-panel':
          event.preventDefault();
          actions.toggleLeftPanel();
          return;
        case 'new-task':
          if (!actions.selectedProjectId) return;
          event.preventDefault();
          actions.openNewTask(actions.selectedProjectId);
          return;
        case 'close-tab': {
          const session = actions.tabs.find(
            (candidate) => candidate.id === actions.selectedSessionId,
          );
          if (!session) return;
          event.preventDefault();
          void actions.closeSession(session);
          return;
        }
        case 'next-tab':
        case 'previous-tab': {
          if (actions.tabs.length < 2) return;
          event.preventDefault();
          const step = shortcut === 'next-tab' ? 1 : -1;
          const index = actions.tabs.findIndex(
            (candidate) => candidate.id === actions.selectedSessionId,
          );
          const next = actions.tabs[(index + step + actions.tabs.length) % actions.tabs.length];
          if (next) actions.selectSession(next.id);
          return;
        }
        case 'focus-terminal':
          event.preventDefault();
          actions.focusTerminal();
          return;
        case 'next-region':
        case 'previous-region':
          event.preventDefault();
          actions.cycleRegion(shortcut === 'next-region' ? 1 : -1);
          return;
        case 'tab-1':
        case 'tab-2':
        case 'tab-3':
        case 'tab-4':
        case 'tab-5':
        case 'tab-6':
        case 'tab-7':
        case 'tab-8':
        case 'tab-9': {
          const index = Number(shortcut.slice(4)) - 1;
          const target = actions.tabs[index];
          if (!target) return;
          event.preventDefault();
          actions.selectSession(target.id);
          return;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Coming back to the window (Alt+Tab, a taskbar click) hands
  // the caret back to the terminal the user was typing in. The surface is never
  // switched here: a tool tab keeps the center, and only a terminal that is
  // already on screen may take the focus.
  useEffect(() => {
    /**
     * Whether the terminal may take the keyboard right now, read fresh from the
     * DOM: the window `focus` event and the focus of the control the user
     * clicked arrive in an order the app does not control.
     */
    const focusWantedNow = (): boolean => {
      const actions = shortcutsRef.current;
      const element = document.activeElement as HTMLElement | null;
      const insideTerminal = Boolean(element?.closest('.terminal-view'));
      // xterm keeps its input in a `<textarea>`: that one is the terminal, not
      // a control that owns the keyboard.
      const helperTextarea = element?.classList.contains('xterm-helper-textarea') ?? false;
      const editable =
        !helperTextarea &&
        Boolean(element?.closest('input, textarea, select, [contenteditable], .cm-editor'));
      return shouldAutoFocusTerminal({
        terminalVisible: actions.terminalVisible,
        hasSelectedSession: actions.selectedSessionId !== null,
        // A dialog owns the keyboard while it is up, including the ones the
        // center renders itself with a bare `.modal-overlay`.
        modalOpen: actions.modalOpen || document.querySelector('.modal-overlay') !== null,
        activeElementTag: element?.tagName ?? null,
        activeElementEditable: editable,
        insideTerminal,
      });
    };

    const onWindowFocus = () => {
      if (document.hidden || !focusWantedNow()) return;
      requestAnimationFrame(() => {
        // Clicking straight into a field of another window: the window `focus`
        // can fire before that click lands. Re-read the DOM a frame later, so a
        // search box or a commit message box that just took the keyboard keeps
        // it, while an Alt+Tab into the app still ends up in the terminal.
        if (document.hidden || !focusWantedNow()) return;
        const view = document.querySelector<HTMLElement>('.terminal-view.active');
        const target = view?.querySelector<HTMLElement>('.xterm-helper-textarea') ?? view ?? null;
        target?.focus();
      });
    };
    window.addEventListener('focus', onWindowFocus);
    return () => window.removeEventListener('focus', onWindowFocus);
  }, []);

  // The dialog is memoized: a fresh arrow per shell render would re-render the
  // whole settings tree on every git status tick or session status change.
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const handleSettingsSaved = useCallback(
    (nextSettings: AppSettings) => {
      setSettings(nextSettings);
      applyAppearance(nextSettings, activeExtensionThemes);
      setSettingsOpen(false);
      notify('info', 'Settings saved');
      void refreshHarnesses();
      void refreshExtensions();
    },
    [activeExtensionThemes, notify, refreshExtensions, refreshHarnesses, setSettings],
  );

  if (loading) {
    return <BootSkeleton />;
  }

  if (loadError) {
    return (
      <FatalScreen
        title="Nest could not start"
        message={loadError}
        hint="Check that the data directory is readable and that another copy of Nest is not holding the database."
        actionLabel="Try again"
        onAction={() => void loadInitial()}
      />
    );
  }

  return (
    <div className="app">
      <header className="titlebar">
        <div className="breadcrumb">
          {selectedProject ? (
            <>
              <span className="crumb">{selectedProject.name}</span>
              <span className="crumb-sep">/</span>
            </>
          ) : null}
          <span className="crumb current">
            {selectedTask
              ? selectedTask.kind === 'checkout'
                ? 'main checkout'
                : selectedTask.title
              : 'no task'}
          </span>
        </div>

        <div className="titlebar-actions">
          {selectedTask ? (
            <Badge tone={selectedTask.kind === 'checkout' ? 'accent' : 'neutral'}>
              {currentBranch ?? '—'}
            </Badge>
          ) : null}
          <IconButton label="Settings" title="Settings" onClick={() => setSettingsOpen(true)}>
            <GearIcon size={14} />
          </IconButton>
        </div>
      </header>

      <main
        className={[
          'columns',
          rightLayout.narrow ? 'columns-narrow' : '',
          leftLayout.narrow ? 'columns-left-narrow' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{
          gridTemplateColumns: `${
            leftLayout.open && !leftLayout.drawer
              ? `${leftLayout.width}px`
              : `${LEFT_PANEL_RAIL_WIDTH}px`
          } minmax(0, 1fr) ${
            rightLayout.open && !rightLayout.narrow
              ? `${rightLayout.width}px`
              : `${RIGHT_PANEL_RAIL_WIDTH}px`
          }`,
        }}
      >
        <Sidebar
          projects={projects}
          projectBaseChecks={projectBaseChecks}
          roots={roots}
          tasks={tasks}
          sessions={sessions}
          harnesses={visibleHarnesses}
          selectedTaskId={selectedTaskId}
          selectedSessionId={selectedSessionId}
          unread={unread}
          operations={operations}
          removingTasks={removingTasks}
          startFailures={startFailures}
          open={leftLayout.open}
          drawer={leftLayout.drawer}
          width={leftLayout.width}
          onWidthChange={leftLayout.setWidth}
          onClose={leftLayout.close}
          onOpenPanel={leftLayout.openPanel}
          archiveOpen={archiveOpen}
          onSetArchiveOpen={setArchiveOpen}
          renameNonce={renameNonce}
          revealNonce={revealNonce}
          onSelectTask={selectTask}
          onSelectSession={(session) => selectSession(session.id)}
          onStartSession={(taskId, harnessId) => void startSession(harnessId, taskId)}
          onStopTaskSessions={(task) => void stopTaskSessions(task)}
          onRetryStart={(taskId, harnessId) => void retryStartInTask(taskId, harnessId)}
          onAbortOperation={abortOperation}
          onAddProject={() => void addProject()}
          onAddProjectPath={(path) => void addProjectPath(path)}
          onOpenCheckout={(projectId) => void openCheckout(projectId)}
          onRescanWorktrees={(projectId) => void rescanWorktrees(projectId)}
          onUpdateProject={(project, patch) => void updateProject(project, patch)}
          onOpenProjectSettings={(project) => {
            setProjectSettingsError(null);
            setProjectSettingsTarget(project);
          }}
          onRemoveProject={setRemoveProjectTarget}
          onRevealProject={(project) =>
            void client.invoke('projects.reveal', { projectId: project.id }).catch((error) => {
              notify('error', errorMessage(error));
            })
          }
          onReorderProjects={reorderProjects}
          onRemoveRoot={(rootIds, label) => void removeRoot(rootIds, label)}
          onNewTask={openNewTask}
          onUpdateTask={(task, patch) => void updateTask(task, patch)}
          onReorderTasks={reorderTasks}
          onArchiveTask={(task) => void archiveTask(task)}
          onArchiveTasks={(targets) => void archiveTasks(targets)}
          onSetupTask={(task) => void setupTask(task)}
          onRestoreTask={(task) => void restoreTask(task)}
          onDeleteTask={setDeleteTaskTarget}
          onCleanUpArchived={(targets) => void cleanUpArchived(targets)}
          onCleanUpMerged={(targets) => void cleanUpMerged(targets)}
          onRevealTask={revealTask}
          onCopyText={copyText}
          onNotify={notify}
        />

        <CenterPane
          client={client}
          task={selectedTask}
          hasProjects={projects.length > 0}
          sessions={selectedSessions}
          allSessions={sessions}
          selectedSessionId={selectedSessionId}
          sendingSessionIds={sendingSessionIds}
          unread={unread}
          harnesses={visibleHarnesses}
          allHarnessesDisabled={allHarnessesDisabled}
          terminal={settings?.terminal ?? DEFAULT_TERMINAL_PREFERENCES}
          terminalTheme={resolvedTerminalTheme}
          busy={busy}
          newSessionDefault={settings?.newSessionDefault ?? 'ask'}
          resumableHarnesses={resumableHarnesses}
          refreshKey={gitVersion}
          center={centerState}
          graphPickerNonce={graphPickerNonce}
          dbTabId={dbTabId}
          onNewQuery={newQuery}
          onOpenDatabasePanel={showDatabasePanel}
          onShowDatabase={showDatabasePanel}
          onDbDescribeChange={onDbDescribeChange}
          onSelectSession={selectSessionTab}
          onStart={(harnessId) => void startSession(harnessId)}
          onCloseSession={(session) => void closeSession(session)}
          onRenameSession={(session, title) => void renameSession(session, title)}
          renameSessionNonce={renameSessionNonce}
          onReorderSessions={(sessionIds) => void reorderSessions(sessionIds)}
          onResume={resumeSessionAction}
          onNewSession={restartSessionAction}
          onError={reportError}
          onOpenPalette={openPalette}
          onOpenSettings={() => setSettingsOpen(true)}
          onAddProject={() => void addProject()}
          onGitChanged={bumpGit}
          onNotify={notify}
          onActivateSurface={activateCenterSurface}
          onCloseTab={(tab) => {
            if (!selectedTaskId) return;
            centerTabs.closeCenterTab(selectedTaskId, tab);
          }}
          onBackToGraph={backToGraph}
          onOpenHistoryDiff={openHistoryDiff}
          onUpdateBranchDiff={updateBranchDiff}
          onOpenFile={openFileFromDiff}
          onOpenWorkingNote={openWorkingNote}
          onOpenConversation={(taskId, conversation) => void openConversation(taskId, conversation)}
          onOpenDiff={openWholeDiff}
          onOpenGraph={() => openGraph()}
          onOpenFileReference={(reference) => void openFileReference(reference)}
          graph={graphActions}
        />

        <RightPanel
          client={client}
          harnesses={visibleHarnesses}
          sessionBusy={busy}
          onOpenConversation={openConversation}
          task={selectedTask}
          sessions={selectedSessions}
          selectedSessionId={selectedSessionId}
          tab={rightTab}
          onTabChange={setRightTab}
          refreshKey={gitVersion}
          onGitChanged={bumpGit}
          onNotify={notify}
          changeCount={changeCount}
          open={rightLayout.open}
          drawer={rightLayout.drawer}
          width={rightLayout.width}
          onWidthChange={rightLayout.setWidth}
          onClose={rightLayout.close}
          onOpenPanel={rightLayout.openPanel}
          onOpenWorkingDiff={openWorkingDiff}
          onOpenWholeDiff={openWholeDiff}
          onOpenBranchDiff={openBranchDiff}
          onOpenGraph={openGraph}
          onOpenCompareDiff={openCompareDiff}
          onOpenFile={openFilePreview}
          activeFile={centerState.active === 'file' ? centerState.fileTarget : null}
          onOpenConflict={openConflict}
          onNewQuery={newQuery}
          onOpenQuery={openQueryTab}
          onCloseQuery={closeQueryTab}
          newSessionDefault={settings?.newSessionDefault ?? 'ask'}
          onSelectSession={selectSessionTab}
          onStartSession={(harnessId) => void startSession(harnessId)}
          onActivateSurface={activateCenterSurface}
          pluginPanels={pluginPanels}
          onRunPluginCommand={runPluginCommand}
          onPluginPanelVisibility={reportPluginPanelVisibility}
        />
      </main>

      <StatusBar
        currentBranch={currentBranch}
        task={selectedTask}
        sessions={selectedSessions}
        info={info}
        updateStatus={updateStatus}
        pluginItems={pluginStatusBarItems}
        usage={usage}
        usageLoading={usageLoading}
        onRefreshUsage={refreshUsage}
        onOpenGraph={() => openGraph()}
        onOpenSessions={() => {
          setRightTab('sessions');
          rightLayout.openPanel();
        }}
        onCopyBranch={(branch) => copyText(branch, 'Branch name')}
        onOpenBranches={() => {
          setRightTab('branches');
          rightLayout.openPanel();
        }}
        onRevealWorkspace={() => {
          if (selectedTask) revealTask(selectedTask);
        }}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenUsageStats={() => setUsageStatsOpen(true)}
        onRunPluginCommand={runPluginStatusCommand}
        onOpenPluginPanel={openPluginPanel}
      />

      {newTaskProject ? (
        <Suspense fallback={null}>
          <NewTaskDialog
            client={client}
            project={newTaskProject}
            harnesses={visibleHarnesses}
            newSessionDefault={settings?.newSessionDefault ?? 'ask'}
            busy={newTaskBusy}
            step={newTaskStep}
            warning={newTaskWarning}
            error={newTaskError}
            retryStart={newTaskRetry}
            initialBaseRef={newTaskBaseRef}
            onCreate={(submission) => void createTask(submission)}
            onCancel={cancelNewTask}
            onClose={closeNewTask}
            onRetryStart={() => void retryNewTaskStart()}
          />
        </Suspense>
      ) : null}

      {settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsDialog
            client={client}
            extensions={extensions}
            activeExtensionThemes={activeExtensionThemes}
            safeMode={pluginSafeMode}
            onClose={closeSettings}
            onSaved={handleSettingsSaved}
          />
        </Suspense>
      ) : null}

      {usageStatsOpen ? (
        <Suspense fallback={null}>
          <UsageStatsDialog
            client={client}
            usage={usage}
            onClose={() => setUsageStatsOpen(false)}
          />
        </Suspense>
      ) : null}

      {deleteTaskTarget ? (
        <Suspense fallback={null}>
          <DeleteTaskDialog
            client={client}
            task={deleteTaskTarget}
            project={projects.find((project) => project.id === deleteTaskTarget.projectId) ?? null}
            onConfirm={(options) => void confirmDeleteTask(options)}
            onCancel={() => setDeleteTaskTarget(null)}
          />
        </Suspense>
      ) : null}

      {removeProjectTarget ? (
        <Suspense fallback={null}>
          <RemoveProjectDialog
            project={removeProjectTarget}
            busy={removeProjectBusy}
            onConfirm={() => void confirmRemoveProject()}
            onCancel={() => {
              if (!removeProjectBusy) setRemoveProjectTarget(null);
            }}
          />
        </Suspense>
      ) : null}

      {projectSettingsTarget ? (
        <Suspense fallback={null}>
          <ProjectSettingsDialog
            client={client}
            project={projectSettingsTarget}
            busy={projectSettingsBusy}
            error={projectSettingsError}
            onSave={(patch) => void saveProjectSettings(patch)}
            onCancel={() => {
              if (projectSettingsBusy) return;
              setProjectSettingsTarget(null);
              setProjectSettingsError(null);
            }}
          />
        </Suspense>
      ) : null}

      {importProjects ? (
        <Suspense fallback={null}>
          <ImportProjectsDialog
            state={importProjects}
            onConfirm={(selectedPaths) => void confirmImport(selectedPaths)}
            onAddEnclosing={() => void addEnclosingRepository()}
            onClose={closeImportDialog}
          />
        </Suspense>
      ) : null}

      {paletteOpen ? (
        <Suspense fallback={null}>
          <CommandPalette items={paletteCommands} onClose={() => setPaletteOpen(false)} />
        </Suspense>
      ) : null}

      <UpdateInstallOverlay status={updateStatus} />

      {toast ? (
        <div
          className={`toast toast-${toast.level}`}
          key={toast.id}
          data-testid="toast"
          role="status"
        >
          <span className="toast-message">{toast.message}</span>
          {toast.action ? (
            <button
              type="button"
              className="mini-btn toast-action"
              data-testid="toast-action"
              onClick={() => {
                const run = toast.action?.onClick;
                setToast(null);
                run?.();
              }}
            >
              {toast.action.label}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
