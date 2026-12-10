import type { GitStatus, Project, Session, Task } from '@nest/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildTaskActivitySummary, type WorkspaceItem } from '../../sidebarPlan';
import type { SidebarShownProperties } from '../../sidebarView';
import { WorkspaceCard, type WorkspaceCardProps } from './WorkspaceCard';
import { WorkspaceStatusSlot } from './WorkspaceStatusSlot';

/**
 * The card as markup. The renderer tests run without a `document`, so the
 * structure of a card is checked with `renderToStaticMarkup`: the branch line,
 * the meta row under it, and the expandable list of live harnesses.
 */

const noop = (): void => undefined;
const ISO = '2026-01-01T00:00:00.000Z';

const shownProperties: SidebarShownProperties = {
  branch: true,
  gitChanges: true,
  agentActivity: true,
  notes: false,
  relativeTime: false,
  workflowStatus: false,
};

function project(patch: Partial<Project> = {}): Project {
  return {
    id: 'project-1',
    name: 'nest',
    path: 'D:/nest',
    setupScript: null,
    defaultBaseRef: 'main',
    sortOrder: 0,
    hidden: false,
    createdAt: ISO,
    ...patch,
  };
}

function task(patch: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'project-1',
    kind: 'worktree',
    slug: 'fix-login',
    title: 'Fix login',
    branch: 'feature/oauth',
    baseRef: 'main',
    workspacePath: 'D:/nest/worktrees/fix-login',
    status: 'active',
    setupError: null,
    workflowStatus: 'in_progress',
    pinned: false,
    sortOrder: 0,
    notes: null,
    archivedAt: null,
    unread: false,
    createdAt: ISO,
    updatedAt: ISO,
    ...patch,
  };
}

function session(patch: Partial<Session> & { id: string; title: string }): Session {
  return {
    taskId: 'task-1',
    harnessId: 'claude',
    status: 'running',
    cwd: 'D:/nest/worktrees/fix-login',
    exitCode: null,
    harnessSessionId: null,
    resumeMode: 'latest',
    createdAt: ISO,
    updatedAt: ISO,
    ...patch,
  };
}

function item(
  cardTask: Task,
  sessions: Session[] = [],
  unread: Record<string, number> = {},
): WorkspaceItem {
  return {
    task: cardTask,
    project: project({ id: cardTask.projectId }),
    sessions,
    summary: buildTaskActivitySummary({
      task: cardTask,
      sessions,
      unread,
      nowMs: Date.parse(ISO),
    }),
  };
}

function gitStatus(patch: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: 'feature/oauth',
    upstream: 'origin/feature/oauth',
    ahead: 2,
    behind: 1,
    unborn: false,
    files: [],
    ...patch,
  };
}

function renderCard(overrides: Partial<WorkspaceCardProps> & { item: WorkspaceItem }): string {
  return renderToStaticMarkup(
    <WorkspaceCard
      selected={false}
      focused={false}
      compact={false}
      shownProperties={shownProperties}
      showProjectPrefix={false}
      projectLabel="nest"
      depth={0}
      manualSortable={false}
      selectedSessionId={null}
      renaming={false}
      editingNotes={false}
      onSelectTask={noop}
      onSelectSession={noop}
      onRetryStart={noop}
      onToggleUnread={noop}
      onSetWorkflowStatus={noop}
      onBeginRename={noop}
      onCommitRename={noop}
      onCancelRename={noop}
      onEditNotes={noop}
      onSaveNotes={noop}
      onCancelNotes={noop}
      onOpenContextMenu={noop}
      {...overrides}
    />,
  );
}

/** The markup of the `<div>` that carries `className`, nested divs included. */
function divByClass(html: string, className: string): string | null {
  const marker = `class="${className}`;
  const at = html.indexOf(marker);
  if (at === -1) return null;
  const start = html.lastIndexOf('<', at);
  const tagPattern = /<div\b|<\/div>/g;
  tagPattern.lastIndex = start;
  let depth = 0;
  for (let match = tagPattern.exec(html); match !== null; match = tagPattern.exec(html)) {
    if (match[0] === '</div>') {
      depth -= 1;
      if (depth === 0) return html.slice(start, match.index + '</div>'.length);
    } else {
      depth += 1;
    }
  }
  return null;
}

