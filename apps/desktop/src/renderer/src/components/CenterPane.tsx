import { useEffect, useState } from 'react';
import type {
  HarnessConversation,
  HarnessProfile,
  NestClient,
  Session,
  Task,
  TerminalPreferences,
  ThemeTerminalPalette,
} from '@nest/shared';
import { ConflictResolvePanel, useConflictDraft } from './ConflictResolvePanel';
import { ConfirmAction } from './ConfirmAction';
import type { ConfirmRequest } from '../confirm';
import type { Notify } from '../hooks/useAppBootstrap';
import { DiffPanel } from './DiffPanel';
import { FilePreviewPanel } from './FilePreviewPanel';
import { GitGraphPanel, type GraphActions } from './GitGraphPanel';
import { TerminalPane } from './TerminalPane';
import { CenterToolTabs, NewTabControl, SessionTabStrip } from './TerminalTabs';
import { SearchIcon } from './Icons';
import { useGitTaskMemory } from '../state/GitSnapshotProvider';
import { conflictDrafts } from '../state/conflictDrafts';
import { diffDrafts } from '../state/diffDrafts';
import type {
  CenterSurface,
  CenterTabId,
  FilePreviewTarget,
  HistoryDiffTarget,
  TaskCenterState,
} from '../state/centerTabs';
import { basename } from '../utils';

/**
 * The class of one layer of the center. Layers are stacked in one box and the
 * inactive ones are hidden with CSS only: the terminals stay mounted under
 * every surface, so switching to `Diff` or `Graph` never kills an xterm.
 */
export function centerLayerClass(active: CenterSurface, layer: CenterSurface): string {
  return `center-layer center-layer-${layer}${active === layer ? ' is-active' : ' is-hidden'}`;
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
  /** Opens a file from a diff view and positions the Files tree on it. */
  onOpenFile?: (target: FilePreviewTarget) => void;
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
  /** Everything the graph may ask for: scope, ref, commit, compare, browse, task. */
  graph: GraphActions;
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
  const conflictDraft = useConflictDraft(taskId ?? '', conflictPath ?? '');
  /**
   * Closing a tab that holds unsaved text asks first, and the confirmation
   * owns the answer until it is given: `conflict` for the merged file, `diff`
   * for the in-place editor's drafts of the whole task.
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

  const closeTab = (tab: CenterTabId): void => {
    if (tab === 'conflict' && conflictDraft.dirty) {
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
    <section className="center">
      <div className="terminal-tabs">
        <div className="terminal-tabs-primary">
          <SessionTabStrip
            sessions={props.sessions}
            selectedSessionId={props.selectedSessionId}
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
            />
          </div>
        </div>

        <div className="terminal-tabs-right">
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
              graph: center.graphOpen,
              file: fileTarget !== null,
              conflict: conflictTarget !== null,
            }}
            active={surface}
            conflictPath={conflictPath}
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
            harnesses={props.harnesses}
            allHarnessesDisabled={props.allHarnessesDisabled}
            terminal={props.terminal}
            terminalTheme={props.terminalTheme}
            busy={props.busy}
            visible={surface === 'terminal'}
            findNonce={findNonce}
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
              onStartSession={props.onStart}
              onActivateSurface={props.onActivateSurface}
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
    </section>
  );
}
