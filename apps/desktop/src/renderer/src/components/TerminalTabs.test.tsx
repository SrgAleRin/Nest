import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessProfile, Session } from '@nest/shared';
import {
  CenterToolTabs,
  NewTabControl,
  SessionTabStrip,
  sessionDotClass,
  sessionTabLabels,
} from './TerminalTabs';
import type { CenterTabId } from '../state/centerTabs';

/**
 * The header strip as markup. The e2e specs match `.terminal-tab`,
 * `.terminal-tab-close`, `.terminal-new-main` and `.terminal-new-caret`, and
 * two of them read `selected` off `aria-selected`: this file pins that contract
 * plus the rule that a hidden terminal is only `remembered`.
 */

const noop = (): void => undefined;

function session(patch: Partial<Session> & { id: string; title: string }): Session {
  return {
    taskId: 'task-a',
    harnessId: 'fake',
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

/** The class list of the tab that carries a session id. */
function tabClass(html: string, sessionId: string): string {
  const match = new RegExp(`data-session-id="${sessionId}"[^>]*class="([^"]*)"`).exec(html);
  return match?.[1] ?? '';
}

function renderStrip(
  sessions: Session[],
  selectedSessionId: string | null,
  terminalActive?: boolean,
  onReorder?: (sessionIds: string[]) => void,
  rename?: { onRename?: (session: Session, title: string) => void; initialRenamingId?: string },
  sendingIds?: ReadonlySet<string>,
): string {
  return renderToStaticMarkup(
    <SessionTabStrip
      sessions={sessions}
      selectedSessionId={selectedSessionId}
      sendingIds={sendingIds}
      unread={{}}
      terminalActive={terminalActive}
      onSelect={noop}
      onClose={noop}
      onReorder={onReorder}
      onRename={rename?.onRename}
      initialRenamingId={rename?.initialRenamingId}
    />,
  );
}

describe('sessionDotClass', () => {
  it('promotes live sessions with unread attention to dot-waiting', () => {
    expect(sessionDotClass('running', 0)).toBe('dot dot-running');
    expect(sessionDotClass('idle', 0)).toBe('dot dot-idle');
    expect(sessionDotClass('running', 1)).toBe('dot dot-waiting');
    expect(sessionDotClass('idle', 2)).toBe('dot dot-waiting');
    expect(sessionDotClass('starting', 1)).toBe('dot dot-waiting');
    expect(sessionDotClass('exited', 1)).toBe('dot dot-exited');
    expect(sessionDotClass('failed', 1)).toBe('dot dot-failed');
  });

  it('keeps an agent that asked for input on the waiting dot without unread output', () => {
    expect(sessionDotClass('needs_input', 0)).toBe('dot dot-waiting');
    expect(sessionDotClass('needs_input', 3)).toBe('dot dot-waiting');
  });
});

describe('sessionTabLabels', () => {
  it('keeps unique titles as they are', () => {
    const sessions = [session({ id: 'a', title: 'Terminal' }), session({ id: 'b', title: 'pi' })];
    expect(sessionTabLabels(sessions)).toEqual(['Terminal', 'pi']);
  });

  it('numbers a repeated title from the second session on', () => {
    const sessions = [
      session({ id: 'a', title: 'Terminal' }),
      session({ id: 'b', title: 'Terminal' }),
      session({ id: 'c', title: 'pi' }),
      session({ id: 'd', title: 'Terminal' }),
    ];
    expect(sessionTabLabels(sessions)).toEqual(['Terminal', 'Terminal #2', 'pi', 'Terminal #3']);
  });

  it('numbers duplicates of a harness title too', () => {
    const sessions = [
      session({ id: 'a', title: 'Fake harness' }),
      session({ id: 'b', title: 'Fake harness' }),
    ];
    // The base title stays intact on every tab: e2e matches on it.
    expect(sessionTabLabels(sessions)).toEqual(['Fake harness', 'Fake harness #2']);
  });
});

describe('SessionTabStrip', () => {
  it('marks only the tabs whose sessions are receiving a prompt', () => {
    const sessions = [
      session({ id: 'session-a', title: 'Terminal' }),
      session({ id: 'session-b', title: 'pi' }),
    ];
    const html = renderStrip(
      sessions,
      'session-a',
      true,
      undefined,
      undefined,
      new Set(['session-b']),
    );

    expect(tabClass(html, 'session-a')).toBe('terminal-tab selected');
    expect(tabClass(html, 'session-b')).toBe('terminal-tab is-sending');
    expect(html.match(/class="terminal-tab-sending"/g)?.length ?? 0).toBe(1);
    expect(html.match(/data-testid="terminal-tab-sending"/g)?.length ?? 0).toBe(1);
    expect(html).toContain('sending prompt');
  });

  it('shows no sending marker without sending ids', () => {
    const sessions = [session({ id: 'session-a', title: 'Terminal' })];
    const html = renderStrip(sessions, 'session-a', true);
    expect(html).not.toContain('terminal-tab-sending');
    expect(html).not.toContain('is-sending');
    expect(html).not.toContain('sending prompt');
  });

  it('marks the selected tab only while the terminal surface is on screen', () => {
    const sessions = [session({ id: 'session-a', title: 'Terminal' })];
    const shown = renderStrip(sessions, 'session-a', true);
    expect(tabClass(shown, 'session-a')).toBe('terminal-tab selected');
    expect(shown).toContain('aria-selected="true"');
  });

  it('marks a hidden terminal as remembered, never selected', () => {
    const sessions = [session({ id: 'session-a', title: 'Terminal' })];
    const hidden = renderStrip(sessions, 'session-a', false);
    expect(tabClass(hidden, 'session-a')).toBe('terminal-tab remembered');
    expect(hidden).not.toContain('terminal-tab selected');
    expect(hidden).toContain('aria-selected="false"');
  });

  it('leaves every other tab unselected', () => {
    const sessions = [
      session({ id: 'session-a', title: 'Terminal' }),
      session({ id: 'session-b', title: 'pi' }),
    ];
    const html = renderStrip(sessions, 'session-b', true);
    expect(tabClass(html, 'session-a')).toBe('terminal-tab');
    expect(tabClass(html, 'session-b')).toBe('terminal-tab selected');
  });

  it('says nothing when the task has no session yet', () => {
    const html = renderStrip([], null, true);
    expect(html).not.toContain('no sessions');
    expect(html).not.toContain('terminal-tab-list');
    expect(html).toBe('');
  });

  it('shows a harness mark and a numbered duplicate', () => {
    const sessions = [
      session({ id: 'session-a', title: 'Terminal' }),
      session({ id: 'session-b', title: 'Terminal' }),
    ];
    const html = renderStrip(sessions, 'session-a', true);
    expect(html).toContain('terminal-tab-harness');
    expect(html).toContain('terminal-tab-dupe');
    expect(html).toContain('#2');
    // The first tab keeps its plain title, so the base text stays matchable.
    expect(html).toContain('>Terminal<');
  });

  it('spells the needs_input status out in the tooltip', () => {
    const html = renderStrip(
      [session({ id: 'session-a', title: 'Claude', status: 'needs_input' })],
      null,
      true,
    );
    expect(html).toContain('title="fake · needs input · Ctrl+1"');
    expect(html).toContain('dot dot-waiting');
  });

  it('offers the shortcut of a tab in its tooltip', () => {
    const sessions = [
      session({ id: 'session-a', title: 'Terminal' }),
      session({ id: 'session-b', title: 'pi', harnessId: 'pi' }),
    ];
    const html = renderStrip(sessions, null, true);
    expect(html).toContain('title="fake · running · Ctrl+1"');
    expect(html).toContain('title="pi · running · Ctrl+2"');
  });

  it('makes the tabs draggable when a reorder handler is passed', () => {
    const sessions = [
      session({ id: 'session-a', title: 'Terminal' }),
      session({ id: 'session-b', title: 'pi', harnessId: 'pi' }),
    ];
    const html = renderStrip(sessions, 'session-a', true, noop);
    expect(html.match(/draggable="true"/g)).toHaveLength(2);
    // The close button must stay a plain button: a drag from it is a close.
    expect(html.match(/class="terminal-tab-close"[^>]*draggable="false"/g)).toHaveLength(2);
  });

  it('keeps a single tab and a strip without a handler undraggable', () => {
    const one = renderStrip([session({ id: 'session-a', title: 'Terminal' })], null, true, noop);
    expect(one).not.toContain('draggable="true"');

    const two = [
      session({ id: 'session-a', title: 'Terminal' }),
      session({ id: 'session-b', title: 'pi', harnessId: 'pi' }),
    ];
    expect(renderStrip(two, null, true)).not.toContain('draggable="true"');
  });

  it('shows no rename field unless one is opened', () => {
    const html = renderStrip(
      [session({ id: 'session-a', title: 'Terminal' })],
      'session-a',
      true,
      noop,
      { onRename: noop },
    );
    expect(html).not.toContain('terminal-tab-rename');
    expect(html).toContain('terminal-tab-title');
  });

  it('replaces the title of the renaming tab with an input', () => {
    const html = renderStrip(
      [session({ id: 'session-a', title: 'Terminal' })],
      'session-a',
      true,
      noop,
      { onRename: noop, initialRenamingId: 'session-a' },
    );
    expect(html).toContain('data-testid="terminal-tab-rename"');
    expect(html).toContain('aria-label="Rename session"');
    expect(html).toContain('value="Terminal"');
    // The title span is gone, so the input is genuinely in its place.
    expect(html).not.toContain('terminal-tab-title');
    // A press inside the field is a text selection, never a tab drag.
    expect(tabClass(html, 'session-a')).toBe('terminal-tab selected is-renaming');
    expect(html).toContain('data-session-id="session-a"');
    expect(html).not.toContain('draggable="true"');
  });

  it('keeps the other tabs draggable while one is renaming', () => {
    const html = renderStrip(
      [
        session({ id: 'session-a', title: 'Terminal' }),
        session({ id: 'session-b', title: 'pi', harnessId: 'pi' }),
      ],
      'session-a',
      true,
      noop,
      { onRename: noop, initialRenamingId: 'session-a' },
    );
    expect(html.match(/draggable="true"/g)).toHaveLength(1);
  });

  it('hints the double-click rename only when the strip can rename', () => {
    const sessions = [session({ id: 'session-a', title: 'Terminal' })];
    const plain = renderStrip(sessions, null, true);
    expect(plain).toContain('title="fake · running · Ctrl+1"');
    const renamable = renderStrip(sessions, null, true, undefined, { onRename: noop });
    expect(renamable).toContain('title="fake · running · Ctrl+1 · Double-click to rename"');
  });
});

describe('CenterToolTabs', () => {
  const allClosed: Record<CenterTabId, boolean> = {
    diff: false,
    'branch-diff': false,
    graph: false,
    database: false,
    file: false,
    conflict: false,
  };

  it('shows the Branch Diff tab between Diff and Graph', () => {
    const html = renderToStaticMarkup(
      <CenterToolTabs
        open={{
          ...allClosed,
          diff: true,
          'branch-diff': true,
          graph: true,
        }}
        active="branch-diff"
        onSelect={noop}
        onClose={noop}
      />,
    );
    const ids = [...html.matchAll(/data-tool="([^"]+)"/g)].map((match) => match[1]);
    expect(ids).toEqual(['diff', 'branch-diff', 'graph']);
    expect(html).toContain('data-testid="center-branch-diff-tab"');
    expect(html).toContain('All changes in the current branch vs base');
    // The new tab is the active one, and only it reads as selected.
    expect(html.match(/center-tool-tab selected/g)).toHaveLength(1);
  });

  it('hides the tab while it is closed', () => {
    const html = renderToStaticMarkup(
      <CenterToolTabs open={allClosed} active="terminal" onSelect={noop} onClose={noop} />,
    );
    expect(html).toBe('');
  });

  it('marks the Database tab with a running or unread dot only while there is activity', () => {
    const render = (databaseActivity?: 'running' | 'unread' | null): string =>
      renderToStaticMarkup(
        <CenterToolTabs
          open={{ ...allClosed, database: true }}
          active="terminal"
          databaseActivity={databaseActivity}
          onSelect={noop}
          onClose={noop}
        />,
      );

    const running = render('running');
    expect(running).toContain('data-testid="tool-tab-database-activity"');
    expect(running).toContain('tool-tab-activity tool-tab-activity-running');
    expect(running).toContain('A database query is running');

    const unread = render('unread');
    expect(unread).toContain('data-testid="tool-tab-database-activity"');
    expect(unread).toContain('tool-tab-activity tool-tab-activity-unread');
    expect(unread).toContain('A database query finished in the background');

    expect(render(null)).not.toContain('tool-tab-database-activity');
    expect(render()).not.toContain('tool-tab-activity');
  });
});

describe('NewTabControl', () => {
  const render = (): string =>
    renderToStaticMarkup(
      <NewTabControl
        harnesses={[]}
        busy={false}
        disabled={false}
        defaultId="ask"
        onStart={noop}
        onOpenSettings={noop}
      />,
    );

  it('offers a plus button and a caret that points down', () => {
    const html = render();
    expect(html).toContain('class="terminal-new-main"');
    expect(html).toContain('class="terminal-new-caret"');
    // A caret that opens a menu below points down, not sideways.
    expect(html).toContain('d="m4 6 4 4 4-4"');
    expect(html).not.toContain('d="m6 4 4 4-4 4"');
  });

  it('names the dropdown, not a right arrow, in the plus tooltip', () => {
    const harness: HarnessProfile = {
      id: 'fake',
      label: 'Fake harness',
      description: 'Built-in deterministic harness',
      command: 'node',
      args: [],
      resumeArgs: [],
      available: true,
      source: 'builtin',
    };
    const html = renderToStaticMarkup(
      <NewTabControl
        harnesses={[harness]}
        busy={false}
        disabled={false}
        defaultId="fake"
        onStart={noop}
        onOpenSettings={noop}
      />,
    );

    expect(html).toContain('New Fake harness (dropdown for other profiles)');
    expect(html).not.toContain('right arrow');
  });
});
