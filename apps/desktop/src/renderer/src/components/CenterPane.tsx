import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  CommentView,
  HarnessConversation,
  HarnessProfile,
  NestClient,
  Session,
  Task,
  TerminalPreferences,
  ThemeTerminalPalette,
} from '@nest/shared';
import { EmptyState } from '@nest/ui';
import { ConflictResolvePanel, useConflictDraftDirty } from './ConflictResolvePanel';
import { ConfirmAction } from './ConfirmAction';
import { AskAgentDialog } from './AskAgentDialog';
import { useAskAgent } from './useAskAgent';
import type { ConfirmRequest } from '../confirm';
import type { Notify } from '../hooks/useAppBootstrap';
import { BranchDiffPanel } from './BranchDiffPanel';
import { DiffPanel } from './DiffPanel';
import { FilePreviewPanel } from './FilePreviewPanel';
import { GitGraphPanel, type GraphActions } from './GitGraphPanel';

/** The Database tab is its own chunk: the editor, sql-formatter and the panel load on first open. */
const DbPanel = lazy(async () => ({ default: (await import('./db/DbPanel')).DbPanel }));
import { TerminalPane } from './TerminalPane';
import { CenterToolTabs, NewTabControl, SessionTabStrip } from './TerminalTabs';
import { SearchIcon } from './Icons';
import { useGitTaskMemory } from '../state/GitSnapshotProvider';
import { conflictDrafts } from '../state/conflictDrafts';
import { EMPTY_DB_TAB, dbTabs } from '../state/dbTabsStore';
import type { DbTabState } from '../state/dbTabsStore';
import { diffDrafts } from '../state/diffDrafts';
import {
  formatQuickTerminalExcerpt,
  pickQuickSendTargets,
  type AskTerminalSelectionContext,
} from '../state/askAgent';
import { sessionLabels } from '../sessionLabels';
import type {
  BranchDiffTarget,
  CenterSurface,
  CenterTabId,
  FilePreviewTarget,
  HistoryDiffTarget,
  TaskCenterState,
} from '../state/centerTabs';
import { basename, errorMessage } from '../utils';

/**
 * The class of one layer of the center. Layers are stacked in one box and the
 * inactive ones are hidden with CSS only: the terminals stay mounted under
 * every surface, so switching to `Diff` or `Graph` never kills an xterm.
 */
export function centerLayerClass(active: CenterSurface, layer: CenterSurface): string {
  return `center-layer center-layer-${layer}${active === layer ? ' is-active' : ' is-hidden'}`;
}

/**
 * The primary quick action of the terminal strip: paste into the agent the
 * selection came from, paste into the only other agent, or no primary action
 * at all (the composer stays available either way).
 */
export type TerminalSelectionAction =
  | { kind: 'self'; session: Session; label: string }
  | { kind: 'other'; session: Session; label: string };

export function terminalSelectionAction(
  targets: { currentAgent: Session | null; otherAgents: readonly Session[] },
  displayNames: Readonly<Record<string, string>>,
): TerminalSelectionAction | null {
  const current = targets.currentAgent;
  if (current !== null) return { kind: 'self', session: current, label: 'Paste to input' };
  if (targets.otherAgents.length !== 1) return null;
  const other = targets.otherAgents[0];
  if (other === undefined) return null;
  return {
    kind: 'other',
    session: other,
    label: `Send to ${displayNames[other.id] ?? other.title}`,
  };
}

