import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessConversation, HarnessProfile, NestClient } from '@nest/shared';
import { SessionsPanel, type SessionsPanelProps } from './SessionsPanel';
import {
  HarnessHistoryView,
  loadHarnessHistory,
  type HarnessHistoryViewProps,
} from './HarnessHistory';
import { createHarnessHistoryCache } from '../state/harnessHistoryCache';

/**
 * The renderer tests run in a node environment (no `document`), so the markup is
 * checked with `renderToStaticMarkup` and the handlers of the pure views are
 * clicked through their element tree: `HarnessHistoryView` holds no state, and
 * the wrapper around it is a single `useState`/`useEffect` pair that only feeds
 * the same props.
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

/** `true` when the first control with this label disables itself. */
function disabledControl(node: unknown, label: string): boolean {
  const found = findElement(
    node,
    (props) => props['aria-label'] === label || textOf(props.children).trim() === label,
  );
  return found?.props['disabled'] === true;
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

function harness(patch: Partial<HarnessProfile> & { id: string; label: string }): HarnessProfile {
  return {
    description: `${patch.label} CLI`,
    command: patch.id,
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
    ...patch,
  };
}

const CLAUDE = harness({ id: 'claude', label: 'Claude Code', description: 'Anthropic CLI' });
const CODEX = harness({ id: 'codex', label: 'Codex', description: 'OpenAI CLI' });

const HARNESSES: HarnessProfile[] = [CLAUDE, CODEX];

function panelProps(patch: Partial<SessionsPanelProps> = {}): SessionsPanelProps {
  return {
    hasTask: true,
    history: <div data-testid="history-body">history</div>,
    ...patch,
  };
}

describe('sessions panel', () => {
  it('asks for a workspace when no task is selected', () => {
    const html = renderToStaticMarkup(<SessionsPanel {...panelProps({ hasTask: false })} />);
    expect(html).toContain('No workspace selected');
    expect(html).toContain('Select a task to see its saved conversations.');
    expect(html).not.toContain('sessions-shell');
  });

  it('renders the history in a scrolling body', () => {
    const html = renderToStaticMarkup(<SessionsPanel {...panelProps()} />);
    expect(html).toContain('class="sessions-shell"');
    expect(html).toContain('class="sessions-scroll"');
    expect(html).toContain('data-testid="history-body"');
    // The shell wraps the scroll region, and the history lives inside it.
    expect(html.indexOf('sessions-shell')).toBeLessThan(html.indexOf('sessions-scroll'));
    expect(html.indexOf('sessions-scroll')).toBeLessThan(html.indexOf('history-body'));
    expect(html).not.toContain('No workspace selected');
  });

  it('has no terminal tabs and no segmented control', () => {
    const html = renderToStaticMarkup(<SessionsPanel {...panelProps()} />);
    expect(html).not.toContain('sessions-toolbar');
    expect(html).not.toContain('segmented-control');
    expect(html).not.toContain('seg-btn');
    expect(html).not.toContain('Terminal tabs');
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

  it('loads conversations through sessions.history and reuses the cache', async () => {
    const found = [conversation()];
    const invoke = vi.fn(async () => found);
    const client = { invoke, on: () => () => {} } as unknown as NestClient;
    // An isolated cache keeps the case off the one the panels share.
    const cache = createHarnessHistoryCache();
    await expect(loadHarnessHistory(client, 'task-a', undefined, cache)).resolves.toBe(found);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('sessions.history', { taskId: 'task-a' });

    // A read inside the ttl is served from the cache, so a panel that reopens
    // does not scan the harness directories again.
    await expect(loadHarnessHistory(client, 'task-a', undefined, cache)).resolves.toBe(found);
    expect(invoke).toHaveBeenCalledTimes(1);

    // The refresh control is the one path that always asks again.
    await expect(loadHarnessHistory(client, 'task-a', { force: true }, cache)).resolves.toBe(found);
    expect(invoke).toHaveBeenCalledTimes(2);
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
    expect(html).toContain('Open in Claude Code');
    expect(html).toContain('Continue in another…');
    expect(html).not.toContain('No saved conversations');
  });

  it('names the source harness on the primary button', () => {
    const html = renderToStaticMarkup(
      <HarnessHistoryView {...historyProps({ entries: [conversation()] })} />,
    );
    expect(html).toContain('Open in Claude Code');
    expect(html).not.toContain('Open conversation');
  });

  it('falls back to a plain label when the source harness is unknown', () => {
    const html = renderToStaticMarkup(
      <HarnessHistoryView {...historyProps({ entries: [conversation({ harnessId: 'pi' })] })} />,
    );
    expect(html).toContain('Open conversation');
    expect(html).not.toContain('Open in ');
  });

  it('offers only the other real harnesses as destinations', () => {
    const harnesses: HarnessProfile[] = [
      CLAUDE,
      CODEX,
      harness({ id: 'shell', label: 'Shell' }),
      harness({ id: 'custom', label: 'Custom command' }),
      harness({ id: 'opencode', label: 'OpenCode', available: false }),
    ];
    const html = renderToStaticMarkup(
      <HarnessHistoryView {...historyProps({ harnesses, entries: [conversation()] })} />,
    );
    // The source harness is already behind the primary button, and `shell` and
    // `custom` cannot continue a conversation; an unavailable one cannot start.
    expect(html).toContain('Continue in another…');
    expect(html).not.toContain('Continue in…');
    expect(html).toContain('<option value="codex">Codex</option>');
    expect(html).not.toContain('<option value="claude">');
    expect(html).not.toContain('<option value="shell">');
    expect(html).not.toContain('<option value="custom">');
    expect(html).not.toContain('<option value="opencode">');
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

  it('keeps the cached cards usable while a background refresh runs', () => {
    const props = historyProps({ entries: [conversation()], loading: false, refreshing: true });
    const html = renderToStaticMarkup(<HarnessHistoryView {...props} />);
    // The list is already on screen, so the first-load line must not replace it.
    expect(html).not.toContain('Loading conversations…');
    expect(html).toContain('Fix the retry loop');
    expect(html).not.toContain('No saved conversations');

    const tree = HarnessHistoryView(props);
    // A duplicate refresh would stack requests on a list that is refreshing.
    expect(disabledControl(tree, 'Refresh saved conversations')).toBe(true);
    // A refresh in the background is not a reason to block the card actions.
    expect(disabledControl(tree, 'Open in Claude Code')).toBe(false);
  });

  it('disables the cards and the refresh control during the first load', () => {
    const props = historyProps({ loading: true, refreshing: true });
    const html = renderToStaticMarkup(<HarnessHistoryView {...props} />);
    expect(html).toContain('Loading conversations…');
    expect(html).not.toContain('No saved conversations');

    const tree = HarnessHistoryView(props);
    expect(disabledControl(tree, 'Refresh saved conversations')).toBe(true);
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
    // list handed it: calling that is the card's own `Open in <harness>`.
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
