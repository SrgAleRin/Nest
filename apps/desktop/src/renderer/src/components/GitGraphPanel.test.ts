import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitBranches, GitBranch, GitCommit, GitLog } from '@nest/shared';
import {
  GRAPH_PAGE_LIMIT,
  GraphRow,
  graphLogParams,
  mergeLogPage,
  pickerRefs,
  refKind,
  refName,
} from './GitGraphPanel';
import { buildGitGraph } from '../gitGraph';

function commit(hash: string): GitCommit {
  return {
    hash,
    parents: [],
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authoredAt: '2026-01-01T00:00:00Z',
    committedAt: '2026-01-01T00:00:00Z',
    subject: `commit ${hash}`,
    body: '',
    refs: [],
  };
}

function page(hashes: string[], hasMore: boolean): GitLog {
  return { commits: hashes.map(commit), hasMore };
}

function branch(name: string, extra: Partial<GitBranch> = {}): GitBranch {
  return {
    name,
    remote: false,
    current: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    gone: false,
    tip: 'aaaaaaa',
    subject: `tip of ${name}`,
    committedAt: '2026-01-01T00:00:00Z',
    worktreePath: null,
    ...extra,
  };
}

function branches(): GitBranches {
  return {
    current: 'main',
    detached: false,
    unborn: false,
    baseRef: 'origin/main',
    branchOrigin: { base: 'origin/main', source: 'default' },
    remotes: [],
    local: [
      branch('main', { current: true }),
      branch('nest/a', { worktreePath: 'D:/nest/a' }),
      branch('nest/b'),
    ],
    remote: [branch('origin/main', { remote: true })],
  };
}

describe('graph log parameters', () => {
  it('asks for the scope of the switch, with the graph page size', () => {
    expect(graphLogParams('all', null, '', 0)).toEqual({
      scope: 'all',
      skip: 0,
      limit: GRAPH_PAGE_LIMIT,
    });
    expect(graphLogParams('branches', null, '  ', 300)).toEqual({
      scope: 'branches',
      skip: 300,
      limit: GRAPH_PAGE_LIMIT,
    });
    expect(graphLogParams('head', null, '', 0).scope).toBe('head');
  });

  it('walks one named ref on its own, never through a scope', () => {
    const params = graphLogParams('ref', 'origin/main', '', 0);
    expect(params.ref).toBe('origin/main');
    expect(params).not.toHaveProperty('scope');
  });

  it('falls back to the whole tree when a ref scope has no ref', () => {
    const params = graphLogParams('ref', null, '', 0);
    expect(params.scope).toBe('all');
    expect(params).not.toHaveProperty('ref');
  });

  it('sends a trimmed search only when there is one', () => {
    expect(graphLogParams('all', null, '  fix ', 0).search).toBe('fix');
    expect(graphLogParams('all', null, '   ', 0)).not.toHaveProperty('search');
  });
});

describe('paging the graph', () => {
  it('replaces the list on a reset and appends an older page', () => {
    const first = mergeLogPage(null, page(['a', 'b'], true), true);
    expect(first.commits.map((item) => item.hash)).toEqual(['a', 'b']);
    expect(first.hasMore).toBe(true);

    const older = mergeLogPage(first, page(['c', 'd'], false), false);
    expect(older.commits.map((item) => item.hash)).toEqual(['a', 'b', 'c', 'd']);
    expect(older.hasMore).toBe(false);

    const reset = mergeLogPage(older, page(['z'], false), true);
    expect(reset.commits.map((item) => item.hash)).toEqual(['z']);
    expect(reset.hasMore).toBe(false);
  });

  it('never draws a commit twice when the pages overlap', () => {
    const first = mergeLogPage(null, page(['a', 'b'], true), true);
    const older = mergeLogPage(first, page(['b', 'c'], false), false);
    expect(older.commits.map((item) => item.hash)).toEqual(['a', 'b', 'c']);
  });

  it('leaves the page it was given untouched', () => {
    const first = mergeLogPage(null, page(['a'], true), true);
    const older = mergeLogPage(first, page(['b'], false), false);
    expect(first.commits.map((item) => item.hash)).toEqual(['a']);
    expect(older.commits).not.toBe(first.commits);
  });
});

