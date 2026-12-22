import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import {
  BUILTIN_TERMINAL_THEMES,
  isShellHarnessId,
  TerminalReplay,
  type HarnessConversation,
  type HarnessProfile,
  type NestClient,
  type Session,
  type Task,
  type TerminalPreferences,
  type ThemeTerminalPalette,
} from '@nest/shared';
import { Button, EmptyState } from '@nest/ui';
import { BranchIcon, DiffSplitIcon, HarnessIcon, TerminalIcon } from './Icons';
import { onSessionData, onSessionReset } from '../state/terminalBus';
import { replayTerminal } from '../state/chunkReplay';
import { TerminalInputModeTracker, resolveModifiedEnterSequence } from '../terminalInputMode';
import { findTerminalFileLinks } from '../terminalFileLinks';
import { loadHarnessHistory } from './HarnessHistory';
import { harnessHistoryCache } from '../state/harnessHistoryCache';
import { pickQuickSendTargets, type AskTerminalSelectionContext } from '../state/askAgent';
import { sessionLabels } from '../sessionLabels';
import { ContextMenu, type ContextMenuItem } from './sidebar/ContextMenu';
import './TerminalSelectionActions.css';
import {
  errorMessage,
  relativeTime,
  resumeActionLabel,
  resumeShortLabel,
  resumeTone,
  shortPath,
} from '../utils';

const SEARCH_DECORATIONS = {
  matchBackground: '#2a3a55',
  matchBorder: '#3b5375',
  matchOverviewRuler: '#7aa2f7',
  activeMatchBackground: '#7aa2f7',
  activeMatchBorder: '#e7ecf6',
  activeMatchColorOverviewRuler: '#e0af68',
} as const;

/**
 * Mounted xterm instances. A PTY keeps running regardless; evicted terminals
 * are disposed and replayed from scrollback when the tab is selected again.
 *
 * The pool spans every task, not only the selected one: the terminals of the
 * task the user just left stay mounted and warm, so coming back to it neither
 * remounts xterm nor replays its scrollback.
 */
export const MOUNT_LIMIT = 16;

/** No tab of the selected task is a live agent, so there is no quick-send target. */
const NO_CURRENT_AGENT: Session | null = null;
/** Shared empty list: an inactive view must not allocate a new array every render. */
const EMPTY_OTHER_AGENTS: readonly Session[] = [];
const EMPTY_TARGETS: QuickSendTargets = {
  currentAgent: NO_CURRENT_AGENT,
  otherAgents: EMPTY_OTHER_AGENTS,
};

export interface QuickSendTargets {
  currentAgent: Session | null;
  otherAgents: readonly Session[];
}

/**
 * The quick-send targets of one mounted view. Only the active view can open the
 * context menu that offers them, so an inactive terminal gets the shared empty
 * value: a fresh array per render would repaint every warm terminal for a menu
 * it can never show.
 */
export function resolveViewTargets(
  activeSessionId: string | null,
  sessionId: string,
  activeTargets: QuickSendTargets,
): QuickSendTargets {
  return sessionId === activeSessionId ? activeTargets : EMPTY_TARGETS;
}

/**
 * Moves a session to the front of the mounted list and drops the oldest entry
 * past the limit. The selected session is always kept, even with a tiny limit.
 */
export function pushMountedSession(
  mounted: readonly string[],
  sessionId: string | null,
  limit: number = MOUNT_LIMIT,
): string[] {
  if (sessionId === null) return mounted.slice();
  const rest = mounted.filter((id) => id !== sessionId);
  return [sessionId, ...rest].slice(0, Math.max(1, limit));
}

/**
 * Drops the ids of sessions that no longer exist. Pruning runs against the
 * whole pool, never against the selected task: the terminal of another task is
 * kept, a closed or deleted one is not.
 */
export function pruneMountedSessions(
  mounted: readonly string[],
  sessions: readonly Pick<Session, 'id'>[],
): string[] {
  const existing = new Set(sessions.map((session) => session.id));
  const next = mounted.filter((id) => existing.has(id));
  return next.length === mounted.length ? mounted.slice() : next;
}

/**
 * The sessions to render, in pool order. Keeping the order of the pool means a
 * tab switch never reorders the mounted views, so React leaves their DOM nodes
 * where they are.
 */
export function resolveMountedSessions(
  pool: readonly Session[],
  mounted: readonly string[],
): Session[] {
  if (mounted.length === 0) return [];
  const wanted = new Set(mounted);
  return pool.filter((session) => wanted.has(session.id));
}

/**
 * Whether a bumped find nonce opens the bar of this view. Starting a search is
 * a one-shot event: only the view that is really on screen reacts, and a nonce
 * that was already consumed never reopens a bar the user closed — switching
 * tabs or coming back from `Diff` flips `active` and `visible` without meaning
 * "find" again.
 */
export function consumeFindRequest(state: {
  nonce: number;
  /** The nonce this view acted on last time its effect ran. */
  lastNonce: number;
  active: boolean;
  visible: boolean;
}): boolean {
  return state.nonce !== state.lastNonce && state.active && state.visible;
}

/**
 * The session that may be active: the selected one, and only when it belongs
 * to the sessions of the task on screen. A terminal of another task stays
 * mounted and warm, but never active, so it cannot fit itself or take focus.
 */
export function resolveActiveSessionId(
  sessions: readonly Pick<Session, 'id'>[],
  selectedSessionId: string | null,
): string | null {
  if (selectedSessionId === null) return null;
  return sessions.some((session) => session.id === selectedSessionId) ? selectedSessionId : null;
}

export type TerminalKeyAction =
  | 'copy'
  | 'paste'
  | 'palette'
  | 'find'
  | 'close-find'
  | 'ask-agent'
  | 'pass-to-app'
  | 'pass-to-term';