/** The markup of every `<button>` that carries `className`. */
function buttonsByClass(html: string, className: string): string[] {
  const marker = `class="${className}`;
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const at = html.indexOf(marker, from);
    if (at === -1) return found;
    const start = html.lastIndexOf('<', at);
    const end = html.indexOf('</button>', at);
    found.push(html.slice(start, end === -1 ? html.length : end + '</button>'.length));
    from = at + marker.length;
  }
}

function countClass(html: string, className: string): number {
  return html.split(`class="${className}`).length - 1;
}

/** The opening tag of the card root, without any nested markup. */
function cardOpenTag(html: string): string {
  const end = html.indexOf('>');
  return end === -1 ? html : html.slice(0, end + 1);
}

describe('WorkspaceCard branch layout', () => {
  it('puts the branch on its own full-width row above the meta row', () => {
    const html = renderCard({
      item: item(task(), [], {}),
      gitStatus: gitStatus(),
    });

    const branchRow = divByClass(html, 'ws-card-branch-row');
    const metaRow = divByClass(html, 'ws-card-meta');

    expect(branchRow).not.toBeNull();
    expect(metaRow).not.toBeNull();
    expect(branchRow).toContain('ws-branch');
    expect(branchRow).toContain('feature/oauth');
    expect(branchRow).toContain('title="feature/oauth"');
    // The branch row is the line above the meta row, and it holds nothing else.
    expect(html.indexOf('ws-card-branch-row')).toBeLessThan(html.indexOf('ws-card-meta'));
    expect(branchRow).not.toContain('ws-git');
    expect(branchRow).not.toContain('ws-agents');
    // Git facts live on the row underneath, not beside the branch.
    expect(metaRow).not.toContain('feature/oauth');
    expect(metaRow).toContain('ws-git');
  });

  it('keeps a long branch name intact in the markup', () => {
    const branch = 'feature/a-very-long-branch-name-that-would-be-truncated-in-a-shared-row';
    const html = renderCard({ item: item(task({ branch })), gitStatus: gitStatus({ branch }) });

    const branchRow = divByClass(html, 'ws-card-branch-row');
    expect(branchRow).toContain(branch);
    expect(branchRow).toContain(`title="${branch}"`);
  });

  it('drops the branch row when the branch only repeats the title', () => {
    const html = renderCard({ item: item(task({ branch: 'Fix login' })) });

    expect(html).not.toContain('ws-card-branch-row');
  });

  it('keeps a single row on a compact worktree card', () => {
    const html = renderCard({
      item: item(task(), [], {}),
      gitStatus: gitStatus(),
      compact: true,
    });

    expect(html).toContain('ws-card-top');
    expect(html).not.toContain('ws-card-branch-row');
    expect(html).not.toContain('ws-card-meta');
  });

  it('renders the meta row alone when the branch is redundant', () => {
    const html = renderCard({
      item: item(task({ branch: 'Fix login' })),
      gitStatus: gitStatus({ branch: 'Fix login' }),
    });

    expect(html).not.toContain('ws-card-branch-row');
    expect(divByClass(html, 'ws-card-meta')).toContain('ws-git');
  });
});

