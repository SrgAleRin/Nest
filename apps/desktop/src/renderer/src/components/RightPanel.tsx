import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useRef,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  HarnessConversation,
  HarnessProfile,
  NestClient,
  PluginCommandArgs,
  PluginPanelState,
  Session,
  Task,
} from '@nest/shared';
import { SourceControlPanel } from './SourceControlPanel';

// Source Control is the default open tab and stays eager; every other view is
// rendered only when its tab is selected, so it lives in its own chunk.
const ComparePanel = lazy(() =>
  import('./ComparePanel').then((module) => ({ default: module.ComparePanel })),
);
const BranchesPanel = lazy(() =>
  import('./BranchesPanel').then((module) => ({ default: module.BranchesPanel })),
);
const FilesPanel = lazy(() =>
  import('./FilesPanel').then((module) => ({ default: module.FilesPanel })),
);
const SessionsPanel = lazy(() =>
  import('./SessionsPanel').then((module) => ({ default: module.SessionsPanel })),
);
const HarnessHistory = lazy(() =>
  import('./HarnessHistory').then((module) => ({ default: module.HarnessHistory })),
);
const PluginPanelView = lazy(() =>
  import('./PluginPanelView').then((module) => ({ default: module.PluginPanelView })),
);
const DbDatabasePanel = lazy(() =>
  import('./db/DbDatabasePanel').then((module) => ({ default: module.DbDatabasePanel })),
);
import {
  ChevronIcon,
  DatabaseIcon,
  FolderIcon,
  PluginIcon,
  SourceControlIcon,
  TerminalIcon,
} from './Icons';
import type {
  CompareDiffTarget,
  CenterSurface,
  FilePreviewTarget,
  GraphFocus,
} from '../state/centerTabs';
import type { Notify } from '../hooks/useAppBootstrap';
import {
  RIGHT_PANEL_MIN_WIDTH,
  rightPanelMaxWidth,
  rightPanelWidthForKey,
  rightPanelWidthFromPointer,
} from '../rightPanelLayout';

import { rightPanelActions } from '../state/rightPanelState';
import type { PluginRightTab, RightTab } from '../state/rightPanelState';
import { activateTablistKey } from '../tablist';

// Tab types moved to the per-task state store; re-exported so existing imports keep working.
export type { BuiltInRightTab, PluginRightTab, RightTab } from '../state/rightPanelState';

const noop = (): void => {};

export type RightSectionId = 'files' | 'source-control' | 'database' | 'sessions';

export interface RightSection {
  id: RightSectionId;
  label: string;
  /** Tooltip of the tab button. */
  title: string;
}

/** The four top-level sections. `Compare` is a view of `Source Control`. */
export const RIGHT_SECTIONS: readonly RightSection[] = [
  { id: 'files', label: 'Files', title: 'Files of this workspace (read-only preview)' },
  {
    id: 'source-control',
    label: 'Source Control',
    title: 'Changes, staging, commits and the remote actions of this workspace',
  },
  { id: 'database', label: 'Database', title: 'Saved connections and open queries' },
  {
    id: 'sessions',
    label: 'Sessions',
    title: 'Saved conversations in this workspace',
  },
];

/** The section a tab belongs to; a plugin tab is its own section. */
export function rightSectionOf(tab: RightTab): RightSectionId | PluginRightTab {
  // A plugin tab is selected by its own full id, so the column can tell which
  // panel is on screen without a second lookup table.
  if (tab.startsWith('plugin:')) return tab as PluginRightTab;
  if (tab === 'files') return 'files';
  if (tab === 'database') return 'database';
  if (tab === 'sessions') return 'sessions';
  return 'source-control';
}

/** The tab value of one plugin panel. */
export function pluginTabOf(panel: Pick<PluginPanelState, 'fullId'>): PluginRightTab {
  return `plugin:${panel.fullId}`;
}

/** DOM id of a plugin tab button; a slash is not an id character. */
function pluginTabDomId(fullId: string): string {
  return `right-tab-plugin-${fullId.replace('/', '-')}`;
}

