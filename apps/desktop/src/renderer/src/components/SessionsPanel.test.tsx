import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessConversation, HarnessProfile, NestClient, Session } from '@nest/shared';
import {
  SessionsPanel,
  SessionsPanelView,
  type SessionsPanelProps,
  type SessionsPanelViewProps,
} from './SessionsPanel';
import {
  HarnessHistoryView,
  loadHarnessHistory,
  type HarnessHistoryViewProps,
} from './HarnessHistory';

/**
 * The renderer tests run in a node environment (no `document`), so the markup is
 * checked with `renderToStaticMarkup` and the handlers of the pure views are
 * clicked through their element tree: `SessionsPanelView` and
 * `HarnessHistoryView` hold no state, and the wrappers around them are a single
 * `useState`/`useEffect` pair that only feeds the same props.
 */

interface ElementLike {
  props: Record<string, unknown>;
  type: unknown;
}

function textOf(node: unknown): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf((node as ElementLike).props.children);
}

/** Depth-first search of the element tree the pure view returns. */
function findElement(
  node: unknown,
  match: (props: Record<string, unknown>) => boolean,
): ElementLike | null {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, match);
      if (found) return found;
    }
    return null;
  }
  const element = node as ElementLike;
  const props = element.props ?? {};
  if (match(props)) return element;
  return findElement(props.children, match);
}

/** The click handler of the control whose label (or text) is exactly `label`. */
function clickable(node: unknown, label: string): (() => void) | null {
  const found = findElement(node, (props) => {
    const ariaLabel = typeof props['aria-label'] === 'string' ? props['aria-label'] : '';
    const text = textOf(props.children).trim();
    return (ariaLabel === label || text === label) && typeof props.onClick === 'function';
  });
  return found ? (found.props['onClick'] as () => void) : null;
}

