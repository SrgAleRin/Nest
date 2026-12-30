import { useCallback, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type {
  NestClient,
  Project,
  ProjectDiscoveryResult,
  ProjectImportResult,
  ProjectRoot,
  Task,
  TaskProgressStep,
} from '@nest/shared';
import { newId } from '@nest/shared';
import type { DeleteTaskOptions } from '../components/sidebar/DeleteTaskDialog';
import type { ProjectSettingsPatch } from '../components/sidebar/ProjectSettingsDialog';
import type { NewTaskSubmission } from '../components/NewTaskDialog';
import { startFailureMessage, taskToSelect, type StartFailure } from '../newTask';
import { arePathsEqual } from '../sidebarPaths';
import type { CenterTabsStore } from '../state/centerTabs';
import { forgetTaskViews } from '../state/centerTabs';
import { conflictDrafts } from '../state/conflictDrafts';
import { dbTabs } from '../state/dbTabsStore';
import { diffCache } from '../state/diffCache';
import { diffDrafts } from '../state/diffDrafts';
import { filesViewActions } from '../state/filesView';
import { graphMemory } from '../state/graphMemory';
import { harnessHistoryCache } from '../state/harnessHistoryCache';
import { rightPanelActions } from '../state/rightPanelState';
import type { GitSnapshotStore } from '../state/gitSnapshot';
import { rememberSession, type SessionTabs } from '../state/sessionTabs';
import { upsertSession, type SessionsState } from '../state/sessions';
import { settleOperation, startOperation, type TaskOperations } from '../state/taskOperations';
import { finishRemoval, isRemoving, startRemoval, type TaskRemovals } from '../state/taskRemovals';
import { errorMessage, shortPath, upsert } from '../utils';
import type { Notify } from './useAppBootstrap';

export interface TaskLifecycleDeps {
  client: NestClient;
  notify: Notify;
  projects: Project[];
  setProjects: Dispatch<SetStateAction<Project[]>>;
  roots: ProjectRoot[];
  setRoots: Dispatch<SetStateAction<ProjectRoot[]>>;
  setTasks: Dispatch<SetStateAction<Task[]>>;
  tasksRef: RefObject<Task[]>;
  selectedTaskId: string | null;
  setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
  setSessionState: Dispatch<SetStateAction<SessionsState>>;
  setSessionTabs: Dispatch<SetStateAction<SessionTabs>>;
  refreshAll: () => Promise<void>;
  gitStore: GitSnapshotStore;
  centerTabs: CenterTabsStore;
}

/** Which state the import dialog is in. */
export type ImportDialogMode = 'preview' | 'no-results' | 'partial' | 'linked-worktree';

/**
 * What the import dialog shows: the discovery preview, the explanation of a
 * folder without repositories, or the report of an import that skipped some
 * candidates. Cancelling any of them writes nothing.
 */
export interface ImportProjectsState {
  mode: ImportDialogMode;
  discovery: ProjectDiscoveryResult;
  /** Candidates the dialog starts with checked; the user may change them. */
  selectedPaths: string[];
  busy: boolean;
  error: string | null;
  /** Set in `partial` mode: what the import actually did. */
  result: ProjectImportResult | null;
}

/** Task and project mutations, plus the state of the dialogs that ask for them. */
export interface TaskLifecycle {
  // Creations in flight, keyed by the operation id the renderer generated. The
  // tree renders them as pending rows, so progress survives a closed dialog.
  operations: TaskOperations;
  setOperations: Dispatch<SetStateAction<TaskOperations>>;
  /** Failed start steps per task, so a closed dialog does not hide them. */
  startFailures: Record<string, StartFailure>;
  setStartFailures: Dispatch<SetStateAction<Record<string, StartFailure>>>;
  newTaskProjectId: string | null;
  newTaskProject: Project | null;
  newTaskBusy: boolean;
  newTaskError: string | null;
  /** The task exists but its harness did not start: retry without a new worktree. */
  newTaskRetry: { taskId: string; harnessId: string } | null;
  /** Branch the `New task` dialog starts from, when a branch inspector opened it. */
  newTaskBaseRef: string | null;
  newTaskStep: TaskProgressStep | null;
  /** Non-fatal problem of the current creation step, e.g. a stale base after a failed fetch. */
  newTaskWarning: string | null;
  deleteTaskTarget: Task | null;
  setDeleteTaskTarget: Dispatch<SetStateAction<Task | null>>;
  /** Worktree deletions in flight, keyed by task id; the tree shows a row. */
  removingTasks: TaskRemovals;
  setRemovingTasks: Dispatch<SetStateAction<TaskRemovals>>;
  removeProjectTarget: Project | null;
  setRemoveProjectTarget: Dispatch<SetStateAction<Project | null>>;
  removeProjectBusy: boolean;
  projectSettingsTarget: Project | null;
  setProjectSettingsTarget: Dispatch<SetStateAction<Project | null>>;
  projectSettingsBusy: boolean;
  projectSettingsError: string | null;
  setProjectSettingsError: Dispatch<SetStateAction<string | null>>;
  /** The composite-folder import dialog, or null while it is closed. */
  importProjects: ImportProjectsState | null;
  addProjectPath: (path: string) => Promise<void>;
  addProject: () => Promise<void>;
  confirmImport: (selectedPaths: string[]) => Promise<void>;
  addEnclosingRepository: () => Promise<void>;
  closeImportDialog: () => void;
  /** Registers the linked worktrees git reports, then reloads the tree. */
  rescanWorktrees: (projectId?: string) => Promise<void>;
  removeRoot: (rootIds: string[], label: string) => Promise<void>;
  confirmRemoveProject: () => Promise<void>;
  saveProjectSettings: (patch: ProjectSettingsPatch) => Promise<void>;
  openNewTask: (projectId: string, baseRef?: string | null) => void;
  closeNewTask: () => void;
  cancelNewTask: () => void;
  createTask: (submission: NewTaskSubmission) => Promise<void>;
  retryNewTaskStart: () => Promise<void>;
  retryStartInTask: (taskId: string, harnessId: string) => Promise<void>;
  confirmDeleteTask: (options: DeleteTaskOptions) => Promise<void>;
  selectTask: (taskId: string) => void;
  updateTask: (
    task: Task,
    patch: {
      title?: string;
      workflowStatus?: Task['workflowStatus'];
      pinned?: boolean;
      notes?: string | null;
      unread?: boolean;
    },
  ) => Promise<void>;
  archiveTask: (task: Task) => Promise<void>;
  /** Archives every active worktree in `targets`; the checkout never leaves. */
  archiveTasks: (targets: Task[]) => Promise<void>;
  setupTask: (task: Task) => Promise<void>;
  restoreTask: (task: Task) => Promise<void>;
  cleanUpArchived: (targets: Task[]) => Promise<void>;
  /** Removes the worktrees of `targets` that already merged and are clean. */
  cleanUpMerged: (targets: Task[]) => Promise<void>;
  reorderTasks: (taskIds: string[]) => void;
  reorderProjects: (projectIds: string[]) => void;
  updateProject: (project: Project, patch: { hidden?: boolean }) => Promise<void>;
  openCheckout: (projectId: string) => Promise<void>;
  revealTask: (task: Task) => void;
  copyText: (value: string, label: string) => void;
  abortOperation: (operationId: string) => void;
}

/**
 * The task to select once `removed` is gone: the checkout of the same project,
 * any sibling of it, any other checkout, or the first task left.
 */
function selectionAfterRemoval(remaining: Task[], removed: Task): string | null {
  return (
    remaining.find(
      (candidate) => candidate.projectId === removed.projectId && candidate.kind === 'checkout',
    )?.id ??
    remaining.find((candidate) => candidate.projectId === removed.projectId)?.id ??
    remaining.find((candidate) => candidate.kind === 'checkout')?.id ??
    remaining[0]?.id ??
    null
  );
}

/**
 * The task and project slice: every mutation of the workspace tree, the
 * creation dialog with its pending operation, and the removal, settings and
 * archive dialogs. The tree renders whatever these callbacks leave behind.
 */
export function useTaskLifecycle({
  client,
  notify,
  projects,
  setProjects,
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
}: TaskLifecycleDeps): TaskLifecycle {
  // Creations in flight, keyed by the operation id the renderer generated. The
  // tree renders them as pending rows, so progress survives a closed dialog.
  const [operations, setOperations] = useState<TaskOperations>([]);
  const [newTaskProjectId, setNewTaskProjectId] = useState<string | null>(null);
  const [newTaskBusy, setNewTaskBusy] = useState(false);
  const [newTaskError, setNewTaskError] = useState<string | null>(null);
  /** The task exists but its harness did not start: retry without a new worktree. */
  const [newTaskRetry, setNewTaskRetry] = useState<{ taskId: string; harnessId: string } | null>(
    null,
  );
  /** Failed start steps per task, so a closed dialog does not hide them. */
  const [startFailures, setStartFailures] = useState<Record<string, StartFailure>>({});
  const newTaskOperationRef = useRef<string | null>(null);
  const newTaskCancelledRef = useRef(false);
  const newTaskModalOpenRef = useRef(false);
  /** Branch the `New task` dialog starts from, when a branch inspector opened it. */
  const [newTaskBaseRef, setNewTaskBaseRef] = useState<string | null>(null);
  const [deleteTaskTarget, setDeleteTaskTarget] = useState<Task | null>(null);
  const [removingTasks, setRemovingTasks] = useState<TaskRemovals>({});
  const [removeProjectTarget, setRemoveProjectTarget] = useState<Project | null>(null);
  const [removeProjectBusy, setRemoveProjectBusy] = useState(false);
  const [projectSettingsTarget, setProjectSettingsTarget] = useState<Project | null>(null);
  const [projectSettingsBusy, setProjectSettingsBusy] = useState(false);
  const [projectSettingsError, setProjectSettingsError] = useState<string | null>(null);
  const [importProjects, setImportProjects] = useState<ImportProjectsState | null>(null);

  const newTaskProject = projects.find((project) => project.id === newTaskProjectId) ?? null;
  newTaskModalOpenRef.current = Boolean(newTaskProjectId);
  const newTaskStep = useMemo(() => {
    const operationId = newTaskOperationRef.current;
    if (!operationId) return null;
    return operations.find((operation) => operation.operationId === operationId)?.step ?? null;
  }, [operations]);
  const newTaskWarning = useMemo(() => {
    const operationId = newTaskOperationRef.current;
    if (!operationId) return null;
    return operations.find((operation) => operation.operationId === operationId)?.warning ?? null;
  }, [operations]);

  /** Selects the checkout of a project that is already registered. */
  const selectExistingCheckout = useCallback(
    async (projectId: string) => {
      const task = await client.invoke('tasks.openCheckout', { projectId });
      setTasks((prev) => upsert(prev, task));
      setSelectedTaskId(task.id);
      const project = projects.find((candidate) => candidate.id === projectId);
      notify('info', `${project?.name ?? 'That repository'} is already in Nest`);
    },
    [client, notify, projects, setSelectedTaskId, setTasks],
  );

  /**
   * Registers a folder: the picker, a dropped directory and the palette share
   * this path. Discovery decides whether the folder is one repository (added
   * straight away) or a composite root that needs a preview before any write.
   */
  const addProjectPath = useCallback(
    async (path: string) => {
      try {
        const discovery = await client.invoke('projects.discover', { path });

        // The picked folder is a linked worktree: it is adopted as a task of
        // the repository that owns it, never added as a project of its own.
        if (discovery.rootIsLinkedWorktree === true) {
          if (discovery.enclosingProjectId) {
            const task = await client.invoke('tasks.adoptWorktree', { path: discovery.rootPath });
            const alreadyInNest = tasksRef.current.some((candidate) => candidate.id === task.id);
            setTasks((prev) => upsert(prev, task));
            setSelectedTaskId(task.id);
            const project = projects.find((candidate) => candidate.id === task.projectId);
            if (alreadyInNest) {
              notify('info', 'That worktree is already in Nest');
            } else {
              notify('info', `Added worktree ${task.title} to ${project?.name ?? 'the project'}`);
            }
            return;
          }
          setImportProjects({
            mode: 'linked-worktree',
            discovery,
            selectedPaths: [],
            busy: false,
            error: null,
            result: null,
          });
          return;
        }

        const candidates = discovery.candidates;
        const first = candidates[0];

        const direct = candidates.length === 1 && first?.relativePath === '.' ? first : null;
        const projectPath = direct?.path ?? discovery.enclosingRepoPath;
        if (discovery.complete && projectPath) {
          const existingId = direct?.existingProjectId ?? discovery.enclosingProjectId;
          if (existingId) {
            await selectExistingCheckout(existingId);
            return;
          }
          const { project, checkout } = await client.invoke('projects.add', {
            path: projectPath,
          });
          setProjects((prev) => upsert(prev, project));
          setTasks((prev) => upsert(prev, checkout));
          setSelectedTaskId(checkout.id);
          const workspaces = await client.invoke('tasks.list', { projectId: project.id });
          setTasks((prev) => workspaces.reduce((list, task) => upsert(list, task), prev));
          notify('info', `Added ${project.name}`);
          return;
        }

        // Several repositories, a repository below the folder, or a scan that
        // could not finish: the user confirms the subset before anything lands.
        if (candidates.length > 0) {
          setImportProjects({
            mode: 'preview',
            discovery,
            selectedPaths: candidates
              .filter((candidate) => candidate.eligible && !candidate.alreadyAdded)
              .map((candidate) => candidate.path),
            busy: false,
            error: null,
            result: null,
          });
          return;
        }

        setImportProjects({
          mode: 'no-results',
          discovery,
          selectedPaths: [],
          busy: false,
          error: null,
          result: null,
        });
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [
      client,
      notify,
      projects,
      selectExistingCheckout,
      setProjects,
      setSelectedTaskId,
      setTasks,
      tasksRef,
    ],
  );

  const addProject = useCallback(async () => {
    try {
      const directory = await client.invoke('dialog.pickDirectory', {});
      if (!directory) return;
      await addProjectPath(directory);
    } catch (error) {
      notify('error', errorMessage(error));
    }
  }, [addProjectPath, client, notify]);

  /** Closes the import dialog without writing anything. */
  const closeImportDialog = useCallback(() => {
    setImportProjects((current) => (current?.busy ? current : null));
  }, []);

  /**
   * Registers the confirmed candidates of a composite root.
   *
   * The lists are refreshed once after the import, and the first newly added
   * repository in relative-path order is selected. A skipped candidate keeps
   * the dialog open so every failure stays visible.
   */
  const confirmImport = useCallback(
    async (selectedPaths: string[]) => {
      const current = importProjects;
      if (!current || current.busy) return;
      const discovery = current.discovery;
      setImportProjects({ ...current, busy: true, error: null });
      try {
        const result = await client.invoke('projects.import', {
          rootPath: discovery.rootPath,
          paths: selectedPaths,
          saveRoot: true,
        });
        await refreshAll();

        if (result.added.length > 0) {
          // Candidates are ordered by relative path, so the first match is the
          // repository the tree shows first.
          let checkoutId: string | null = null;
          for (const candidate of discovery.candidates) {
            const added = result.added.find((entry) => arePathsEqual(entry.path, candidate.path));
            if (added) {
              checkoutId = added.checkout.id;
              break;
            }
          }
          const next = checkoutId ?? result.added[0]?.checkout.id ?? null;
          if (next) setSelectedTaskId(next);
        }

        if (result.skipped.length > 0) {
          setImportProjects({ ...current, mode: 'partial', busy: false, result });
          return;
        }

        setImportProjects(null);
        const parts: string[] = [];
        if (result.added.length > 0) {
          parts.push(
            `imported ${result.added.length} ${
              result.added.length === 1 ? 'repository' : 'repositories'
            }`,
          );
        }
        if (result.existing.length > 0) {
          parts.push(`${result.existing.length} already in Nest`);
        }
        notify(
          'info',
          `${discovery.rootName}: ${parts.length > 0 ? parts.join(', ') : 'folder saved'}`,
        );
      } catch (error) {
        setImportProjects((prev) =>
          prev ? { ...prev, busy: false, error: errorMessage(error) } : prev,
        );
      }
    },
    [client, importProjects, notify, refreshAll, setSelectedTaskId],
  );

  /**
   * The no-results and linked-worktree dialogs offer the repository that
   * contains the folder. Adding it also registers its worktrees, so the one the
   * user picked is selected afterwards instead of being left unregistered.
   */
  const addEnclosingRepository = useCallback(async () => {
    const enclosing = importProjects?.discovery.enclosingRepoPath ?? null;
    if (!enclosing) return;
    const worktreePath = importProjects?.discovery.rootIsLinkedWorktree
      ? importProjects.discovery.rootPath
      : null;
    setImportProjects(null);
    await addProjectPath(enclosing);
    if (!worktreePath) return;
    try {
      const task = await client.invoke('tasks.adoptWorktree', { path: worktreePath });
      setTasks((prev) => upsert(prev, task));
      setSelectedTaskId(task.id);
    } catch (error) {
      // The repository is registered either way; a failed adopt is a toast.
      notify('error', errorMessage(error));
    }
  }, [addProjectPath, client, importProjects, notify, setSelectedTaskId, setTasks]);

  /** Registers worktrees created outside Nest, then reloads the tree. */
  const rescanWorktrees = useCallback(
    async (projectId?: string) => {
      try {
        const result = await client.invoke('tasks.syncWorktrees', projectId ? { projectId } : {});
        await refreshAll();
        notify('info', result.changed ? 'Found new worktrees' : 'No new worktrees');
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, refreshAll],
  );

  /**
   * Removes saved folder groupings only. Projects, tasks and the folders on
   * disk are untouched, so the tree falls back to plain repository rows.
   */
  const removeRoot = useCallback(
    async (rootIds: string[], _label: string) => {
      try {
        for (const rootId of rootIds) {
          await client.invoke('projects.removeRoot', { rootId });
        }
        setRoots((prev) => prev.filter((root) => !rootIds.includes(root.id)));
        notify('info', 'Removed folder grouping');
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setRoots],
  );

  /** Removal is asked for by a dialog, never by `window.confirm`. */
  const confirmRemoveProject = useCallback(async () => {
    const project = removeProjectTarget;
    if (!project) return;
    setRemoveProjectBusy(true);
    try {
      const removed = tasksRef.current.filter((task) => task.projectId === project.id);
      await client.invoke('projects.remove', { projectId: project.id });
      setProjects((prev) => prev.filter((candidate) => candidate.id !== project.id));
      // Every task of the project is gone, so its caches are dead weight.
      for (const task of removed) {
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
            db: dbTabs,
          },
          task.id,
        );
      }
      setRemoveProjectTarget(null);
      await refreshAll();
    } catch (error) {
      notify('error', errorMessage(error));
    } finally {
      setRemoveProjectBusy(false);
    }
  }, [
    centerTabs,
    client,
    gitStore,
    notify,
    refreshAll,
    removeProjectTarget,
    setProjects,
    tasksRef,
  ]);

  const saveProjectSettings = useCallback(
    async (patch: ProjectSettingsPatch) => {
      const project = projectSettingsTarget;
      if (!project) return;
      setProjectSettingsBusy(true);
      setProjectSettingsError(null);
      try {
        const updated = await client.invoke('projects.update', {
          projectId: project.id,
          name: patch.name,
          defaultBaseRef: patch.defaultBaseRef,
          setupScript: patch.setupScript,
        });
        setProjects((prev) => upsert(prev, updated));
        setProjectSettingsTarget(null);
        notify('info', 'Project settings saved');
      } catch (error) {
        setProjectSettingsError(errorMessage(error));
      } finally {
        setProjectSettingsBusy(false);
      }
    },
    [client, notify, projectSettingsTarget, setProjects],
  );

  /**
   * Opens the dialog for a project, clearing the state of a previous creation.
   * `baseRef` prefills the branch a new task starts from (a branch inspector
   * hands its own ref in), and is dropped when the dialog closes.
   */
  const openNewTask = useCallback(
    (projectId: string, baseRef: string | null = null) => {
      // Reopening while a creation runs keeps its progress (and its cancel).
      if (!newTaskBusy) {
        newTaskOperationRef.current = null;
        newTaskCancelledRef.current = false;
      }
      setNewTaskError(null);
      setNewTaskRetry(null);
      setNewTaskBaseRef(baseRef);
      setNewTaskProjectId(projectId);
    },
    [newTaskBusy],
  );

  /** Hides the dialog. A running creation keeps going and stays in the tree. */
  const closeNewTask = useCallback(() => {
    setNewTaskProjectId(null);
    setNewTaskError(null);
    setNewTaskRetry(null);
    setNewTaskBaseRef(null);
  }, []);

  /** Cancels the running creation in core, then closes. Never starts a session. */
  const cancelNewTask = useCallback(() => {
    const operationId = newTaskOperationRef.current;
    newTaskCancelledRef.current = true;
    setNewTaskProjectId(null);
    setNewTaskError(null);
    setNewTaskRetry(null);
    setNewTaskBusy(false);
    if (!operationId) return;
    setOperations((prev) => settleOperation(prev, operationId));
    void client
      .invoke('tasks.abort', { operationId })
      .then((result) => {
        if (result.aborted) notify('info', 'Task creation cancelled');
      })
      .catch(() => {
        // The operation already finished; its promise handles the outcome.
      });
  }, [client, notify]);

  const createTask = useCallback(
    async (submission: NewTaskSubmission) => {
      const project = newTaskProject;
      if (!project) return;
      setNewTaskError(null);
      setNewTaskRetry(null);

      if (submission.location === 'checkout') {
        try {
          const task = await client.invoke('tasks.openCheckout', { projectId: project.id });
          setTasks((prev) => upsert(prev, task));
          setSelectedTaskId(task.id);
          setNewTaskProjectId(null);
          notify('info', `Opened main checkout of ${shortPath(task.workspacePath, 48)}`);
        } catch (error) {
          setNewTaskError(errorMessage(error));
        }
        return;
      }

      const operationId = newId();
      // Focus must not be stolen: only a user still on the task they had when
      // they submitted gets the new one.
      const selectedAtSubmit = selectedTaskId;
      newTaskOperationRef.current = operationId;
      newTaskCancelledRef.current = false;
      setOperations((prev) =>
        startOperation(prev, {
          operationId,
          projectId: project.id,
          title: submission.title?.trim() || 'New task',
          step: null,
        }),
      );
      setNewTaskBusy(true);
      try {
        const task = await client.invoke('tasks.create', {
          projectId: project.id,
          title: submission.title ?? '',
          operationId,
          ...(submission.baseRef ? { baseRef: submission.baseRef } : {}),
          ...(submission.parentDir ? { parentDir: submission.parentDir } : {}),
          ...(submission.folderName ? { folderName: submission.folderName } : {}),
          ...(submission.branch ? { branch: submission.branch } : {}),
          ...(submission.reuseBranch ? { reuseBranch: true } : {}),
          ...(submission.setupScript !== undefined ? { setupScript: submission.setupScript } : {}),
        });
        // Cancelled meanwhile: core removed (or is removing) these artefacts, so
        // nothing is selected and no session is started.
        if (newTaskCancelledRef.current) return;

        setTasks((prev) => upsert(prev, task));
        setProjects((prev) =>
          prev.map((candidate) =>
            candidate.id === project.id && submission.setupScript !== undefined
              ? { ...candidate, setupScript: submission.setupScript || null }
              : candidate,
          ),
        );
        setSelectedTaskId((current) => taskToSelect(current, selectedAtSubmit, task.id));
        // A dialog still open shows the outcome itself; a background creation
        // gets an action so the user can jump to the task it just made.
        notify(
          task.setupError ? 'warn' : 'info',
          task.setupError
            ? `Created ${task.branch}, but setup failed: ${task.setupError}`
            : `Created ${task.branch} in ${shortPath(task.workspacePath, 48)}`,
          newTaskModalOpenRef.current
            ? undefined
            : { label: 'Open', onClick: () => setSelectedTaskId(task.id) },
        );

        const harnessId = submission.harnessId;
        if (!submission.start || !harnessId) {
          setNewTaskProjectId(null);
          return;
        }

        try {
          const session = await client.invoke('sessions.start', {
            taskId: task.id,
            harnessId,
            cols: 120,
            rows: 30,
          });
          setSessionState((prev) => upsertSession(prev, session));
          setSessionTabs((prev) => rememberSession(prev, task.id, session.id));
          setNewTaskProjectId(null);
        } catch (error) {
          // The worktree and the row stay: retrying must not create a second one.
          const message = `${task.branch} was created, but ${startFailureMessage(
            harnessId,
            errorMessage(error),
          )}`;
          setStartFailures((prev) => ({ ...prev, [task.id]: { harnessId, message } }));
          if (newTaskModalOpenRef.current) {
            setNewTaskError(message);
            setNewTaskRetry({ taskId: task.id, harnessId });
          } else {
            notify('error', message);
          }
        }
      } catch (error) {
        if (newTaskCancelledRef.current) return;
        const message = errorMessage(error);
        if (newTaskModalOpenRef.current) setNewTaskError(message);
        else notify('error', message);
      } finally {
        setNewTaskBusy(false);
      }
    },
    [
      client,
      newTaskProject,
      notify,
      selectedTaskId,
      setProjects,
      setSelectedTaskId,
      setSessionState,
      setSessionTabs,
      setTasks,
    ],
  );

  /** Retry of the start step only: the task and its worktree already exist. */
  const retryNewTaskStart = useCallback(async () => {
    const retry = newTaskRetry;
    if (!retry) return;
    setNewTaskBusy(true);
    try {
      const session = await client.invoke('sessions.start', {
        taskId: retry.taskId,
        harnessId: retry.harnessId,
        cols: 120,
        rows: 30,
      });
      setSessionState((prev) => upsertSession(prev, session));
      setSessionTabs((prev) => rememberSession(prev, retry.taskId, session.id));
      setStartFailures((prev) => {
        if (!(retry.taskId in prev)) return prev;
        const next = { ...prev };
        delete next[retry.taskId];
        return next;
      });
      setNewTaskRetry(null);
      setNewTaskError(null);
      setNewTaskProjectId(null);
    } catch (error) {
      setNewTaskError(startFailureMessage(retry.harnessId, errorMessage(error)));
    } finally {
      setNewTaskBusy(false);
    }
  }, [client, newTaskRetry, setSessionState, setSessionTabs]);

  /** Retry of the start step from the tree, with the dialog closed. */
  const retryStartInTask = useCallback(
    async (taskId: string, harnessId: string) => {
      try {
        const session = await client.invoke('sessions.start', {
          taskId,
          harnessId,
          cols: 120,
          rows: 30,
        });
        setSessionState((prev) => upsertSession(prev, session));
        setSessionTabs((prev) => rememberSession(prev, taskId, session.id));
        setStartFailures((prev) => {
          if (!(taskId in prev)) return prev;
          const next = { ...prev };
          delete next[taskId];
          return next;
        });
        setSelectedTaskId(taskId);
      } catch (error) {
        const message = startFailureMessage(harnessId, errorMessage(error));
        setStartFailures((prev) => ({ ...prev, [taskId]: { harnessId, message } }));
        notify('error', message);
      }
    },
    [client, notify, setSelectedTaskId, setSessionState, setSessionTabs],
  );

  /**
   * The deletion dialog already named what would be lost; this runs it in the
   * background. The dialog closes at once and the tree keeps a pending row for
   * the task until the removal settles, because git and the PTYs take a while.
   */
  const confirmDeleteTask = useCallback(
    async (options: DeleteTaskOptions) => {
      const task = deleteTaskTarget;
      if (!task) return;
      if (isRemoving(removingTasks, task.id)) return;

      setDeleteTaskTarget(null);
      setRemovingTasks((prev) => startRemoval(prev, task.id));
      try {
        await client.invoke('tasks.remove', {
          taskId: task.id,
          force: options.force,
          deleteBranch: options.deleteBranch,
        });
        setTasks((prev) => prev.filter((candidate) => candidate.id !== task.id));
        // The task's caches go with it: its git snapshot and its center state.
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
            db: dbTabs,
          },
          task.id,
        );
        setStartFailures((prev) => {
          if (!(task.id in prev)) return prev;
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
        await refreshAll();
        notify('info', `Deleted ${task.title}`);
      } catch (error) {
        // A change may have appeared between the dialog's status read and the
        // removal: the user decides again, with the force option spelled out.
        if (error instanceof Error && error.name === 'workspace_dirty') {
          setDeleteTaskTarget(task);
          notify('warn', 'The worktree changed since it was checked — confirm a force delete');
        } else {
          notify('error', errorMessage(error));
        }
      } finally {
        setRemovingTasks((prev) => finishRemoval(prev, task.id));
      }
    },
    [centerTabs, client, deleteTaskTarget, gitStore, notify, refreshAll, removingTasks, setTasks],
  );

  /** Selecting a workspace also clears the "new activity" flag it carries. */
  const selectTask = useCallback(
    (taskId: string) => {
      setSelectedTaskId(taskId);
      const task = tasksRef.current.find((candidate) => candidate.id === taskId);
      if (!task?.unread) return;
      setTasks((prev) =>
        prev.map((candidate) =>
          candidate.id === taskId ? { ...candidate, unread: false } : candidate,
        ),
      );
      void client
        .invoke('tasks.update', { taskId, unread: false })
        .then((updated) => setTasks((prev) => upsert(prev, updated)))
        .catch((error) => notify('error', errorMessage(error)));
    },
    [client, notify, setSelectedTaskId, setTasks, tasksRef],
  );

  /** One patch of a task row: the state answers first, the row confirms it. */
  const updateTask = useCallback(
    async (
      task: Task,
      patch: {
        title?: string;
        workflowStatus?: Task['workflowStatus'];
        pinned?: boolean;
        notes?: string | null;
        unread?: boolean;
      },
    ) => {
      setTasks((prev) =>
        prev.map((candidate) =>
          candidate.id === task.id ? { ...candidate, ...patch } : candidate,
        ),
      );
      try {
        const updated = await client.invoke('tasks.update', { taskId: task.id, ...patch });
        setTasks((prev) => upsert(prev, updated));
      } catch (error) {
        setTasks((prev) => upsert(prev, task));
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setTasks],
  );

  const archiveTask = useCallback(
    async (task: Task) => {
      try {
        const archived = await client.invoke('tasks.archive', { taskId: task.id });
        const remaining = tasksRef.current.filter(
          (candidate) => candidate.id !== task.id && candidate.status === 'active',
        );
        setTasks((prev) => upsert(prev, archived));
        setStartFailures((prev) => {
          if (!(task.id in prev)) return prev;
          const next = { ...prev };
          delete next[task.id];
          return next;
        });
        setSelectedTaskId((current) =>
          current !== task.id ? current : selectionAfterRemoval(remaining, task),
        );
        notify('info', `Archived ${task.title}`);
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setSelectedTaskId, setTasks, tasksRef],
  );

  /**
   * Bulk archive from the multi-selection: one request per active worktree,
   * one summary toast for all of them. The main checkout is never in `targets`
   * (the sidebar filters the selection), and a stray one would be skipped here.
   */
  const archiveTasks = useCallback(
    async (targets: Task[]) => {
      const worktrees = targets.filter(
        (task) => task.kind === 'worktree' && task.status === 'active',
      );
      if (worktrees.length === 0) return;
      let archived = 0;
      let failed = 0;
      const archivedIds = new Set<string>();
      for (const task of worktrees) {
        try {
          const result = await client.invoke('tasks.archive', { taskId: task.id });
          setTasks((prev) => upsert(prev, result));
          setStartFailures((prev) => {
            if (!(task.id in prev)) return prev;
            const next = { ...prev };
            delete next[task.id];
            return next;
          });
          // `tasksRef` is only as fresh as the last render, so the ids archived
          // in this loop are excluded by hand; otherwise the fallback could
          // pick a task that just left the active list.
          archivedIds.add(task.id);
          setSelectedTaskId((current) =>
            current !== task.id
              ? current
              : selectionAfterRemoval(
                  tasksRef.current.filter(
                    (candidate) =>
                      candidate.id !== task.id &&
                      candidate.status === 'active' &&
                      !archivedIds.has(candidate.id),
                  ),
                  task,
                ),
          );
          archived += 1;
        } catch {
          failed += 1;
        }
      }
      if (archived === 0) {
        notify('error', `Could not archive ${failed === 1 ? 'that workspace' : 'any workspace'}`);
        return;
      }
      notify('info', `Archived ${archived} workspace${archived === 1 ? '' : 's'}`);
    },
    [client, notify, setSelectedTaskId, setTasks, tasksRef],
  );

  /** Runs the project setup again in an existing worktree and reports how it went. */
  const setupTask = useCallback(
    async (task: Task) => {
      try {
        const updated = await client.invoke('tasks.setup', { taskId: task.id });
        setTasks((prev) => upsert(prev, updated));
        if (updated.setupError) notify('error', `Setup failed: ${updated.setupError}`);
        else notify('info', 'Setup finished');
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setTasks],
  );

  const restoreTask = useCallback(
    async (task: Task) => {
      try {
        const restored = await client.invoke('tasks.restore', { taskId: task.id });
        setTasks((prev) => upsert(prev, restored));
        setSelectedTaskId(restored.id);
        notify('info', `Restored ${restored.title}`);
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setSelectedTaskId, setTasks],
  );

  /**
   * Clean up of the archive: only worktrees that git reports clean are removed,
   * one after another, and the summary says how many were left alone.
   */
  const cleanUpArchived = useCallback(
    async (targets: Task[]) => {
      let removed = 0;
      let skipped = 0;
      for (const task of targets) {
        if (task.kind !== 'worktree') {
          skipped += 1;
          continue;
        }
        try {
          const status = await client.invoke('git.status', { taskId: task.id });
          if (status.files.length > 0 || status.ahead > 0) {
            skipped += 1;
            continue;
          }
        } catch {
          // A workspace whose status cannot be read is never cleaned up blindly.
          skipped += 1;
          continue;
        }
        try {
          await client.invoke('tasks.remove', {
            taskId: task.id,
            force: false,
            deleteBranch: false,
          });
          removed += 1;
          setTasks((prev) => prev.filter((candidate) => candidate.id !== task.id));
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
              db: dbTabs,
            },
            task.id,
          );
        } catch {
          skipped += 1;
        }
      }
      notify(
        skipped > 0 ? 'warn' : 'info',
        `Removed ${removed} archived workspace${removed === 1 ? '' : 's'}` +
          (skipped > 0 ? `, left ${skipped} untouched` : ''),
      );
    },
    [centerTabs, client, gitStore, notify, setTasks],
  );

  /**
   * Cleanup of merged worktrees: only a worktree that git still reports clean
   * and already merged is removed, one after another, and the toast says how
   * many were left alone because they carry work.
   */
  const cleanUpMerged = useCallback(
    async (targets: Task[]) => {
      const worktrees = targets.filter(
        (task) => task.kind === 'worktree' && task.status === 'active',
      );
      if (worktrees.length === 0) return;
      let removed = 0;
      let skipped = 0;
      const removedIds = new Set<string>();
      for (const task of worktrees) {
        try {
          const status = await client.invoke('git.status', { taskId: task.id });
          if (status.files.length !== 0 || status.mergedIntoBase !== true) {
            skipped += 1;
            continue;
          }
        } catch {
          // A status that cannot be read is never a reason to delete work.
          skipped += 1;
          continue;
        }
        try {
          await client.invoke('tasks.remove', {
            taskId: task.id,
            force: false,
            deleteBranch: false,
          });
          removed += 1;
          removedIds.add(task.id);
          setTasks((prev) => prev.filter((candidate) => candidate.id !== task.id));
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
              db: dbTabs,
            },
            task.id,
          );
          setStartFailures((prev) => {
            if (!(task.id in prev)) return prev;
            const next = { ...prev };
            delete next[task.id];
            return next;
          });
          setSelectedTaskId((current) =>
            current !== task.id
              ? current
              : selectionAfterRemoval(
                  tasksRef.current.filter(
                    (candidate) =>
                      candidate.id !== task.id &&
                      candidate.status === 'active' &&
                      !removedIds.has(candidate.id),
                  ),
                  task,
                ),
          );
        } catch {
          skipped += 1;
        }
      }
      if (removed === 0) {
        notify('warn', 'No clean merged worktrees to remove');
        return;
      }
      const summary = `Removed ${removed} merged worktree${removed === 1 ? '' : 's'}`;
      notify(
        skipped > 0 ? 'warn' : 'info',
        skipped > 0 ? `${summary} (${skipped} skipped with uncommitted changes)` : summary,
      );
    },
    [centerTabs, client, gitStore, notify, setSelectedTaskId, setTasks, tasksRef],
  );

  const reorderTasks = useCallback(
    (taskIds: string[]) => {
      const order = new Map(taskIds.map((taskId, index) => [taskId, index]));
      setTasks((prev) =>
        prev.map((task) => {
          const position = order.get(task.id);
          return position === undefined ? task : { ...task, sortOrder: position };
        }),
      );
      void client
        .invoke('tasks.reorder', { taskIds })
        .catch((error) => notify('error', errorMessage(error)));
    },
    [client, notify, setTasks],
  );

  const reorderProjects = useCallback(
    (projectIds: string[]) => {
      const order = new Map(projectIds.map((projectId, index) => [projectId, index]));
      setProjects((prev) =>
        prev.map((project) => {
          const position = order.get(project.id);
          return position === undefined ? project : { ...project, sortOrder: position };
        }),
      );
      void client
        .invoke('projects.reorder', { projectIds })
        .catch((error) => notify('error', errorMessage(error)));
    },
    [client, notify, setProjects],
  );

  const updateProject = useCallback(
    async (project: Project, patch: { hidden?: boolean }) => {
      try {
        const updated = await client.invoke('projects.update', { projectId: project.id, ...patch });
        setProjects((prev) => upsert(prev, updated));
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setProjects],
  );

  const openCheckout = useCallback(
    async (projectId: string) => {
      try {
        const task = await client.invoke('tasks.openCheckout', { projectId });
        setTasks((prev) => upsert(prev, task));
        setSelectedTaskId(task.id);
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setSelectedTaskId, setTasks],
  );

  const revealTask = useCallback(
    (task: Task) => {
      void client.invoke('tasks.reveal', { taskId: task.id }).catch((error) => {
        notify('error', errorMessage(error));
      });
    },
    [client, notify],
  );

  const copyText = useCallback(
    (value: string, label: string) => {
      void navigator.clipboard
        .writeText(value)
        .then(() => notify('info', `${label} copied`))
        .catch((error: unknown) => notify('error', errorMessage(error)));
    },
    [notify],
  );

  /** Cancels a pending creation from its row, without opening the dialog. */
  const abortOperation = useCallback(
    (operationId: string) => {
      setOperations((prev) => settleOperation(prev, operationId));
      void client
        .invoke('tasks.abort', { operationId })
        .then((result) => {
          if (result.aborted) notify('info', 'Task creation cancelled');
        })
        .catch(() => {
          // The operation already finished; its own promise reports the result.
        });
    },
    [client, notify],
  );

  return {
    operations,
    setOperations,
    startFailures,
    setStartFailures,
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
    setRemovingTasks,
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
    rescanWorktrees,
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
  };
}
