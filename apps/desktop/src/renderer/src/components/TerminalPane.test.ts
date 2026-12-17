import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NestClient, Session, Task } from '@nest/shared';
import { DEFAULT_TERMINAL_PREFERENCES, BUILTIN_TERMINAL_THEMES } from '@nest/shared';
import {
  MOUNT_LIMIT,
  TerminalPane,
  buildTerminalContextMenuItems,
  isWindowsPlatform,
  pruneMountedSessions,
  pushMountedSession,
  resolveActiveSessionId,
  resolveMountedSessions,
  resolveTerminalKeyAction,
  resolveViewTargets,
  sameTerminalView,
  selectableTerminalText,
  shouldBlockTerminalInput,
  type TerminalContextMenuInput,
  type TerminalKeyEvent,
} from './TerminalPane';
import type { ContextMenuAction, ContextMenuItem } from './sidebar/ContextMenu';

function session(id: string, taskId = 'task-a'): Session {
  return {
    id,
    taskId,
    harnessId: 'fake',
    title: id,
    status: 'running',
    cwd: 'D:/nest/task-a',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/**
 * The LRU list is what keeps an xterm alive across a task switch. A terminal
 * that drops out of it is disposed, and selecting it again replays its whole
 * scrollback: the flicker this cache exists to avoid.
 */
describe('pushMountedSession', () => {
  it('puts the selected session first', () => {
    expect(pushMountedSession(['b', 'a'], 'c')).toEqual(['c', 'b', 'a']);
  });

  it('moves an already mounted session to the front without duplicating it', () => {
    expect(pushMountedSession(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b']);
    expect(pushMountedSession([], 'a')).toEqual(['a']);
  });

  it('drops the least recently used entry past the limit', () => {
    expect(pushMountedSession(['a', 'b'], 'c', 2)).toEqual(['c', 'a']);
    // A limit below one still keeps the session the user just selected.
    expect(pushMountedSession([], 'a', 0)).toEqual(['a']);
  });

  it('leaves the list alone for a null selection', () => {
    expect(pushMountedSession(['a', 'b'], null)).toEqual(['a', 'b']);
  });

  it('keeps more than one task worth of terminals warm', () => {
    expect(MOUNT_LIMIT).toBeGreaterThanOrEqual(16);
  });
});

describe('pruneMountedSessions', () => {
  it('keeps the sessions of other tasks, because they are still mounted', () => {
    const pool = [session('a', 'task-a'), session('b', 'task-b')];
    expect(pruneMountedSessions(['a', 'b'], pool)).toEqual(['a', 'b']);
  });

  it('drops a session that was closed or deleted', () => {
    expect(pruneMountedSessions(['a', 'b'], [session('a')])).toEqual(['a']);
  });

  it('prunes against the whole pool, not against the selected task', () => {
    // The old bug: the pool was the selected task, so every terminal of the
    // task that was left looked closed and was evicted on the switch.
    const all = [session('a', 'task-a'), session('b', 'task-b')];
    const currentTask = all.filter((entry) => entry.taskId === 'task-b');
    expect(pruneMountedSessions(['a', 'b'], currentTask)).toEqual(['b']);
    expect(pruneMountedSessions(['a', 'b'], all)).toEqual(['a', 'b']);
  });
});

describe('resolveMountedSessions', () => {
  it('renders in pool order so React never reorders the mounted views', () => {
    const pool = [session('a'), session('b'), session('c')];
    expect(resolveMountedSessions(pool, ['c', 'a']).map((entry) => entry.id)).toEqual(['a', 'c']);
  });

  it('ignores ids that are no longer in the pool', () => {
    expect(resolveMountedSessions([session('a')], ['a', 'gone']).map((entry) => entry.id)).toEqual([
      'a',
    ]);
    expect(resolveMountedSessions([session('a')], [])).toEqual([]);
  });
});

describe('resolveActiveSessionId', () => {
  it('activates the selected session of the selected task', () => {
    expect(resolveActiveSessionId([session('a'), session('b')], 'b')).toBe('b');
  });

  it('keeps a session of another task inactive even while it is mounted', () => {
    // `sessions` is the selected task's list; the selected id belongs to it,
    // so a warm terminal of the previous task never becomes active.
    const currentTask = [session('b', 'task-b')];
    expect(resolveActiveSessionId(currentTask, 'a')).toBeNull();
    expect(resolveActiveSessionId(currentTask, 'b')).toBe('b');
  });

  it('activates nothing without a selection', () => {
    expect(resolveActiveSessionId([session('a')], null)).toBeNull();
  });
});

describe('resolveViewTargets', () => {
  const active = { currentAgent: session('a'), otherAgents: [session('b')] };

  it('hands the active view its computed targets', () => {
    expect(resolveViewTargets('a', 'a', active)).toBe(active);
  });

  it('gives inactive views one shared empty value, not a fresh array per render', () => {
    // The memoized terminal view compares `otherAgents` by reference: a new
    // empty array here would repaint every warm terminal on every render.
    const first = resolveViewTargets('a', 'b', active);
    const second = resolveViewTargets('a', 'c', active);
    expect(first.currentAgent).toBeNull();
    expect(first.otherAgents).toEqual([]);
    expect(first.otherAgents).toBe(second.otherAgents);
  });

  it('treats every view as inactive when nothing is selected', () => {
    expect(resolveViewTargets(null, 'a', active).currentAgent).toBeNull();
  });
});

/** The whole pane, so the mount list of the first render is observable. */
const client = {
  invoke: () => new Promise(() => {}),
  on: () => () => {},
} as unknown as NestClient;

const task: Task = {
  id: 'task-a',
  projectId: 'project-a',
  kind: 'worktree',
  slug: 'task-a',
  title: 'task a',
  branch: 'nest/task-a',
  baseRef: 'main',
  workspacePath: 'D:/nest/task-a',
  status: 'active',
  setupError: null,
  workflowStatus: 'in_progress',
  pinned: false,
  sortOrder: 0,
  notes: null,
  archivedAt: null,
  unread: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function renderPane(overrides: {
  sessions: Session[];
  allSessions?: Session[];
  selectedSessionId: string | null;
}): string {
  return renderToStaticMarkup(
    createElement(TerminalPane, {
      client,
      task,
      hasProjects: true,
      sessions: overrides.sessions,
      allSessions: overrides.allSessions,
      selectedSessionId: overrides.selectedSessionId,
      harnesses: [],
      allHarnessesDisabled: false,
      terminal: DEFAULT_TERMINAL_PREFERENCES,
      busy: false,
      visible: true,
      onStart: () => undefined,
      newSessionDefault: 'ask',
      onResume: () => undefined,
      onNewSession: () => undefined,
      resumableHarnesses: new Set<string>(),
      onError: () => undefined,
      onOpenPalette: () => undefined,
      onOpenSettings: () => undefined,
      onAddProject: () => undefined,
    }),
  );
}

const views = (html: string): number => html.split('class="terminal-view').length - 1;

describe('TerminalPane first render', () => {
  it('mounts the selected session without waiting for an effect', () => {
    // The lazy initial state seeds the list, so the pane never paints one empty
    // frame before the effect runs and a static render carries the view too.
    const html = renderPane({ sessions: [session('a')], selectedSessionId: 'a' });
    expect(views(html)).toBe(1);
    expect(html).toContain('class="terminal-view active"');
  });

  it('renders nothing when no session is selected', () => {
    expect(views(renderPane({ sessions: [session('a')], selectedSessionId: null }))).toBe(0);
  });

  it('takes the whole pool but activates only the selected session', () => {
    const all = [session('a', 'task-a'), session('b', 'task-b')];
    const html = renderPane({
      sessions: [session('b', 'task-b')],
      allSessions: all,
      selectedSessionId: 'b',
    });
    // One view of the selected task: the pool is the mount source, not the tab
    // list, and the first render of the pane has not warmed the other task yet.
    expect(views(html)).toBe(1);
    expect(html).toContain('class="terminal-view active"');
  });
});

/** Runs `isWindowsPlatform` with a stubbed bridge and user agent. */
function detectWindows(options: { platform?: string; userAgent?: string }): boolean {
  vi.stubGlobal(
    'window',
    options.platform === undefined ? undefined : { nest: { platform: options.platform } },
  );
  vi.stubGlobal(
    'navigator',
    options.userAgent === undefined ? undefined : { userAgent: options.userAgent },
  );
  try {
    return isWindowsPlatform();
  } finally {
    vi.unstubAllGlobals();
  }
}

describe('isWindowsPlatform', () => {
  it('trusts the preload bridge over the user agent', () => {
    expect(detectWindows({ platform: 'win32', userAgent: 'Mozilla/5.0 (Macintosh)' })).toBe(true);
    expect(detectWindows({ platform: 'darwin', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' })).toBe(
      false,
    );
  });

  it('falls back to the user agent without a bridge', () => {
    expect(detectWindows({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe(true);
    expect(detectWindows({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' })).toBe(false);
  });

  it('reports no Windows where neither exists', () => {
    expect(detectWindows({})).toBe(false);
  });
});

function keyEvent(overrides: Partial<TerminalKeyEvent>): TerminalKeyEvent {
  return {
    type: 'keydown',
    key: '',
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

describe('resolveTerminalKeyAction', () => {
  const idle = { hasSelection: false, findOpen: false };

  it('pastes on Ctrl+V and Ctrl+Shift+V across Latin and non-Latin layouts', () => {
    expect(resolveTerminalKeyAction(keyEvent({ key: 'v', code: 'KeyV' }), idle)).toBe('paste');
    expect(
      resolveTerminalKeyAction(keyEvent({ key: 'V', code: 'KeyV', shiftKey: true }), idle),
    ).toBe('paste');
    // Cyrillic layout sends a non-Latin `key` while physical `code` stays `KeyV`.
    expect(resolveTerminalKeyAction(keyEvent({ key: '\u043c', code: 'KeyV' }), idle)).toBe('paste');
    expect(
      resolveTerminalKeyAction(keyEvent({ key: '\u041c', code: 'KeyV', shiftKey: true }), idle),
    ).toBe('paste');
    // Synthetic events without `code` still match by `key`.
    expect(resolveTerminalKeyAction(keyEvent({ key: 'v' }), idle)).toBe('paste');
    // macOS Cmd+V also pastes.
    expect(
      resolveTerminalKeyAction(
        keyEvent({ key: 'v', code: 'KeyV', ctrlKey: false, metaKey: true }),
        idle,
      ),
    ).toBe('paste');
  });

  it('ignores keyup/keypress and AltGr combinations', () => {
    expect(
      resolveTerminalKeyAction(keyEvent({ type: 'keyup', key: 'v', code: 'KeyV' }), idle),
    ).toBe('pass-to-term');
    expect(resolveTerminalKeyAction(keyEvent({ key: 'v', code: 'KeyV', altKey: true }), idle)).toBe(
      'pass-to-term',
    );
  });

  it('copies on Ctrl+Shift+C and on Ctrl+C only when text is selected', () => {
    expect(
      resolveTerminalKeyAction(keyEvent({ key: '\u0421', code: 'KeyC', shiftKey: true }), idle),
    ).toBe('copy');
    expect(
      resolveTerminalKeyAction(keyEvent({ key: '\u0441', code: 'KeyC' }), {
        hasSelection: true,
        findOpen: false,
      }),
    ).toBe('copy');
    // Without a selection Ctrl+C stays SIGINT for the PTY.
    expect(resolveTerminalKeyAction(keyEvent({ key: 'c', code: 'KeyC' }), idle)).toBe(
      'pass-to-term',
    );
  });

  it('opens palette, find and app shortcuts regardless of keyboard layout', () => {
    expect(
      resolveTerminalKeyAction(keyEvent({ key: '\u0417', code: 'KeyP', shiftKey: true }), idle),
    ).toBe('palette');
    expect(resolveTerminalKeyAction(keyEvent({ key: '\u0430', code: 'KeyF' }), idle)).toBe('find');
    expect(resolveTerminalKeyAction(keyEvent({ key: '\u0451', code: 'Backquote' }), idle)).toBe(
      'pass-to-app',
    );
    expect(
      resolveTerminalKeyAction(keyEvent({ key: '\u0418', code: 'KeyB', shiftKey: true }), idle),
    ).toBe('pass-to-app');
    // Ctrl+N and Ctrl+W stay with the shell.
    expect(resolveTerminalKeyAction(keyEvent({ key: 'n', code: 'KeyN' }), idle)).toBe(
      'pass-to-term',
    );
    expect(resolveTerminalKeyAction(keyEvent({ key: 'w', code: 'KeyW' }), idle)).toBe(
      'pass-to-term',
    );
  });

  it('passes the region cycle and tab cycling to the app', () => {
    expect(resolveTerminalKeyAction(keyEvent({ key: 'F6', ctrlKey: false }), idle)).toBe(
      'pass-to-app',
    );
    expect(
      resolveTerminalKeyAction(keyEvent({ key: 'F6', ctrlKey: false, shiftKey: true }), idle),
    ).toBe('pass-to-app');
    // A modified F6 is a different key: it belongs to the shell.
    expect(resolveTerminalKeyAction(keyEvent({ key: 'F6', code: 'F6' }), idle)).toBe(
      'pass-to-term',
    );
    expect(resolveTerminalKeyAction(keyEvent({ key: 'Tab', code: 'Tab' }), idle)).toBe(
      'pass-to-app',
    );
  });

  it('closes the find bar on Escape only while it is open', () => {
    expect(
      resolveTerminalKeyAction(keyEvent({ key: 'Escape', ctrlKey: false }), {
        hasSelection: false,
        findOpen: true,
      }),
    ).toBe('close-find');
    expect(resolveTerminalKeyAction(keyEvent({ key: 'Escape', ctrlKey: false }), idle)).toBe(
      'pass-to-term',
    );
  });

  it('asks an agent on Ctrl+Shift+A only when text is selected', () => {
    const selected = { hasSelection: true, findOpen: false };
    expect(
      resolveTerminalKeyAction(keyEvent({ key: 'a', code: 'KeyA', shiftKey: true }), selected),
    ).toBe('ask-agent');
    // Cyrillic layout sends a non-Latin `key` while physical `code` stays `KeyA`.
    expect(
      resolveTerminalKeyAction(keyEvent({ key: '\u0444', code: 'KeyA', shiftKey: true }), selected),
    ).toBe('ask-agent');
    // macOS Cmd+Shift+A asks too.
    expect(
      resolveTerminalKeyAction(
        keyEvent({ key: 'a', code: 'KeyA', shiftKey: true, ctrlKey: false, metaKey: true }),
        selected,
      ),
    ).toBe('ask-agent');
    // Nothing selected: the key belongs to the PTY, not to the composer.
    expect(
      resolveTerminalKeyAction(keyEvent({ key: 'a', code: 'KeyA', shiftKey: true }), idle),
    ).toBe('pass-to-term');
    // AltGr-style combinations are never stolen from the terminal.
    expect(
      resolveTerminalKeyAction(
        keyEvent({ key: 'a', code: 'KeyA', shiftKey: true, altKey: true }),
        selected,
      ),
    ).toBe('pass-to-term');
  });
});

/** One non-separator item of a menu, by its exact label. */
function menuItem(items: readonly ContextMenuItem[], label: string): ContextMenuAction | undefined {
  return items.find(
    (item): item is ContextMenuAction => item.kind !== 'separator' && item.label === label,
  );
}

/** Every non-separator label of a menu, in render order. */
function menuLabels(items: readonly ContextMenuItem[]): string[] {
  return items.flatMap((item) => (item.kind === 'separator' ? [] : [item.label]));
}

function menuInput(overrides: Partial<TerminalContextMenuInput> = {}): TerminalContextMenuInput {
  return {
    hasSelection: true,
    currentAgent: null,
    otherAgents: [],
    displayNames: {},
    onCopy: vi.fn(),
    onPaste: vi.fn(),
    onQuickSend: vi.fn(),
    onOpenAskDialog: vi.fn(),
    ...overrides,
  };
}

describe('selectableTerminalText', () => {
  it('rejects blank selections so no empty composer opens', () => {
    expect(selectableTerminalText('')).toBeNull();
    expect(selectableTerminalText('  \n\t  ')).toBeNull();
  });

  it('keeps the exact text of a real selection', () => {
    // The excerpt is not trimmed: the agent should read what the user selected.
    expect(selectableTerminalText('\n$ pnpm test\n')).toBe('\n$ pnpm test\n');
    expect(selectableTerminalText('  indented output')).toBe('  indented output');
  });
});

describe('buildTerminalContextMenuItems', () => {
  it('always offers Copy, Paste and the composer, and disables the selection actions without one', () => {
    const self = session('agent-1');
    const other = session('agent-2');
    const items = buildTerminalContextMenuItems(
      menuInput({
        hasSelection: false,
        currentAgent: self,
        otherAgents: [other],
        displayNames: { 'agent-1': 'Claude #1', 'agent-2': 'Codex #1' },
      }),
    );

    expect(menuItem(items, 'Copy')?.disabled).toBe(true);
    expect(menuItem(items, 'Paste')?.disabled).toBeUndefined();
    expect(menuItem(items, 'Paste into this agent')?.disabled).toBe(true);
    expect(menuItem(items, 'Send to Codex #1')?.disabled).toBe(true);
    expect(menuItem(items, 'Ask Agent…')?.disabled).toBe(true);
  });

  it('offers only the same-agent paste when the selection is inside an agent and no other agent runs', () => {
    const items = buildTerminalContextMenuItems(
      menuInput({
        currentAgent: session('agent-1'),
        displayNames: { 'agent-1': 'Claude #1' },
      }),
    );

    expect(menuItem(items, 'Paste into this agent')).toMatchObject({
      detail: 'Insert into input to ask a follow-up',
      disabled: false,
    });
    expect(menuItem(items, 'Ask Agent…')).toBeDefined();
    expect(menuLabels(items).some((label) => label.startsWith('Send to'))).toBe(false);
  });

  it('offers a direct send when exactly one other agent runs', () => {
    const items = buildTerminalContextMenuItems(
      menuInput({
        currentAgent: session('agent-1'),
        otherAgents: [session('agent-2')],
        displayNames: { 'agent-1': 'Claude #1', 'agent-2': 'Codex #1' },
      }),
    );

    expect(menuItem(items, 'Paste into this agent')).toBeDefined();
    expect(menuItem(items, 'Send to Codex #1')).toMatchObject({
      detail: 'Paste into input and switch tab',
    });
    expect(menuItem(items, 'Ask Agent…')).toBeDefined();
  });

  it('lists every other agent in a submenu when more than one runs', () => {
    const items = buildTerminalContextMenuItems(
      menuInput({
        currentAgent: session('agent-1'),
        otherAgents: [session('agent-2'), session('agent-3')],
        displayNames: { 'agent-1': 'Claude #1', 'agent-2': 'Codex #1', 'agent-3': 'pi #1' },
      }),
    );
    const submenu = menuItem(items, 'Send to another agent')?.submenu ?? [];

    expect(menuItem(items, 'Paste into this agent')).toBeDefined();
    expect(menuLabels(submenu)).toEqual(['Codex #1', 'pi #1']);
    expect(menuItem(items, 'Ask Agent…')).toBeDefined();
  });

  it('sends from a shell tab straight to the only agent', () => {
    const agent = session('agent-1');
    const items = buildTerminalContextMenuItems(
      menuInput({
        otherAgents: [agent],
        displayNames: { 'agent-1': 'Claude #1' },
      }),
    );

    expect(menuItem(items, 'Paste into this agent')).toBeUndefined();
    expect(menuItem(items, 'Send to Claude #1')).toBeDefined();
    expect(menuItem(items, 'Ask Agent…')).toBeDefined();
  });

  it('keeps the composer on a shell tab with no agent running', () => {
    const items = buildTerminalContextMenuItems(menuInput());

    expect(menuLabels(items)).toEqual(['Copy', 'Paste', 'Ask Agent…']);
    expect(menuItem(items, 'Ask Agent…')?.disabled).toBe(false);
  });

  it('calls back with the right target and the same-session flag', () => {
    const self = session('agent-1');
    const other = session('agent-2');
    const third = session('agent-3');
    const input = menuInput({
      currentAgent: self,
      otherAgents: [other, third],
      displayNames: { 'agent-2': 'Codex #1', 'agent-3': 'pi #1' },
    });
    const items = buildTerminalContextMenuItems(input);

    menuItem(items, 'Copy')?.onSelect?.();
    menuItem(items, 'Paste')?.onSelect?.();
    menuItem(items, 'Paste into this agent')?.onSelect?.();
    const firstSubItem = menuItem(items, 'Send to another agent')?.submenu?.[0];
    if (firstSubItem !== undefined && firstSubItem.kind !== 'separator') firstSubItem.onSelect?.();
    menuItem(items, 'Ask Agent…')?.onSelect?.();

    expect(input.onCopy).toHaveBeenCalledTimes(1);
    expect(input.onPaste).toHaveBeenCalledTimes(1);
    expect(input.onQuickSend).toHaveBeenNthCalledWith(1, self, { sameSession: true });
    expect(input.onQuickSend).toHaveBeenNthCalledWith(2, other, { sameSession: false });
    expect(input.onOpenAskDialog).toHaveBeenCalledTimes(1);
  });

  it('calls back with the only other agent from a shell tab', () => {
    const agent = session('agent-1');
    const input = menuInput({ otherAgents: [agent], displayNames: { 'agent-1': 'Claude #1' } });

    menuItem(buildTerminalContextMenuItems(input), 'Send to Claude #1')?.onSelect?.();

    expect(input.onQuickSend).toHaveBeenCalledWith(agent, { sameSession: false });
  });
});

type TerminalViewProps = Parameters<typeof sameTerminalView>[0];

/** A complete set of `TerminalView` props; override one field per assertion. */
function viewProps(overrides: Partial<TerminalViewProps> = {}): TerminalViewProps {
  return {
    client,
    session: session('agent-1'),
    terminal: DEFAULT_TERMINAL_PREFERENCES,
    terminalTheme: BUILTIN_TERMINAL_THEMES.nest,
    active: true,
    visible: true,
    findNonce: 0,
    clearSelectionNonce: 0,
    canResume: false,
    currentAgent: null,
    otherAgents: [],
    displayNames: {},
    onError: () => undefined,
    onResume: () => undefined,
    onNewSession: () => undefined,
    onOpenPalette: () => undefined,
    onQuickSend: () => undefined,
    onAskSelection: () => undefined,
    onSelectionChange: () => undefined,
    onOpenFileReference: () => undefined,
    ...overrides,
  };
}

describe('sameTerminalView', () => {
  it('skips an inactive view when its interaction callbacks or names change', () => {
    const prev = viewProps({ active: false });

    // An inactive view draws none of these, so it must not repaint for them.
    expect(
      sameTerminalView(prev, {
        ...prev,
        displayNames: { 'agent-1': 'Claude #1' },
        onError: () => undefined,
        onOpenPalette: () => undefined,
        onQuickSend: () => undefined,
        onAskSelection: () => undefined,
        onSelectionChange: () => undefined,
        onOpenFileReference: () => undefined,
      }),
    ).toBe(true);
  });

  it('re-renders an active view when a ref-stored interaction callback changes', () => {
    const prev = viewProps();

    expect(sameTerminalView(prev, { ...prev, onError: () => undefined })).toBe(false);
    expect(sameTerminalView(prev, { ...prev, onOpenPalette: () => undefined })).toBe(false);
    expect(sameTerminalView(prev, { ...prev, onQuickSend: () => undefined })).toBe(false);
    expect(sameTerminalView(prev, { ...prev, onAskSelection: () => undefined })).toBe(false);
    expect(sameTerminalView(prev, { ...prev, onSelectionChange: () => undefined })).toBe(false);
    expect(sameTerminalView(prev, { ...prev, onOpenFileReference: () => undefined })).toBe(false);
  });

  it('re-renders an active view when its targets or displayed names change', () => {
    const prev = viewProps();

    expect(sameTerminalView(prev, { ...prev, otherAgents: [session('agent-2')] })).toBe(false);
    expect(sameTerminalView(prev, { ...prev, displayNames: { 'agent-1': 'Claude #1' } })).toBe(
      false,
    );
  });

  it('re-renders when the view flips between active and inactive', () => {
    const inactive = viewProps({ active: false });

    expect(sameTerminalView(inactive, { ...inactive, active: true })).toBe(false);
    expect(sameTerminalView({ ...inactive, active: true }, inactive)).toBe(false);
  });

  it('skips a render when an active view receives the very same values', () => {
    const prev = viewProps();

    expect(sameTerminalView(prev, { ...prev })).toBe(true);
  });

  it('re-renders when the sending flag toggles', () => {
    const idle = viewProps({ sending: false });
    const sending = viewProps({ sending: true });

    expect(sameTerminalView(idle, sending)).toBe(false);
    expect(sameTerminalView(sending, idle)).toBe(false);
    // An omitted flag is the same as `false`.
    const omitted = viewProps();
    expect(sameTerminalView(omitted, { ...omitted, sending: false })).toBe(true);
  });
});

describe('shouldBlockTerminalInput', () => {
  it('blocks only shell input and paste while a prompt is sending', () => {
    expect(shouldBlockTerminalInput('pass-to-term', true)).toBe(true);
    expect(shouldBlockTerminalInput('paste', true)).toBe(true);

    expect(shouldBlockTerminalInput('pass-to-app', true)).toBe(false);
    expect(shouldBlockTerminalInput('copy', true)).toBe(false);
    expect(shouldBlockTerminalInput('find', true)).toBe(false);
    expect(shouldBlockTerminalInput('close-find', true)).toBe(false);
    expect(shouldBlockTerminalInput('palette', true)).toBe(false);
    expect(shouldBlockTerminalInput('ask-agent', true)).toBe(false);
  });

  it('blocks nothing when the session is not sending', () => {
    expect(shouldBlockTerminalInput('pass-to-term', false)).toBe(false);
    expect(shouldBlockTerminalInput('paste', false)).toBe(false);
  });
});