function session(patch: Partial<Session> & { id: string }): Session {
  return {
    taskId: 'task-a',
    harnessId: 'claude',
    title: patch.id,
    status: 'running',
    cwd: 'D:/nest/task-a',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

function conversation(patch: Partial<HarnessConversation> = {}): HarnessConversation {
  return {
    harnessId: 'claude',
    id: 'conversation-1',
    title: 'Fix the retry loop',
    updatedAt: '2026-01-01T00:00:00.000Z',
    canCopyContext: true,
    ...patch,
  };
}

const HARNESSES: HarnessProfile[] = [
  {
    id: 'claude',
    label: '[CC] Claude Code',
    description: 'Anthropic CLI',
    command: 'claude',
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
  },
  {
    id: 'codex',
    label: '[CX] Codex',
    description: 'OpenAI CLI',
    command: 'codex',
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
  },
];

function panelProps(patch: Partial<SessionsPanelProps> = {}): SessionsPanelProps {
  return {
    sessions: [],
    hasTask: true,
    history: <div data-testid="history-body">history</div>,
    selectedSessionId: null,
    unread: {},
    resumableHarnesses: new Set<string>(),
    onSelect: () => undefined,
    onStop: () => undefined,
    onResume: () => undefined,
    onNewSession: () => undefined,
    ...patch,
  };
}

function viewProps(patch: Partial<SessionsPanelViewProps> = {}): SessionsPanelViewProps {
  return {
    ...panelProps(patch),
    view: 'history',
    onViewChange: () => undefined,
    ...patch,
  };
}

describe('sessions panel', () => {
  it('asks for a workspace when no task is selected', () => {
    const html = renderToStaticMarkup(<SessionsPanel {...panelProps({ hasTask: false })} />);
    expect(html).toContain('No workspace selected');
    expect(html).toContain('Select a task to see its saved conversations and terminal tabs.');
    expect(html).not.toContain('sessions-shell');
  });

  it('opens on Harness history in a compact toolbar over a scrolling body', () => {
    const html = renderToStaticMarkup(
      <SessionsPanel
        {...panelProps({ sessions: [session({ id: 'agent-1' }), session({ id: 'agent-2' })] })}
      />,
    );
    expect(html).toContain('class="sessions-shell"');
    expect(html).toContain('class="sessions-toolbar"');
    expect(html).toContain('class="sessions-scroll"');
    expect(html).toContain('role="group" aria-label="Session view"');
    // The count lives in the segmented control, and history is the active side.
    expect(html).toMatch(/class="seg-btn active" aria-pressed="true"[^>]*>Harness history</);
    expect(html).toMatch(/class="seg-btn" aria-pressed="false"[^>]*>Terminal tabs \(2\)</);
    expect(html).toContain('data-testid="history-body"');
    expect(html).not.toContain('No terminal tabs');
    // The switcher is outside the scrolling body, so it never scrolls away.
    expect(html.indexOf('sessions-toolbar')).toBeLessThan(html.indexOf('sessions-scroll'));
  });

  it('switches side from the segmented control', () => {
    const onViewChange = vi.fn();
    const tree = SessionsPanelView(viewProps({ onViewChange }));
    clickable(tree, 'Terminal tabs (0)')?.();
    expect(onViewChange).toHaveBeenLastCalledWith('tabs');
    clickable(tree, 'Harness history')?.();
    expect(onViewChange).toHaveBeenLastCalledWith('history');
  });

  it('shows the tabs empty state without a session', () => {
    const html = renderToStaticMarkup(<SessionsPanelView {...viewProps({ view: 'tabs' })} />);
    expect(html).toContain('class="panel-empty-state"');
    expect(html).toContain('<strong>No terminal tabs</strong>');
    expect(html).toContain('Start a session with the plus button above the terminal.');
    expect(html).toMatch(/class="seg-btn active" aria-pressed="true"[^>]*>Terminal tabs \(0\)</);
    expect(html).not.toContain('data-testid="history-body"');
  });

  it('renders the session cards with their actions', () => {
    const running = session({ id: 'agent-1', title: 'the running one' });
    const exited = session({
      id: 'agent-2',
      title: 'the finished one',
      status: 'exited',
      exitCode: 0,
      harnessSessionId: 'abcdef123456',
      resumeMode: 'exact',
    });
    const html = renderToStaticMarkup(
      <SessionsPanelView
        {...viewProps({
          view: 'tabs',
          sessions: [running, exited],
          selectedSessionId: 'agent-2',
          resumableHarnesses: new Set(['claude']),
        })}
      />,
    );
    expect(html).toContain('the running one');
    expect(html).toContain('the finished one');
    expect(html).toContain('class="session-card selected"');
    expect(html).toContain('class="session-card-meta"');
    expect(html).toContain('Open');
    expect(html).toContain('Stop');
    expect(html).toContain('Resume exact');
    expect(html).toContain('New session');
    // The button restarts in place, so it says so before the user clears history.
    expect(html).toContain('title="Start a fresh session in this tab (clears history)"');
    expect(html).toContain('abcdef12');
    expect(html).not.toContain('No terminal tabs');
  });
});

describe('harness history', () => {
  function historyProps(patch: Partial<HarnessHistoryViewProps> = {}): HarnessHistoryViewProps {
    return {
      entries: [],
      harnesses: HARNESSES,
      busy: false,
      error: null,
      loading: false,
      onRefresh: () => undefined,
      onOpen: () => undefined,
      ...patch,
    };
  }

  it('loads conversations through sessions.history', async () => {
    const found = [conversation()];
    const invoke = vi.fn(async () => found);
    const client = { invoke, on: () => () => {} } as unknown as NestClient;
    await expect(loadHarnessHistory(client, 'task-a')).resolves.toBe(found);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('sessions.history', { taskId: 'task-a' });
  });

  it('shows the empty state and a refresh control', () => {
    const html = renderToStaticMarkup(<HarnessHistoryView {...historyProps()} />);
    expect(html).toContain('class="sessions-subhead"');
    expect(html).toContain('class="section-label">Saved conversations<');
    expect(html).toMatch(
      /class="icon-btn" aria-label="Refresh saved conversations" title="Refresh saved conversations"/,
    );
    expect(html).toContain('class="panel-empty-state"');
    expect(html).toContain('<strong>No saved conversations</strong>');
    expect(html).toContain('Saved conversations for this workspace will appear here.');
  });

  it('draws the cards it is given', () => {
    const html = renderToStaticMarkup(
      <HarnessHistoryView
        {...historyProps({
          entries: [conversation(), conversation({ id: 'conversation-2', title: 'Second one' })],
        })}
      />,
    );
    expect(html).toContain('Fix the retry loop');
    expect(html).toContain('Second one');
    expect(html).toContain('Open conversation');
    expect(html).toContain('Continue in…');
    expect(html).not.toContain('No saved conversations');
  });

  it('reports loading and failure instead of the empty state', () => {
    const loading = renderToStaticMarkup(
      <HarnessHistoryView {...historyProps({ loading: true })} />,
    );
    expect(loading).toContain('Loading conversations…');
    expect(loading).toContain('role="status"');
    expect(loading).not.toContain('No saved conversations');
    // A second fetch cannot be started while the first is in flight.
    expect(loading).toMatch(/aria-label="Refresh saved conversations"[^>]*disabled=""/);

    const failed = renderToStaticMarkup(
      <HarnessHistoryView {...historyProps({ error: 'pty is gone' })} />,
    );
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('pty is gone');
    expect(failed).not.toContain('No saved conversations');
    expect(failed).not.toMatch(/aria-label="Refresh saved conversations"[^>]*disabled=""/);
  });

  it('refreshes when the icon button is clicked', () => {
    const onRefresh = vi.fn();
    const tree = HarnessHistoryView(historyProps({ onRefresh }));
    clickable(tree, 'Refresh saved conversations')?.();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('opens a conversation and offers another harness', () => {
    const onOpen = vi.fn();
    const tree = HarnessHistoryView(historyProps({ entries: [conversation()], onOpen }));
    // The card is a child component, so its element still holds the handler the
    // list handed it: calling that is the card's own `Open conversation`.
    const card = findElement(tree, (props) => props['entry'] !== undefined);
    expect(card).not.toBeNull();
    const openConversation = (card as ElementLike).props['onOpen'] as (target?: string) => void;
    openConversation();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(conversation(), undefined);
    openConversation('codex');
    expect(onOpen).toHaveBeenLastCalledWith(conversation(), 'codex');
  });
});
