import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitBranch, GitBranches, GitCommit, GitStatus } from '@nest/shared';
import {
  BranchesPanelView,
  EMPTY_BRANCH_COMMITS,
  cherryPickBlockReason,
  type BranchesPanelActions,
  type BranchesPanelViewProps,
} from './BranchesPanel';

/**
 * The renderer tests run in a node environment (no `document`), so the panel is
 * checked as markup with `renderToStaticMarkup` and its handlers are called
 * through the element tree. `BranchesPanelView` is hook-free on purpose: the
 * stateful panel above it owns every read, so what is left here is the contract
 * the e2e specs match — the tree, the two sections, and the per-row controls.
 */

interface ElementLike {
  props: Record<string, unknown>;
  type: unknown;
}

/**
 * Depth-first search of the tree the view returns. A function component is
 * rendered on the fly, because every component of this panel is hook-free; a
 * stateful one would have to be rendered by React itself.
 */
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
  if (typeof element.type === 'function') {
    const rendered = (element.type as (input: Record<string, unknown>) => unknown)(props);
    return findElement(rendered, match);
  }
  return findElement(props.children, match);
}

/** Every element whose props satisfy the match, in document order. */
function findAll(node: unknown, match: (props: Record<string, unknown>) => boolean): ElementLike[] {
  const found: ElementLike[] = [];
  const walk = (current: unknown): void => {
    if (current === null || typeof current !== 'object') return;
    if (Array.isArray(current)) {
      for (const child of current) walk(child);
      return;
    }
    const element = current as ElementLike;
    const props = element.props ?? {};
    if (match(props)) found.push(element);
    if (typeof element.type === 'function') {
      walk((element.type as (input: Record<string, unknown>) => unknown)(props));
      return;
    }
    walk(props.children);
  };
  walk(node);
  return found;
}

function markup(node: unknown): string {
  return renderToStaticMarkup(node as never);
}

/** The click handler of the element with this `data-testid`. */
function clicker(node: unknown, testId: string, index = 0): (() => void) | null {
  const found = findAll(node, (props) => props['data-testid'] === testId)[index];
  return found && typeof found.props['onClick'] === 'function'
    ? (found.props['onClick'] as () => void)
    : null;
}

function branch(patch: Partial<GitBranch> = {}): GitBranch {
  return {
    name: 'main',
    remote: false,
    current: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    gone: false,
    tip: 'aaaa1111aaaa1111',
    subject: 'Initial commit',
    committedAt: '2026-01-01T00:00:00.000Z',
    worktreePath: null,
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
    local: [
      // The current branch is checked out in this very worktree: git reports the
      // path, but the row must not badge it as somebody else's checkout.
      branch({ name: 'main', current: true, worktreePath: 'D:/nest/task-a' }),
      branch({ name: 'feat/auth/login', upstream: 'origin/feat/auth/login' }),
      branch({ name: 'feat/auth/signup' }),
      branch({
        name: 'old/topic',
        worktreePath: 'D:/nest/topic',
        gone: true,
        ahead: 2,
        behind: 1,
      }),
    ],
    remote: [
      branch({ name: 'origin/main', remote: true }),
      branch({ name: 'origin/release/1.0', remote: true }),
    ],
    ...patch,
  };
}

function status(patch: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: 'main',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    unborn: false,
    files: [],
    ...patch,
  };
}

function commit(patch: Partial<GitCommit> = {}): GitCommit {
  return {
    hash: 'bbbb2222bbbb2222',
    parents: ['aaaa1111aaaa1111'],
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authoredAt: '2026-01-02T00:00:00.000Z',
    committedAt: '2026-01-02T00:00:00.000Z',
    subject: 'Add signup',
    body: 'Body text',
    refs: [],
    ...patch,
  };
}

