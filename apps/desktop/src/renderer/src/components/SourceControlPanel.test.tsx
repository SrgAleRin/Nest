import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitFile } from '@nest/shared';
import type {
  ChangeToolbarProps,
  SourceControlWorkbenchBarProps,
  StatusLimitsNoticeProps,
} from './SourceControlPanel';
import { ChangeToolbar, SourceControlWorkbenchBar, StatusLimitsNotice } from './SourceControlPanel';
import { ChangeList } from './ChangeSections';
import { projectChanges } from '../sourceControl';
import type { GitFileView } from '../state/gitSnapshot';

/**
 * The renderer tests run in a node environment (no `document`), so the markup is
 * checked with `renderToStaticMarkup` and the handlers are called through the
 * element tree: `ChangeToolbar` and `SourceControlWorkbenchBar` hold no state,
 * so their props are the whole behaviour. The e2e specs match `Filter changes`,
 * `All changes · N`, `Branch diff` and `Graph` by accessible name, so this file
 * pins the same contract plus the rule that the toolbar is one row.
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

/** The markup of a pure view; `unknown` is what the element-tree walker sees. */
function markup(node: unknown): string {
  return renderToStaticMarkup(node as never);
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

interface ToolbarOptions {
  filter?: string;
  view?: GitFileView;
  total?: number;
  totalFiles?: number;
  truncated?: boolean;
  busy?: boolean;
  stageableCount?: number;
}

function toolbarTree(patch: ToolbarOptions = {}): {
  tree: unknown;
  html: string;
  onFilter: ReturnType<typeof vi.fn>;
  onToggleView: ReturnType<typeof vi.fn>;
  onStageAll: ReturnType<typeof vi.fn>;
  onSendAll: ReturnType<typeof vi.fn>;
} {
  const onFilter = vi.fn();
  const onToggleView = vi.fn();
  const onStageAll = vi.fn();
  const onSendAll = vi.fn();
  const props: ChangeToolbarProps = {
    filter: patch.filter ?? '',
    view: patch.view ?? 'tree',
    total: patch.total ?? 3,
    totalFiles: patch.totalFiles,
    truncated: patch.truncated ?? false,
    busy: patch.busy ?? false,
    stageableCount: patch.stageableCount ?? 2,
    onFilter,
    onToggleView,
    onStageAll,
    onSendAll,
  };
  // The pure view is called directly: it holds no state, so its element tree is
  // the whole contract, and the handlers are reached without a DOM.
  const tree: unknown = ChangeToolbar(props);
  return {
    tree,
    html: markup(tree),
    onFilter,
    onToggleView,
    onStageAll,
    onSendAll,
  };
}

/** The quiet line under the count, rendered on its own like the toolbar. */
function noticeMarkup(patch: Partial<StatusLimitsNoticeProps> = {}): string {
  const props: StatusLimitsNoticeProps = {
    totalFiles: patch.totalFiles,
    loadedFiles: patch.loadedFiles ?? 0,
    truncated: patch.truncated ?? false,
    countsOmitted: patch.countsOmitted ?? false,
  };
  return markup(StatusLimitsNotice(props));
}

function barTree(
  onOpenBranches?: () => void,
  onOpenBranchDiff?: () => void,
): {
  tree: unknown;
  onOpenDiff: ReturnType<typeof vi.fn>;
  onOpenBranchDiff: (() => void) | undefined;
  onOpenGraph: ReturnType<typeof vi.fn>;
  onOpenCompare: ReturnType<typeof vi.fn>;
  onOpenBranches: (() => void) | undefined;
} {
  const onOpenDiff = vi.fn();
  const onOpenGraph = vi.fn();
  const onOpenCompare = vi.fn();
  const props: SourceControlWorkbenchBarProps = {
    onOpenDiff,
    onOpenGraph,
    onOpenCompare,
    ...(onOpenBranches === undefined ? {} : { onOpenBranches }),
    ...(onOpenBranchDiff === undefined ? {} : { onOpenBranchDiff }),
  };
  return {
    tree: SourceControlWorkbenchBar(props),
    onOpenDiff,
    onOpenBranchDiff,
    onOpenGraph,
    onOpenCompare,
    onOpenBranches,
  };
}

describe('change toolbar', () => {
  it('keeps the filter input and the count the e2e specs match', () => {
    const { html } = toolbarTree({ filter: 'app', total: 2 });
    expect(html).toContain('class="panel-search change-filter-wrap"');
    expect(html).toContain('class="change-filter"');
    expect(html).toContain('type="search"');
    expect(html).toContain('placeholder="Filter changes"');
    expect(html).toContain('aria-label="Filter changes by name or path"');
    expect(html).toContain('value="app"');
    expect(html).toContain('data-testid="change-count"');
    expect(html).toContain('All changes · 2');
    // One row of controls: the workbench actions moved under the list.
    expect(html.indexOf('change-toolbar-actions')).toBeLessThan(html.indexOf('change-count'));
    expect(html).not.toContain('Open diff');
    expect(html).not.toContain('>Graph<');
  });

  it('offers one tree/list toggle that names the mode it switches to', () => {
    const tree = toolbarTree({ view: 'tree' });
    expect(tree.html).toContain('aria-label="Switch to flat file list"');
    expect(tree.html).toContain('aria-pressed="true"');
    expect(tree.html).toContain('change-view-toggle tree');
    clickable(tree.tree, 'Switch to flat file list')?.();
    expect(tree.onToggleView).toHaveBeenCalledTimes(1);

    const list = toolbarTree({ view: 'list' });
    expect(list.html).toContain('aria-label="Switch to directory tree"');
    expect(list.html).toContain('aria-pressed="false"');
    expect(list.html).toContain('change-view-toggle list');
    expect(list.html.match(/change-view-toggle/g) ?? []).toHaveLength(1);
  });

  it('stages every stageable path from one icon button, disabled when there are none', () => {
    const ready = toolbarTree({ stageableCount: 3 });
    expect(ready.html).toContain('aria-label="Stage all"');
    expect(ready.html).not.toContain('disabled');
    clickable(ready.tree, 'Stage all')?.();
    expect(ready.onStageAll).toHaveBeenCalledTimes(1);

    const nothing = toolbarTree({ stageableCount: 0 });
    expect(nothing.html).toContain('aria-label="Stage all"');
    expect(nothing.html).toContain('title="Nothing to stage"');
    expect(nothing.html).toMatch(/aria-label="Stage all"[^>]*disabled=""/);
  });

  it('sends the open comments from one icon button, disabled while busy', () => {
    const ready = toolbarTree();
    expect(ready.html).toContain('aria-label="Send all"');
    clickable(ready.tree, 'Send all')?.();
    expect(ready.onSendAll).toHaveBeenCalledTimes(1);

    expect(toolbarTree({ busy: true }).html).toMatch(/aria-label="Send all"[^>]*disabled=""/);
  });

  it('names the whole change set of a truncated status while the filter is empty', () => {
    const all = toolbarTree({ total: 2_000, totalFiles: 61_000, truncated: true });
    expect(all.html).toContain('All changes · 61000');
    expect(all.html).not.toContain('All changes · 2000');
  });

  it('counts the loaded rows a filter matches, never the capped whole set', () => {
    // Only the loaded rows can match: the rest were never read, so the count is
    // how many of them the filter leaves, not the 61000 of the status.
    const filtered = toolbarTree({
      filter: 'src/',
      total: 200,
      totalFiles: 61_000,
      truncated: true,
    });
    expect(filtered.html).toContain('All changes · 200');
    expect(filtered.html).not.toContain('61000');
    // A blank filter that is only whitespace still counts the whole set.
    expect(
      toolbarTree({ filter: '   ', total: 2_000, totalFiles: 61_000, truncated: true }).html,
    ).toContain('All changes · 61000');
  });

  it('keeps the plain count of a complete status', () => {
    const html = toolbarTree({ total: 3, totalFiles: 3, truncated: false }).html;
    expect(html).toContain('All changes · 3');
  });
});

describe('status limits notice', () => {
  it('renders nothing for a status that holds every file and every count', () => {
    expect(noticeMarkup({ loadedFiles: 12, totalFiles: 12 })).toBe('');
  });

  it('names the loaded rows against the whole change set when the list is capped', () => {
    const html = noticeMarkup({
      loadedFiles: 2_000,
      totalFiles: 61_000,
      truncated: true,
    });
    expect(html).toContain('data-testid="status-truncated-note"');
    expect(html).toContain('class="files-note"');
    expect(html).toContain('Showing first 2000 of 61000 changed files.');
    expect(html).not.toContain('Line counts are omitted');
  });

  it('adds the omitted line counts to the same line', () => {
    const html = noticeMarkup({
      loadedFiles: 2_000,
      totalFiles: 61_000,
      truncated: true,
      countsOmitted: true,
    });
    expect(html).toContain(
      'Showing first 2000 of 61000 changed files. Line counts are omitted for large change sets.',
    );
  });

  it('states the omitted counts of an untruncated but large change set', () => {
    const html = noticeMarkup({ loadedFiles: 800, totalFiles: 800, countsOmitted: true });
    expect(html).toContain('data-testid="status-counts-omitted-note"');
    expect(html).toContain('Line counts are omitted for large change sets (800 changed files).');
    expect(html).not.toContain('status-truncated-note');
  });

  it('falls back to the loaded rows when the status carries no total', () => {
    expect(noticeMarkup({ loadedFiles: 700, truncated: true })).toContain(
      'Showing first 700 of 700 changed files.',
    );
  });
});

describe('source control workbench bar', () => {
  it('keeps the three shortcut names the e2e specs match', () => {
    const html = markup(barTree().tree);
    expect(html).toContain('class="sc-workbench-bar"');
    expect(html).toContain('>Branch diff<');
    expect(html).toContain('data-testid="sc-open-branch-diff"');
    expect(html).toContain('title="Review all changes in this branch vs base"');
    expect(html).not.toContain('>Open diff<');
    expect(html).toContain('>Graph<');
    expect(html).toContain('>Compare<');
  });

  it('wires each shortcut to its own action', () => {
    const onOpenBranchDiff = vi.fn();
    const bar = barTree(undefined, onOpenBranchDiff);
    clickable(bar.tree, 'Branch diff')?.();
    clickable(bar.tree, 'Graph')?.();
    clickable(bar.tree, 'Compare')?.();
    expect(onOpenBranchDiff).toHaveBeenCalledTimes(1);
    expect(bar.onOpenDiff).not.toHaveBeenCalled();
    expect(bar.onOpenGraph).toHaveBeenCalledTimes(1);
    expect(bar.onOpenCompare).toHaveBeenCalledTimes(1);
  });

  it('falls back to the working diff when no branch diff action is wired', () => {
    const bar = barTree();
    clickable(bar.tree, 'Branch diff')?.();
    expect(bar.onOpenDiff).toHaveBeenCalledTimes(1);
  });

  it('adds the Branches shortcut only when the panel has a subview to open', () => {
    expect(markup(barTree().tree)).not.toContain('sc-open-branches');

    const onOpenBranches = vi.fn();
    const bar = barTree(onOpenBranches);
    const html = markup(bar.tree);
    expect(html).toContain('data-testid="sc-open-branches"');
    expect(html).toContain('>Branches<');
    expect(html).toContain('title="Browse and manage local and remote branches"');
    clickable(bar.tree, 'Branches')?.();
    expect(onOpenBranches).toHaveBeenCalledTimes(1);
  });
});

/** One unmerged entry of the status; the change list shows it as a conflict. */
function conflicted(path: string): GitFile {
  return {
    path,
    oldPath: null,
    copied: false,
    indexStatus: 'U',
    worktreeStatus: 'U',
    conflict: true,
    staged: false,
    unstaged: false,
    untracked: false,
    additions: 1,
    deletions: 1,
    stagedAdditions: 1,
    stagedDeletions: 1,
    unstagedAdditions: 1,
    unstagedDeletions: 1,
  };
}

/** The `Conflicts` section of the change list, with or without the agent action. */
function conflictsListMarkup(onResolveAllConflicts?: () => void): string {
  const props = {
    sections: projectChanges([conflicted('src/a.ts'), conflicted('src/b.ts')]),
    filter: '',
    view: 'list' as const,
    selection: null,
    busy: false,
    stale: false,
    hasHead: true,
    stagedPaths: new Set<string>(),
    onOpen: () => undefined,
    onOpenConflict: () => undefined,
    onStage: () => undefined,
    onUnstage: () => undefined,
    onDiscard: () => undefined,
    onClearSelection: () => undefined,
    ...(onResolveAllConflicts === undefined ? {} : { onResolveAllConflicts }),
  };
  // A hook-carrying component has to be rendered, not called: the list holds a
  // ref of its own for the keyboard walk.
  return renderToStaticMarkup(<ChangeList {...props} />);
}

describe('conflicts group action', () => {
  it('offers Resolve all with Agent in the Conflicts header', () => {
    const html = conflictsListMarkup(() => undefined);
    expect(html).toContain('data-testid="changes-conflicts"');
    expect(html).toContain('data-testid="conflicts-resolve-all-agent"');
    expect(html).toContain('Resolve all with Agent');
    expect(html).toContain('title="Ask an agent to resolve all conflicted files directly on disk"');
    // The action belongs to the group header, not to a row.
    expect(html.indexOf('conflicts-resolve-all-agent')).toBeLessThan(
      html.indexOf('data-testid="change-row"'),
    );
  });

  it('keeps the plain hint when the host offers no action', () => {
    const html = conflictsListMarkup();
    expect(html).not.toContain('conflicts-resolve-all-agent');
    expect(html).toContain('Resolve the conflict, then stage the result');
  });

  it('disables the action while the panel is busy', () => {
    const html = renderToStaticMarkup(
      <ChangeList
        sections={projectChanges([conflicted('src/a.ts')])}
        filter=""
        view="list"
        selection={null}
        busy={true}
        stale={false}
        hasHead={true}
        stagedPaths={new Set<string>()}
        onOpen={() => undefined}
        onOpenConflict={() => undefined}
        onStage={() => undefined}
        onUnstage={() => undefined}
        onDiscard={() => undefined}
        onClearSelection={() => undefined}
        onResolveAllConflicts={() => undefined}
      />,
    );
    expect(html).toMatch(/data-testid="conflicts-resolve-all-agent"[^>]*disabled=""/);
  });
});