export interface CenterPaneProps {
  client: NestClient;
  task: Task | null;
  hasProjects: boolean;
  sessions: Session[];
  /**
   * Every session of every task, not only the selected one. The terminals use
   * it as the mount pool, so the terminals of the task that was left stay
   * mounted instead of replaying their scrollback on the way back. Optional:
   * without it the pane falls back to `sessions`.
   */
  allSessions?: Session[];
  selectedSessionId: string | null;
  /**
   * Sessions currently receiving a prompt (`session:sending` or an optimistic
   * send in flight). Optional: without it nothing is marked as sending.
   */
  sendingSessionIds?: ReadonlySet<string>;
  unread: Record<string, number>;
  harnesses: HarnessProfile[];
  allHarnessesDisabled: boolean;
  terminal: TerminalPreferences;
  /**
   * The xterm palette the settings resolve to, which may come from a catalog or
   * extension theme rather than the built-in `terminal.theme`.
   */
  terminalTheme?: ThemeTerminalPalette;
  busy: boolean;
  newSessionDefault: string;
  resumableHarnesses: ReadonlySet<string>;
  /** Bumped by every local git operation; the open patch and graph reload. */
  refreshKey: number;
  /** The workbench state of the selected task. */
  center: TaskCenterState;
  /** A palette command that opens the graph and focuses its ref picker. */
  graphPickerNonce: number;
  onSelectSession: (sessionId: string) => void;
  onStart: (harnessId: string) => void;
  onCloseSession: (session: Session) => void;
  /** Renames a tab from its inline field or from the palette command. */
  onRenameSession?: (session: Session, title: string) => void;
  /** Bumped by the palette command that renames the selected tab. */
  renameSessionNonce?: number;
  /** Stores a dragged tab order; without it the strip is not draggable. */
  onReorderSessions?: (sessionIds: string[]) => void;
  onResume: (session: Session) => void;
  onNewSession: (session: Session) => void;
  onError: (message: string) => void;
  onOpenPalette: () => void;
  onOpenSettings: () => void;
  onAddProject: () => void;
  onGitChanged: () => void;
  onNotify: Notify;
  onActivateSurface: (surface: CenterSurface) => void;
  onCloseTab: (tab: CenterTabId) => void;
  /** `Back to graph` of a historical diff; the graph tab takes the center. */
  onBackToGraph?: () => void;
  /** File-to-file navigation inside a historical commit diff. */
  onOpenHistoryDiff?: (target: HistoryDiffTarget) => void;
  /** Folds the right column while the Database tab's Describe panel is open. */
  onDbDescribeChange?: (open: boolean) => void;
  /**
   * Stores what the `Branch Diff` tab compares: its base, commit and selected
   * file. Optional, so the layer still renders on its own.
   */
  onUpdateBranchDiff?: (partial: Partial<BranchDiffTarget>) => void;
  /** Opens a file from a diff view and positions the Files tree on it. */
  onOpenFile?: (target: FilePreviewTarget) => void;
  /** Opens a working-diff note from the Branch Diff notes drawer. */
  onOpenWorkingNote?: (comment: CommentView) => void;
  /**
   * The start screen reopens a saved conversation. Optional: the app wires it
   * once the session slice is in place, and the screen simply omits the list
   * until then.
   */
  onOpenConversation?: (taskId: string, conversation: HarnessConversation) => void;
  /** `Open Diff` of the start screen: the patch of the task takes the center. */
  onOpenDiff?: () => void;
  /** `Git Graph` of the start screen. */
  onOpenGraph?: () => void;
  /** Id of the active query tab, or null when no query tab is open. */
  dbTabId?: string | null;
  /** Opens a new query tab from the Database placeholder. */
  onNewQuery?: () => void;
  /** Opens the Database panel of the right column (the empty state of DbPanel). */
  onOpenDatabasePanel?: () => void;
  /** The `+` menu entry `Tools → Database`: shows the Database panel of the right column. */
  onShowDatabase?: () => void;
  /** Everything the graph may ask for: scope, ref, commit, compare, browse, task. */
  graph: GraphActions;
  /** Ctrl+click on a `path:line` reference in a terminal. */
  onOpenFileReference?: (reference: string) => void;
}

/**
 * The center workbench: one header strip with the session tabs and the tool
 * tabs, and a body of stacked layers. The terminal layer always exists; the
 * tool layers exist only while their tab is open.
 */