function actions(): BranchesPanelActions {
  return {
    onFilter: vi.fn(),
    onToggleView: vi.fn(),
    onToggleSort: vi.fn(),
    onRefresh: vi.fn(),
    onToggleLocal: vi.fn(),
    onToggleRemote: vi.fn(),
    onContinueSequence: vi.fn(),
    onAbortSequence: vi.fn(),
    onToggleFolder: vi.fn(),
    onSelectBranch: vi.fn(),
    onClearSelection: vi.fn(),
    onBranchMenu: vi.fn(),
    onBranchAction: vi.fn(),
    onNewBranchToggle: vi.fn(),
    onNewBranchName: vi.fn(),
    onNewBranchSubmit: vi.fn(),
    onNewBranchCancel: vi.fn(),
    onOpenSelectedInGraph: vi.fn(),
    onCopySelectedName: vi.fn(),
    onOpenCommit: vi.fn(),
    onCherryPick: vi.fn(),
    onCopyCommitMessage: vi.fn(),
    onCopyCommitHash: vi.fn(),
  };
}

function view(patch: Partial<BranchesPanelViewProps> = {}): BranchesPanelViewProps {
  return {
    branches: branches(),
    status: status(),
    branchesLoading: false,
    branchesError: null,
    filter: '',
    view: 'tree',
    sortMode: 'recent',
    remoteOpen: false,
    localOpen: true,
    collapsed: new Set<string>(),
    selectedBranchName: null,
    commits: EMPTY_BRANCH_COMMITS,
    operation: null,
    conflicts: [],
    sequencerBusy: false,
    busy: false,
    note: null,
    newBranch: null,
    actions: actions(),
    ...patch,
  };
}

describe('BranchesPanel tree and list', () => {
  it('nests branches under their folders in tree mode', () => {
    const html = markup(BranchesPanelView(view()));
    // A single-child folder chain collapses, as the file tree does.
    expect(html).toContain('feat/auth');
    expect(html).toContain('data-branch="feat/auth/login"');
    // The tree shows the last segment; the full name stays in the tooltip.
    expect(html).toContain('>login<');
    expect(html).toContain('feat/auth/login — Initial commit');
  });

  it('lists full branch names flat in list mode', () => {
    const html = markup(BranchesPanelView(view({ view: 'list' })));
    expect(html).not.toContain('data-testid="branch-tree-folder"');
    expect(html).toContain('>feat/auth/login<');
    expect(html).toContain('>feat/auth/signup<');
  });

  it('renders the current branch first and the counts of both sections', () => {
    const html = markup(BranchesPanelView(view()));
    expect(html).toContain('Local (4)');
    expect(html).toContain('Remote (2)');
    expect(html).toContain('data-current="true"');

    // The flat list keeps the current branch on top; the tree puts folders first.
    const flat = markup(BranchesPanelView(view({ view: 'list' })));
    expect(flat.indexOf('data-branch="main"')).toBeLessThan(
      flat.indexOf('data-branch="feat/auth/login"'),
    );
  });

  it('keeps the remote section collapsed until it is opened or filtered', () => {
    const closed = markup(BranchesPanelView(view()));
    expect(closed).toContain('data-testid="branches-remote-section"');
    expect(closed).not.toContain('data-branch="origin/main"');

    const opened = markup(BranchesPanelView(view({ remoteOpen: true })));
    expect(opened).toContain('data-branch="origin/main"');
    expect(opened).toContain('data-branch="origin/release/1.0"');

    // A filter is a question about every branch, so it opens the section.
    const filtered = markup(BranchesPanelView(view({ filter: 'origin/release' })));
    expect(filtered).toContain('data-branch="origin/release/1.0"');
    expect(filtered).not.toContain('data-branch="feat/auth/login"');
  });

  it('shows the badges of a branch: worktree, gone, ahead and behind', () => {
    const html = markup(BranchesPanelView(view({ view: 'list' })));
    expect(html).toContain('title="D:/nest/topic"');
    expect(html).toContain('>gone<');
    expect(html).toContain('↑2');
    expect(html).toContain('↓1');
  });

  it('never badges the current branch as a worktree of its own', () => {
    const tree = BranchesPanelView(view({ view: 'list' }));
    const rowOf = (name: string): ElementLike | undefined =>
      findAll(tree, (props) => props['data-testid'] === 'branch-row').find(
        (element) => element.props['data-branch'] === name,
      );

    const current = rowOf('main');
    expect(current?.props['data-current']).toBe('true');
    // `main` carries a worktree path like every checkout, but it is this one.
    expect(markup(current)).not.toContain('branch-item-badge worktree');

    // A branch another worktree holds still says so, with the path as tooltip.
    expect(markup(rowOf('old/topic'))).toContain('title="D:/nest/topic"');
  });

  it('collapses a folder and hides its subtree', () => {
    const html = markup(BranchesPanelView(view({ collapsed: new Set(['local:feat/auth']) })));
    expect(html).not.toContain('data-branch="feat/auth/login"');
    expect(html).toContain('data-testid="branch-tree-folder"');
  });

  it('expands every folder while a filter is typed', () => {
    const folded = new Set(['local:feat/auth']);
    const quiet = markup(BranchesPanelView(view({ collapsed: folded })));
    expect(quiet).not.toContain('data-branch="feat/auth/login"');

    // The query is about the matches: a folder folded earlier cannot hide them.
    const filtered = markup(BranchesPanelView(view({ collapsed: folded, filter: 'login' })));
    expect(filtered).toContain('data-branch="feat/auth/login"');
    expect(filtered).toContain('aria-expanded="true"');
  });

  it('draws the remote branches as a tree of their own', () => {
    const tree = BranchesPanelView(view({ remoteOpen: true }));
    const html = markup(tree);
    // The remote section nests `origin/release/1.0` under its folders…
    const remoteFolders = findAll(
      tree,
      (props) =>
        props['data-testid'] === 'branch-tree-folder' && props['data-section'] === 'remote',
    );
    expect(remoteFolders.length).toBeGreaterThan(0);
    expect(remoteFolders.map((folder) => folder.props['data-folder'])).toContain('origin');
    // …and shows the last segment, as the local tree does.
    expect(html).toContain('data-branch="origin/release/1.0"');
    expect(html).toContain('>1.0<');

    // The flat list keeps the whole name.
    expect(markup(BranchesPanelView(view({ remoteOpen: true, view: 'list' })))).toContain(
      '>origin/release/1.0<',
    );
  });

  it('keeps the local and remote collapse keys apart', () => {
    // `origin` is a folder of the remote tree only: folding it leaves the local
    // branches alone, and the local `feat/auth` key does not fold it.
    const remoteFolded = markup(
      BranchesPanelView(view({ remoteOpen: true, collapsed: new Set(['remote:origin']) })),
    );
    expect(remoteFolded).not.toContain('data-branch="origin/release/1.0"');
    expect(remoteFolded).toContain('data-branch="feat/auth/login"');

    const localFolded = markup(
      BranchesPanelView(view({ remoteOpen: true, collapsed: new Set(['local:feat/auth']) })),
    );
    expect(localFolded).toContain('data-branch="origin/release/1.0"');
    expect(localFolded).not.toContain('data-branch="feat/auth/login"');
  });

  it('folds the local section away like the remote one', () => {
    const html = markup(BranchesPanelView(view({ localOpen: false })));
    expect(html).toContain('data-testid="branches-local-section"');
    expect(html).not.toContain('data-branch="main"');
  });
});

