import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { HarnessProfile, NestClient, Session, Task } from '@nest/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@nest/shared';
import {
  CenterPane,
  centerLayerClass,
  terminalSelectionAction,
  type CenterPaneProps,
} from './CenterPane';
import { consumeFindRequest, harnessSubtitle } from './TerminalPane';
import {
  EMPTY_CENTER_STATE,
  openBranchDiff,
  openConflict,
  openFilePreview,
  openGraph,
  openWorkingDiff,
} from '../state/centerTabs';
import { EMPTY_GIT_MEMORY } from '../state/gitSnapshot';
import { dbTabs } from '../state/dbTabsStore';

/**
 * The layer composition is what this file checks: the terminals, the patch and
 * the graph are three stubs. The real patch and graph read the git store (and
 * mount virtualized lists), so their own logic is covered by their own tests.
 */
vi.mock('../state/GitSnapshotProvider', () => ({
  useGitTaskMemory: () => ({ ...EMPTY_GIT_MEMORY, selection: null }),
}));
vi.mock('./DiffPanel', () => ({ DiffPanel: () => <div data-testid="diff-body">patch</div> }));
vi.mock('./GitGraphPanel', () => ({
  GitGraphPanel: () => <div data-testid="graph-body">graph</div>,
}));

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

function render(
  center: CenterPaneProps['center'],
  currentTask: Task | null = null,
  overrides: Partial<CenterPaneProps> = {},
): string {
  const props: CenterPaneProps = {
    client,
    task: currentTask,
    hasProjects: true,
    sessions: [],
    selectedSessionId: null,
    unread: {},
    harnesses: [],
    allHarnessesDisabled: false,
    terminal: DEFAULT_TERMINAL_PREFERENCES,
    busy: false,
    newSessionDefault: 'ask',
    resumableHarnesses: new Set(),
    refreshKey: 0,
    center,
    graphPickerNonce: 0,
    onSelectSession: () => undefined,
    onStart: () => undefined,
    onCloseSession: () => undefined,
    onResume: () => undefined,
    onNewSession: () => undefined,
    onError: () => undefined,
    onOpenPalette: () => undefined,
    onOpenSettings: () => undefined,
    onAddProject: () => undefined,
    onGitChanged: () => undefined,
    onNotify: () => undefined,
    onActivateSurface: () => undefined,
    onCloseTab: () => undefined,
    graph: {
      onScope: () => undefined,
      onOpenRef: () => undefined,
      onSelectCommit: () => undefined,
      onSelection: () => undefined,
      onOpenCommitDiff: () => undefined,
      onCompareWithHead: () => undefined,
      onBrowseFiles: () => undefined,
      onNewTaskFromRef: () => undefined,
    },
    ...overrides,
  };
  return renderToStaticMarkup(<CenterPane {...props} />);
}