describe('WorkspaceCard checkout layout', () => {
  const checkout = task({ id: 'task-main', kind: 'checkout', title: 'main checkout' });

  it('leads with the branch and moves git facts to a second row', () => {
    const html = renderCard({
      item: item(checkout, [session({ id: 's1', title: 'Claude', status: 'idle' })]),
      gitStatus: gitStatus({ branch: 'main' }),
    });

    const top = divByClass(html, 'ws-card-top');
    const meta = divByClass(html, 'ws-card-meta');

    expect(top).toContain('ws-checkout-branch');
    expect(top).toContain('>main<');
    expect(top).toContain('ws-checkout-tag');
    expect(top).not.toContain('ws-git');
    expect(top).not.toContain('ws-agents');
    expect(meta).toContain('ws-git');
    expect(meta).toContain('ws-agents');
    expect(meta).not.toContain('ws-checkout-tag');
  });

  it('keeps one row in the compact layout, git facts included', () => {
    const html = renderCard({
      item: item(checkout, [session({ id: 's1', title: 'Claude', status: 'running' })]),
      gitStatus: gitStatus({ branch: 'main' }),
      compact: true,
    });

    const top = divByClass(html, 'ws-card-top');
    expect(top).toContain('ws-checkout-branch');
    // A compact checkout still carries its git facts on the single row.
    expect(top).toContain('ws-git');
    expect(top).toContain('ws-agents');
    expect(html).not.toContain('ws-card-meta');
  });

  it('offers the live session toggle on a compact checkout with several sessions', () => {
    const html = renderCard({
      item: item(checkout, [
        session({ id: 's1', title: 'Claude' }),
        session({ id: 's2', title: 'Claude' }),
      ]),
      gitStatus: gitStatus({ branch: 'main' }),
      compact: true,
      sessionsExpanded: false,
    });

    const top = divByClass(html, 'ws-card-top');
    // The count and the chevron replace the long label, which stays in the title.
    expect(top).toContain('ws-agents-trigger-compact');
    expect(top).toContain('ws-git');
    expect(top).toContain('aria-label="Toggle live sessions"');
    expect(top).toContain('aria-expanded="false"');
  });
});

describe('WorkspaceCard shown properties', () => {
  const withoutBranch: SidebarShownProperties = { ...shownProperties, branch: false };

  it('keeps the branch one hover away when the branch line is off', () => {
    const html = renderCard({
      item: item(task()),
      gitStatus: gitStatus(),
      shownProperties: withoutBranch,
    });

    expect(html).not.toContain('ws-card-branch-row');
    expect(html).toContain('title="Fix login (feature/oauth)"');
  });

  it('leaves the tooltip alone when the branch line is on', () => {
    const html = renderCard({ item: item(task()), gitStatus: gitStatus() });

    expect(html).toContain('title="Fix login"');
  });

  it('shows the relative time only when the property is on', () => {
    const withoutTime = renderCard({ item: item(task()) });
    expect(withoutTime).not.toContain('ws-time');

    const withTime = renderCard({
      item: item(task()),
      shownProperties: { ...shownProperties, relativeTime: true },
    });
    expect(withTime).toContain('ws-time');
  });

  it('keeps the checkout branch as the title whatever the properties say', () => {
    const html = renderCard({
      item: item(task({ kind: 'checkout', title: 'main checkout' })),
      gitStatus: gitStatus({ branch: 'main' }),
      shownProperties: withoutBranch,
    });

    expect(divByClass(html, 'ws-card-top')).toContain('ws-checkout-branch');
    expect(divByClass(html, 'ws-card-top')).toContain('>main<');
  });
});

