import { useMemo } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { isLiveSessionStatus } from '@nest/shared';
import type {
  HarnessProfile,
  NestClient,
  PluginCommandState,
  Project,
  Session,
  Task,
  UpdateStatus,
} from '@nest/shared';
import { pickActiveSession, sendAllOpenComments } from '../commentPlacement';
import type { CommandItem } from '../commands';
import type { RightTab } from '../components/RightPanel';
import { RIGHT_SECTIONS } from '../components/RightPanel';
import type { LeftPanelLayout } from '../leftPanelLayout';
import type { RightPanelLayout } from '../rightPanelLayout';
import { WORKFLOW_STATUS_LABELS } from '../sidebarPlan';
import type { GraphFocus } from '../state/centerTabs';
import { errorMessage, resumeTone, shortPath } from '../utils';
import type { Notify } from './useAppBootstrap';

export interface PaletteCommandDeps {
  client: NestClient;
  notify: Notify;
  tasks: Task[];
  projects: Project[];
  sessions: Session[];
  selectedTask: Task | null;
  selectedProject: Project | null;
  selectedSession: Session | null;
  selectedSessions: Session[];
  selectedSessionId: string | null;
  visibleHarnesses: HarnessProfile[];
  resumableHarnesses: Set<string>;
  currentBranch: string | null;
  updateStatus: UpdateStatus | null;
  leftLayout: LeftPanelLayout;
  rightLayout: RightPanelLayout;
  setRightTab: (tab: RightTab) => void;
  setArchiveOpen: Dispatch<SetStateAction<boolean>>;
  setSettingsOpen: Dispatch<SetStateAction<boolean>>;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  setRenameNonce: Dispatch<SetStateAction<number>>;
  setRenameSessionNonce: Dispatch<SetStateAction<number>>;
  setRevealNonce: Dispatch<SetStateAction<number>>;
  bumpGit: () => void;
  selectTask: (taskId: string) => void;
  selectSession: (sessionId: string) => void;
  startSession: (harnessId: string, taskId?: string) => Promise<void>;
  stopSession: (sessionId: string) => Promise<void>;
  resumeSession: (session: Session) => Promise<void>;
  openNewTask: (projectId: string, baseRef?: string | null) => void;
  addProject: () => Promise<void>;
  rescanWorktrees: (projectId?: string) => Promise<void>;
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
  setupTask: (task: Task) => Promise<void>;
  openWholeDiff: () => void;
  /** `Branch diff`: the whole branch against its base, in the center. */
  openBranchDiff: () => void;
  openGraph: (focus?: GraphFocus) => void;
  /** Opens a new query tab in the Database surface of the center. */
  newQuery: () => void;
  inspectBranch: () => void;
  /** Opens the local usage statistics dialog; omitted until the dialog is mounted. */
  openUsageStats?: () => void;
  /** Commands the active plugins contribute; they run in the sandbox host. */
  pluginCommands?: readonly PluginCommandState[];
  onRunPluginCommand?: (extensionId: string, command: string) => void;
}

/**
 * The command palette's contents: live workspaces and sessions, harness starts,
 * the git actions of the selected task, and the layout and app commands. Every
 * entry carries its own guard, so a missing selection simply leaves it out.
 */
