import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NestClient, Session, Task } from '@nest/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@nest/shared';
import {
  MOUNT_LIMIT,
  TerminalPane,
  isWindowsPlatform,
  pruneMountedSessions,
  pushMountedSession,
  resolveActiveSessionId,
  resolveMountedSessions,
  resolveTerminalKeyAction,
  type TerminalKeyEvent,
} from './TerminalPane';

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
});