describe('BranchesPanel interactions', () => {
  it('floats the sequencer banner and the note over the list instead of above it', () => {
    const html = markup(
      BranchesPanelView(view({ operation: 'merge', conflicts: [], note: 'Nope' })),
    );
    const area = html.indexOf('class="branch-list-area"');
    const notices = html.indexOf('class="panel-notices branch-notices"');
    const list = html.indexOf('class="branch-list-scroll"');
    expect(area).toBeGreaterThan(-1);
    // Both live inside the list region, the notices before the scroller, and the
    // toolbar stays above the region.
    expect(notices).toBeGreaterThan(area);
    expect(list).toBeGreaterThan(notices);
    expect(html.indexOf('data-testid="branches-toolbar"')).toBeLessThan(area);
    // Nothing to say: no layer at all.
    expect(markup(BranchesPanelView(view()))).not.toContain('panel-notices');
  });

  it('selects a branch instead of checking it out', () => {
    const handlers = actions();
    const tree = BranchesPanelView(view({ actions: handlers }));
    const row = findAll(tree, (props) => props['data-testid'] === 'branch-row').find(
      (element) => element.props['data-branch'] === 'feat/auth/login',
    );
    expect(row).toBeDefined();

    const select = findElement(row, (props) => props.className === 'branch-tree-leaf-main');
    (select?.props['onClick'] as () => void)();
    expect(handlers.onSelectBranch).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'feat/auth/login' }),
    );
    expect(handlers.onBranchAction).not.toHaveBeenCalled();
  });

  it('copies the branch name, opens the menu and runs the checkout', () => {
    const handlers = actions();
    const tree = BranchesPanelView(view({ actions: handlers, view: 'list' }));
    const copy = findAll(tree, (props) => props['data-testid'] === 'branch-row-copy').find(
      (element) => element.props['aria-label'] === 'Copy branch name feat/auth/login',
    );
    (copy?.props['onClick'] as () => void)();
    expect(handlers.onBranchAction).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'feat/auth/login' }),
      'copy-name',
    );

    const menu = findAll(tree, (props) => props['data-testid'] === 'branch-row-menu')[0];
    // The `…` opens the same menu list the right click opens.
    (menu?.props['onClick'] as (event: unknown) => void)({
      currentTarget: { getBoundingClientRect: () => ({ left: 10, bottom: 20 }) },
    });
    expect(handlers.onBranchMenu).toHaveBeenCalledWith(expect.anything(), { x: 10, y: 20 });

    const checkout = findElement(tree, (props) => props['data-testid'] === 'branch-row-checkout');
    (checkout?.props['onClick'] as () => void)();
    expect(handlers.onBranchAction).toHaveBeenCalledWith(expect.anything(), 'checkout');
  });

  it('offers no checkout button on the current branch or in another worktree', () => {
    const tree = BranchesPanelView(view({ view: 'list' }));
    const mainCopy = findAll(tree, (props) => props['aria-label'] === 'Copy branch name main');
    expect(mainCopy).toHaveLength(1);
    // `main` is checked out here and `old/topic` in another worktree: git refuses
    // both, so neither row offers the quick action.
    expect(findAll(tree, (props) => props['data-testid'] === 'branch-row-checkout')).toHaveLength(
      2,
    );
  });

  it('wires the toolbar controls', () => {
    const handlers = actions();
    const tree = BranchesPanelView(view({ actions: handlers }));
    clicker(tree, 'branches-view-toggle')?.();
    clicker(tree, 'branches-sort-toggle')?.();
    clicker(tree, 'branches-refresh')?.();
    clicker(tree, 'branches-new')?.();
    expect(handlers.onToggleView).toHaveBeenCalledOnce();
    expect(handlers.onToggleSort).toHaveBeenCalledOnce();
    expect(handlers.onRefresh).toHaveBeenCalledOnce();
    expect(handlers.onNewBranchToggle).toHaveBeenCalledOnce();
  });

  it('shows the sequencer banner with the agent entry point', () => {
    const onResolveAllWithAgent = vi.fn();
    const tree = BranchesPanelView(
      view({
        operation: 'rebase',
        conflicts: ['src/app.ts'],
        onResolveAllWithAgent,
        onOpenConflict: vi.fn(),
      }),
    );
    const html = markup(tree);
    expect(html).toContain('data-testid="sequence-banner"');
    expect(html).toContain('A rebase is in progress');
    clicker(tree, 'sequence-resolve-all-agent')?.();
    expect(onResolveAllWithAgent).toHaveBeenCalledOnce();
  });

  it('continues and aborts the open operation from the banner', () => {
    const handlers = actions();
    const tree = BranchesPanelView(
      view({ actions: handlers, operation: 'cherry-pick', conflicts: ['src/app.ts'] }),
    );
    clicker(tree, 'sequence-continue')?.();
    clicker(tree, 'sequence-abort')?.();
    expect(handlers.onContinueSequence).toHaveBeenCalledOnce();
    expect(handlers.onAbortSequence).toHaveBeenCalledOnce();
  });

  it('creates a branch from the inline form', () => {
    const handlers = actions();
    const tree = BranchesPanelView(
      view({ actions: handlers, newBranch: { name: 'feat/new', busy: false, error: null } }),
    );
    const html = markup(tree);
    expect(html).toContain('data-testid="branches-new-form"');
    expect(html).toContain('value="feat/new"');
    // The submit button belongs to the form: Enter and the click both land there.
    const form = findElement(tree, (props) => props['data-testid'] === 'branches-new-form');
    (form?.props['onSubmit'] as (event: unknown) => void)({ preventDefault: () => undefined });
    clicker(tree, 'branches-new-cancel')?.();
    expect(handlers.onNewBranchSubmit).toHaveBeenCalledOnce();
    expect(handlers.onNewBranchCancel).toHaveBeenCalledOnce();
  });
});

