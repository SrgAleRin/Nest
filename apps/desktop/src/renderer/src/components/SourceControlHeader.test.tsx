import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitBranches, GitStatus, Task } from '@nest/shared';
import { SourceControlHeader } from './SourceControlHeader';
import type { SyncPlan } from '../gitSync';

/**
 * The `Source Control` head as markup: a first row of the branch and the three
 * controls, a second row of the branch state, and the one note the panel is
 * allowed to show. The e2e specs match `.sync-action`, `.git-upstream`, the
 * `Refresh git status` name and `.panel-menu-trigger`, so this file pins the
 * same contract, plus the rule that `no upstream` is said once, not twice.
 */

const noop = (): void => undefined;

function task(kind: Task['kind']): Task {
  return {
    id: 'task-a',
    projectId: 'project-a',
    kind,
    slug: kind,
    title: kind,
    branch: 'main',
    baseRef: 'origin/main',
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
}

function status(patch: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: 'main',
    upstream: null,
    ahead: 0,
    behind: 0,
    unborn: false,
    files: [],
    ...patch,
  };
}

function branches(patch: Partial<GitBranches> = {}): GitBranches {
  return {
    current: 'main',
    detached: false,
    unborn: false,
    baseRef: 'origin/main',
    branchOrigin: { base: 'origin/main', source: 'default' },
    remotes: [{ name: 'origin', fetchUrl: 'D:/bare/origin.git', pushUrl: 'D:/bare/origin.git' }],
    local: [],
    remote: [],
    ...patch,
  };
}

function plan(patch: Partial<SyncPlan> = {}): SyncPlan {
  return {
    kind: 'publish',
    label: 'Publish branch',
    disabledReason: null,
    detail: 'No upstream branch yet',
    ahead: 0,
    behind: 0,
    diverged: false,
    ...patch,
  };
}

function render(patch: {
  task?: Task | null;
  status?: GitStatus | null;
  branches?: GitBranches | null;
  plan?: SyncPlan;
  pendingSync?: 'fetch' | 'pull' | 'push' | 'publish' | null;
  stale?: boolean;
  branchesError?: string | null;
  onCopyBranch?: (branch: string) => void;
  onOpenBranches?: () => void;
}): string {
  return renderToStaticMarkup(
    <SourceControlHeader
      task={patch.task === undefined ? task('worktree') : patch.task}
      status={patch.status === undefined ? status() : patch.status}
      branches={patch.branches === undefined ? branches() : patch.branches}
      branchesError={patch.branchesError ?? null}
      branchesLoading={false}
      plan={patch.plan ?? plan()}
      busy={false}
      pendingSync={patch.pendingSync ?? null}
      stale={patch.stale ?? false}
      onSync={noop}
      onRefresh={noop}
      onOpenDiff={noop}
      onOpenGraph={noop}
      onOpenHistory={noop}
      onOpenCompare={noop}
      onSwitchBranch={noop}
      onCreateBranch={noop}
      {...(patch.onCopyBranch ? { onCopyBranch: patch.onCopyBranch } : {})}
      {...(patch.onOpenBranches ? { onOpenBranches: patch.onOpenBranches } : {})}
    />,
  );
}

/** The markup of the first row, so a control cannot drift into another row. */
function topRow(html: string): string {
  const start = html.indexOf('source-control-head-top');
  const end = html.indexOf('source-control-head-meta');
  return html.slice(start, end === -1 ? html.length : end);
}

/** The markup of the state row under the branch. */
function metaRow(html: string): string {
  const start = html.indexOf('source-control-head-meta');
  const end = html.indexOf('source-control-note', start);
  return start === -1 ? '' : html.slice(start, end === -1 ? html.length : end);
}