export interface TerminalKeyEvent {
  type: string;
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * Classifies a key event inside xterm.
 *
 * Letter shortcuts match on physical `code` (`KeyC`, `KeyV`, `KeyP`, `KeyF`)
 * first, falling back to `key.toLowerCase()` when `code` is missing (synthetic
 * events), so `Ctrl+V`, `Ctrl+Shift+V`, `Ctrl+Shift+C`, etc. keep working on
 * Cyrillic and other non-Latin keyboard layouts.
 *
 * `Ctrl+V` (without `Alt`) pastes directly, matching Windows Terminal / VS Code
 * and avoiding Electron's disabled-menu quirk where `Ctrl+V` otherwise sent
 * `0x16` (`^V`) into the PTY instead of pasting.
 */
export function resolveTerminalKeyAction(
  event: TerminalKeyEvent,
  state: { hasSelection: boolean; findOpen: boolean },
): TerminalKeyAction {
  if (event.type !== 'keydown') return 'pass-to-term';
  // AltGr on Windows arrives as ctrlKey + altKey; never steal it from the PTY.
  if (event.altKey) return 'pass-to-term';
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  const isLetter = (letter: string, code: string): boolean => event.code === code || key === letter;

  // The region cycle is a bare function key: no shell binds it, and stealing
  // it is the only way out of a terminal that keeps its own Ctrl bindings.
  if (!mod && event.key === 'F6') return 'pass-to-app';

  if (mod && event.shiftKey && isLetter('c', 'KeyC')) return 'copy';
  // Nothing selected means nothing to ask about: the key reaches the PTY.
  if (mod && event.shiftKey && isLetter('a', 'KeyA') && state.hasSelection) return 'ask-agent';
  if (mod && isLetter('v', 'KeyV')) return 'paste';
  if (mod && event.shiftKey && isLetter('p', 'KeyP')) return 'palette';
  // Tab cycling and terminal focus are app shortcuts, not shell input.
  // Ctrl+N and Ctrl+W are deliberately not listed: bash uses them.
  if (mod && key === 'tab') return 'pass-to-app';
  // Numbered tabs: no shell binds Ctrl+1..9 to editing, so they reach the
  // window listener that selects the tab.
  if (mod && !event.shiftKey && /^[1-9]$/.test(event.key)) return 'pass-to-app';
  if (mod && (event.code === 'Backquote' || event.key === '`')) return 'pass-to-app';
  // Ctrl+Shift+B toggles the sidebar even from inside a terminal.
  if (mod && event.shiftKey && isLetter('b', 'KeyB')) return 'pass-to-app';
  // Ctrl+C is SIGINT unless the user selected text first.
  if (mod && !event.shiftKey && isLetter('c', 'KeyC') && state.hasSelection) return 'copy';
  if (mod && !event.shiftKey && isLetter('f', 'KeyF')) return 'find';
  if (event.key === 'Escape' && state.findOpen) return 'close-find';
  return 'pass-to-term';
}

/**
 * Whether a classified key action must be held back while the session is
 * receiving a prompt. Only keys that would reach the PTY (or paste into it)
 * are paused: copy, find, the palette, ask-agent and every app shortcut keep
 * working, and other terminal tabs are never affected.
 */
export function shouldBlockTerminalInput(action: TerminalKeyAction, sending: boolean): boolean {
  if (!sending) return false;
  return action === 'pass-to-term' || action === 'paste';
}

/**
 * The text a terminal selection action may carry: `null` for an empty or
 * whitespace-only selection (blank terminal rows are still a selection), and
 * the exact text xterm returned otherwise.
 */
export function selectableTerminalText(raw: string): string | null {
  return raw.trim().length === 0 ? null : raw;
}

/** Everything the terminal context menu needs; all of it is plain data. */
export interface TerminalContextMenuInput {
  hasSelection: boolean;
  /** Target options computed by `pickQuickSendTargets`. */
  currentAgent: Session | null;
  otherAgents: readonly Session[];
  /** Display names keyed by session id (from `sessionLabels`). */
  displayNames: Readonly<Record<string, string>>;
  onCopy: () => void;
  onPaste: () => void;
  /** Quick-send: pastes formatted excerpt directly into target session input (submit: false), focuses/switches to it. */
  onQuickSend: (targetSession: Session, options: { sameSession: boolean }) => void;
  /** Full Ask Agent dialog (choose intent, write custom question/task, preview, submit or start new agent). */
  onOpenAskDialog: () => void;
}

/**
 * The right-click menu of a terminal: clipboard, the one-click paste into an
 * agent, and the full composer.
 *
 * The quick sends mirror the two real workflows. Output of an agent becomes a
 * follow-up inside the same agent, and output of a shell or another tab goes
 * to a live agent, which is switched to so the user sees the pasted block.
 * `Ask Agent…` is always offered: the dialog can start a new session or copy
 * the prompt even when no agent is running.
 */
export function buildTerminalContextMenuItems(input: TerminalContextMenuInput): ContextMenuItem[] {
  const name = (session: Session): string => input.displayNames[session.id] ?? session.title;
  const items: ContextMenuItem[] = [
    {
      label: 'Copy',
      shortcut: 'Ctrl+Shift+C',
      disabled: !input.hasSelection,
      onSelect: input.onCopy,
    },
    { label: 'Paste', shortcut: 'Ctrl+V', onSelect: input.onPaste },
    { kind: 'separator' },
  ];

  if (input.currentAgent !== null) {
    const currentAgent = input.currentAgent;
    items.push({
      label: 'Paste into this agent',
      detail: 'Insert into input to ask a follow-up',
      disabled: !input.hasSelection,
      onSelect: () => input.onQuickSend(currentAgent, { sameSession: true }),
    });
  }

  if (input.otherAgents.length === 1) {
    const other = input.otherAgents[0];
    if (other !== undefined) {
      items.push({
        label: `Send to ${name(other)}`,
        detail: 'Paste into input and switch tab',
        disabled: !input.hasSelection,
        onSelect: () => input.onQuickSend(other, { sameSession: false }),
      });
    }
  } else if (input.otherAgents.length > 1) {
    items.push({
      label: 'Send to another agent',
      disabled: !input.hasSelection,
      submenu: input.otherAgents.map((other) => ({
        label: name(other),
        onSelect: () => input.onQuickSend(other, { sameSession: false }),
      })),
    });
  }

  items.push({
    label: 'Ask Agent…',
    shortcut: 'Ctrl+Shift+A',
    detail: 'Compose question or task with options',
    disabled: !input.hasSelection,
    onSelect: input.onOpenAskDialog,
  });

  return items;
}

/**
 * Whether the PTY behind the terminal is a Windows ConPTY. ConPTY never
 * forwards a real `Shift+Enter`, so the sequence has to be synthesized there.
 */
export function isWindowsPlatform(): boolean {
  const platform = typeof window === 'undefined' ? undefined : window.nest?.platform;
  if (platform === 'win32') return true;
  if (platform !== undefined) return false;
  return typeof navigator !== 'undefined' && navigator.userAgent.includes('Windows');
}

interface TerminalPaneProps {
  client: NestClient;
  task: Task | null;
  /** Drives the first-run empty state instead of the generic "no task" one. */
  hasProjects: boolean;
  sessions: Session[];
  selectedSessionId: string | null;
  /** Sessions currently receiving a prompt; their terminals pause input. */
  sendingSessionIds?: ReadonlySet<string>;
  harnesses: HarnessProfile[];
  /** Every known profile is switched off in Settings. */
  allHarnessesDisabled: boolean;
  /** Fonts, cursor and colours for the xterm instances. */
  terminal: TerminalPreferences;
  /**
   * The palette those settings resolve to: a built-in one, or a catalog or
   * extension theme. Falls back to `terminal.theme` when the shell has not
   * resolved one yet.
   */
  terminalTheme?: ThemeTerminalPalette;
  busy: boolean;
  /**
   * The terminal surface is on screen. The layer itself is never unmounted: it
   * is hidden with CSS, so a hidden terminal must not measure itself and the
   * visible one re-fits when it comes back.
   */
  visible: boolean;
  /**
   * Every session of every task: the pool the mounted terminals are kept in.
   * Optional, because a caller that only has the sessions of the selected task
   * keeps the old behaviour, where leaving a task drops its terminals.
   */
  allSessions?: Session[];
  /**
   * Bumped by the `Find in terminal` button of the strip. The active view opens
   * its find bar on a change, the same bar `Ctrl+F` opens.
   */
  findNonce?: number;
  /**
   * Bumped after a same-session quick paste: the active view drops its
   * highlight and takes the focus so the follow-up can be typed at once.
   */
  clearSelectionNonce?: number;
  onStart: (harnessId: string) => void;
  /** Harness started by the plus button without opening the picker, or `ask`. */
  newSessionDefault: string;
  onResume: (session: Session) => void;
  onNewSession: (session: Session) => void;
  resumableHarnesses: ReadonlySet<string>;
  onError: (message: string) => void;
  onOpenPalette: () => void;
  onOpenSettings: () => void;
  onAddProject: () => void;
  /** The start screen reopens a saved conversation; omitted when unwired. */
  onOpenConversation?: (taskId: string, conversation: HarnessConversation) => void;
  /** `Open Diff` of the start screen. */
  onOpenDiff?: () => void;
  /** `Git Graph` of the start screen. */
  onOpenGraph?: () => void;
  /**
   * The user asked for the composer about terminal text. The host opens
   * `AskAgentDialog`; this pane only knows where the text came from.
   */
  onAskSelection?: (selection: AskTerminalSelectionContext) => void;
  /**
   * One-click paste of selected terminal output into an agent input with
   * `submit: false`. Resolves `true` once the text reached the PTY, so the
   * same-session flow can focus the terminal and clear the selection.
   */
  onQuickSendSelection?: (
    selection: AskTerminalSelectionContext,
    target: Session,
    options: { sameSession: boolean },
  ) => Promise<boolean> | void;
  /**
   * The text selected in the active view, `null` once it is empty or the view
   * is no longer the active one. The strip uses it for its selection actions.
   */
  onActiveSelectionChange?: (sessionId: string, text: string | null) => void;
  /** Ctrl+click on a `path:line` reference in this terminal; absent disables the links. */
  onOpenFileReference?: (reference: string) => void;
}

export function TerminalPane(props: TerminalPaneProps) {
  const { task, sessions, selectedSessionId, visible } = props;
  // The selected session of the selected task: the only view that may be
  // active, fit itself or take the focus. A session of another task is mounted
  // and warm, never active.
  const activeSessionId = resolveActiveSessionId(sessions, selectedSessionId);
  // Seeded from the selection: the first render already contains the active
  // session, so the pane never paints one empty frame before the effect below
  // runs, and a static render carries the active view too.
  const [mounted, setMounted] = useState<string[]>(() =>
    selectedSessionId === null ? [] : [selectedSessionId],
  );
  const terminalTheme = props.terminalTheme ?? BUILTIN_TERMINAL_THEMES[props.terminal.theme];
  /** The sessions the mounted views may come from: every task, or just this one. */
  const pool = props.allSessions ?? sessions;
  /** How a toast and the context menu name a session, e.g. `Claude #1`. */
  const displayNames = useMemo(
    () => sessionLabels(props.sessions, props.harnesses, selectedSessionId).displayNames,
    [props.harnesses, props.sessions, selectedSessionId],
  );

  useEffect(() => {
    setMounted((prev) => {
      const next = pushMountedSession(prev, selectedSessionId);
      const unchanged = next.length === prev.length && next.every((id, i) => id === prev[i]);
      return unchanged ? prev : next;
    });
  }, [selectedSessionId]);

  // Only a session that is gone for good leaves the list: switching tasks keeps
  // the terminals of the task that was left.
  useEffect(() => {
    setMounted((prev) => {
      const next = pruneMountedSessions(prev, pool);
      return next.length === prev.length ? prev : next;
    });
  }, [pool]);

  const mountedSessions = useMemo(() => resolveMountedSessions(pool, mounted), [mounted, pool]);

  // Quick-send targets belong to the active view only: its context menu offers
  // the other live agents. Inactive views get the shared empty value, and the
  // active one reuses its memoized arrays so a re-render of the pane does not
  // repaint every warm terminal.
  const activeTargets = useMemo<QuickSendTargets>(() => {
    if (task === null || activeSessionId === null) return EMPTY_TARGETS;
    return pickQuickSendTargets(props.sessions, task.id, activeSessionId);
  }, [activeSessionId, props.sessions, task]);

  return (
    <div className="terminal-body">
      {!task ? (
        <EmptyState title={props.hasProjects ? 'No task selected' : 'Add your first repository'}>
          {props.hasProjects ? (
            'Pick a project or task in the left column to open a workspace.'
          ) : (
            <>
              Nest creates isolated worktrees for every task.
              <br />
              <Button
                variant="primary"
                size="sm"
                className="empty-state-action"
                onClick={props.onAddProject}
              >
                Add project
              </Button>
            </>
          )}
        </EmptyState>
      ) : null}

      {task && sessions.length === 0 ? (
        <StartScreen
          client={props.client}
          task={task}
          harnesses={props.harnesses}
          busy={props.busy}
          allDisabled={props.allHarnessesDisabled}
          newSessionDefault={props.newSessionDefault}
          onStart={props.onStart}
          onOpenSettings={props.onOpenSettings}
          onOpenConversation={props.onOpenConversation}
          onOpenDiff={props.onOpenDiff}
          onOpenGraph={props.onOpenGraph}
        />
      ) : null}

      {mountedSessions.map((session) => {
        const targets = resolveViewTargets(activeSessionId, session.id, activeTargets);
        return (
          <TerminalView
            key={session.id}
            client={props.client}
            session={session}
            terminal={props.terminal}
            terminalTheme={terminalTheme}
            active={session.id === activeSessionId}
            visible={visible}
            sending={props.sendingSessionIds?.has(session.id) ?? false}
            findNonce={props.findNonce ?? 0}
            clearSelectionNonce={props.clearSelectionNonce ?? 0}
            canResume={props.resumableHarnesses.has(session.harnessId)}
            currentAgent={targets.currentAgent}
            otherAgents={targets.otherAgents}
            displayNames={displayNames}
            onResume={props.onResume}
            onNewSession={props.onNewSession}
            onError={props.onError}
            onOpenPalette={props.onOpenPalette}
            onQuickSend={props.onQuickSendSelection}
            onAskSelection={props.onAskSelection}
            onSelectionChange={props.onActiveSelectionChange}
            onOpenFileReference={props.onOpenFileReference}
          />
        );
      })}
    </div>
  );
}

/**
 * One quiet line under a start card. A known profile gets a short curated
 * subtitle, a custom command shows its command verbatim, and anything else
 * keeps its description unless that description only repeats the label.
 */
const HARNESS_SUBTITLES: Record<string, string> = {
  claude: 'Anthropic agent',
  codex: 'OpenAI agent',
  copilot: 'GitHub Copilot agent',
  dsh: 'DeepSeek agent',
  fake: 'Deterministic test harness',
  opencode: 'Open-source agent',
  pi: 'pi coding agent',
  qwen: 'Qwen agent',
  shell: 'Plain shell in this workspace',
  zcode: 'Z.ai agent',
};

const normalizeLabel = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '');

