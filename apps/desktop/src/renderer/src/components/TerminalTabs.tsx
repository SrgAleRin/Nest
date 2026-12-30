import { useEffect, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { isLiveSessionStatus, isShellHarnessId } from '@nest/shared';
import type { HarnessProfile, Session } from '@nest/shared';
import { ChevronDownIcon, CloseIcon, HarnessIcon, PlusIcon } from './Icons';
import { hasOverflow, revealTab, scrollTabsBy } from '../tabScroll';
import type { CenterSurface, CenterTabId } from '../state/centerTabs';
import { moveSessionTab } from '../state/sessions';
import { activateTablistKey } from '../tablist';
import { basename } from '../utils';

/**
 * The label of every tab. A second session with the same title gets a quiet
 * `#2` suffix so two `Terminal` tabs are told apart; the first keeps its plain
 * title, and the base title never changes (the e2e specs match on it).
 */
export function sessionTabLabels(sessions: readonly Session[]): string[] {
  const seen = new Map<string, number>();
  return sessions.map((session) => {
    const count = (seen.get(session.title) ?? 0) + 1;
    seen.set(session.title, count);
    return count === 1 ? session.title : `${session.title} #${count}`;
  });
}

/**
 * Dot class for a single session row or tab. Unread live sessions (e.g. an
 * agent that rang the bell / sent a notification asking for attention) take
 * priority over plain `running`/`idle`, so every indicator shares one palette.
 */
export function sessionDotClass(status: Session['status'], unreadCount = 0): string {
  if (status === 'needs_input' || (isLiveSessionStatus(status) && unreadCount > 0)) {
    return 'dot dot-waiting';
  }
  return `dot dot-${status}`;
}

/** `Terminal #2` -> `['Terminal', '#2']`; a unique title has an empty suffix. */
function splitTabLabel(label: string): [string, string] {
  const match = /^(.*) (#\d+)$/.exec(label);
  if (!match) return [label, ''];
  return [match[1] ?? label, match[2] ?? ''];
}

/**
 * The tooltip of one tab: profile, status, the shortcut that reaches it and,
 * when the strip can rename, the gesture that does it.
 */
function sessionTabTitle(
  session: Session,
  index: number,
  canRename: boolean,
  sending = false,
): string {
  const shortcut = index < 9 ? ` · Ctrl+${index + 1}` : '';
  const rename = canRename ? ' · Double-click to rename' : '';
  const status = session.status.replace(/_/g, ' ');
  const sendingLabel = sending ? ' · sending prompt…' : '';
  return `${session.harnessId} · ${status}${sendingLabel}${shortcut}${rename}`;
}

/**
 * In-place rename of one tab: selects the current title, settles exactly once
 * (Enter, Escape or a blur that loses the focus), and keeps every keystroke
 * inside the field instead of the tab that wraps it.
 */
interface TabRenameInputProps {
  session: Session;
  onCommit: (title: string) => void;
  onCancel: () => void;
}

function TabRenameInput({ session, onCommit, onCancel }: TabRenameInputProps) {
  const [value, setValue] = useState(session.title);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const settled = useRef(false);

  useEffect(() => {
    const node = inputRef.current;
    if (!node) return;
    node.focus();
    node.select();
  }, []);

  const finish = (keep: boolean) => {
    if (settled.current) return;
    settled.current = true;
    const title = value.replace(/\s+/g, ' ').trim();
    if (keep && title.length > 0 && title !== session.title) onCommit(title);
    else onCancel();
  };

  return (
    <input
      ref={inputRef}
      className="terminal-tab-rename"
      data-testid="terminal-tab-rename"
      aria-label="Rename session"
      value={value}
      spellCheck={false}
      // The tab selects on click and drags on mousedown: neither may happen
      // while the caret is being placed inside the field.
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onBlur={() => finish(true)}
      onChange={(event) => setValue(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          finish(true);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          finish(false);
        }
      }}
    />
  );
}

/**
 * The session tabs of the center: the selected one, the status dots and the
 * close buttons. The strip is a separate component because it belongs to the
 * workbench rather than to the terminals: it survives a surface switch while
 * the xterm layer only hides.
 */
export interface SessionTabStripProps {
  sessions: Session[];
  selectedSessionId: string | null;
  /** Sessions currently receiving a prompt; their tabs show a spinner. */
  sendingIds?: ReadonlySet<string>;
  unread: Record<string, number>;
  /**
   * The terminal surface is on screen. A session tab under `Diff` or `Graph` is
   * only `remembered`, never `selected`: the tool tab is what the eye should
   * read as active, while `Ctrl+\`` still knows which terminal it returns to.
   */
  terminalActive?: boolean;
  onSelect: (sessionId: string) => void;
  onClose: (session: Session) => void;
  /**
   * Stores a new title. Optional: without it the tabs cannot be renamed, and a
   * double-click on one selects it as before.
   */
  onRename?: (session: Session, title: string) => void;
  /**
   * Bumped by the `Rename session tab` palette command: the strip then opens
   * its rename field on the selected tab.
   */
  renameSessionNonce?: number;
  /** The tab that starts with its rename field open; the strip tests pin it. */
  initialRenamingId?: string | null;
  /**
   * Stores a new tab order. Optional: without it (a single tab, a read-only
   * embed) the tabs are not draggable at all.
   */
  onReorder?: (sessionIds: string[]) => void;
}

/** Where the dragged tab would land: on the left or the right half of a tab. */
interface DropTarget {
  sessionId: string;
  edge: 'before' | 'after';
}

/** Which half of the tab the pointer is over; the midpoint is the border. */
function dropEdge(event: DragEvent<HTMLElement>): 'before' | 'after' {
  const rect = event.currentTarget.getBoundingClientRect();
  return event.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
}

export function SessionTabStrip({
  sessions,
  selectedSessionId,
  sendingIds,
  unread,
  terminalActive = true,
  onSelect,
  onClose,
  onRename,
  renameSessionNonce = 0,
  initialRenamingId = null,
  onReorder,
}: SessionTabStripProps) {
  const tabListRef = useRef<HTMLDivElement>(null);
  const labels = sessionTabLabels(sessions);
  const canRename = Boolean(onRename);
  // A drag that is in flight: the tab that is moving and, once the pointer is
  // over another tab, where it would land. One state object, so a `dragover`
  // storm on the same edge does not re-render the strip.
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  /** The tab that shows its rename field; every other tab reads as usual. */
  const [renamingId, setRenamingId] = useState<string | null>(initialRenamingId);
  const canDrag = Boolean(onReorder) && sessions.length > 1;

  // The palette bumps the nonce; the previous value is remembered so a change
  // of selection alone never opens a field nobody asked for.
  const renameNonceRef = useRef(renameSessionNonce);
  useEffect(() => {
    if (renameNonceRef.current === renameSessionNonce) return;
    renameNonceRef.current = renameSessionNonce;
    if (canRename && selectedSessionId) setRenamingId(selectedSessionId);
  }, [canRename, renameSessionNonce, selectedSessionId]);

  // A renamed, closed or restarted tab may leave the strip while its field is
  // open; the state then points at nothing and must not outlive the row.
  useEffect(() => {
    if (renamingId && !sessions.some((session) => session.id === renamingId)) {
      setRenamingId(null);
    }
  }, [renamingId, sessions]);

  const closeRename = (): void => setRenamingId(null);

  const clearDrag = (): void => {
    setDraggedId(null);
    setDropTarget(null);
  };

  const endDrag = (): void => {
    // A drop is handled by the tab under the pointer; reaching here means the
    // drag was cancelled (Escape, dropped outside), so nothing moves.
    if (!draggedId) return;
    clearDrag();
  };

  const dropOn = (session: Session, event: DragEvent<HTMLElement>): void => {
    if (!onReorder || !draggedId) return;
    event.preventDefault();
    const ids = sessions.map((entry) => entry.id);
    const next = moveSessionTab(ids, draggedId, session.id, dropEdge(event));
    clearDrag();
    if (next.some((id, index) => id !== ids[index])) onReorder(next);
  };

  // The strip hides its scrollbar, so a tab that overflows on the right (a
  // freshly opened one especially) would stay half cut off and its close
  // button unreachable. Keep the selected tab in view instead.
  useEffect(() => {
    const list = tabListRef.current;
    if (!list || !selectedSessionId) return;
    const tab = list.querySelector<HTMLElement>(
      `[data-session-id="${CSS.escape(selectedSessionId)}"]`,
    );
    if (!tab) return;
    // `offsetLeft` is measured from the offset parent, not the strip, so the
    // tab's content offset comes from the two client rects instead.
    const listRect = list.getBoundingClientRect();
    const tabRect = tab.getBoundingClientRect();
    const scrollLeft = revealTab(
      {
        scrollLeft: list.scrollLeft,
        scrollWidth: list.scrollWidth,
        clientWidth: list.clientWidth,
      },
      {
        left: tabRect.left - listRect.left + list.scrollLeft,
        width: tabRect.width,
      },
    );
    if (scrollLeft !== list.scrollLeft) list.scrollLeft = scrollLeft;
  }, [selectedSessionId, sessions]);

  // With no session at all the strip shows nothing: the `+ ▾` control then
  // starts the strip, and an empty box would only add a gap in front of it.
  if (sessions.length === 0) return null;

  // The tab stop of the strip: the selected session, or the first tab while no
  // session is selected yet, so the strip never drops out of the tab order.
  const stopIndex = Math.max(
    sessions.findIndex((session) => session.id === selectedSessionId),
    0,
  );

  return (
    <div
      className="terminal-tab-list"
      ref={tabListRef}
      role="tablist"
      aria-label="Sessions"
      // `←` / `→` / `Home` / `End` walk the tabs and open the one they land on.
      onKeyDown={(event) => {
        const tabs = [...(tabListRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
        activateTablistKey(event, tabs);
      }}
      // Leaving the whole strip only clears the indicator: the drag itself is
      // still alive, because the pointer may come back over another tab. Only
      // `dragend` (or a drop) ends it.
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setDropTarget(null);
      }}
      // A vertical wheel is the only gesture most users try, and a horizontal
      // box ignores it; translate it instead of hiding the overflow behind an
      // invisible scrollbar.
      onWheel={(event) => {
        const list = event.currentTarget;
        const metrics = {
          scrollLeft: list.scrollLeft,
          scrollWidth: list.scrollWidth,
          clientWidth: list.clientWidth,
        };
        if (!hasOverflow(metrics)) return;
        const next = scrollTabsBy(metrics, event.deltaY || event.deltaX);
        if (next === list.scrollLeft) return;
        list.scrollLeft = next;
        event.preventDefault();
      }}
    >
      {sessions.map((session, index) => {
        const label = labels[index] ?? session.title;
        const [base, dupe] = splitTabLabel(label);
        const current = session.id === selectedSessionId;
        const selected = current && terminalActive;
        const remembered = current && !terminalActive;
        const isSending = sendingIds?.has(session.id) ?? false;
        const dragging = session.id === draggedId;
        const drop = dropTarget?.sessionId === session.id ? dropTarget.edge : null;
        const renaming = session.id === renamingId;
        return (
          <div
            key={session.id}
            role="tab"
            aria-selected={selected}
            // Roving tabindex: one tab stop for the strip, the arrows move
            // inside it.
            tabIndex={index === stopIndex ? 0 : -1}
            data-session-id={session.id}
            data-drop-edge={drop ?? undefined}
            // A renaming tab must not drag: selecting the title with the mouse
            // is a text gesture, not a tab gesture.
            draggable={canDrag && !renaming}
            className={`terminal-tab${selected ? ' selected' : ''}${
              remembered ? ' remembered' : ''
            }${isSending ? ' is-sending' : ''}${dragging ? ' is-dragging' : ''}${
              drop ? ` drop-${drop}` : ''
            }${renaming ? ' is-renaming' : ''}`}
            onClick={() => onSelect(session.id)}
            onDoubleClick={(event) => {
              // The close button keeps its own double-click; the strip can only
              // rename when it was given a handler.
              if (!canRename) return;
              if ((event.target as HTMLElement | null)?.closest('.terminal-tab-close')) return;
              setRenamingId(session.id);
            }}
            onDragStart={(event) => {
              // A disabled strip, a press that started on the close button, or a
              // drag of the button itself must never move the tab.
              const fromClose = Boolean(
                (event.target as HTMLElement | null)?.closest('.terminal-tab-close'),
              );
              if (!canDrag || fromClose) {
                event.preventDefault();
                return;
              }
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', session.id);
              setDraggedId(session.id);
              setDropTarget(null);
            }}
            onDragOver={(event) => {
              if (!canDrag || !draggedId || draggedId === session.id) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              const edge = dropEdge(event);
              setDropTarget((prev) =>
                prev?.sessionId === session.id && prev.edge === edge
                  ? prev
                  : { sessionId: session.id, edge },
              );
            }}
            onDrop={(event) => dropOn(session, event)}
            onDragEnd={endDrag}
            onKeyDown={(event) => {
              // The keys of the rename field belong to the field.
              if (renaming) return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(session.id);
              }
            }}
            onAuxClick={(event) => {
              if (event.button === 1) {
                event.preventDefault();
                onClose(session);
              }
            }}
            title={sessionTabTitle(session, index, canRename, isSending)}
          >
            <span className={sessionDotClass(session.status, unread[session.id] ?? 0)} />
            {isSending ? (
              <span
                className="terminal-tab-sending"
                data-testid="terminal-tab-sending"
                title="Sending prompt to this session…"
                aria-label="Sending prompt"
              />
            ) : null}
            <span className="terminal-tab-harness">
              <HarnessIcon id={session.harnessId} size={12} />
            </span>
            {renaming && onRename ? (
              <TabRenameInput
                session={session}
                onCommit={(title) => {
                  onRename(session, title);
                  closeRename();
                }}
                onCancel={closeRename}
              />
            ) : (
              <span className="terminal-tab-title">
                {base}
                {dupe ? (
                  <>
                    {' '}
                    <span className="terminal-tab-dupe">{dupe}</span>
                  </>
                ) : null}
              </span>
            )}
            {unread[session.id] ? (
              <span className="unread-badge" title="Unread session activity">
                {unread[session.id]}
              </span>
            ) : null}
            {session.status === 'failed' ? <span className="tab-exit">!</span> : null}
            <button
              type="button"
              className="terminal-tab-close"
              aria-label={`Close ${session.title}`}
              title="Close tab (stops the session)"
              // Dragging the close button must close on click, not move the tab.
              draggable={false}
              onClick={(event) => {
                event.stopPropagation();
                onClose(session);
              }}
            >
              <CloseIcon size={10} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The plus button and its harness menu; it starts a session in the task. */
export function NewTabControl({
  harnesses,
  busy,
  disabled,
  defaultId,
  onStart,
  onOpenSettings,
  onOpenDatabase,
}: {
  harnesses: HarnessProfile[];
  busy: boolean;
  disabled: boolean;
  defaultId: string;
  onStart: (harnessId: string) => void;
  onOpenSettings: () => void;
  onOpenDatabase?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const available = harnesses.filter((harness) => harness.available);
  const terminals = available.filter((harness) => isShellHarnessId(harness.id));
  const agents = available.filter((harness) => !isShellHarnessId(harness.id));
  const defaultHarness = available.find((harness) => harness.id === defaultId);

  const start = (harnessId: string) => {
    setOpen(false);
    onStart(harnessId);
  };

  const startDefault = () => {
    if (defaultHarness) start(defaultHarness.id);
    else setOpen((current) => !current);
  };

  const renderItem = (harness: HarnessProfile) => (
    <button
      key={harness.id}
      type="button"
      role="menuitem"
      className="new-tab-item"
      data-harness-id={harness.id}
      disabled={busy}
      onClick={() => start(harness.id)}
      title={harness.description}
    >
      <span className="new-tab-item-icon">
        <HarnessIcon id={harness.id} size={13} />
      </span>
      <span className="new-tab-item-text">
        <strong>{harness.label}</strong>
        <em>{harness.description}</em>
      </span>
    </button>
  );

  return (
    <div className="terminal-new" ref={rootRef}>
      <button
        type="button"
        className="terminal-new-main"
        disabled={disabled || busy}
        onClick={startDefault}
        title={
          defaultHarness ? `New ${defaultHarness.label} (dropdown for other profiles)` : 'New tab'
        }
        aria-label="New tab"
      >
        <PlusIcon size={14} />
      </button>
      <button
        type="button"
        className="terminal-new-caret"
        disabled={disabled || busy}
        onClick={() => setOpen((current) => !current)}
        title="Choose what to open"
        aria-label="Choose what to open"
        aria-expanded={open}
      >
        <ChevronDownIcon size={10} />
      </button>

      {open ? (
        <div className="new-tab-menu" role="menu" aria-label="New tab">
          {terminals.length > 0 ? (
            <>
              <div className="new-tab-heading">Terminals</div>
              {terminals.map(renderItem)}
            </>
          ) : null}
          <div className="new-tab-heading">Agents</div>
          {agents.length > 0 ? (
            agents.map(renderItem)
          ) : (
            <div className="new-tab-empty">No agent profiles are available.</div>
          )}
          {onOpenDatabase !== undefined ? (
            <>
              <div className="new-tab-heading">Tools</div>
              <button
                type="button"
                role="menuitem"
                className="new-tab-item"
                title="Run SQL and browse the schema of a server"
                onClick={() => {
                  setOpen(false);
                  onOpenDatabase();
                }}
              >
                <span className="new-tab-item-text">
                  <strong>Database</strong>
                  <em>Run SQL and browse the schema of a server</em>
                </span>
              </button>
            </>
          ) : null}
          <div className="new-tab-foot">
            <span>Default: {defaultHarness?.label ?? 'ask every time'}</span>
            <button
              type="button"
              className="link-btn"
              onClick={() => {
                setOpen(false);
                onOpenSettings();
              }}
            >
              Change
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * What the Database tab is doing in the background while the user looks
 * elsewhere: a query still running, or a result that finished unseen.
 */
export type DatabaseTabActivity = 'running' | 'unread';

/** The tool tabs of the workbench: `Diff`, `Branch Diff`, `Graph`, `File` and the conflict editor. */
export interface CenterToolTabsProps {
  open: Record<CenterTabId, boolean>;
  active: CenterSurface;
  /** The path the `Resolve Conflict` tab edits; labels that tab. */
  conflictPath?: string | null;
  /** Indicator of the Database tab; nothing is shown while it is null. */
  databaseActivity?: DatabaseTabActivity | null;
  onSelect: (tab: CenterTabId) => void;
  onClose: (tab: CenterTabId) => void;
}

const TOOL_TABS: readonly { id: CenterTabId; label: string; title: string }[] = [
  { id: 'diff', label: 'Diff', title: 'The patch of this task in the center' },
  {
    id: 'branch-diff',
    label: 'Branch Diff',
    title: 'All changes in the current branch vs base',
  },
  { id: 'graph', label: 'Graph', title: 'Every branch of this repository, read-only' },
  { id: 'database', label: 'Database', title: 'Run SQL and browse the schema of a server' },
  { id: 'file', label: 'File', title: 'Read-only preview of the selected file' },
  {
    id: 'conflict',
    label: 'Resolve Conflict',
    title: 'The two sides of one merge conflict, edited in the center',
  },
];

export function CenterToolTabs({
  open,
  active,
  conflictPath = null,
  databaseActivity = null,
  onSelect,
  onClose,
}: CenterToolTabsProps) {
  const tabs = TOOL_TABS.filter((tab) => open[tab.id]);
  const listRef = useRef<HTMLDivElement>(null);
  if (tabs.length === 0) return null;
  // The terminal may own the center while tool tabs are open, so the strip
  // needs a tab stop of its own: the active tool, or the first one.
  const stopIndex = Math.max(
    tabs.findIndex((tab) => tab.id === active),
    0,
  );
  return (
    <div
      className="center-tool-tabs"
      ref={listRef}
      role="tablist"
      aria-label="Center tools"
      // `←` / `→` / `Home` / `End` walk the tabs and show the one they land on.
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        const items = [...(listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
        activateTablistKey(event, items);
      }}
    >
      {tabs.map((tab, index) => (
        <div
          key={tab.id}
          role="tab"
          tabIndex={index === stopIndex ? 0 : -1}
          aria-selected={active === tab.id}
          data-testid={`center-${tab.id}-tab`}
          data-tool={tab.id}
          className={`center-tool-tab ${active === tab.id ? 'selected' : ''}`}
          title={tab.id === 'conflict' && conflictPath ? conflictPath : tab.title}
          onClick={() => onSelect(tab.id)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onSelect(tab.id);
            }
          }}
          onAuxClick={(event) => {
            if (event.button === 1) {
              event.preventDefault();
              onClose(tab.id);
            }
          }}
        >
          <span className="center-tool-tab-label">
            {tab.id === 'conflict' && conflictPath
              ? `Conflict: ${basename(conflictPath)}`
              : tab.label}
            {tab.id === 'database' && databaseActivity !== null ? (
              <span
                className={`tool-tab-activity tool-tab-activity-${databaseActivity}`}
                data-testid="tool-tab-database-activity"
                title={
                  databaseActivity === 'running'
                    ? 'A database query is running'
                    : 'A database query finished in the background'
                }
                aria-label={
                  databaseActivity === 'running'
                    ? 'Database query running'
                    : 'Database result unread'
                }
              />
            ) : null}
          </span>
          <button
            type="button"
            className="center-tool-tab-close"
            aria-label={`Close ${tab.label}`}
            title={`Close ${tab.label} (Escape)`}
            onClick={(event) => {
              event.stopPropagation();
              onClose(tab.id);
            }}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      ))}
    </div>
  );
}
