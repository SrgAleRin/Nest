import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChangeToolbarProps, SourceControlWorkbenchBarProps } from './SourceControlPanel';
import { ChangeToolbar, SourceControlWorkbenchBar } from './SourceControlPanel';
import type { GitFileView } from '../state/gitSnapshot';

/**
 * The renderer tests run in a node environment (no `document`), so the markup is
 * checked with `renderToStaticMarkup` and the handlers are called through the
 * element tree: `ChangeToolbar` and `SourceControlWorkbenchBar` hold no state,
 * so their props are the whole behaviour. The e2e specs match `Filter changes`,
 * `All changes · N`, `Open diff` and `Graph` by accessible name, so this file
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

function barTree(hasSelection = false): {
  tree: unknown;
  onOpenDiff: ReturnType<typeof vi.fn>;
  onOpenGraph: ReturnType<typeof vi.fn>;
  onOpenCompare: ReturnType<typeof vi.fn>;
} {
  const onOpenDiff = vi.fn();
  const onOpenGraph = vi.fn();
  const onOpenCompare = vi.fn();
  const props: SourceControlWorkbenchBarProps = {
    hasSelection,
    onOpenDiff,
    onOpenGraph,
    onOpenCompare,
  };
  return {
    tree: SourceControlWorkbenchBar(props),
    onOpenDiff,
    onOpenGraph,
    onOpenCompare,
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
});

describe('source control workbench bar', () => {
  it('keeps the three shortcut names the e2e specs match', () => {
    const html = markup(barTree().tree);
    expect(html).toContain('class="sc-workbench-bar"');
    expect(html).toContain('>Open diff<');
    expect(html).toContain('>Graph<');
    expect(html).toContain('>Compare<');
  });

  it('wires each shortcut to its own action', () => {
    const bar = barTree();
    clickable(bar.tree, 'Open diff')?.();
    clickable(bar.tree, 'Graph')?.();
    clickable(bar.tree, 'Compare')?.();
    expect(bar.onOpenDiff).toHaveBeenCalledTimes(1);
    expect(bar.onOpenGraph).toHaveBeenCalledTimes(1);
    expect(bar.onOpenCompare).toHaveBeenCalledTimes(1);
  });

  it('names the patch a selected row opens', () => {
    expect(markup(barTree(false).tree)).toContain('title="Open the worktree diff of this task"');
    expect(markup(barTree(true).tree)).toContain('title="Open the patch of the selected file"');
  });
});