describe('WorkspaceCard live sessions', () => {
  const sessions = [
    session({ id: 's1', title: 'Claude', status: 'running' }),
    session({ id: 's2', title: 'Claude', status: 'idle' }),
    session({ id: 's3', title: 'Codex', harnessId: 'codex', status: 'starting' }),
  ];

  it('starts expanded by default when uncontrolled', () => {
    const html = renderCard({ item: item(task(), sessions) });

    expect(html).toContain('aria-label="Toggle live sessions"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('ws-live-sessions');
  });

  it('keeps the list closed when collapsed explicitly', () => {
    const html = renderCard({ item: item(task(), sessions), sessionsExpanded: false });

    expect(html).not.toContain('ws-live-sessions');
    expect(html).toContain('aria-label="Toggle live sessions"');
    expect(html).toContain('aria-expanded="false"');
  });

  it('wraps the label and the chevron in one toggle button', () => {
    const html = renderCard({ item: item(task(), sessions), sessionsExpanded: false });

    const triggers = buttonsByClass(html, 'ws-agents-trigger');
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toContain('ws-agents-label');
    expect(triggers[0]).toContain('3 sessions');
    expect(triggers[0]).toContain('<svg');
  });

  it('lists every running harness with its icon, state, unread count and numbering', () => {
    const html = renderCard({
      item: item(task(), sessions, { s2: 4 }),
      unread: { s2: 4 },
      sessionsExpanded: true,
      selectedSessionId: 's1',
    });

    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('ws-status-dot ws-dot-waiting');
    const list = divByClass(html, 'ws-live-sessions');
    expect(list).not.toBeNull();
    expect(countClass(list ?? '', 'ws-live-session ')).toBe(3);
    expect(countClass(list ?? '', 'ws-live-session is-running"')).toBe(1);
    expect(countClass(list ?? '', 'ws-live-session is-waiting"')).toBe(1);
    expect(countClass(list ?? '', 'ws-live-session is-running selected')).toBe(1);
    expect(countClass(list ?? '', 'ws-live-session is-idle')).toBe(0);
    expect(list).toContain('dot dot-running');
    expect(list).toContain('dot dot-waiting');
    expect(list).toContain('dot dot-starting');
    // One harness glyph per row, next to the status dot.
    expect((list ?? '').split('<svg').length - 1).toBe(3);
    expect(list).toContain('Claude');
    expect(list).toContain('Claude #2');
    expect(list).toContain('Codex');
    expect(list).toContain('ws-live-session-status');
    expect(list).toContain('ws-live-session-unread');
    expect(list).toContain('>4<');
  });

  it('uses distinct dots for idle, waiting and inactive unread states', () => {
    const idleCard = renderCard({
      item: item(task(), [
        session({ id: 's1', title: 'Terminal', harnessId: 'shell', status: 'idle' }),
        session({ id: 's2', title: 'Codex', harnessId: 'codex', status: 'idle' }),
      ]),
      sessionsExpanded: true,
    });
    expect(idleCard).toContain('ws-status-dot ws-dot-live ws-dot-idle');
    expect(divByClass(idleCard, 'ws-live-sessions')).toContain('dot dot-idle');

    const unreadInactiveCard = renderCard({
      item: item(task({ unread: true }), []),
    });
    expect(unreadInactiveCard).toContain('ws-status-dot ws-dot-unread');
  });

  it('renders the list under the meta row of a detailed card', () => {
    const html = renderCard({
      item: item(task(), sessions),
      gitStatus: gitStatus(),
      sessionsExpanded: true,
    });

    expect(html.indexOf('ws-card-meta')).toBeLessThan(html.indexOf('ws-live-sessions'));
  });

  it('offers a compact toggle instead of the hidden meta row', () => {
    const html = renderCard({
      item: item(task(), sessions),
      compact: true,
      sessionsExpanded: true,
    });

    const top = divByClass(html, 'ws-card-top');
    expect(top).toContain('ws-agents-trigger-compact');
    expect(top).toContain('aria-label="Toggle live sessions"');
    expect(top).toContain('aria-expanded="true"');
    expect(divByClass(html, 'ws-live-sessions')).toContain('Claude #2');
  });

  it('shows no toggle for a single live session', () => {
    const html = renderCard({
      item: item(task(), [session({ id: 's1', title: 'Claude' })]),
    });

    expect(html).not.toContain('ws-agents-trigger');
    expect(html).not.toContain('ws-live-sessions');
  });
});

describe('WorkspaceCard running state', () => {
  const mixed = [
    session({ id: 's1', title: 'Claude', status: 'running' }),
    session({ id: 's2', title: 'Claude', status: 'idle' }),
    session({ id: 's3', title: 'Codex', harnessId: 'codex', status: 'idle' }),
  ];

  it('marks a card with a busy session as running and names the count', () => {
    const html = renderCard({ item: item(task(), mixed), sessionsExpanded: true });

    const root = cardOpenTag(html);
    expect(root).toContain('is-running');
    expect(root).toContain('data-agent-state="running"');
    // One of three sessions runs, so the state says how many instead of a bare
    // `running`.
    expect(html).toContain(
      '<span class="ws-agents-state" data-agent-state="running">1 running</span>',
    );
    expect(html).toContain('title="3 sessions · 1 running"');
  });

  it('leaves an all-idle card calm and tags its rows as idle', () => {
    const html = renderCard({
      item: item(task(), [
        session({ id: 's1', title: 'Claude', status: 'idle' }),
        session({ id: 's2', title: 'Codex', harnessId: 'codex', status: 'idle' }),
      ]),
      sessionsExpanded: true,
    });

    const root = cardOpenTag(html);
    expect(root).not.toContain('is-running');
    expect(root).toContain('data-agent-state="idle"');
    const list = divByClass(html, 'ws-live-sessions') ?? '';
    expect(countClass(list, 'ws-live-session is-idle"')).toBe(2);
    expect(list).toContain('ws-live-session-status" data-session-status="idle"');
    expect(html).toContain('title="2 sessions · idle"');
  });

  it('tags running and starting rows apart from unread rows', () => {
    const html = renderCard({
      item: item(
        task(),
        [
          session({ id: 's1', title: 'Claude', status: 'running' }),
          session({ id: 's2', title: 'Codex', harnessId: 'codex', status: 'starting' }),
          session({ id: 's3', title: 'Terminal', harnessId: 'shell', status: 'running' }),
        ],
        { s3: 2 },
      ),
      unread: { s3: 2 },
      sessionsExpanded: true,
    });

    const list = divByClass(html, 'ws-live-sessions') ?? '';
    expect(countClass(list, 'ws-live-session is-running')).toBe(2);
    expect(countClass(list, 'ws-live-session is-waiting')).toBe(1);
    expect(list).toContain('ws-live-session is-running" data-session-status="running"');
    expect(list).toContain('ws-live-session is-running" data-session-status="starting"');
    // Unread output outranks the running state of the same session.
    expect(list).toContain('ws-live-session is-waiting" data-session-status="waiting"');
    expect(list).toContain('ws-live-session-status" data-session-status="running"');
    expect(list).toContain('ws-live-session-status" data-session-status="starting"');
  });

  it('names the live dot by what the session is doing', () => {
    const running = renderCard({
      item: item(task(), [session({ id: 's1', title: 'Claude', status: 'running' })]),
    });
    expect(running).toContain('title="Running session"');

    const idle = renderCard({
      item: item(task(), [session({ id: 's1', title: 'Claude', status: 'idle' })]),
    });
    expect(idle).toContain('title="Idle session"');

    // A live row whose runtime state is unknown keeps the generic wording.
    const unknown = renderToStaticMarkup(
      <WorkspaceStatusSlot status="live" agentState={null} taskKind="worktree" unreadCount={0} />,
    );
    expect(unknown).toContain('title="Live session"');
  });

  it('shows the waiting slot for a live session that asked for input', () => {
    const slot = renderToStaticMarkup(
      <WorkspaceStatusSlot status="live" agentState="waiting" taskKind="worktree" unreadCount={0} />,
    );
    expect(slot).toContain('ws-dot-live ws-dot-waiting');
    expect(slot).toContain('title="Waiting for input"');

    const card = renderCard({
      item: item(task(), [session({ id: 's1', title: 'Claude', status: 'needs_input' })]),
    });
    const root = cardOpenTag(card);
    // The unread badge is gone, so the card is live and waits on its runtime state.
    expect(root).toContain('data-status="live"');
    expect(root).toContain('data-agent-state="waiting"');
    expect(card).toContain('ws-dot-live ws-dot-waiting');
    expect(card).toContain('title="Waiting for input"');
    expect(card).toContain('title="claude · waiting"');
  });

  it('tags a needs_input session row as waiting and spells the status out', () => {
    const html = renderCard({
      item: item(task(), [
        session({ id: 's1', title: 'Claude', status: 'running' }),
        session({ id: 's2', title: 'Codex', harnessId: 'codex', status: 'needs_input' }),
      ]),
      sessionsExpanded: true,
    });

    const list = divByClass(html, 'ws-live-sessions') ?? '';
    expect(countClass(list, 'ws-live-session is-waiting')).toBe(1);
    expect(list).toContain('ws-live-session is-waiting" data-session-status="waiting"');
    expect(list).toContain('ws-live-session-status" data-session-status="needs_input"');
    expect(list).toContain('>needs input<');
  });
});