export function usePaletteCommands({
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
  openUsageStats,
  pluginCommands,
  onRunPluginCommand,
}: PaletteCommandDeps): CommandItem[] {
  return useMemo(() => {
    const paletteCommands: CommandItem[] = [];
    for (const task of tasks) {
      // The palette switches between live workspaces; archived ones are restored
      // from the archive drawer instead.
      if (task.status !== 'active') continue;
      const project = projects.find((candidate) => candidate.id === task.projectId);
      paletteCommands.push({
        id: `task:${task.id}`,
        title: task.kind === 'checkout' ? 'main checkout' : task.title,
        detail: `${project?.name ?? 'project'} · ${task.branch}`,
        keywords: 'switch task project workspace',
        kind: 'task',
        run: () => selectTask(task.id),
      });
    }
    for (const session of sessions) {
      const task = tasks.find((candidate) => candidate.id === session.taskId);
      paletteCommands.push({
        id: `session:${session.id}`,
        title: session.title,
        detail: `${task?.kind === 'checkout' ? 'main checkout' : (task?.title ?? 'task')} · ${session.status}`,
        keywords: 'open session terminal',
        kind: 'session',
        run: () => selectSession(session.id),
      });
    }
    if (selectedTask) {
      for (const harness of visibleHarnesses) {
        if (!harness.available) continue;
        paletteCommands.push({
          id: `harness:${harness.id}`,
          title: `Start ${harness.label}`,
          detail: selectedTask.kind === 'checkout' ? 'main checkout' : selectedTask.title,
          keywords: 'run launch harness new session',
          kind: 'harness',
          run: () => void startSession(harness.id),
        });
      }
      const live = selectedSession !== null && isLiveSessionStatus(selectedSession.status);
      if (selectedSession && live) {
        paletteCommands.push({
          id: 'session:stop',
          title: `Stop ${selectedSession.title}`,
          detail: 'kill the running harness',
          keywords: 'kill terminate',
          kind: 'action',
          run: () => void stopSession(selectedSession.id),
        });
      }
      if (selectedSession && !live && resumableHarnesses.has(selectedSession.harnessId)) {
        paletteCommands.push({
          id: 'session:resume',
          title: `Resume ${selectedSession.title}`,
          detail: `${resumeTone(selectedSession)} conversation`,
          keywords: 'continue session',
          kind: 'action',
          run: () => void resumeSession(selectedSession),
        });
      }
      if (selectedSession) {
        paletteCommands.push({
          id: 'session:rename',
          title: 'Rename session tab',
          detail: selectedSession.title,
          keywords: 'rename tab session title',
          kind: 'action',
          run: () => setRenameSessionNonce((nonce) => nonce + 1),
        });
      }
      paletteCommands.push({
        id: 'task:reveal',
        title: 'Reveal workspace in Explorer',
        detail: shortPath(selectedTask.workspacePath, 48),
        keywords: 'open folder finder',
        kind: 'action',
        run: () => {
          void client.invoke('tasks.reveal', { taskId: selectedTask.id }).catch((error) => {
            notify('error', errorMessage(error));
          });
        },
      });
      paletteCommands.push({
        id: 'review:send-all',
        title: 'Send all open review comments',
        detail: currentBranch ?? selectedTask.branch,
        keywords: 'comments review send all open',
        kind: 'action',
        run: () => {
          void sendAllOpenComments({
            client,
            taskId: selectedTask.id,
            activeSession: pickActiveSession(selectedSessions, selectedSessionId),
            onNotify: notify,
          }).catch((error) => notify('error', errorMessage(error)));
        },
      });
      paletteCommands.push({
        id: 'git:refresh',
        title: 'Refresh git status',
        detail: currentBranch ?? selectedTask.branch,
        keywords: 'reload changes diff',
        kind: 'action',
        run: bumpGit,
      });
      const gitAction = (
        id: string,
        title: string,
        keywords: string,
        run: () => Promise<{ output: string }>,
      ) => {
        paletteCommands.push({
          id,
          title,
          detail: currentBranch ?? selectedTask.branch,
          keywords,
          kind: 'action',
          run: () => {
            void run()
              .then((result) => notify('info', result.output || title))
              .catch((error) => notify('error', errorMessage(error)));
          },
        });
      };
      if (selectedTask) {
        gitAction('git:fetch', 'Fetch from remote', 'prune update origin', () =>
          client.invoke('git.fetch', { taskId: selectedTask.id }),
        );
        gitAction('git:pull', 'Pull (fast-forward only)', 'update upstream pull', () =>
          client.invoke('git.pull', { taskId: selectedTask.id }),
        );
      }
      paletteCommands.push({
        id: 'git:compare',
        title: 'Compare branches',
        detail: 'base, head and upstream',
        keywords: 'diff branches remote origin compare',
        kind: 'action',
        run: () => {
          rightLayout.openPanel();
          setRightTab('compare');
        },
      });
      paletteCommands.push({
        id: 'git:history',
        title: 'Show commit history',
        detail: currentBranch ?? selectedTask.branch,
        keywords: 'log commits past graph',
        kind: 'action',
        run: () => openGraph({ scope: 'head' }),
      });
      paletteCommands.push({
        id: 'db:new',
        title: 'New query',
        detail: selectedTask.title,
        keywords: 'sql database postgres mysql mssql connection table query editor',
        kind: 'action',
        run: newQuery,
      });
    }
    if (selectedProject) {
      paletteCommands.push({
        id: 'task:new',
        title: 'New task',
        detail: selectedProject.name,
        keywords: 'create worktree branch',
        kind: 'action',
        run: () => openNewTask(selectedProject.id),
      });
    }
    paletteCommands.push({
      id: 'project:add',
      title: 'Add project',
      detail: 'register a git repository',
      keywords: 'open folder repository',
      kind: 'action',
      run: () => void addProject(),
    });
    paletteCommands.push({
      id: 'worktree:rescan',
      title: 'Rescan worktrees',
      detail: 'register worktrees created outside Nest',
      keywords: 'refresh sync discover worktree external repository',
      kind: 'action',
      run: () => void rescanWorktrees(),
    });
    paletteCommands.push({
      id: 'app:settings',
      title: 'Settings',
      detail: 'terminal appearance, harness commands and updates',
      keywords: 'preferences config options',
      kind: 'action',
      run: () => setSettingsOpen(true),
    });
    paletteCommands.push({
      id: 'app:usage-statistics',
      title: 'Usage statistics',
      detail: 'local token history by day, model and project',
      keywords: 'tokens usage quota history cost',
      kind: 'action',
      run: () => openUsageStats?.(),
    });
    if (updateStatus?.state === 'downloaded') {
      paletteCommands.push({
        id: 'app:update',
        title: `Install Nest ${updateStatus.availableVersion ?? ''} and restart`,
        detail: 'downloaded update',
        keywords: 'upgrade update restart',
        kind: 'action',
        run: () => {
          void client.invoke('updates.install', {}).catch((error) => {
            notify('error', errorMessage(error));
          });
        },
      });
    }
    for (const section of RIGHT_SECTIONS) {
      paletteCommands.push({
        id: `panel:${section.id}`,
        title: `Show ${section.label} panel`,
        detail: 'right column',
        keywords:
          'tab switch right column changes files sessions git database sql query connections',
        kind: 'action',
        run: () => {
          rightLayout.openPanel();
          setRightTab(section.id);
        },
      });
    }
    paletteCommands.push({
      id: 'panel:compare',
      title: 'Show Compare panel',
      detail: 'right column',
      keywords: 'tab switch right column branches diff',
      kind: 'action',
      run: () => {
        rightLayout.openPanel();
        setRightTab('compare');
      },
    });
    paletteCommands.push({
      id: 'panel:branches',
      title: 'Show Branches panel',
      detail: 'right column',
      keywords: 'tab switch right column branches checkout rebase merge cherry-pick',
      kind: 'action',
      run: () => {
        rightLayout.openPanel();
        setRightTab('branches');
      },
    });
    if (selectedTask) {
      paletteCommands.push({
        id: 'center:diff',
        title: 'Show diff in the center',
        detail: currentBranch ?? selectedTask.branch,
        keywords: 'patch changes working diff center',
        kind: 'action',
        run: openWholeDiff,
      });
      paletteCommands.push({
        id: 'center:branch-diff',
        title: 'Show branch diff',
        detail: currentBranch ?? selectedTask.branch,
        keywords: 'branch diff changes pull request review center',
        kind: 'action',
        run: openBranchDiff,
      });
      paletteCommands.push({
        id: 'center:graph',
        title: 'Show Git graph (all branches)',
        detail: currentBranch ?? selectedTask.branch,
        keywords: 'graph branches tree dag log commits history center',
        kind: 'action',
        run: () => openGraph({ scope: 'all' }),
      });
      paletteCommands.push({
        id: 'center:inspect-branch',
        title: 'Inspect branch…',
        detail: 'read another branch without checking it out',
        keywords: 'branch inspect browse compare remote tag',
        kind: 'action',
        run: inspectBranch,
      });
    }
    paletteCommands.push({
      id: 'panel:toggle',
      title: rightLayout.open ? 'Collapse right panel' : 'Expand right panel',
      detail: 'right column',
      keywords: 'hide show side panel layout',
      kind: 'action',
      run: () => rightLayout.toggle(),
    });
    paletteCommands.push({
      id: 'sidebar:toggle',
      title: 'Toggle left sidebar',
      detail: 'Ctrl+Shift+B',
      keywords: 'hide show left panel sidebar workspaces layout',
      kind: 'action',
      run: () => leftLayout.toggle(),
    });
    paletteCommands.push({
      id: 'sidebar:archive',
      title: 'Show archived workspaces',
      detail: 'left sidebar',
      keywords: 'archive restore deleted workspaces sidebar',
      kind: 'action',
      run: () => {
        leftLayout.openPanel();
        setArchiveOpen(true);
      },
    });
    if (selectedTask && selectedTask.status === 'active') {
      paletteCommands.push({
        id: 'sidebar:reveal',
        title: 'Reveal current workspace in sidebar',
        detail: selectedTask.kind === 'checkout' ? 'main checkout' : selectedTask.title,
        keywords: 'show find locate filter search sidebar workspace',
        kind: 'action',
        run: () => {
          leftLayout.openPanel();
          setArchiveOpen(false);
          setRevealNonce((nonce) => nonce + 1);
        },
      });
      paletteCommands.push({
        id: 'task:pin',
        title: selectedTask.pinned ? 'Unpin workspace' : 'Pin workspace',
        detail: selectedTask.kind === 'checkout' ? 'main checkout' : selectedTask.title,
        keywords: 'pin unpin keep top sidebar workspace',
        kind: 'action',
        run: () => void updateTask(selectedTask, { pinned: !selectedTask.pinned }),
      });
      for (const status of ['todo', 'in_progress', 'in_review', 'done'] as const) {
        paletteCommands.push({
          id: `task:status:${status}`,
          title: `Set workspace status: ${WORKFLOW_STATUS_LABELS[status]}`,
          detail: selectedTask.kind === 'checkout' ? 'main checkout' : selectedTask.title,
          keywords: 'workflow status stage review todo progress done',
          kind: 'action',
          run: () => void updateTask(selectedTask, { workflowStatus: status }),
        });
      }
      if (selectedTask.kind === 'worktree') {
        paletteCommands.push({
          id: 'task:rename',
          title: 'Rename workspace',
          detail: selectedTask.title,
          keywords: 'rename title workspace task',
          kind: 'action',
          run: () => {
            leftLayout.openPanel();
            setArchiveOpen(false);
            setRenameNonce((nonce) => nonce + 1);
          },
        });
        paletteCommands.push({
          id: 'task:setup',
          title: 'Re-run task setup',
          detail: selectedTask.title,
          keywords: 'setup script rerun prepare install workspace',
          kind: 'action',
          run: () => void setupTask(selectedTask),
        });
        paletteCommands.push({
          id: 'task:archive',
          title: 'Archive workspace',
          detail: selectedTask.title,
          keywords: 'archive hide park workspace',
          kind: 'action',
          run: () => void archiveTask(selectedTask),
        });
      }
    }
    paletteCommands.push({
      id: 'app:palette',
      title: 'Command palette',
      detail: 'Ctrl+Shift+P',
      keywords: 'search commands',
      kind: 'action',
      run: () => setPaletteOpen(true),
    });
    for (const command of pluginCommands ?? []) {
      paletteCommands.push({
        id: `plugin:${command.extensionId}:${command.commandId}`,
        title: command.title,
        detail: command.extensionId,
        keywords: `plugin ${command.extensionId} ${command.commandId}`,
        kind: 'action',
        run: () => onRunPluginCommand?.(command.extensionId, command.commandId),
      });
    }

    return paletteCommands;
  }, [
    addProject,
    archiveTask,
    bumpGit,
    client,
    currentBranch,
    inspectBranch,
    leftLayout,
    newQuery,
    notify,
    onRunPluginCommand,
    openBranchDiff,
    openGraph,
    openNewTask,
    openWholeDiff,
    pluginCommands,
    projects,
    resumableHarnesses,
    rescanWorktrees,
    resumeSession,
    rightLayout,
    selectSession,
    selectTask,
    selectedProject,
    selectedSession,
    selectedSessionId,
    selectedSessions,
    selectedTask,
    sessions,
    setArchiveOpen,
    setPaletteOpen,
    setRenameNonce,
    setRenameSessionNonce,
    setRevealNonce,
    setRightTab,
    setSettingsOpen,
    setupTask,
    startSession,
    stopSession,
    tasks,
    updateStatus,
    updateTask,
    visibleHarnesses,
  ]);
}