export function harnessSubtitle(harness: HarnessProfile): string {
  if (harness.id === 'custom') return harness.description.trim() || 'Custom command';
  const known = HARNESS_SUBTITLES[harness.id];
  if (known) return known;
  const description = harness.description.trim().replace(/\s+CLI$/i, '');
  if (!description || normalizeLabel(description) === normalizeLabel(harness.label)) {
    return isShellHarnessId(harness.id) ? 'Plain shell' : 'CLI agent';
  }
  return description;
}

/** How many saved conversations the start screen lists. */
const RECENT_LIMIT = 4;

/**
 * Delay before the start screen scans harness histories. Mounting it at app
 * startup must not launch filesystem walks while the window is still settling.
 */
export const START_SCREEN_HISTORY_DELAY_MS = 600;

/**
 * The saved conversations of the workspace, newest first. It is a start-screen
 * nicety only: a failure leaves the list empty and never blocks the cards.
 * The list comes from the shared cache, so opening the `Sessions` tab of the
 * same task paints at once instead of scanning the harness directories again.
 */
function useRecentConversations(
  client: NestClient,
  taskId: string,
  enabled: boolean,
): HarnessConversation[] {
  const readCached = () => (enabled ? harnessHistoryCache.get(taskId) : null);
  // The third argument is the server snapshot: the renderer tests draw the
  // start screen with `renderToStaticMarkup`, which requires one.
  const cached = useSyncExternalStore(harnessHistoryCache.subscribe, readCached, readCached);
  useEffect(() => {
    if (!enabled || harnessHistoryCache.isFresh(taskId)) return;
    const timer = window.setTimeout(() => {
      // The rejection is not shown: a missing history must not block the cards.
      void loadHarnessHistory(client, taskId).catch(() => {});
    }, START_SCREEN_HISTORY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [client, taskId, enabled]);
  return cached?.entries ?? [];
}

export interface StartScreenProps {
  client: NestClient;
  task: Task;
  harnesses: HarnessProfile[];
  busy: boolean;
  allDisabled: boolean;
  newSessionDefault: string;
  onStart: (harnessId: string) => void;
  onOpenSettings: () => void;
  onOpenConversation?: (taskId: string, conversation: HarnessConversation) => void;
  onOpenDiff?: () => void;
  onOpenGraph?: () => void;
}

/**
 * What the center shows before the first session of a task: where the user is,
 * one card per agent, the plain shell and the two git shortcuts, and the saved
 * conversations that can be picked up again.
 */
export function StartScreen({
  client,
  task,
  harnesses,
  busy,
  allDisabled,
  newSessionDefault,
  onStart,
  onOpenSettings,
  onOpenConversation,
  onOpenDiff,
  onOpenGraph,
}: StartScreenProps) {
  const available = harnesses.filter((harness) => harness.available);
  const shells = available.filter((harness) => isShellHarnessId(harness.id));
  const agents = available.filter((harness) => !isShellHarnessId(harness.id));
  const history = useRecentConversations(client, task.id, onOpenConversation !== undefined);
  const recent = [...history]
    .sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''))
    .slice(0, RECENT_LIMIT);

  const card = (harness: HarnessProfile, className: string) => (
    <button
      key={harness.id}
      type="button"
      className={className}
      disabled={busy}
      title={harness.description}
      onClick={() => onStart(harness.id)}
    >
      <span className="start-card-head">
        <span className="start-card-icon">
          <HarnessIcon id={harness.id} size={14} />
        </span>
        <span className="start-card-label">{harness.label}</span>
        {harness.id === newSessionDefault ? (
          <span className="start-card-badge">Default</span>
        ) : null}
      </span>
      <em className="start-card-sub">{harnessSubtitle(harness)}</em>
    </button>
  );

  return (
    <div className="start-screen">
      <div className="start-inner">
        <header className="start-header">
          <div className="start-head-row">
            <span className="start-icon">
              <TerminalIcon size={14} />
            </span>
            <h2>{task.kind === 'checkout' ? 'Main checkout' : task.title}</h2>
          </div>
          <div className="start-head-meta">
            {task.branch ? (
              <span className="start-branch" title={`Branch ${task.branch}`}>
                <BranchIcon size={10} />
                <code>{task.branch}</code>
              </span>
            ) : null}
            <span className="start-workspace" title={task.workspacePath}>
              {shortPath(task.workspacePath, 56)}
            </span>
          </div>
          <p className="start-subtitle">Launch an agent or shell in this workspace.</p>
        </header>

        {available.length === 0 ? (
          <div className="start-hint">
            {allDisabled ? (
              <>
                Every harness profile is disabled. Turn one on in{' '}
                <button type="button" className="link-btn" onClick={onOpenSettings}>
                  Settings
                </button>
                .
              </>
            ) : (
              <>
                No harness commands found on PATH. Install Claude Code, Codex, Qwen Code or
                OpenCode, or add a custom command in Settings.
              </>
            )}
          </div>
        ) : null}

        {agents.length > 0 ? (
          <section className="start-section">
            <span className="section-label">Agents</span>
            <div className="start-grid">{agents.map((item) => card(item, 'start-card'))}</div>
          </section>
        ) : null}

        {shells.length > 0 || onOpenDiff || onOpenGraph ? (
          <section className="start-section">
            <span className="section-label">Workspace</span>
            <div className="start-quick-row">
              {shells.map((item) => card(item, 'start-card start-card-shell'))}
              {onOpenDiff ? (
                <button type="button" className="start-quick" onClick={onOpenDiff}>
                  <DiffSplitIcon size={12} />
                  <span>Open Diff</span>
                </button>
              ) : null}
              {onOpenGraph ? (
                <button type="button" className="start-quick" onClick={onOpenGraph}>
                  <BranchIcon size={12} />
                  <span>Git Graph</span>
                </button>
              ) : null}
            </div>
          </section>
        ) : null}

        {onOpenConversation && recent.length > 0 ? (
          <section className="start-section">
            <span className="section-label">Recent conversations</span>
            <div className="start-recent">
              {recent.map((conversation) => (
                <button
                  key={`${conversation.harnessId}:${conversation.id}`}
                  type="button"
                  className="start-recent-row"
                  disabled={busy}
                  title={conversation.title}
                  onClick={() => onOpenConversation(task.id, conversation)}
                >
                  <HarnessIcon id={conversation.harnessId} size={12} />
                  <span className="start-recent-title">{conversation.title}</span>
                  {conversation.updatedAt ? (
                    <span className="start-recent-time">
                      {relativeTime(conversation.updatedAt)}
                    </span>
                  ) : null}
                </button>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

interface TerminalViewProps {
  client: NestClient;
  session: Session;
  terminal: TerminalPreferences;
  /** The resolved xterm palette; changing it repaints without a remount. */
  terminalTheme: ThemeTerminalPalette;
  /** The selected session of the task. */
  active: boolean;
  /** The terminal surface is the one on screen; a hidden layer never fits. */
  visible: boolean;
  /** A prompt is being pasted and submitted into this session. */
  sending?: boolean;
  /** Bumped by the strip's Find button; opens the find bar of the active view. */
  findNonce?: number;
  /** Bumped after a same-session quick paste; clears the highlight and focuses. */
  clearSelectionNonce?: number;
  canResume: boolean;
  /** The agent this tab belongs to, when the tab itself is a live agent. */
  currentAgent: Session | null;
  /** Every other live agent of the task, in tab order. */
  otherAgents: readonly Session[];
  /** Display names keyed by session id, as the strip and the toasts use them. */
  displayNames: Readonly<Record<string, string>>;
  onError: (message: string) => void;
  onResume: (session: Session) => void;
  onNewSession: (session: Session) => void;
  onOpenPalette: () => void;
  onQuickSend?: (
    selection: AskTerminalSelectionContext,
    target: Session,
    options: { sameSession: boolean },
  ) => Promise<boolean> | void;
  onAskSelection?: (selection: AskTerminalSelectionContext) => void;
  onSelectionChange?: (sessionId: string, text: string | null) => void;
  /** Ctrl+click on a `path:line` reference here; absent leaves the line plain. */
  onOpenFileReference?: (reference: string) => void;
}

function TerminalViewImpl({
  client,
  session,
  terminal,
  terminalTheme,
  active,
  visible,
  sending = false,
  findNonce = 0,
  clearSelectionNonce = 0,
  canResume,
  currentAgent,
  otherAgents,
  displayNames,
  onError,
  onResume,
  onNewSession,
  onOpenPalette,
  onQuickSend,
  onAskSelection,
  onSelectionChange,
  onOpenFileReference,
}: TerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const applyFitRef = useRef<() => void>(() => {});
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const warnedRef = useRef(false);
  const statusRef = useRef(session.status);
  statusRef.current = session.status;
  /**
   * Read through refs, not the effect closure: the effect runs once per
   * `session.id` and would otherwise keep a stale harness or resume flag.
   */
  const canResumeRef = useRef(canResume);
  canResumeRef.current = canResume;
  const harnessIdRef = useRef(session.harnessId);
  harnessIdRef.current = session.harnessId;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onOpenPaletteRef = useRef(onOpenPalette);
  onOpenPaletteRef.current = onOpenPalette;
  const onQuickSendRef = useRef(onQuickSend);
  onQuickSendRef.current = onQuickSend;
  const onAskSelectionRef = useRef(onAskSelection);
  onAskSelectionRef.current = onAskSelection;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onOpenFileReferenceRef = useRef(onOpenFileReference);
  onOpenFileReferenceRef.current = onOpenFileReference;
  /** The label is read through a ref: a rename must reach the key handler. */
  const sourceLabelRef = useRef(displayNames[session.id] ?? session.title);
  sourceLabelRef.current = displayNames[session.id] ?? session.title;

  /** The layer is on screen; the fit below skips a hidden terminal. */
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  /**
   * The session is receiving a prompt. Read through refs: the xterm effect
   * mounts once per session, so the key handler and `sendInput` must always
   * see the live value plus the per-send manual unlock.
   */
  const [unlocked, setUnlocked] = useState(false);
  const unlockedRef = useRef(unlocked);
  unlockedRef.current = unlocked;
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const previousSendingRef = useRef(sending);

  /**
   * This view is the selected session of the selected task. The terminals of
   * other tasks are mounted but hidden, so they must never fit themselves and
   * resize a PTY nobody is looking at.
   */
  const activeRef = useRef(active);
  activeRef.current = active;

  /**
   * The preferences the live `Terminal` currently carries. A change that
   * arrives while the view is hidden is parked here until the terminal is
   * measured on screen: xterm caches glyph widths the moment a font option is
   * assigned, and a `display: none` host reports every width as zero.
   */
  const terminalRef = useRef(terminal);
  terminalRef.current = terminal;
  const appliedTerminalRef = useRef<TerminalPreferences | null>(null);

  /**
   * The palette the live `Terminal` carries. It is tracked apart from the
   * preferences because a theme can change on its own — a terminal linked to
   * the app theme, or an extension theme enabled elsewhere — and that must
   * repaint the existing xterm instead of remounting it and losing the PTY.
   */
  const themeRef = useRef(terminalTheme);
  themeRef.current = terminalTheme;
  const appliedThemeRef = useRef<ThemeTerminalPalette | null>(null);

  /**
   * The open right-click menu and the text it was opened on. Captured here, at
   * the moment of the click, so a later focus change never loses the selection
   * the user wants to copy or send.
   */
  const [menu, setMenu] = useState<{
    anchor: { x: number; y: number };
    selection: string;
  } | null>(null);

  const copyText = useCallback(
    (text: string): void => {
      if (text === '') return;
      void client
        .invoke('clipboard.write', { text })
        .catch((error) => onErrorRef.current(`Copy: ${errorMessage(error)}`));
    },
    [client],
  );

  const pasteClipboard = useCallback((): void => {
    const term = termRef.current;
    if (!term) return;
    if (sendingRef.current && !unlockedRef.current) return;
    void client
      .invoke('clipboard.read', {})
      .then(({ text }) => {
        // The guard may have changed while the clipboard was read.
        if (sendingRef.current && !unlockedRef.current) return;
        if (text) term.paste(text);
      })
      .catch((error) => onErrorRef.current(`Paste: ${errorMessage(error)}`));
  }, [client]);

  /** A hidden layer has no box, so it must not be measured or painted. */
  const hostMeasurable = (): boolean => {
    const host = hostRef.current;
    return Boolean(host && host.clientWidth > 0 && host.clientHeight > 0);
  };

  const applyTerminalOptions = useCallback(
    (term: Terminal, prefs: TerminalPreferences, theme: ThemeTerminalPalette): void => {
      term.options.fontFamily = prefs.fontFamily;
      term.options.fontSize = prefs.fontSize;
      // xterm throws on lineHeight < 1 and would abort the assignments below.
      term.options.lineHeight = Math.max(1, prefs.lineHeight);
      term.options.scrollback = prefs.scrollback;
      term.options.cursorStyle = prefs.cursorStyle;
      term.options.cursorBlink = prefs.cursorBlink;
      term.options.theme = theme;
      appliedTerminalRef.current = prefs;
      appliedThemeRef.current = theme;
      applyFitRef.current();
      term.refresh(0, Math.max(0, term.rows - 1));
    },
    [],
  );

  /**
   * A local font can finish loading after xterm measured its fallback glyphs,
   * which leaves every cell at the wrong width. Re-fit and repaint once, and
   * only while the terminal is really on screen. Returns a cancel function.
   */
  const remeasureAfterFonts = useCallback((): (() => void) => {
    let disposed = false;
    const refresh = (): void => {
      if (disposed) return;
      const term = termRef.current;
      if (!term || !hostMeasurable()) return;
      applyFitRef.current();
      term.refresh(0, Math.max(0, term.rows - 1));
    };
    const frame = requestAnimationFrame(refresh);
    const fonts = typeof document === 'undefined' ? undefined : document.fonts;
    if (fonts) void fonts.ready.then(refresh).catch(() => {});
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
    };
  }, []);

  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [findResults, setFindResults] = useState({ index: -1, count: 0 });
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const queryRef = useRef(query);
  queryRef.current = query;
  /**
   * The nonce this view has already acted on. Opening the bar is an event, not
   * a state: a nonce that simply stays set must not reopen a bar the user
   * closed, and switching tabs or coming back from `Diff` flips `active` and
   * `visible` without meaning "find" again.
   */
  const lastFindNonceRef = useRef(findNonce);
  /** The clear nonce this view already acted on. */
  const lastClearNonceRef = useRef(clearSelectionNonce);

  const runFind = (direction: 'next' | 'prev', value = queryRef.current): void => {
    const search = searchRef.current;
    if (!search) return;
    const term = value.trim();
    if (!term) {
      search.clearDecorations();
      setFindResults({ index: -1, count: 0 });
      return;
    }
    const options = {
      caseSensitive: false,
      incremental: direction === 'next',
      decorations: SEARCH_DECORATIONS,
    };
    if (direction === 'next') search.findNext(term, options);
    else search.findPrevious(term, options);
  };

  const closeFind = (): void => {
    setFindOpen(false);
    searchRef.current?.clearDecorations();
    setFindResults({ index: -1, count: 0 });
    termRef.current?.focus();
  };

  useEffect(() => {
    if (!findOpen) return;
    findInputRef.current?.focus();
    findInputRef.current?.select();
    if (queryRef.current.trim()) runFind('next');
    // Only react to opening the bar; typing is handled by the input itself.
  }, [findOpen]);

  // The strip's Find button bumps the nonce. Only the view the user is looking
  // at reacts, so a hidden terminal never takes the focus away, and a nonce
  // that was already consumed never reopens the bar on its own.
  useEffect(() => {
    const open = consumeFindRequest({
      nonce: findNonce,
      lastNonce: lastFindNonceRef.current,
      active,
      visible,
    });
    lastFindNonceRef.current = findNonce;
    if (open) setFindOpen(true);
  }, [findNonce, active, visible]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    // Mount-time snapshot: the effects below compare against it to know which
    // preferences and palette the live Terminal already carries.
    const initialPrefs = terminalRef.current;
    const initialTheme = themeRef.current;

    const term = new Terminal({
      cursorBlink: initialPrefs.cursorBlink,
      cursorStyle: initialPrefs.cursorStyle,
      fontFamily: initialPrefs.fontFamily,
      fontSize: initialPrefs.fontSize,
      // A line height under 1 throws inside xterm and aborts the constructor.
      lineHeight: Math.max(1, initialPrefs.lineHeight),
      scrollback: initialPrefs.scrollback,
      // Fallback-heavy stacks draw some glyphs wider than their cell; let xterm
      // squeeze them instead of clipping or overlapping.
      rescaleOverlappingGlyphs: true,
      // SearchAddon highlights matches through the decorations API, which xterm
      // still exposes behind allowProposedApi. xterm is pinned, so the surface
      // cannot drift between releases.
      allowProposedApi: true,
      theme: initialTheme,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    appliedTerminalRef.current = initialPrefs;
    appliedThemeRef.current = initialTheme;

    const search = new SearchAddon();
    term.loadAddon(search);
    searchRef.current = search;
    const searchResults = search.onDidChangeResults(({ resultIndex, resultCount }) => {
      setFindResults({ index: resultIndex, count: resultCount });
    });

    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        event.preventDefault();
        void client
          .invoke('app.openExternal', { url: uri })
          .catch((error) => onErrorRef.current(errorMessage(error)));
      }),
    );

    // A file reference is a link only while Ctrl is held, so a plain hover and a
    // drag selection look exactly as before.
    const ctrlHeld = { current: false };
    const trackCtrl = (event: MouseEvent | KeyboardEvent): void => {
      ctrlHeld.current = event.ctrlKey;
    };
    host.addEventListener('mousemove', trackCtrl, true);
    host.addEventListener('keydown', trackCtrl, true);
    host.addEventListener('keyup', trackCtrl, true);

    const fileLinks = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const handler = onOpenFileReferenceRef.current;
        if (!handler || !ctrlHeld.current) {
          callback(undefined);
          return;
        }
        const line = term.buffer.active.getLine(bufferLineNumber - 1);
        if (!line) {
          callback(undefined);
          return;
        }
        const links = findTerminalFileLinks(line).map((range) => ({
          range: {
            start: { x: range.startX, y: bufferLineNumber },
            end: { x: range.endX, y: bufferLineNumber },
          },
          text: range.text,
          activate: (event: MouseEvent, text: string) => {
            // A release of Ctrl between hover and click must not open anything.
            if (!event.ctrlKey) return;
            handler(text);
          },
        }));
        callback(links.length > 0 ? links : undefined);
      },
    });

    const copySelection = (): void => {
      copyText(term.getSelection());
    };

    /**
     * The keyboard protocol the program in this PTY has switched on. Agents
     * negotiate it on startup, so the modified-Enter encoding below follows the
     * live stream instead of a fixed guess.
     */
    const inputMode = new TerminalInputModeTracker();
    const isWindows = isWindowsPlatform();
    /**
     * The key whose companion `keypress`/`keyup` events belong to a modified
     * Enter this handler already sent. xterm would otherwise emit a second,
     * plain `\r` for the same keystroke.
     */
    let suppressedEnterCode: string | null = null;

    const sendInput = (data: string): void => {
      // A prompt is mid-paste into this session: user keystrokes must not race
      // it. The banner's Unlock lifts the guard for the rest of this send.
      if (sendingRef.current && !unlockedRef.current) return;
      if (statusRef.current === 'exited' || statusRef.current === 'failed') {
        if (!warnedRef.current) {
          warnedRef.current = true;
          onErrorRef.current(
            canResumeRef.current
              ? 'This session is paused. Press Resume or New session to continue in this tab.'
              : 'This session ended. Press New session to start a fresh session in this tab.',
          );
        }
        return;
      }
      void client
        .invoke('sessions.write', { sessionId: session.id, data })
        .catch((error) => onErrorRef.current(`Terminal input: ${errorMessage(error)}`));
    };

    /**
     * Intercepts `Shift+Enter`, `Ctrl+Enter` and — while xterm's
     * `modifyOtherKeys` is active — `Alt+Enter`, and writes the encoding the
     * harness understands. Plain Enter and IME compositions fall through to
     * xterm untouched.
     */
    const handleModifiedEnter = (event: KeyboardEvent): boolean => {
      if (event.type === 'keydown') {
        const sequence = resolveModifiedEnterSequence(event, {
          harnessId: harnessIdRef.current,
          isWindows,
          kittyFlags: inputMode.flags,
          modifyOtherKeys: inputMode.modifyOtherKeys,
        });
        if (sequence !== null) {
          event.preventDefault();
          suppressedEnterCode = event.code || 'Enter';
          // Written straight to the PTY: letting xterm encode it would lose the
          // modifier and submit the prompt instead of breaking the line.
          sendInput(sequence);
          return false;
        }
        // Any keydown that is not an intercepted modified Enter ends the
        // suppression window: a lost `keyup` (focus moved away mid-press) must
        // never leave a plain Enter suppressed.
        suppressedEnterCode = null;
        return true;
      }
      if (suppressedEnterCode !== null && (event.code || event.key) === suppressedEnterCode) {
        if (event.type === 'keyup') suppressedEnterCode = null;
        event.preventDefault();
        return false;
      }
      return true;
    };

    term.attachCustomKeyEventHandler((event) => {
      const action = resolveTerminalKeyAction(event, {
        hasSelection: term.hasSelection(),
        findOpen: findOpenRef.current,
      });
      // App shortcuts still work while a prompt is sending; only keys that
      // would reach the PTY (or paste into it) are paused.
      if (shouldBlockTerminalInput(action, sendingRef.current && !unlockedRef.current)) {
        if (action === 'paste') event.preventDefault();
        return false;
      }
      switch (action) {
        case 'copy':
          event.preventDefault();
          copySelection();
          return false;
        case 'paste':
          event.preventDefault();
          pasteClipboard();
          return false;
        case 'palette':
          event.preventDefault();
          onOpenPaletteRef.current();
          return false;
        case 'find':
          event.preventDefault();
          setFindOpen(true);
          return false;
        case 'ask-agent': {
          event.preventDefault();
          // Blank rows of a terminal are still a "selection": never open an
          // empty composer for them, and never send the key to the PTY either.
          const text = selectableTerminalText(term.getSelection());
          if (text === null) return false;
          onAskSelectionRef.current?.({
            sourceSessionId: session.id,
            sourceLabel: sourceLabelRef.current,
            excerpt: text,
          });
          return false;
        }
        case 'close-find':
          event.preventDefault();
          setFindOpen(false);
          search.clearDecorations();
          setFindResults({ index: -1, count: 0 });
          term.focus();
          return false;
        case 'pass-to-app':
          return false;
        case 'pass-to-term':
          return handleModifiedEnter(event);
      }
    });

    // Subscribe before asking for history: chunks that arrive while the
    // snapshot is in flight are buffered and only the part the snapshot does
    // not cover is written afterwards, in arrival order.
    //
    // A large replay is written in slices across frames; output that arrives
    // meanwhile is queued behind it, so the two never interleave in xterm.
    let pendingOutput = '';
    let cancelReplay: (() => void) | null = null;
    let replaying = false;
    const drainOutput = (): void => {
      // A chunked replay in flight owns the terminal: a live chunk that arrives
      // now only joins `pendingOutput` and is written after the last slice.
      if (replaying || pendingOutput.length === 0) return;
      const data = pendingOutput;
      pendingOutput = '';
      replaying = true;
      let remaining = data.length;
      const cancel = replayTerminal((chunk) => {
        remaining -= chunk.length;
        // Track the keyboard protocol before xterm consumes the chunk: a
        // sequence split across slices is stitched back together by the
        // tracker's own scan tail.
        inputMode.scan(chunk);
        term.write(chunk);
        if (remaining > 0) return;
        replaying = false;
        cancelReplay = null;
        drainOutput();
      }, data);
      // A payload that fits in one slice was written synchronously and has
      // already cleared `replaying`: only a replay still in flight is cancelled.
      if (replaying) cancelReplay = cancel;
    };
    let replay = new TerminalReplay((data) => {
      pendingOutput += data;
      drainOutput();
    });
    const offData = onSessionData(session.id, (chunk) => replay.push(chunk));
    // The scrollback request below closes over this instance, not over `replay`:
    // a reset that lands while the snapshot is in flight disposes it, so a late
    // answer is a harmless no-op instead of writing stale history into the
    // freshly restarted terminal.
    const initialReplay = replay;
    // A restarted session keeps its id but starts a new stream at position 0.
    // Drop what this terminal shows and rebuild the replay, otherwise the new
    // chunks would be trimmed as already covered by the old position.
    const offReset = onSessionReset(session.id, () => {
      cancelReplay?.();
      cancelReplay = null;
      replaying = false;
      pendingOutput = '';
      replay.dispose();
      term.reset();
      // A restarted session starts a fresh stream, so the protocol state of the
      // old one no longer applies.
      inputMode.reset();
      suppressedEnterCode = null;
      warnedRef.current = false;
      lastSizeRef.current = null;
      replay = new TerminalReplay((data) => {
        pendingOutput += data;
        drainOutput();
      });
      replay.attach({ data: '', position: 0 });
    });
    const input = term.onData((data) => {
      sendInput(data);
    });

    // The strip's selection actions follow the view the user is looking at: a
    // hidden or inactive terminal reports nothing, so its old highlight never
    // offers to send text the user cannot see.
    const offSelection = term.onSelectionChange(() => {
      if (!activeRef.current) return;
      onSelectionChangeRef.current?.(session.id, selectableTerminalText(term.getSelection()));
    });

    void client
      .invoke('sessions.scrollback', { sessionId: session.id })
      .then((snapshot) => initialReplay.attach(snapshot))
      .catch((error) => {
        // Keep the terminal live with whatever arrived while history failed.
        initialReplay.attach({ data: '', position: 0 });
        onErrorRef.current(errorMessage(error));
      });

    const sendResize = (cols: number, rows: number) => {
      if (cols <= 0 || rows <= 0) return;
      const last = lastSizeRef.current;
      if (last?.cols === cols && last.rows === rows) return;
      lastSizeRef.current = { cols, rows };
      void client.invoke('sessions.resize', { sessionId: session.id, cols, rows }).catch(() => {});
    };

    const applyFit = () => {
      // A hidden layer has no box: fitting it would ask xterm for a size of
      // zero columns and the PTY would be told 0x0. A terminal of another task
      // is hidden and inactive for the same reason.
      if (!visibleRef.current || !activeRef.current) return;
      if (host.clientWidth <= 0 || host.clientHeight <= 0) return;
      try {
        fit.fit();
        sendResize(term.cols, term.rows);
      } catch {
        // element is hidden or not measured yet
      }
    };
    applyFitRef.current = applyFit;

    let frame = 0;
    const scheduleFit = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        applyFit();
      });
    };

    const observer = new ResizeObserver(scheduleFit);
    observer.observe(host);
    const initialFrame = requestAnimationFrame(applyFit);

    return () => {
      cancelAnimationFrame(initialFrame);
      if (frame !== 0) cancelAnimationFrame(frame);
      observer.disconnect();
      fileLinks.dispose();
      host.removeEventListener('mousemove', trackCtrl, true);
      host.removeEventListener('keydown', trackCtrl, true);
      host.removeEventListener('keyup', trackCtrl, true);
      searchResults.dispose();
      offData();
      offReset();
      offSelection.dispose();
      // The selection of this view is gone with it; never leave a stale pill.
      onSelectionChangeRef.current?.(session.id, null);
      // A late chunk or a snapshot that resolves after unmount must not touch
      // the disposed xterm.
      replay.dispose();
      // Stop a chunked replay that is still scheduled: the xterm below is gone.
      cancelReplay?.();
      cancelReplay = null;
      replaying = false;
      pendingOutput = '';
      input.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
      applyFitRef.current = () => {};
      appliedTerminalRef.current = null;
      appliedThemeRef.current = null;
      lastSizeRef.current = null;
    };
  }, [client, copyText, pasteClipboard, session.id]);

  // Leaving this view drops the strip's selection actions, and coming back
  // reports the selection xterm still holds: a tab the user returns to from
  // `Diff` keeps the highlight, so the pill must come back with it. A menu left
  // open over a tab the user just left is closed with it.
  useEffect(() => {
    if (!active || !visible) setMenu(null);
    if (!active) {
      onSelectionChangeRef.current?.(session.id, null);
      return;
    }
    if (!visible) return;
    const term = termRef.current;
    if (!term) return;
    onSelectionChangeRef.current?.(session.id, selectableTerminalText(term.getSelection()));
  }, [active, session.id, visible]);

  // A same-session quick paste has left its block in this agent's own input:
  // drop the highlight and put the caret back so the follow-up can be typed
  // right after it, then submitted with Enter.
  useEffect(() => {
    if (clearSelectionNonce === lastClearNonceRef.current) return;
    lastClearNonceRef.current = clearSelectionNonce;
    if (!active || !visible) return;
    const term = termRef.current;
    term?.clearSelection();
    term?.focus();
    onSelectionChangeRef.current?.(session.id, null);
  }, [active, clearSelectionNonce, session.id, visible]);

  // Coming back to the terminals (a session tab, `Ctrl+\`` or closing a tool
  // tab) re-fits the visible xterm: it was hidden while the layer was, so its
  // real size was never measured. Focus stays off a hidden layer. Preferences
  // that arrived while it was hidden are applied here, with the host visible.
  useEffect(() => {
    if (!active || !visible) return;
    const term = termRef.current;
    term?.focus();
    const pending = terminalRef.current;
    const pendingTheme = themeRef.current;
    if (
      term &&
      (appliedTerminalRef.current !== pending || appliedThemeRef.current !== pendingTheme) &&
      hostMeasurable()
    ) {
      applyTerminalOptions(term, pending, pendingTheme);
    }
    applyFitRef.current();
  }, [active, visible, applyTerminalOptions]);

  // Settings save updates an already-open terminal without remounting it. This
  // only runs while the host is on screen: assigning font options to a hidden
  // terminal makes xterm cache zero-width glyphs. Pending values wait for the
  // reactivation effect above. A palette change is handled here too, so an
  // enabled or removed extension theme repaints the live terminal in place.
  useEffect(() => {
    const term = termRef.current;
    if (!term || !active || !visible) return;
    if (appliedTerminalRef.current === terminal && appliedThemeRef.current === terminalTheme) {
      return;
    }
    if (!hostMeasurable()) return;
    applyTerminalOptions(term, terminal, terminalTheme);
  }, [terminal, terminalTheme, active, visible, applyTerminalOptions]);

  // Re-measure once the font stack has loaded: a freshly installed family is
  // used a tick after xterm first measured its fallback glyphs.
  useEffect(() => {
    if (!active || !visible) return;
    return remeasureAfterFonts();
  }, [active, visible, terminal.fontFamily, remeasureAfterFonts]);

  const previousStatusRef = useRef(session.status);
  useEffect(() => {
    const previous = previousStatusRef.current;
    previousStatusRef.current = session.status;
    if (
      (previous === 'exited' || previous === 'failed') &&
      (session.status === 'starting' || session.status === 'running')
    ) {
      // A restarted tab is writable again, so its warning is armed once more.
      warnedRef.current = false;
      lastSizeRef.current = null;
      // A resume in a task the user is not looking at must not steal the focus.
      if (!visibleRef.current || !activeRef.current) return;
      termRef.current?.focus();
      applyFitRef.current();
    }
  }, [session.status]);

  // Each new send starts paused again, even after an explicit Unlock of the
  // previous one; a send that never settles can always be dismissed with
  // Unlock, so the terminal is never locked indefinitely.
  useEffect(() => {
    if (sending && !previousSendingRef.current) {
      setUnlocked(false);
      unlockedRef.current = false;
    }
    previousSendingRef.current = sending;
  }, [sending]);

  return (
    <div
      className={`terminal-view${active ? ' active' : ''}${
        sending && !unlocked ? ' is-sending' : ''
      }`}
      // The host is inset, so the padding around it must follow the terminal
      // palette instead of the app background.
      style={{ backgroundColor: terminalTheme.background }}
    >
      {findOpen ? (
        <div className="terminal-find">
          <input
            ref={findInputRef}
            value={query}
            onChange={(event) => {
              const value = event.target.value;
              setQuery(value);
              runFind('next', value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                runFind(event.shiftKey ? 'prev' : 'next');
              } else if (event.key === 'Escape') {
                event.preventDefault();
                closeFind();
              }
            }}
            placeholder="Find in terminal"
            aria-label="Find in terminal"
            spellCheck={false}
          />
          <span className="find-count">
            {findResults.count === 0
              ? '0/0'
              : `${findResults.index < 0 ? '…' : findResults.index + 1}/${findResults.count}`}
          </span>
          <button className="mini-btn" title="Previous match" onClick={() => runFind('prev')}>
            ↑
          </button>
          <button className="mini-btn" title="Next match" onClick={() => runFind('next')}>
            ↓
          </button>
          <button className="icon-btn" title="Close search" onClick={closeFind}>
            ×
          </button>
        </div>
      ) : null}
      <div
        className="terminal-host"
        ref={hostRef}
        onContextMenu={(event) => {
          // Capture the selection now: the menu takes the focus, and xterm drops
          // the highlight when its canvas loses it.
          event.preventDefault();
          setMenu({
            anchor: { x: event.clientX, y: event.clientY },
            selection: termRef.current?.getSelection() ?? '',
          });
        }}
      />
      {sending && !unlocked ? (
        <div
          className="terminal-sending-banner"
          data-testid="terminal-sending-banner"
          role="status"
          aria-live="polite"
        >
          <span className="terminal-sending-spinner" aria-hidden="true" />
          <span>Sending prompt to this session… Input paused until paste settles.</span>
          <button
            type="button"
            className="mini-btn"
            data-testid="terminal-sending-unlock"
            onClick={() => setUnlocked(true)}
          >
            Unlock
          </button>
        </div>
      ) : null}
      {menu !== null ? (
        <ContextMenu
          anchor={menu.anchor}
          label="Terminal actions"
          onClose={() => setMenu(null)}
          items={buildTerminalContextMenuItems({
            hasSelection: menu.selection.trim().length > 0,
            currentAgent,
            otherAgents,
            displayNames,
            onCopy: () => {
              copyText(menu.selection);
              setMenu(null);
              termRef.current?.focus();
            },
            onPaste: () => {
              setMenu(null);
              termRef.current?.focus();
              pasteClipboard();
            },
            onQuickSend: (target, options) => {
              setMenu(null);
              const selection: AskTerminalSelectionContext = {
                sourceSessionId: session.id,
                sourceLabel: sourceLabelRef.current,
                excerpt: menu.selection,
              };
              // The host focuses and clears this view after a same-session
              // paste; a send to another tab switches to that tab instead.
              void onQuickSendRef.current?.(selection, target, options);
            },
            onOpenAskDialog: () => {
              setMenu(null);
              onAskSelectionRef.current?.({
                sourceSessionId: session.id,
                sourceLabel: sourceLabelRef.current,
                excerpt: menu.selection,
              });
            },
          })}
        />
      ) : null}
      {session.status === 'exited' || session.status === 'failed' ? (
        <div className={`terminal-exit ${session.status}`}>
          <span>
            session {session.status}
            {session.exitCode === null ? '' : ` · exit ${session.exitCode}`}
          </span>
          {canResume ? (
            <span
              className={`resume-mode ${resumeTone(session)}`}
              title={
                session.harnessSessionId
                  ? `continues ${session.harnessSessionId}${
                      resumeTone(session) === 'heuristic'
                        ? ' (unverified: not resumed automatically)'
                        : ''
                    }`
                  : 'continues the latest conversation in this workspace'
              }
            >
              {resumeShortLabel(session)}
            </span>
          ) : null}
          {canResume ? (
            <button className="mini-btn primary" onClick={() => onResume(session)}>
              {resumeActionLabel(session)}
            </button>
          ) : null}
          <button
            className="mini-btn"
            title="Start a fresh session in this tab (clears history)"
            onClick={() => onNewSession(session)}
          >
            New session
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Shallow value equality: `sessionLabels` rebuilds the map for the same names. */
function sameDisplayNames(
  prev: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): boolean {
  if (prev === next) return true;
  const prevKeys = Object.keys(prev);
  if (prevKeys.length !== Object.keys(next).length) return false;
  return prevKeys.every((key) => prev[key] === next[key]);
}

/**
 * Whether two renders of a mounted terminal draw the same thing.
 *
 * A `session:status` for one tab rebuilds the whole sessions array, so the
 * array — and the `displayNames` map and the quick-send targets — get new
 * references even when this view's session did not change. Comparing the drawn
 * values instead of the references keeps every other warm terminal still.
 *
 * An inactive view draws only the common props: it cannot be interacted with, so
 * it never needs `currentAgent`, `otherAgents`, `displayNames` or the
 * interaction callbacks, and it re-renders the moment it becomes active. An
 * active view, however, stores `onError`, `onOpenPalette`, `onQuickSend`,
 * `onAskSelection`, `onSelectionChange` and `onOpenFileReference` in refs:
 * skipping their comparison would leave those refs stale on the terminal the
 * user is looking at, so they are compared whenever `next.active` is true.
 * `onResume`/`onNewSession` are drawn by the exit overlay, so they are always
 * compared.
 */
export function sameTerminalView(prev: TerminalViewProps, next: TerminalViewProps): boolean {
  const sameCommon =
    prev.client === next.client &&
    prev.session === next.session &&
    prev.terminal === next.terminal &&
    prev.terminalTheme === next.terminalTheme &&
    prev.active === next.active &&
    prev.visible === next.visible &&
    Boolean(prev.sending) === Boolean(next.sending) &&
    prev.findNonce === next.findNonce &&
    prev.clearSelectionNonce === next.clearSelectionNonce &&
    prev.canResume === next.canResume &&
    prev.onResume === next.onResume &&
    prev.onNewSession === next.onNewSession;
  if (!sameCommon) return false;
  // Both inactive: the view draws nothing that the remaining props feed.
  if (!next.active) return true;
  // Active: every interaction callback can reach the live terminal through a
  // ref, so a changed reference has to re-render it and refresh those refs.
  return (
    prev.currentAgent === next.currentAgent &&
    prev.otherAgents === next.otherAgents &&
    sameDisplayNames(prev.displayNames, next.displayNames) &&
    prev.onError === next.onError &&
    prev.onOpenPalette === next.onOpenPalette &&
    prev.onQuickSend === next.onQuickSend &&
    prev.onAskSelection === next.onAskSelection &&
    prev.onSelectionChange === next.onSelectionChange &&
    prev.onOpenFileReference === next.onOpenFileReference
  );
}

/** Memoized so a status change in one tab never repaints the other fifteen. */
const TerminalView = memo(TerminalViewImpl, sameTerminalView);