/** Shared empty list, so a column without plugin panels keeps one identity. */
const NO_PLUGIN_PANELS: readonly PluginPanelState[] = [];

interface PluginPanelBranchProps {
  panels: readonly PluginPanelState[];
  tab: RightTab;
  onRunCommand?: (extensionId: string, command: string, args?: PluginCommandArgs) => void;
  onVisibleChange?: (extensionId: string, panelId: string, visible: boolean) => void;
}

/**
 * The plugin panel on screen. Memoized on the panel list and the two stable
 * callbacks of the shell, so a snapshot that does not change the panels (a
 * status bar reading, a command list) does not redraw the tree.
 */
const PluginPanelBranch = memo(function PluginPanelBranch({
  panels,
  tab,
  onRunCommand,
  onVisibleChange,
}: PluginPanelBranchProps) {
  const active = tab.startsWith('plugin:')
    ? (panels.find((candidate) => pluginTabOf(candidate) === tab) ?? null)
    : null;
  if (!active) return null;

  return (
    <Suspense fallback={null}>
      <PluginPanelView
        key={active.fullId}
        panel={active}
        onRunCommand={(command, args) => onRunCommand?.(active.extensionId, command, args)}
        onVisibleChange={(visible) =>
          onVisibleChange?.(active.extensionId, active.panelId, visible)
        }
      />
    </Suspense>
  );
});

export interface RightPanelProps {
  client: NestClient;
  task: Task | null;
  sessions: Session[];
  harnesses: HarnessProfile[];
  sessionBusy: boolean;
  onOpenConversation: (
    taskId: string,
    conversation: HarnessConversation,
    targetHarnessId?: string,
  ) => Promise<void>;
  selectedSessionId: string | null;
  tab: RightTab;
  onTabChange: (tab: RightTab) => void;
  refreshKey: number;
  onGitChanged: () => void;
  onNotify: Notify;
  /** Unique changed paths of this task, for the section badge and the rail. */
  changeCount: number;
  /** Opens (or switches to) the task's own patch in the center. Never resizes this panel. */
  onOpenWorkingDiff: () => void;
  /** `Open diff`: the whole patch, dropping the file the list remembered. */
  onOpenWholeDiff: () => void;
  /**
   * `Branch diff`: the whole branch against its base in the center workbench.
   * Optional so a panel mounted without the branch tab still compiles.
   */
  onOpenBranchDiff?: () => void;
  /** Opens (or switches to) the git graph in the center. */
  onOpenGraph: (focus?: GraphFocus) => void;
  /** Opens a read-only comparison of two revisions in the center patch. */
  onOpenCompareDiff: (target: CompareDiffTarget) => void;
  onOpenFile: (target: FilePreviewTarget) => void;
  /**
   * The file the center workbench shows right now. The `Files` tree highlights
   * it, so the two panels agree on where the user is.
   */
  activeFile?: FilePreviewTarget | null;
  /** Opens the center `Resolve Conflict` tab of one unmerged path. */
  onOpenConflict?: (path: string) => void;
  /**
   * Switches the workspace to a session that received a delegated conflict
   * task; the panels hand it to `useConflictDelegation`.
   */
  onSelectSession?: (sessionId: string) => void;
  /** Starts an agent session from the delegation dialog. */
  onStartSession?: (harnessId: string) => void;
  /** The configured default profile, as the settings store it. */
  newSessionDefault?: string;
  /** Shows the terminal tab a delegated request was sent to. */
  onActivateSurface?: (surface: CenterSurface) => void;
  // Layout: the width and the collapsed state are local UI preferences.
  open: boolean;
  drawer: boolean;
  width: number;
  onWidthChange: (width: number) => void;
  onClose: () => void;
  onOpenPanel: () => void;
  /** Panels the plugin host offers, in the order they were contributed. */
  pluginPanels?: readonly PluginPanelState[];
  /** Runs a command a plugin contributed, from a panel button. */
  onRunPluginCommand?: (extensionId: string, command: string, args?: PluginCommandArgs) => void;
  /** Reports that a plugin panel came on screen or left it. */
  onPluginPanelVisibility?: (extensionId: string, panelId: string, visible: boolean) => void;
  /** Opens a new empty query tab and shows it in the center Database surface. */
  onNewQuery?: () => void;
  /** Shows one query tab in the center Database surface. */
  onOpenQuery?: (tabId: string) => void;
  /** Closes one query tab: its server session goes with it. */
  onCloseQuery?: (tabId: string) => void;
}