describe('BranchesPanel selected branch commits', () => {
  const commits = {
    data: {
      commits: [
        commit({ hash: 'cccc3333cccc3333', subject: 'Add signup' }),
        commit({ hash: 'dddd4444dddd4444', subject: 'Merge topic', parents: ['e1', 'e2'] }),
      ],
      hasMore: false,
    },
    loading: false,
    error: null,
  };

  it('lists the commits of the selected branch with its header actions', () => {
    const handlers = actions();
    const html = markup(
      BranchesPanelView(
        view({ actions: handlers, selectedBranchName: 'feat/auth/login', commits }),
      ),
    );
    expect(html).toContain('data-testid="branch-commits-section"');
    expect(html).toContain('Add signup');
    expect(html).toContain('cccc333');
    expect(html).toContain('Open in Graph');
    expect(html).toContain('data-testid="branch-commit-cherry-pick"');
  });

  it('runs the commit actions', () => {
    const handlers = actions();
    const tree = BranchesPanelView(
      view({ actions: handlers, selectedBranchName: 'feat/auth/login', commits }),
    );
    const cherry = clicker(tree, 'branch-commit-cherry-pick', 0);
    cherry?.();
    expect(handlers.onCherryPick).toHaveBeenCalledWith(
      expect.objectContaining({ hash: 'cccc3333cccc3333' }),
    );

    clicker(tree, 'branch-commit-copy-message', 0)?.();
    expect(handlers.onCopyCommitMessage).toHaveBeenCalledWith(
      expect.objectContaining({ subject: 'Add signup' }),
    );
    clicker(tree, 'branch-commit-copy-hash', 0)?.();
    expect(handlers.onCopyCommitHash).toHaveBeenCalledWith(
      expect.objectContaining({ hash: 'cccc3333cccc3333' }),
    );
    clicker(tree, 'branch-commits-close')?.();
    expect(handlers.onClearSelection).toHaveBeenCalledOnce();
  });

  it('disables cherry-pick of a merge commit with the reason in its title', () => {
    const tree = BranchesPanelView(view({ selectedBranchName: 'feat/auth/login', commits }));
    const cherry = findAll(tree, (props) => props['data-testid'] === 'branch-commit-cherry-pick');
    expect(cherry[0]?.props['disabled']).toBe(false);
    expect(cherry[1]?.props['disabled']).toBe(true);
    expect(String(cherry[1]?.props['title'])).toContain('merge commit');
  });

  it('disables cherry-pick on a dirty worktree or an open operation', () => {
    const dirty = findAll(
      BranchesPanelView(
        view({
          selectedBranchName: 'feat/auth/login',
          commits,
          status: status({ files: [{} as never] }),
        }),
      ),
      (props) => props['data-testid'] === 'branch-commit-cherry-pick',
    );
    expect(dirty.every((element) => element.props['disabled'] === true)).toBe(true);
    expect(String(dirty[0]?.props['title'])).toContain('uncommitted changes');

    const busyOperation = findAll(
      BranchesPanelView(
        view({ selectedBranchName: 'feat/auth/login', commits, operation: 'merge' }),
      ),
      (props) => props['data-testid'] === 'branch-commit-cherry-pick',
    );
    expect(String(busyOperation[0]?.props['title'])).toContain('merge is in progress');
  });
});

describe('cherryPickBlockReason', () => {
  it('names the first obstacle in the order the user can act on', () => {
    const clean = { status: status(), operation: null };
    expect(cherryPickBlockReason({ parents: ['a'] }, clean)).toBeNull();
    expect(cherryPickBlockReason({ parents: ['a'] }, { status: null, operation: null })).toContain(
      'still loading',
    );
    expect(
      cherryPickBlockReason(
        { parents: ['a'] },
        { status: status({ files: [{} as never] }), operation: 'rebase' },
      ),
    ).toContain('uncommitted changes');
    expect(
      cherryPickBlockReason({ parents: ['a'] }, { status: status(), operation: 'merge' }),
    ).toContain('merge is in progress');
    expect(cherryPickBlockReason({ parents: ['a', 'b'] }, clean)).toContain('merge commit');
  });
});