export function CenterPane(props: CenterPaneProps) {
  const { center, task } = props;
  const { fileTarget, conflictTarget } = center;
  const surface = center.active;
  const taskId = task?.id ?? null;
  const memory = useGitTaskMemory(taskId);
  const onCloseTab = props.onCloseTab;
  const conflictPath = conflictTarget?.path ?? null;
  const conflictDirty = useConflictDraftDirty(taskId ?? '', conflictPath ?? '');
  /**
   * The active query tab: a query keeps running in the main process while the
   * user looks elsewhere, so the Database tool tab itself says whether a query
   * is running or finished in the background.
   */
  const readDbTab = (): DbTabState =>
    props.dbTabId === null || props.dbTabId === undefined
      ? EMPTY_DB_TAB
      : dbTabs.getTab(props.dbTabId);
  const dbTab = useSyncExternalStore(dbTabs.subscribe, readDbTab, readDbTab);
  const databaseActivity: 'running' | 'unread' | null = dbTab.running
    ? 'running'
    : dbTab.unread
      ? 'unread'
      : null;
  /**
   * Closing a tab that holds unsaved text asks first, and the confirmation
   * owns the answer until it is given: `conflict` for the merged file, `diff`
   * for the in-place editor's drafts of the whole task. Closing the center
   * `Database` tab hides the surface only: its query tab stays alive in the
   * right column.
   */
  const [discardDraft, setDiscardDraft] = useState<{
    tab: 'conflict' | 'diff';
    request: ConfirmRequest;
  } | null>(null);
  /**
   * Bumped by the `Find in terminal` button of the strip. `TerminalPane` hands
   * it to the active view, which opens its find bar exactly like `Ctrl+F` does:
   * the search state lives in xterm, not in the strip.
   */
  const [findNonce, setFindNonce] = useState(0);
  /**
   * Bumped after a same-session quick paste. The active terminal clears its
   * highlight and takes the focus, so the user types the follow-up right after
   * the block that is already in its input.
   */
  const [selectionClearNonce, setSelectionClearNonce] = useState(0);

  // A selection belongs to the terminal it was made in: a tab switch drops the
  // pill at once, even before the newly active view reports its own selection.
  useEffect(() => {
    setActiveSelection((previous) =>
      previous !== null && previous.sessionId === props.selectedSessionId ? previous : null,
    );
  }, [props.selectedSessionId]);

  /**
   * The text selected in the active terminal, with the tab it came from. The
   * strip offers to paste it into an agent or to open the composer, so `null`
   * means there is nothing to act on and no pill is shown.
   */
  const [activeSelection, setActiveSelection] = useState<{
    sessionId: string;
    text: string;
  } | null>(null);

  /** How the strip and the toasts name a session, e.g. `Claude #1`. */
  const labels = useMemo(
    () => sessionLabels(props.sessions, props.harnesses, props.selectedSessionId),
    [props.harnesses, props.selectedSessionId, props.sessions],
  );

  /** Who the selection of the active tab can be pasted into. */
  const quickTargets = useMemo<{ currentAgent: Session | null; otherAgents: Session[] }>(() => {
    if (taskId === null || activeSelection === null) {
      return { currentAgent: null, otherAgents: [] };
    }
    return pickQuickSendTargets(props.sessions, taskId, activeSelection.sessionId);
  }, [activeSelection, props.sessions, taskId]);

  /**
   * The composer of a selection, over the same task the terminals belong to.
   * It opens here, not in `TerminalPane`, because the strip and the keyboard
   * shortcut of a terminal both end up at this one dialog.
   */
  const askAgent = useAskAgent({
    client: props.client,
    taskId,
    sessions: props.sessions,
    selectedSessionId: props.selectedSessionId,
    harnesses: props.harnesses,
    newSessionDefault: props.newSessionDefault,
    onSelectSession: props.onSelectSession,
    onStartSession: props.onStart,
    onActivateSurface: props.onActivateSurface,
    onNotify: props.onNotify,
  });

  /** The selection as the dialog and the quick send receive it. */
  const activeSelectionContext: AskTerminalSelectionContext | null =
    activeSelection === null
      ? null
      : {
          sourceSessionId: activeSelection.sessionId,
          sourceLabel:
            labels.displayNames[activeSelection.sessionId] ??
            props.sessions.find((session) => session.id === activeSelection.sessionId)?.title ??
            activeSelection.sessionId,
          excerpt: activeSelection.text,
        };

  /** The one-click action the strip offers, if any. */
  const selectionAction =
    activeSelectionContext === null
      ? null
      : terminalSelectionAction(quickTargets, labels.displayNames);

  /**
   * One-click paste of terminal output into an agent input. It never submits:
   * the user reviews the block, adds a note, or presses Enter themselves. A
   * send to another tab also switches to it, so the pasted text is in view.
   */
  const quickSendSelection = useCallback(
    (
      selection: AskTerminalSelectionContext,
      target: Session,
      options: { sameSession: boolean },
    ): Promise<boolean> => {
      if (taskId === null) return Promise.resolve(false);
      const prompt = formatQuickTerminalExcerpt(
        { sourceLabel: selection.sourceLabel, excerpt: selection.excerpt },
        { sameSession: options.sameSession },
      );
      // A whitespace-only selection has nothing worth quoting.
      if (prompt.trim().length === 0) return Promise.resolve(false);
      const targetName = labels.displayNames[target.id] ?? target.title;
      return props.client
        .invoke('sessions.askAgent', {
          taskId,
          sessionId: target.id,
          prompt,
          // Paste only: the agent input shows the block, nothing is submitted.
          submit: false,
        })
        .then(() => {
          if (!options.sameSession) {
            props.onSelectSession(target.id);
            props.onActivateSurface('terminal');
          } else {
            setSelectionClearNonce((value) => value + 1);
          }
          props.onNotify?.(
            'info',
            options.sameSession ? 'Inserted selection into input' : `Pasted into ${targetName}`,
          );
          return true;
        })
        .catch((error) => {
          props.onError(errorMessage(error));
          return false;
        });
    },
    [
      labels.displayNames,
      props.client,
      props.onActivateSurface,
      props.onError,
      props.onNotify,
      props.onSelectSession,
      taskId,
    ],
  );

  /**
   * A view reports its selection; only the active one does. A stale `null` from
   * a view that is not the source of the current text never clears it.
   */
  const handleSelectionChange = useCallback((sessionId: string, text: string | null): void => {
    setActiveSelection((previous) => {
      if (text === null || text.trim().length === 0) {
        return previous !== null && previous.sessionId === sessionId ? null : previous;
      }
      return { sessionId, text };
    });
  }, []);

  const openTerminalSelection = useCallback(
    (selection: AskTerminalSelectionContext): void => {
      askAgent.open({ kind: 'terminal-selection', selection });
    },
    [askAgent.open],
  );

  const closeTab = (tab: CenterTabId): void => {
    if (tab === 'conflict' && conflictDirty) {
      setDiscardDraft({
        tab: 'conflict',
        request: {
          title: `Discard the unsaved result of ${conflictPath ? basename(conflictPath) : 'this conflict'}?`,
          body: [
            'The editor holds changes that were never saved to the file.',
            'Closing the tab drops them and reads the conflict from disk again.',
          ],
          acceptLabel: 'Discard and close',
          destructive: true,
        },
      });
      return;
    }
    // The diff drafts live outside the panel, so a tab that looks clean can
    // still hold text the user typed and never saved.
    if (tab === 'diff' && taskId !== null && diffDrafts.hasDirtyForTask(taskId)) {
      setDiscardDraft({
        tab: 'diff',
        request: {
          title: 'Discard unsaved diff edits?',
          body: [
            'The diff editor holds changes that were never saved to disk.',
            'Closing the tab drops the unsaved drafts.',
          ],
          acceptLabel: 'Discard and close',
          destructive: true,
        },
      });
      return;
    }
    onCloseTab(tab);
  };

  /** The user agreed: the drafts go, so reopening the tab reads the files. */
  const discardAndClose = (): void => {
    const pending = discardDraft;
    setDiscardDraft(null);
    if (pending === null) return;
    if (pending.tab === 'conflict') {
      if (taskId !== null && conflictPath !== null) conflictDrafts.forget(taskId, conflictPath);
    } else if (taskId !== null) {
      diffDrafts.discardDirtyForTask(taskId);
    }
    onCloseTab(pending.tab);
  };

  // Escape closes the active tool tab. A panel that owns the key first (the
  // comment composer) marks the event handled, and the terminal surface is
  // never closed this way. The draft confirmation owns Escape while it is up.
  // The effect has no dependency array on purpose: the handler closes over the
  // draft and the confirmation of this render, and re-registering is cheap.
  useEffect(() => {
    if (surface === 'terminal' || discardDraft !== null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      closeTab(surface);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  const selectSession = (sessionId: string): void => {
    props.onSelectSession(sessionId);
    props.onActivateSurface('terminal');
  };

  return (
    <section className="center" data-region="center">
      <div className="terminal-tabs">
        <div className="terminal-tabs-primary">
          <SessionTabStrip
            sessions={props.sessions}
            selectedSessionId={props.selectedSessionId}
            sendingIds={props.sendingSessionIds}
            unread={props.unread}
            terminalActive={surface === 'terminal'}
            onSelect={selectSession}
            onClose={props.onCloseSession}
            onRename={props.onRenameSession}
            renameSessionNonce={props.renameSessionNonce}
            onReorder={props.onReorderSessions}
          />

          {/* The plus control follows the last tab instead of the far edge, so
              it stays next to what it adds even when one tab is open. */}
          <div className="terminal-actions">
            <NewTabControl
              harnesses={props.harnesses}
              busy={props.busy}
              disabled={!task}
              defaultId={props.newSessionDefault}
              onStart={props.onStart}
              onOpenSettings={props.onOpenSettings}
              onShowDatabase={props.onShowDatabase}
            />
          </div>
        </div>

        <div className="terminal-tabs-right">
          {surface === 'terminal' &&
          activeSelectionContext !== null &&
          activeSelection !== null &&
          activeSelection.sessionId === props.selectedSessionId ? (
            <div
              className="terminal-selection-actions"
              role="group"
              aria-label="Terminal selection actions"
            >
              {selectionAction !== null && selectionAction.kind === 'self' ? (
                <button
                  type="button"
                  className="terminal-selection-btn"
                  data-testid="terminal-quick-send-self"
                  title="Paste the selection into this agent's input"
                  // Keep xterm focused: a blurred canvas drops the selection
                  // before `onClick` gets a chance to read it.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    void quickSendSelection(activeSelectionContext, selectionAction.session, {
                      sameSession: true,
                    })
                  }
                >
                  {selectionAction.label}
                </button>
              ) : selectionAction !== null && selectionAction.kind === 'other' ? (
                <button
                  type="button"
                  className="terminal-selection-btn"
                  data-testid="terminal-quick-send-other"
                  title="Paste the selection into that agent's input and switch to it"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    void quickSendSelection(activeSelectionContext, selectionAction.session, {
                      sameSession: false,
                    })
                  }
                >
                  {selectionAction.label}
                </button>
              ) : null}
              <button
                type="button"
                className="terminal-selection-btn muted"
                data-testid="terminal-ask-agent-btn"
                title="Ask Agent about selection (Ctrl+Shift+A)"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => openTerminalSelection(activeSelectionContext)}
              >
                Ask Agent…
              </button>
            </div>
          ) : null}

          {surface === 'terminal' && props.selectedSessionId ? (
            <button
              type="button"
              className="center-strip-btn"
              title="Find in terminal (Ctrl+F)"
              aria-label="Find in terminal"
              onClick={() => setFindNonce((value) => value + 1)}
            >
              <SearchIcon size={12} />
            </button>
          ) : null}

          <CenterToolTabs
            open={{
              diff: center.diffOpen,
              'branch-diff': center.branchDiffOpen,
              graph: center.graphOpen,
              database: center.databaseOpen,
              file: fileTarget !== null,
              conflict: conflictTarget !== null,
            }}
            active={surface}
            conflictPath={conflictPath}
            databaseActivity={databaseActivity}
            onSelect={props.onActivateSurface}
            onClose={closeTab}
          />
        </div>
      </div>

      <div className="center-layers">
        <div className={centerLayerClass(surface, 'terminal')} data-testid="center-terminal-layer">
          <TerminalPane
            client={props.client}
            task={task}
            hasProjects={props.hasProjects}
            sessions={props.sessions}
            allSessions={props.allSessions}
            selectedSessionId={props.selectedSessionId}
            sendingSessionIds={props.sendingSessionIds}
            harnesses={props.harnesses}
            allHarnessesDisabled={props.allHarnessesDisabled}
            terminal={props.terminal}
            terminalTheme={props.terminalTheme}
            busy={props.busy}
            visible={surface === 'terminal'}
            findNonce={findNonce}
            clearSelectionNonce={selectionClearNonce}
            onActiveSelectionChange={handleSelectionChange}
            onQuickSendSelection={quickSendSelection}
            onAskSelection={openTerminalSelection}
            onStart={props.onStart}
            newSessionDefault={props.newSessionDefault}
            onResume={props.onResume}
            onNewSession={props.onNewSession}
            resumableHarnesses={props.resumableHarnesses}
            onError={props.onError}
            onOpenPalette={props.onOpenPalette}
            onOpenSettings={props.onOpenSettings}
            onAddProject={props.onAddProject}
            onOpenConversation={props.onOpenConversation}
            onOpenDiff={props.onOpenDiff}
            onOpenGraph={props.onOpenGraph}
            onOpenFileReference={props.onOpenFileReference}
          />
        </div>

        {center.diffOpen ? (
          <div className={centerLayerClass(surface, 'diff')} data-testid="center-diff-layer">
            <DiffPanel
              client={props.client}
              task={task}
              sessions={props.sessions}
              selectedSessionId={props.selectedSessionId}
              refreshKey={props.refreshKey}
              onChanged={props.onGitChanged}
              onNotify={props.onNotify}
              target={memory.selection}
              compareTarget={center.compareTarget}
              historyTarget={center.historyTarget}
              returnToGraph={center.diffReturnToGraph}
              onBackToGraph={props.onBackToGraph}
              onOpenHistoryDiff={props.onOpenHistoryDiff}
              onOpenFile={props.onOpenFile}
              askAgent={{
                harnesses: props.harnesses,
                newSessionDefault: props.newSessionDefault,
                onSelectSession: props.onSelectSession,
                onStartSession: props.onStart,
                onActivateSurface: props.onActivateSurface,
              }}
            />
          </div>
        ) : null}

        {center.branchDiffOpen ? (
          <div
            className={centerLayerClass(surface, 'branch-diff')}
            data-testid="center-branch-diff-layer"
          >
            <BranchDiffPanel
              client={props.client}
              task={task}
              sessions={props.sessions}
              selectedSessionId={props.selectedSessionId}
              refreshKey={props.refreshKey}
              active={surface === 'branch-diff'}
              target={center.branchDiffTarget}
              onUpdateTarget={props.onUpdateBranchDiff ?? (() => undefined)}
              onOpenFile={props.onOpenFile}
              onOpenWorkingNote={props.onOpenWorkingNote}
              onGitChanged={props.onGitChanged}
              onNotify={props.onNotify}
              askAgent={{
                harnesses: props.harnesses,
                newSessionDefault: props.newSessionDefault,
                onSelectSession: props.onSelectSession,
                onStartSession: props.onStart,
                onActivateSurface: props.onActivateSurface,
              }}
            />
          </div>
        ) : null}

        {fileTarget && taskId !== null ? (
          <div className={centerLayerClass(surface, 'file')} data-testid="center-file-layer">
            <FilePreviewPanel
              key={JSON.stringify([taskId, fileTarget.ref, fileTarget.path])}
              client={props.client}
              taskId={taskId}
              target={fileTarget}
              refreshKey={props.refreshKey}
              sessions={props.sessions}
              selectedSessionId={props.selectedSessionId}
              onNotify={props.onNotify}
              askAgent={{
                harnesses: props.harnesses,
                newSessionDefault: props.newSessionDefault,
                onSelectSession: props.onSelectSession,
                onStartSession: props.onStart,
                onActivateSurface: props.onActivateSurface,
              }}
            />
          </div>
        ) : null}

        {center.graphOpen && taskId !== null ? (
          <div className={centerLayerClass(surface, 'graph')} data-testid="center-graph-layer">
            <GitGraphPanel
              key={taskId}
              client={props.client}
              task={task}
              refreshKey={props.refreshKey}
              center={center}
              pickerNonce={props.graphPickerNonce}
              sessions={props.sessions}
              selectedSessionId={props.selectedSessionId}
              harnesses={props.harnesses}
              newSessionDefault={props.newSessionDefault}
              onSelectSession={props.onSelectSession}
              onStartSession={props.onStart}
              onActivateSurface={props.onActivateSurface}
              onNotify={props.onNotify}
              onGitChanged={props.onGitChanged}
              actions={props.graph}
            />
          </div>
        ) : null}

        {center.databaseOpen && taskId !== null ? (
          <div
            className={centerLayerClass(surface, 'database')}
            data-testid="center-database-layer"
          >
            <Suspense fallback={<div className="db-chunk-loading">Loading database…</div>}>
              {props.dbTabId === null || props.dbTabId === undefined ? (
                <EmptyState title="No open query">
                  Open a query tab from the Database panel.
                  {props.onNewQuery ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary empty-state-action"
                      data-testid="db-no-query-new"
                      onClick={props.onNewQuery}
                    >
                      New query
                    </button>
                  ) : null}
                </EmptyState>
              ) : (
                <DbPanel
                  key={props.dbTabId}
                  client={props.client}
                  tabId={props.dbTabId}
                  visible={surface === 'database'}
                  onDescribeChange={props.onDbDescribeChange}
                  {...(props.onOpenDatabasePanel
                    ? { onOpenDatabasePanel: props.onOpenDatabasePanel }
                    : {})}
                />
              )}
            </Suspense>
          </div>
        ) : null}

        {conflictTarget !== null && taskId !== null ? (
          <div
            className={centerLayerClass(surface, 'conflict')}
            data-testid="center-conflict-layer"
          >
            <ConflictResolvePanel
              key={`${taskId}:${conflictTarget.path}`}
              client={props.client}
              taskId={taskId}
              path={conflictTarget.path}
              refreshKey={props.refreshKey}
              sessions={props.sessions}
              selectedSessionId={props.selectedSessionId}
              harnesses={props.harnesses}
              newSessionDefault={props.newSessionDefault}
              onSelectSession={props.onSelectSession}
              onStartSession={props.onStart}
              onActivateSurface={props.onActivateSurface}
              onNotify={props.onNotify}
              onGitChanged={props.onGitChanged}
            />
          </div>
        ) : null}
      </div>

      {discardDraft !== null ? (
        <ConfirmAction
          request={discardDraft.request}
          onAccept={discardAndClose}
          onCancel={() => setDiscardDraft(null)}
        />
      ) : null}

      {askAgent.dialog !== null ? <AskAgentDialog {...askAgent.dialog} /> : null}
    </section>
  );
}