export function RightPanel(props: RightPanelProps) {
  const tab = props.tab;
  const setTab = props.onTabChange;
  const taskId = props.task?.id ?? null;
  const subview = tab === 'compare' || tab === 'branches' ? tab : null;
  const railButtonRef = useRef<HTMLButtonElement | null>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(props.open);

  /**
   * `←` / `→` / `Home` / `End` walk the tab strip and switch the section, the
   * way an automatic-activation tablist does: the column shows what the arrow
   * landed on.
   */
  const onTabsKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const tabs = [...(tabsRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    activateTablistKey(event, tabs);
  };

  /** Back from `Compare` to the change list; the section stays selected. */
  const backToList = useCallback(() => setTab('source-control'), [setTab]);

  // Closing the panel puts the focus back on the rail button that opens it
  // again; the terminal is untouched, because only the layout changed.
  useEffect(() => {
    if (wasOpen.current && !props.open) railButtonRef.current?.focus();
    wasOpen.current = props.open;
  }, [props.open]);

  // A drawer is dismissed with Escape, the way every overlay is — except where
  // the section already owns that key. It stays above the collapsed-rail
  // return: every hook runs every render.
  useEffect(() => {
    if (!props.drawer || subview !== null) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      props.onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [props.drawer, props.onClose, subview]);

  const onResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const next = rightPanelWidthForKey(props.width, event.key, window.innerWidth);
    if (next === null) return;
    event.preventDefault();
    props.onWidthChange(next);
  };

  const startDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (moveEvent: PointerEvent): void => {
      props.onWidthChange(rightPanelWidthFromPointer(moveEvent.clientX, window.innerWidth));
    };
    const stop = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', stop);
      target.removeEventListener('pointercancel', stop);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', stop);
    target.addEventListener('pointercancel', stop);
  };

  // Collapsed: a rail with the expand button, so the terminal keeps the width.
  // In a narrow window the rail stays behind the drawer: it is the opener the
  // focus returns to when the drawer closes.
  const rail = (
    <aside className="right right-rail" aria-label="Right panel" data-region="right">
      <button
        ref={railButtonRef}
        type="button"
        className="rail-toggle"
        aria-expanded={props.open}
        aria-label={props.open ? 'Right panel is open' : 'Expand right panel'}
        title="Expand right panel"
        onClick={props.onOpenPanel}
      >
        <span className="rail-chevron" aria-hidden="true">
          <ChevronIcon size={12} />
        </span>
      </button>
      <div className="rail-labels" aria-hidden="true">
        <SourceControlIcon size={13} />
        <span className="rail-label">Source Control · {props.changeCount}</span>
      </div>
    </aside>
  );

  if (!props.open) return rail;

  const pluginPanels = props.pluginPanels ?? NO_PLUGIN_PANELS;
  const pluginTab = tab.startsWith('plugin:');
  const activePlugin = pluginTab
    ? (pluginPanels.find((candidate) => pluginTabOf(candidate) === tab) ?? null)
    : null;
  // A plugin that was disabled or removed takes its tab with it: the column
  // falls back to Source Control instead of showing an empty body.
  const section = pluginTab && activePlugin === null ? 'source-control' : rightSectionOf(tab);
  const labelledBy = activePlugin ? pluginTabDomId(activePlugin.fullId) : `right-tab-${section}`;

  const panel = (
    <aside
      className={`right ${props.drawer ? 'right-drawer' : ''}`}
      aria-label="Right panel"
      data-region="right"
    >
      {props.drawer ? null : (
        <div
          className="right-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize right panel"
          aria-valuenow={props.width}
          aria-valuemin={RIGHT_PANEL_MIN_WIDTH}
          aria-valuemax={rightPanelMaxWidth(
            typeof window === 'undefined' ? 1440 : window.innerWidth,
          )}
          title="Drag or use the arrow keys to resize"
          onPointerDown={startDrag}
          onKeyDown={onResizeKeyDown}
        />
      )}

      <div className="right-head">
        <div
          className="right-tabs"
          ref={tabsRef}
          role="tablist"
          aria-label="Right panel sections"
          onKeyDown={onTabsKeyDown}
        >
          {RIGHT_SECTIONS.map((item) => {
            const selected = section === item.id;
            const count = item.id === 'source-control' ? props.changeCount : 0;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`right-tab-${item.id}`}
                aria-selected={selected}
                aria-controls="right-panel-body"
                // Roving tabindex: the strip is one tab stop, the arrows move
                // inside it.
                tabIndex={selected ? 0 : -1}
                aria-label={`${item.label}${count > 0 ? `, ${count}` : ''}`}
                title={`${item.label} — ${item.title}`}
                className={`right-tab ${selected ? 'selected' : ''}`}
                onClick={() => setTab(item.id)}
              >
                <span className="right-tab-icon" aria-hidden="true">
                  {item.id === 'files' ? (
                    <FolderIcon size={12} />
                  ) : item.id === 'database' ? (
                    <DatabaseIcon size={12} />
                  ) : item.id === 'sessions' ? (
                    <TerminalIcon size={12} />
                  ) : (
                    <SourceControlIcon size={12} />
                  )}
                </span>
                <span className="right-tab-label">{item.label}</span>
                {count > 0 ? (
                  <span className="right-tab-count" data-testid={`right-tab-count-${item.id}`}>
                    {count}
                  </span>
                ) : null}
              </button>
            );
          })}
          {pluginPanels.map((item) => {
            const selected = activePlugin?.fullId === item.fullId;
            return (
              <button
                key={item.fullId}
                type="button"
                role="tab"
                id={pluginTabDomId(item.fullId)}
                aria-selected={selected}
                aria-controls="right-panel-body"
                tabIndex={selected ? 0 : -1}
                aria-label={item.title}
                title={`${item.title} · plugin ${item.extensionId}`}
                className={`right-tab right-tab-plugin ${selected ? 'selected' : ''}`}
                onClick={() => setTab(pluginTabOf(item))}
              >
                <span className="right-tab-icon" aria-hidden="true">
                  <PluginIcon name={item.icon ?? 'info'} size={12} />
                </span>
                <span className="right-tab-label">{item.title}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="icon-btn right-collapse"
          aria-expanded={true}
          aria-label="Collapse right panel"
          title="Collapse right panel"
          onClick={props.onClose}
        >
          <span className="rail-chevron flipped" aria-hidden="true">
            <ChevronIcon size={12} />
          </span>
        </button>
      </div>

      <div
        className="right-body"
        id="right-panel-body"
        role="tabpanel"
        aria-labelledby={labelledBy}
      >
        {subview !== null ? (
          <div className="right-subhead">
            <button type="button" className="mini-btn" onClick={backToList}>
              ← Source Control
            </button>
            <span className="right-subhead-title">
              {subview === 'branches' ? 'Branches' : 'Compare'}
            </span>
          </div>
        ) : null}

        {section === 'source-control' && subview === null ? (
          <SourceControlPanel
            key={`${taskId ?? 'none'}:source-control`}
            client={props.client}
            task={props.task}
            refreshKey={props.refreshKey}
            onChanged={props.onGitChanged}
            onNotify={props.onNotify}
            sessions={props.sessions}
            selectedSessionId={props.selectedSessionId}
            harnesses={props.harnesses}
            newSessionDefault={props.newSessionDefault ?? 'ask'}
            onSelectSession={props.onSelectSession}
            onStartSession={props.onStartSession}
            onActivateSurface={props.onActivateSurface}
            onOpenPatch={props.onOpenWorkingDiff}
            onOpenDiff={props.onOpenWholeDiff}
            {...(props.onOpenBranchDiff ? { onOpenBranchDiff: props.onOpenBranchDiff } : {})}
            onOpenConflict={props.onOpenConflict}
            onOpenGraph={() => props.onOpenGraph()}
            onOpenHistory={() => props.onOpenGraph({ scope: 'head' })}
            onOpenCompare={() => setTab('compare')}
            onOpenBranches={() => setTab('branches')}
          />
        ) : null}

        {section === 'files' ? (
          <Suspense fallback={null}>
            <FilesPanel
              key={`${taskId ?? 'none'}:files`}
              client={props.client}
              task={props.task}
              refreshKey={props.refreshKey}
              activeFile={props.activeFile ?? null}
              onOpenFile={props.onOpenFile}
              onNotify={props.onNotify}
            />
          </Suspense>
        ) : null}

        {section === 'database' ? (
          <Suspense fallback={null}>
            <DbDatabasePanel
              client={props.client}
              hasTask={props.task !== null}
              onNewQuery={props.onNewQuery ?? noop}
              onOpenQuery={props.onOpenQuery ?? noop}
              onCloseQuery={props.onCloseQuery ?? noop}
            />
          </Suspense>
        ) : null}

        {section === 'sessions' ? (
          <Suspense fallback={null}>
            <SessionsPanel
              hasTask={props.task !== null}
              history={
                taskId ? (
                  <Suspense fallback={null}>
                    <HarnessHistory
                      key={taskId}
                      taskId={taskId}
                      client={props.client}
                      harnesses={props.harnesses}
                      busy={props.sessionBusy}
                      onOpen={props.onOpenConversation}
                    />
                  </Suspense>
                ) : null
              }
            />
          </Suspense>
        ) : null}

        {subview === 'compare' ? (
          <Suspense fallback={null}>
            <ComparePanel
              key={`${taskId ?? 'none'}:compare`}
              client={props.client}
              task={props.task}
              refreshKey={props.refreshKey}
              onOpenCommit={(hash) => props.onOpenGraph({ commitHash: hash })}
              onOpenDiff={props.onOpenCompareDiff}
              onNotify={props.onNotify}
            />
          </Suspense>
        ) : null}

        {subview === 'branches' ? (
          <Suspense fallback={null}>
            <BranchesPanel
              key={`${taskId ?? 'none'}:branches`}
              client={props.client}
              task={props.task}
              refreshKey={props.refreshKey}
              onChanged={props.onGitChanged}
              onNotify={props.onNotify}
              sessions={props.sessions}
              selectedSessionId={props.selectedSessionId}
              harnesses={props.harnesses}
              newSessionDefault={props.newSessionDefault ?? 'ask'}
              onSelectSession={props.onSelectSession}
              onStartSession={props.onStartSession}
              onActivateSurface={props.onActivateSurface}
              onOpenGraph={props.onOpenGraph}
              onOpenCompare={(base, head) => {
                if (taskId) rightPanelActions.requestCompare(taskId, base, head);
                setTab('compare');
              }}
              {...(props.onOpenConflict ? { onOpenConflict: props.onOpenConflict } : {})}
            />
          </Suspense>
        ) : null}

        <PluginPanelBranch
          panels={pluginPanels}
          tab={tab}
          onRunCommand={props.onRunPluginCommand}
          onVisibleChange={props.onPluginPanelVisibility}
        />
      </div>
    </aside>
  );

  if (!props.drawer) return panel;

  return (
    <>
      {rail}
      <div className="right-drawer-layer">
        <div
          className="right-drawer-backdrop"
          onClick={props.onClose}
          role="presentation"
          data-testid="right-drawer-backdrop"
        />
        {panel}
      </div>
    </>
  );
}