describe('ref badges', () => {
  it('reads the kind of every decoration git log prints', () => {
    expect(refKind('HEAD')).toBe('head');
    expect(refKind('HEAD -> main')).toBe('head');
    expect(refKind('main')).toBe('local');
    expect(refKind('origin/main')).toBe('remote');
    expect(refKind('tag: v1.2.0')).toBe('tag');
  });

  it('drops the decorations from the name it inspects', () => {
    expect(refName('tag: v1.2.0')).toBe('v1.2.0');
    expect(refName('HEAD -> main')).toBe('main');
    expect(refName('origin/main')).toBe('origin/main');
  });

  it('gives a remote branch and a tag their own icon, and a local branch none', () => {
    const renderRow = (refs: string[]): string => {
      const tip: GitCommit = { ...commit('a'), refs };
      const [node] = buildGitGraph([tip], { headHash: null, hasMore: false });
      if (!node) throw new Error('expected one row');
      return renderToStaticMarkup(
        createElement(GraphRow, {
          node,
          commit: tip,
          width: 60,
          selected: false,
          onSelect: () => {},
          onOpenRef: () => {},
        }),
      );
    };
    const html = renderRow(['main', 'origin/main']);
    const tagged = renderRow(['tag: v1.0']);

    const badge = (row: string, kind: string): string =>
      row.match(new RegExp(`class="graph-badge ${kind}"[\\s\\S]*?</button>`))?.[0] ?? '';
    expect(badge(html, 'remote')).toContain('<svg');
    expect(badge(tagged, 'tag')).toContain('<svg');
    expect(badge(html, 'local')).not.toContain('<svg');
    expect(badge(html, 'local')).toContain('main');
    expect(renderRow(['main', 'origin/main', 'tag: v1.0'])).toContain('Show all 3 refs');
  });

  it('wraps the lanes in the cell that clips a narrowed Graph column', () => {
    const tip: GitCommit = { ...commit('a'), refs: ['main'] };
    const [node] = buildGitGraph([tip], { headHash: null, hasMore: false });
    if (!node) throw new Error('expected one row');
    const html = renderToStaticMarkup(
      createElement(GraphRow, {
        node,
        commit: tip,
        width: 60,
        selected: false,
        onSelect: () => {},
        onOpenRef: () => {},
      }),
    );

    const cell = html.match(/<div class="graph-lanes-cell">[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(cell).toContain('class="graph-lanes"');
    // The wrapper sits between the refs and the subject, never around them.
    expect(html.indexOf('graph-lanes-cell')).toBeGreaterThan(html.indexOf('graph-refs'));
    expect(html.indexOf('graph-lanes-cell')).toBeLessThan(html.indexOf('graph-subject'));
  });
});

describe('ref picker', () => {
  it('offers every local and remote branch, local first', () => {
    expect(pickerRefs(branches(), '').map((entry) => entry.name)).toEqual([
      'main',
      'nest/a',
      'nest/b',
      'origin/main',
    ]);
  });

  it('filters by name and by upstream, case-insensitively', () => {
    expect(pickerRefs(branches(), 'NEST').map((entry) => entry.name)).toEqual(['nest/a', 'nest/b']);
    expect(pickerRefs(branches(), 'origin/')).toHaveLength(1);
    expect(pickerRefs(branches(), 'nothing')).toEqual([]);
    expect(pickerRefs(null, '')).toEqual([]);
  });

  it('keeps the worktree a branch is already checked out in', () => {
    const taken = pickerRefs(branches(), 'nest/a');
    expect(taken[0]?.worktreePath).toBe('D:/nest/a');
  });
});

/** Depth-first search of the element tree a row returns, by class name. */
function byClass(node: unknown, className: string): { props: Record<string, unknown> } | null {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byClass(child, className);
      if (found) return found;
    }
    return null;
  }
  const element = node as { props?: Record<string, unknown> };
  const props = element.props ?? {};
  const own = typeof props.className === 'string' ? props.className.split(' ') : [];
  if (own.includes(className)) return { props };
  return byClass(props.children, className);
}

describe('ref badge copy', () => {
  function renderBadge(report: { copied: string[]; opened: string[] }) {
    const tip: GitCommit = { ...commit('a'), refs: ['HEAD -> main'] };
    const [node] = buildGitGraph([tip], { headHash: null, hasMore: false });
    if (!node) throw new Error('expected one row');
    const tree = GraphRow({
      node,
      commit: tip,
      width: 60,
      selected: false,
      onSelect: () => {},
      onOpenRef: (ref) => report.opened.push(ref),
      onCopyRef: (name) => report.copied.push(name),
    });
    const badge = byClass(tree, 'graph-badge');
    if (!badge) throw new Error('expected one ref badge');
    return badge.props;
  }

  it('copies the undecorated name on a right click and keeps the row menu shut', () => {
    const report = { copied: [] as string[], opened: [] as string[] };
    const props = renderBadge(report);
    const preventDefault = vi.fn();
    const stopPropagation = vi.fn();
    (props.onContextMenu as (event: unknown) => void)({ preventDefault, stopPropagation });

    expect(report.copied).toEqual(['main']);
    expect(report.opened).toEqual([]);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
  });

  it('still opens the ref on a left click', () => {
    const report = { copied: [] as string[], opened: [] as string[] };
    const props = renderBadge(report);
    (props.onClick as (event: unknown) => void)({ stopPropagation: vi.fn() });

    expect(report.opened).toEqual(['main']);
    expect(report.copied).toEqual([]);
  });
});