describe('source control head markup', () => {
  it('keeps the branch and the three controls on the first row', () => {
    const html = render({});
    const top = topRow(html);
    expect(html).toContain('data-testid="source-control-head"');
    // The branch takes the width, the actions keep their size beside it.
    expect(top).toContain('class="branch-switcher"');
    expect(top).toContain('class="git-branch-name"');
    expect(top).toContain('source-control-head-actions');
    expect(top).toContain('data-testid="sync-action"');
    expect(top).toContain('class="mini-btn primary sync-action"');
    expect(top).toContain('aria-label="Refresh git status"');
    expect(top).toContain('class="icon-btn panel-menu-trigger"');
    expect(top).toContain('aria-label="More source control actions"');
  });

  it('says the exact label of the plan, or the one of a running action', () => {
    expect(render({})).toContain('>Publish branch<');
    expect(render({ plan: plan({ kind: 'push', label: 'Push', detail: 'Ahead 1' }) })).toContain(
      '>Push<',
    );
    expect(render({ pendingSync: 'push' })).toContain('>Pushing…<');
  });

  it('puts the upstream and the counters on the second row, not in the first', () => {
    const html = render({
      status: status({ upstream: 'origin/main', ahead: 1, behind: 2 }),
      plan: plan({ kind: 'fetch', label: 'Fetch', detail: 'Diverged from upstream' }),
    });
    const meta = metaRow(html);
    expect(meta).toContain('class="git-upstream"');
    expect(meta).toContain('>origin/main<');
    expect(meta).toContain('>↑1<');
    expect(meta).toContain('>↓2<');
    expect(topRow(html)).not.toContain('git-upstream');
    expect(topRow(html)).not.toContain('track-pill');
  });

  it('marks a main checkout in the state row', () => {
    expect(metaRow(render({ task: task('checkout') }))).toContain('Main checkout');
    expect(render({ task: task('worktree') })).not.toContain('Main checkout');
  });

  it('names `no upstream` once while the note carries the reason', () => {
    const html = render({ status: status({ upstream: null }), plan: plan() });
    // The pill is the state; the note is the sentence the e2e specs match.
    expect(html.match(/>no upstream</g) ?? []).toHaveLength(1);
    expect(html).toContain('class="source-control-note');
    expect(html).toContain('No upstream branch yet');
  });

  it('keeps the note of a disabled action and of a stale snapshot', () => {
    const noRemotes = render({
      branches: branches({ remotes: [] }),
      plan: plan({
        kind: null,
        label: 'Fetch',
        disabledReason: 'This repository has no remotes',
        detail: '',
      }),
    });
    expect(noRemotes).toContain('>This repository has no remotes<');
    expect(noRemotes).not.toContain('Up to date');
    // A failed branch read is a warning with its own retry, never a state.
    const broken = render({ branchesError: 'git said no' });
    expect(broken).toContain('class="source-control-note warn"');
    expect(broken).toContain('Branches could not be read');
    expect(broken).toContain('>Retry<');
    expect(render({ stale: true })).toContain('Showing the last snapshot');
    expect(render({ stale: true })).toContain('source-control-stale-note');
    expect(render({})).not.toContain('source-control-stale-note');
  });

  it('keeps the branches retry reachable while a stale read is running', () => {
    // The stale note is absolutely positioned over the note line: over a
    // branches error it would swallow the click on `Retry`.
    const html = render({ stale: true, branchesError: 'git said no' });
    expect(html).toContain('Branches could not be read');
    expect(html).toContain('>Retry<');
    expect(html).not.toContain('source-control-stale-note');
    expect(html).not.toContain('Showing the last snapshot');
  });

  it('offers a copy of the current branch only when the panel can copy', () => {
    // Without a clipboard there is no button: the panel never promises a copy.
    expect(render({})).not.toContain('data-testid="copy-current-branch"');

    const onCopyBranch = vi.fn();
    const top = topRow(render({ onCopyBranch }));
    expect(top).toContain('data-testid="copy-current-branch"');
    expect(top).toContain('aria-label="Copy branch name main"');
    expect(top).toContain('title="Copy branch name (main)"');
  });

  it('has no branch to copy on a detached HEAD', () => {
    const html = render({
      onCopyBranch: vi.fn(),
      branches: branches({ current: null, detached: true }),
      status: status({ branch: 'HEAD' }),
    });
    expect(html).not.toContain('data-testid="copy-current-branch"');
  });

  it('keeps the menu trigger when the panel can open the Branches subview', () => {
    // The menu items only exist once the menu is open, so the trigger is what
    // the head promises: the entry list itself is `PanelMenu`'s own contract.
    const top = topRow(render({ onOpenBranches: noop }));
    expect(top).toContain('class="icon-btn panel-menu-trigger"');
    expect(top).toContain('aria-label="More source control actions"');
  });
});