const session: Session = {
  id: 'session-a',
  taskId: 'task-a',
  harnessId: 'fake',
  title: 'Fake harness',
  status: 'running',
  cwd: 'D:/nest/task-a',
  exitCode: null,
  harnessSessionId: null,
  resumeMode: 'latest',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const fakeHarness: HarnessProfile = {
  id: 'fake',
  label: 'Fake harness',
  description: 'Built-in deterministic harness for development and e2e',
  command: 'node',
  args: ['fake.mjs'],
  resumeArgs: ['--continue'],
  available: true,
  source: 'builtin',
};

const shellHarness: HarnessProfile = {
  id: 'shell',
  label: 'Terminal',
  description: 'Plain shell in the task workspace',
  command: 'bash',
  args: [],
  resumeArgs: [],
  available: true,
  source: 'builtin',
};

const customHarness: HarnessProfile = {
  id: 'custom',
  label: 'Custom command',
  description: 'my-agent --fast',
  command: 'my-agent',
  args: ['--fast'],
  resumeArgs: [],
  available: true,
  source: 'custom',
};

/** The class list of an element identified by one attribute, in render order. */
function classAfter(html: string, marker: string): string {
  const match = new RegExp(`${marker}[^>]*class="([^"]*)"`).exec(html);
  return match?.[1] ?? '';
}

/** The class list of one layer, without parsing the whole document. */
function layerClass(
  html: string,
  name: 'terminal' | 'diff' | 'branch-diff' | 'graph' | 'file' | 'conflict',
): string {
  const match = new RegExp(`<div class="([^"]*)" data-testid="center-${name}-layer"`).exec(html);
  return match?.[1] ?? '';
}

describe('center layers', () => {
  it('hides a layer that is not the active surface', () => {
    expect(centerLayerClass('terminal', 'terminal')).toBe(
      'center-layer center-layer-terminal is-active',
    );
    expect(centerLayerClass('diff', 'terminal')).toBe(
      'center-layer center-layer-terminal is-hidden',
    );
    expect(centerLayerClass('graph', 'diff')).toBe('center-layer center-layer-diff is-hidden');
  });

  /**
   * The invariant of the workbench: switching to `Diff` or `Graph` hides the
   * terminals with a class, it never unmounts them.
   */
  it('keeps the terminal layer mounted under the patch', () => {
    const terminal = render(EMPTY_CENTER_STATE);
    const patch = render(openWorkingDiff(EMPTY_CENTER_STATE));

    expect(layerClass(terminal, 'terminal')).toContain('is-active');
    expect(layerClass(patch, 'terminal')).toContain('is-hidden');

    // The same layer in both renders: the terminals were hidden, not rebuilt.
    expect(layerClass(patch, 'terminal')).toBe(
      layerClass(terminal, 'terminal').replace('is-active', 'is-hidden'),
    );
    expect(patch).toContain('terminal-body');
    expect(patch).toContain('data-testid="diff-body"');
    // The graph was never opened, so it has no layer at all.
    expect(layerClass(terminal, 'graph')).toBe('');
    expect(layerClass(patch, 'graph')).toBe('');
  });

  it('keeps the terminal layer mounted under the graph', () => {
    const graph = render(openGraph(EMPTY_CENTER_STATE), task);

    expect(layerClass(graph, 'terminal')).toContain('is-hidden');
    expect(graph).toContain('terminal-body');
    expect(layerClass(graph, 'graph')).toContain('is-active');
    expect(graph).toContain('data-testid="graph-body"');
    // No task means no graph to read, so the layer is not there at all.
    expect(layerClass(render(openGraph(EMPTY_CENTER_STATE), null), 'graph')).toBe('');
  });

  it('shows the file preview in the center without unmounting the terminal or graph', () => {
    const center = openFilePreview(openGraph(EMPTY_CENTER_STATE), {
      path: 'src/main.ts',
      ref: 'feature',
    });
    const html = render(center, task);

    expect(layerClass(html, 'file')).toContain('is-active');
    expect(layerClass(html, 'terminal')).toContain('is-hidden');
    expect(layerClass(html, 'graph')).toContain('is-hidden');
    expect(html).toContain('data-testid="center-file-tab"');
    expect(html).toContain('src/main.ts');
    expect(html).toContain('feature (read-only)');
  });

  it('shows the conflict editor as its own layer and tab', () => {
    const html = render(openConflict(EMPTY_CENTER_STATE, 'src/server.ts'), task);

    expect(layerClass(html, 'conflict')).toContain('is-active');
    expect(layerClass(html, 'terminal')).toContain('is-hidden');
    expect(html).toContain('data-testid="center-conflict-tab"');
    expect(html).toContain('Conflict: server.ts');
    expect(html).toContain('data-testid="conflict-resolve-panel"');
    // The editor of a conflict reads git; a task is what names the worktree.
    expect(
      layerClass(render(openConflict(EMPTY_CENTER_STATE, 'src/server.ts'), null), 'conflict'),
    ).toBe('');
  });

  it('shows the branch diff in the center without unmounting the terminal', () => {
    const html = render(openBranchDiff(EMPTY_CENTER_STATE), task);

    expect(layerClass(html, 'branch-diff')).toContain('is-active');
    expect(layerClass(html, 'terminal')).toContain('is-hidden');
    expect(html).toContain('data-testid="center-branch-diff-layer"');
    expect(html).toContain('data-testid="branch-diff-panel"');
    expect(html).toContain('terminal-body');
    // Without a task the layer still exists and asks for a workspace, like the
    // patch does; it never disappears under the open tab.
    const empty = render(openBranchDiff(EMPTY_CENTER_STATE), null);
    expect(layerClass(empty, 'branch-diff')).toContain('is-active');
    expect(empty).toContain('No workspace selected');
  });

  it('shows the tool tabs of the open surfaces only', () => {
    const terminal = render(EMPTY_CENTER_STATE);
    expect(terminal).not.toContain('center-diff-tab');
    expect(terminal).not.toContain('center-graph-tab');

    const patch = render(openWorkingDiff(EMPTY_CENTER_STATE));
    expect(patch).toContain('data-testid="center-diff-tab"');
    expect(patch).toContain('Close Diff');
    expect(patch).not.toContain('data-testid="center-graph-tab"');

    const both = render(openGraph(openWorkingDiff(EMPTY_CENTER_STATE)), task);
    expect(both).toContain('data-testid="center-diff-tab"');
    expect(both).toContain('data-testid="center-graph-tab"');
  });
});

describe('center strip', () => {
  /**
   * The plus control follows the tabs instead of the far edge: with one tab it
   * must sit next to it, and the tool tabs stay at the right end of the strip.
   */
  it('keeps the plus control after the tabs and before the tool tabs', () => {
    const html = render(openWorkingDiff(EMPTY_CENTER_STATE), task, {
      sessions: [session],
      selectedSessionId: session.id,
    });
    const primary = html.indexOf('class="terminal-tabs-primary"');
    const list = html.indexOf('class="terminal-tab-list"');
    const actions = html.indexOf('class="terminal-actions"');
    const right = html.indexOf('class="terminal-tabs-right"');
    const tools = html.indexOf('class="center-tool-tabs"');

    expect(primary).toBeGreaterThan(-1);
    expect(list).toBeGreaterThan(primary);
    expect(actions).toBeGreaterThan(list);
    expect(right).toBeGreaterThan(actions);
    expect(tools).toBeGreaterThan(right);
  });

  it('starts the strip with the plus control when the task has no session', () => {
    const html = render(EMPTY_CENTER_STATE, task);
    const primary = html.indexOf('class="terminal-tabs-primary"');
    const actions = html.indexOf('class="terminal-actions"');

    expect(actions).toBeGreaterThan(primary);
    expect(html).not.toContain('no sessions');
    expect(html).not.toContain('terminal-tab-list');
  });

  /**
   * Two selected tabs in one strip read as a bug: under `Diff` the tool tab owns
   * the center, and the terminal the user returns to is only remembered.
   */
  it('does not select the session tab while a tool tab owns the center', () => {
    const diff = render(openWorkingDiff(EMPTY_CENTER_STATE), task, {
      sessions: [session],
      selectedSessionId: session.id,
    });
    expect(classAfter(diff, `data-session-id="${session.id}"`)).toBe('terminal-tab remembered');
    expect(classAfter(diff, 'data-testid="center-diff-tab"')).toBe('center-tool-tab selected');

    const terminal = render(EMPTY_CENTER_STATE, task, {
      sessions: [session],
      selectedSessionId: session.id,
    });
    expect(classAfter(terminal, `data-session-id="${session.id}"`)).toBe('terminal-tab selected');
    expect(classAfter(terminal, 'data-testid="center-diff-tab"')).toBe('');
  });

  it('keeps the terminals of other tasks out of the strip', () => {
    // The mount pool spans every task so the xterm of the task that was left
    // stays warm, but the strip still lists the selected task only.
    const other: Session = { ...session, id: 'session-b', taskId: 'task-b', title: 'Other task' };
    const html = render(EMPTY_CENTER_STATE, task, {
      sessions: [session],
      allSessions: [session, other],
      selectedSessionId: session.id,
    });

    expect(html).toContain('data-session-id="session-a"');
    expect(html).not.toContain('Other task');
    expect(html).toContain('terminal-body');
  });

  it('marks a tab and its terminal when the session is receiving a prompt', () => {
    const html = render(EMPTY_CENTER_STATE, task, {
      sessions: [session],
      selectedSessionId: session.id,
      sendingSessionIds: new Set([session.id]),
    });

    expect(classAfter(html, `data-session-id="${session.id}"`)).toBe(
      'terminal-tab selected is-sending',
    );
    expect(html).toContain('data-testid="terminal-tab-sending"');
    expect(html).toContain('terminal-view active is-sending');
    expect(html).toContain('data-testid="terminal-sending-banner"');
    expect(html).toContain('data-testid="terminal-sending-unlock"');
  });

  it('renders no sending indicator without sending ids', () => {
    const html = render(EMPTY_CENTER_STATE, task, {
      sessions: [session],
      selectedSessionId: session.id,
    });

    expect(classAfter(html, `data-session-id="${session.id}"`)).toBe('terminal-tab selected');
    expect(html).not.toContain('terminal-tab-sending');
    expect(html).not.toContain('terminal-view active is-sending');
    expect(html).not.toContain('terminal-sending-banner');
  });

  it('offers the terminal find action only while the terminals are on screen', () => {
    const terminal = render(EMPTY_CENTER_STATE, task, {
      sessions: [session],
      selectedSessionId: session.id,
    });
    expect(terminal).toContain('class="center-strip-btn"');
    expect(terminal).toContain('Find in terminal (Ctrl+F)');

    const diff = render(openWorkingDiff(EMPTY_CENTER_STATE), task, {
      sessions: [session],
      selectedSessionId: session.id,
    });
    expect(diff).not.toContain('class="center-strip-btn"');
  });
});

describe('terminal selection actions', () => {
  it('offers the paste into the agent the selection came from', () => {
    expect(terminalSelectionAction({ currentAgent: session, otherAgents: [] }, {})).toEqual({
      kind: 'self',
      session,
      label: 'Paste to input',
    });
  });

  it('offers a direct send to the only other agent', () => {
    const other: Session = { ...session, id: 'session-b', title: 'Other agent' };

    expect(
      terminalSelectionAction(
        { currentAgent: null, otherAgents: [other] },
        { 'session-b': 'Codex #1' },
      ),
    ).toEqual({ kind: 'other', session: other, label: 'Send to Codex #1' });
    // Without a label the title still names the target.
    expect(terminalSelectionAction({ currentAgent: null, otherAgents: [other] }, {})?.label).toBe(
      'Send to Other agent',
    );
  });

  it('offers no primary action without a single target', () => {
    const first: Session = { ...session, id: 'session-b', title: 'First' };
    const second: Session = { ...session, id: 'session-c', title: 'Second' };

    expect(terminalSelectionAction({ currentAgent: null, otherAgents: [] }, {})).toBeNull();
    expect(
      terminalSelectionAction({ currentAgent: null, otherAgents: [first, second] }, {}),
    ).toBeNull();
  });

  /**
   * The pill is state, not markup: without a selection of the active terminal
   * there is nothing to paste, so the strip stays as it was.
   */
  it('keeps the selection strip hidden while nothing is selected', () => {
    const html = render(EMPTY_CENTER_STATE, task, {
      sessions: [session],
      selectedSessionId: session.id,
    });

    expect(html).not.toContain('terminal-selection-actions');
    expect(html).not.toContain('terminal-ask-agent-btn');
  });
});

describe('start screen', () => {
  it('names the workspace, the branch and the two sections', () => {
    const html = render(EMPTY_CENTER_STATE, task, {
      harnesses: [fakeHarness, shellHarness],
      newSessionDefault: 'fake',
    });

    expect(html).toContain('class="start-screen"');
    expect(html).toContain('>task a<');
    expect(html).toContain('nest/task-a');
    expect(html).toContain('D:/nest/task-a');
    expect(html).toContain('Launch an agent or shell in this workspace.');
    // The old warning about sessions dying with the app is gone.
    expect(html).not.toContain('dies with the app');
    expect(html).toContain('>Agents<');
    expect(html).toContain('class="start-grid"');
    expect(html).toContain('Fake harness');
    // The default profile is labelled once, on its own card.
    expect(html).toContain('>Default<');
    // The shell keeps the card shape, so every `.start-card` selector still fits.
    expect(html).toContain('class="start-card start-card-shell"');
    expect(html).toContain('>Terminal<');
  });

  it('titles a checkout as the main checkout and hides an unset default', () => {
    const checkout: Task = { ...task, kind: 'checkout', title: 'demo-repo' };
    const html = render(EMPTY_CENTER_STATE, checkout, {
      harnesses: [fakeHarness],
      newSessionDefault: 'ask',
    });

    expect(html).toContain('>Main checkout<');
    expect(html).not.toContain('>Default<');
    expect(html).not.toContain('start-card-shell');
  });

  it('shows the git shortcuts only when the app wired them', () => {
    const wired = render(EMPTY_CENTER_STATE, task, {
      harnesses: [shellHarness],
      onOpenDiff: () => undefined,
      onOpenGraph: () => undefined,
    });
    expect(wired).toContain('Open Diff');
    expect(wired).toContain('Git Graph');

    const bare = render(EMPTY_CENTER_STATE, task, { harnesses: [shellHarness] });
    expect(bare).not.toContain('Open Diff');
    expect(bare).not.toContain('Git Graph');
  });

  it('marks the Database tab while its background query is running or unread', () => {
    const center = { ...EMPTY_CENTER_STATE, active: 'database' as const, databaseOpen: true };
    const tabId = 'q-1';
    dbTabs.patch(tabId, { running: true, queryId: 'q-live' });
    try {
      const running = render(center, task, { dbTabId: tabId });
      expect(running).toContain('data-testid="tool-tab-database-activity"');
      expect(running).toContain('tool-tab-activity-running');
      expect(running).toContain('data-testid="center-database-layer"');

      dbTabs.patch(tabId, { running: false, queryId: null, unread: true });
      const unread = render(center, task, { dbTabId: tabId });
      expect(unread).toContain('tool-tab-activity-unread');

      dbTabs.patch(tabId, { unread: false });
      expect(render(center, task, { dbTabId: tabId })).not.toContain('tool-tab-database-activity');
    } finally {
      dbTabs.closeTab(tabId);
    }
  });

  it('offers a new query from the Database layer while no query tab is open', () => {
    const center = { ...EMPTY_CENTER_STATE, active: 'database' as const, databaseOpen: true };
    const html = render(center, task, { dbTabId: null, onNewQuery: () => undefined });

    expect(html).toContain('data-testid="center-database-layer"');
    expect(html).toContain('No open query');
    expect(html).toContain('data-testid="db-no-query-new"');
    // No query tab means no panel to mount, and no button without a handler.
    expect(html).not.toContain('db-chunk-loading');
    expect(render(center, task, { dbTabId: null })).not.toContain('db-no-query-new');
  });

  it('mounts the DbPanel of the active query tab in the Database layer', () => {
    const center = { ...EMPTY_CENTER_STATE, active: 'database' as const, databaseOpen: true };
    const html = render(center, task, { dbTabId: 'q-1', onNewQuery: () => undefined });

    expect(html).toContain('data-testid="center-database-layer"');
    // The panel is its own lazy chunk: on the server it renders its fallback.
    expect(html).toContain('Loading database');
    expect(html).not.toContain('data-testid="db-no-query-new"');
  });

  it('keeps the empty-harness hint', () => {
    expect(render(EMPTY_CENTER_STATE, task, { allHarnessesDisabled: true })).toContain(
      'Every harness profile is disabled.',
    );
    expect(render(EMPTY_CENTER_STATE, task)).toContain('No harness commands found on PATH.');
  });

  it('gives each card a subtitle that never repeats the label', () => {
    expect(harnessSubtitle(fakeHarness)).toBe('Deterministic test harness');
    expect(harnessSubtitle(shellHarness)).toBe('Plain shell in this workspace');
    // Every built-in agent is curated, `pi` included.
    expect(
      harnessSubtitle({
        ...fakeHarness,
        id: 'pi',
        label: 'pi',
        description: 'pi coding agent CLI',
      }),
    ).toBe('pi coding agent');
    // A custom profile shows the command it runs, verbatim.
    expect(harnessSubtitle(customHarness)).toBe('my-agent --fast');
  });
});

/**
 * The strip's Find button bumps a nonce. Consuming it is a one-shot event: a
 * nonce that merely stays set must never reopen the bar after the user closed
 * it, and a view that is not on screen must not react at all.
 */
describe('terminal find request', () => {
  it('opens on a fresh bump while the view is on screen', () => {
    expect(consumeFindRequest({ nonce: 1, lastNonce: 0, active: true, visible: true })).toBe(true);
  });

  it('stays closed once the nonce was consumed', () => {
    // Clicking Find, closing the bar, then switching tab or leaving `Diff`
    // re-runs the effect with the same nonce: the bar must stay shut.
    expect(consumeFindRequest({ nonce: 1, lastNonce: 1, active: true, visible: true })).toBe(false);
  });

  it('ignores a bump addressed to a hidden or inactive view', () => {
    expect(consumeFindRequest({ nonce: 2, lastNonce: 1, active: true, visible: false })).toBe(
      false,
    );
    expect(consumeFindRequest({ nonce: 2, lastNonce: 1, active: false, visible: true })).toBe(
      false,
    );
  });
});
