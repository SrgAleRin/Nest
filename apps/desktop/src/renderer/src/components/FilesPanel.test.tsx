import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitBranches, GitFile, WorkspaceFile, WorkspaceFiles } from '@nest/shared';
import {
  FilesPanelView,
  filesBadgeLabel,
  filesBadgeTone,
  filesCountLabel,
  filesExpandedStorageKey,
  filesRowMenuItems,
  type FilesPanelViewProps,
} from './FilesPanel';
import { buildFileGitDecorations } from '../fileTree';
import { createLoadCoalescer } from '../loadCoalescer';
import { createFilesViewStore } from '../state/filesView';

/**
 * The renderer tests run in a node environment (no `document`), so the panel is
 * checked through `renderToStaticMarkup` and its controls are clicked through
 * the element tree the pure view returns. `FilesPanelView` holds no state of
 * its own: the filter, the listing and the collapse counter all arrive as
 * props, and the wrapper above it is a `useState`/`useEffect` pair that only
 * feeds them.
 */

interface ElementLike {
  props: Record<string, unknown>;
  type: unknown;
}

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

/** The handler of the control whose `aria-label` is exactly `label`. */
function handler(
  node: unknown,
  label: string,
  name: 'onClick' | 'onChange',
): ((...args: unknown[]) => void) | null {
  const found = findElement(
    node,
    (props) => props['aria-label'] === label && typeof props[name] === 'function',
  );
  return found ? (found.props[name] as (...args: unknown[]) => void) : null;
}

function file(path: string): WorkspaceFile {
  return { path };
}

/**
 * The row element the tree draws for one root file: `FileTree` calls its
 * `renderFile` prop, so the row is reached through that prop rather than
 * through the element tree of the pure view.
 */
function fileRowElement(
  onFileContextMenu: (file: WorkspaceFile, anchor: { x: number; y: number }) => void,
): ElementLike | null {
  const tree = FilesPanelView(
    viewProps({ files: [file('README.md')], count: 1, onFileContextMenu }),
  );
  const fileTree = findElement(tree, (props) => typeof props.renderFile === 'function');
  const render = fileTree?.props.renderFile as
    ((entry: WorkspaceFile, depth: number) => unknown) | undefined;
  return findElement(
    render?.(file('README.md'), 0),
    (props) =>
      typeof props.className === 'string' &&
      props.className.split(' ').includes('files-row') &&
      typeof props.onContextMenu === 'function',
  );
}

function listing(paths: number): WorkspaceFiles {
  return {
    files: Array.from({ length: paths }, (_, index) => file(`src/file-${index}.ts`)),
  };
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

/** A step whose completion the test controls, so the queue can be observed. */
function deferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve() };
}

/** Lets every microtask of the queue settle before the assertions run. */
function flush(): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function changed(path: string, overrides: Partial<GitFile> = {}): GitFile {
  return {
    path,
    oldPath: null,
    copied: false,
    indexStatus: ' ',
    worktreeStatus: 'M',
    conflict: false,
    staged: false,
    unstaged: true,
    untracked: false,
    additions: null,
    deletions: null,
    stagedAdditions: null,
    stagedDeletions: null,
    unstagedAdditions: null,
    unstagedDeletions: null,
    ...overrides,
  };
}

const BRANCHES: GitBranches = {
  current: 'main',
  detached: false,
  unborn: false,
  baseRef: 'origin/main',
  branchOrigin: { base: 'origin/main', source: 'default' },
  remotes: [],
  local: [
    {
      name: 'main',
      remote: false,
      current: true,
      upstream: null,
      ahead: 0,
      behind: 0,
      gone: false,
      tip: 'a'.repeat(40),
      subject: 'main',
      committedAt: '2026-01-01T00:00:00.000Z',
      worktreePath: 'D:/nest',
    },
    {
      name: 'feature',
      remote: false,
      current: false,
      upstream: null,
      ahead: 0,
      behind: 0,
      gone: false,
      tip: 'b'.repeat(40),
      subject: 'feature',
      committedAt: '2026-01-01T00:00:00.000Z',
      worktreePath: null,
    },
  ],
  remote: [],
};

function viewProps(patch: Partial<FilesPanelViewProps> = {}): FilesPanelViewProps {
  return {
    files: [],
    count: 0,
    loading: false,
    filter: '',
    onFilterChange: () => undefined,
    onRefresh: () => undefined,
    onCollapseAll: () => undefined,
    inspectedRef: null,
    branches: BRANCHES,
    branchesLoading: false,
    onPickRef: () => undefined,
    decorations: null,
    activeFile: null,
    storageKey: 'nest.files.expanded:test',
    onOpenFile: () => undefined,
    ...patch,
  };
}

describe('files panel helpers', () => {
  it('labels the count plainly, or as a ratio while filtering', () => {
    expect(filesCountLabel(174, 174, false)).toBe('174 files');
    expect(filesCountLabel(1, 1, false)).toBe('1 file');
    expect(filesCountLabel(174, 12, true)).toBe('12 / 174');
    expect(filesCountLabel(174, 0, true)).toBe('0 / 174');
  });

  it('gives every badge a tone and a spoken label', () => {
    expect(filesBadgeTone('M')).toBe('mod');
    expect(filesBadgeTone('R')).toBe('mod');
    expect(filesBadgeTone('U')).toBe('add');
    expect(filesBadgeTone('A')).toBe('add');
    expect(filesBadgeTone('D')).toBe('del');
    expect(filesBadgeTone('C')).toBe('conflict');
    expect(filesBadgeLabel('C')).toBe('Conflicted');
    expect(filesBadgeLabel('U')).toBe('Untracked');
  });
});

describe('files panel view', () => {
  it('draws the filter, both icon buttons and the quiet metadata row', () => {
    const html = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ files: [file('src/index.ts')], count: 1 })} />,
    );
    expect(html).toContain('class="files-head-search"');
    expect(html).toContain('class="panel-search"');
    expect(html).toContain('class="panel-search-input"');
    expect(html).toContain('placeholder="Filter files… (1)"');
    expect(html).toContain('aria-label="Filter files"');
    expect(html).toContain('aria-label="Collapse all folders"');
    expect(html).toContain('aria-label="Refresh files"');
    expect(html).not.toContain('>Refresh<');
    expect(html).toContain('class="files-head-meta"');
    expect(html).toContain('class="revision-button"');
    expect(html).toContain('Working tree');
    expect(html).toContain('data-testid="files-count"');
    expect(html).toContain('1 file<');
  });

  it('feeds the filter input and the icon buttons', () => {
    const onFilterChange = vi.fn();
    const onRefresh = vi.fn();
    const onCollapseAll = vi.fn();
    const tree = FilesPanelView(
      viewProps({
        files: [file('src/index.ts')],
        count: 1,
        onFilterChange,
        onRefresh,
        onCollapseAll,
      }),
    );
    handler(tree, 'Filter files', 'onChange')?.({ target: { value: 'ind' } });
    expect(onFilterChange).toHaveBeenCalledWith('ind');
    handler(tree, 'Refresh files', 'onClick')?.();
    expect(onRefresh).toHaveBeenCalledTimes(1);
    handler(tree, 'Collapse all folders', 'onClick')?.();
    expect(onCollapseAll).toHaveBeenCalledTimes(1);
  });

  it('disables collapse all when there is no folder to collapse', () => {
    const flat = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ files: [file('README.md')], count: 1 })} />,
    );
    expect(flat).toMatch(/aria-label="Collapse all folders"[^>]*disabled=""/);

    const nested = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ files: [file('src/index.ts')], count: 1 })} />,
    );
    expect(nested).not.toMatch(/aria-label="Collapse all folders"[^>]*disabled=""/);
  });

  it('reports a filtered ratio and an empty match state', () => {
    // The wrapper filters; the view draws what it was given.
    const empty = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ files: [], count: 3, filter: 'nothing' })} />,
    );
    expect(empty).toContain('class="panel-empty-state"');
    expect(empty).toContain('No files match');
    expect(empty).toContain('0 / 3');
    expect(empty).not.toContain('class="files-row');

    const partial = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({
          files: [file('src/index.ts'), file('src/util.ts')],
          count: 3,
          filter: 'src/',
        })}
      />,
    );
    expect(partial).toContain('2 / 3');
    expect(partial).toContain('index.ts');
    expect(partial).toContain('util.ts');
    expect(partial).not.toContain('panel-empty-state');
    // A filtered tree is forced open, so a match is never hidden behind a
    // collapsed directory.
    expect(partial).toContain('aria-expanded="true"');
    expect(partial).toContain('class="tree-children"');
  });

  it('marks the open file as the active row', () => {
    const files = [file('src/index.ts'), file('src/util.ts')];
    // The panel starts collapsed, so an active nested row needs an open tree:
    // the filter forces every folder open, exactly as it does in the app.
    const props = viewProps({
      files,
      count: 2,
      filter: 'src/',
      activeFile: { path: 'src/index.ts', ref: null },
    });
    const html = renderToStaticMarkup(<FilesPanelView {...props} />);
    expect(html).toContain('class="files-row active"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('class="files-row"');
    // The active row is unique: the other file keeps the plain class.
    expect(html.match(/files-row active/g)?.length).toBe(1);

    const readOnly = renderToStaticMarkup(
      <FilesPanelView
        {...props}
        inspectedRef="feature"
        activeFile={{ path: 'src/index.ts', ref: null }}
      />,
    );
    expect(readOnly).not.toContain('files-row active');
    expect(readOnly).not.toContain('aria-current');
    expect(readOnly).toContain('data-testid="files-readonly"');
  });

  it('decorates rows with git badges and folders with a dirty dot', () => {
    const files = [file('src/index.ts'), file('src/util.ts'), file('README.md')];
    const decorations = buildFileGitDecorations([
      changed('src/index.ts'),
      changed('README.md', { worktreeStatus: 'A', untracked: true, unstaged: true }),
      changed('src/gone.ts', { worktreeStatus: 'D' }),
    ]);
    const html = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ files, count: 3, filter: 'src/', decorations })} />,
    );
    expect(html).toContain('class="files-git-badge git-mod"');
    expect(html).toContain('>M</span>');
    expect(html).toContain('class="files-git-badge git-add"');
    expect(html).toContain('>U</span>');
    expect(html).toContain('aria-label="Modified"');
    expect(html).toContain('class="files-row git-mod"');
    expect(html).toContain('class="tree-git-dot"');
    expect(html).toContain('Contains uncommitted changes');

    // A revision is read-only: no working-tree badge leaks into its tree.
    const readOnly = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({ files, count: 3, filter: 'src/', decorations, inspectedRef: 'feature' })}
      />,
    );
    expect(readOnly).not.toContain('files-git-badge');
    expect(readOnly).not.toContain('tree-git-dot');
  });

  it('shows the read-only revision banner and reports a failed listing', () => {
    const banner = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({ files: [file('src/index.ts')], count: 1 })}
        inspectedRef="feature"
      />,
    );
    expect(banner).toContain('data-testid="files-readonly"');
    expect(banner).toContain('Viewing <code>feature</code> (read-only)');

    const failed = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ count: null, error: 'git status failed' })} />,
    );
    expect(failed).toContain('Files unavailable');
    expect(failed).toContain('git status failed');
    expect(failed).not.toContain('class="files-scroll"');
  });

  it('starts with every folder collapsed, so only the root rows are drawn', () => {
    const html = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({
          files: [file('src/index.ts'), file('src/util.ts'), file('README.md')],
          count: 3,
        })}
      />,
    );
    // The folder row is there, its files are not until it is opened.
    expect(html).toContain('class="tree-dir"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('title="src"');
    expect(html).toContain('README.md');
    expect(html).not.toContain('index.ts');
    expect(html).not.toContain('util.ts');
    expect(html).not.toContain('class="tree-children"');
  });

  it('expands the matching folders while the filter is active', () => {
    const html = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({
          files: [file('src/lib/util.ts'), file('src/index.ts')],
          count: 2,
          filter: 'util',
        })}
      />,
    );
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('class="tree-children"');
    expect(html).toContain('util.ts');
  });

  it('hands the tree a default-collapsed mode and its own storage key', () => {
    const storageKey = filesExpandedStorageKey('task-1', null);
    const tree = FilesPanelView(viewProps({ files: [file('src/index.ts')], count: 1, storageKey }));
    const fileTree = findElement(tree, (props) => props['defaultCollapsed'] === true);

    expect(fileTree).not.toBeNull();
    expect(fileTree?.props['storageKey']).toBe(storageKey);
  });

  it('draws only the visible rows of a tree with thousands of files', () => {
    // The wrapper owns the scroll element, so the tree can virtualize. Without
    // it (as in a plain server render) the same listing stays a full DOM tree.
    const files = Array.from({ length: 5000 }, (_, index) =>
      file(`src/module-${index % 50}/file-${index}.ts`),
    );

    const virtualized = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({ files, count: files.length, scrollRef: { current: null } })}
      />,
    );
    expect(virtualized).toContain('class="files-scroll"');
    expect(virtualized).toContain('class="file-tree"');
    expect(virtualized).not.toContain('files-row');
    expect(virtualized).not.toContain('class="tree-dir"');

    // Collapsed by default: the same listing is a single closed folder row.
    const collapsed = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ files, count: files.length })} />,
    );
    expect(collapsed.match(/class="files-row/g)).toBeNull();
    expect(collapsed.match(/class="tree-dir"/g)?.length).toBe(1);

    // A filter forces every folder open, so the whole listing has to render.
    const plain = renderToStaticMarkup(
      <FilesPanelView {...viewProps({ files, count: files.length, filter: 'module-' })} />,
    );
    expect(plain.match(/class="files-row/g)?.length).toBe(5000);
    expect(virtualized.length).toBeLessThan(plain.length / 10);
  });

  it('opens the row menu on right-click', () => {
    const onFileContextMenu = vi.fn();
    const preventDefault = vi.fn();
    const row = fileRowElement(onFileContextMenu);
    (row?.props.onContextMenu as (event: unknown) => void)({
      preventDefault,
      clientX: 120,
      clientY: 64,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) },
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onFileContextMenu).toHaveBeenCalledTimes(1);
    expect(onFileContextMenu).toHaveBeenCalledWith({ path: 'README.md' }, { x: 120, y: 64 });
  });

  it('anchors the menu at the row for the keyboard menu key', () => {
    const onFileContextMenu = vi.fn();
    const preventDefault = vi.fn();
    const row = fileRowElement(onFileContextMenu);
    (row?.props.onContextMenu as (event: unknown) => void)({
      preventDefault,
      clientX: 0,
      clientY: 0,
      currentTarget: { getBoundingClientRect: () => ({ left: 40, top: 10, bottom: 36 }) },
    });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onFileContextMenu).toHaveBeenCalledTimes(1);
    expect(onFileContextMenu).toHaveBeenCalledWith({ path: 'README.md' }, { x: 64, y: 36 });
  });

  it('offers Reveal in Explorer for the working tree and disables it for a revision', () => {
    const onReveal = vi.fn();
    const [working] = filesRowMenuItems({ readOnly: false, onReveal });
    expect(working).toMatchObject({ label: 'Reveal in Explorer', disabled: false });
    expect((working as { detail?: string } | undefined)?.detail).toBeUndefined();
    (working as { onSelect?: () => void }).onSelect?.();
    expect(onReveal).toHaveBeenCalledTimes(1);

    const [revision] = filesRowMenuItems({ readOnly: true, onReveal });
    expect(revision).toMatchObject({ label: 'Reveal in Explorer', disabled: true });
    expect(typeof (revision as { detail?: string }).detail).toBe('string');
    expect((revision as { onSelect?: () => void }).onSelect).toBeUndefined();
    expect(onReveal).toHaveBeenCalledTimes(1);
  });
});

describe('files expanded storage key', () => {
  it('names one key per task and revision', () => {
    expect(filesExpandedStorageKey('task-1', null)).toBe('nest.files.expanded:["task-1",null]');
    expect(filesExpandedStorageKey('task-1', 'origin/main')).toBe(
      'nest.files.expanded:["task-1","origin/main"]',
    );
    expect(filesExpandedStorageKey('task-1', null)).not.toBe(
      filesExpandedStorageKey('task-1', 'origin/main'),
    );
  });

  it('never reuses the old collapsed-tree prefix', () => {
    // The two trees store opposite sets, so a shared prefix would restore a
    // collapsed folder as an expanded one.
    expect(filesExpandedStorageKey('task-1', null).startsWith('nest.files.collapsed:')).toBe(false);
    expect(filesExpandedStorageKey('task-1', null).startsWith('nest.files.expanded:')).toBe(true);
  });
});

/**
 * `files.list` no longer caps a listing, so one listing can hold 100k+ paths.
 * The count is read from the listing itself, never from the rows the tree
 * happens to draw.
 */
describe('files panel with a full listing', () => {
  it('counts a listing of a hundred thousand files in full', () => {
    const files = Array.from({ length: 120_000 }, (_, index) =>
      file(`src/pkg-${index % 500}/file-${index}.ts`),
    );

    const html = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({ files, count: files.length, scrollRef: { current: null } })}
      />,
    );
    expect(html).toContain('data-testid="files-count"');
    expect(html).toContain('>120000 files</span>');
    expect(html).toContain('placeholder="Filter files… (120000)"');

    // A filter narrows the rows but never the total.
    const filtered = renderToStaticMarkup(
      <FilesPanelView
        {...viewProps({
          files: files.slice(0, 37),
          count: files.length,
          filter: 'file-',
          scrollRef: { current: null },
        })}
      />,
    );
    expect(filtered).toContain('>37 / 120000</span>');
  });
});

/**
 * The parent bumps `refreshKey` on every git change, so a busy workspace asks
 * for a reload far more often than a listing can load. The queue behind the
 * panel keeps one `files.list` in flight and at most one waiting.
 */
describe('files listing reload coalescing', () => {
  it('runs exactly one extra load for refreshes that arrive during a load', async () => {
    const started: Deferred[] = [];
    const busy: boolean[] = [];
    const coalescer = createLoadCoalescer({ onBusyChange: (value) => busy.push(value) });
    const load = () => {
      const step = deferred();
      started.push(step);
      return step.promise;
    };

    coalescer.request(load);
    expect(started.length).toBe(1);
    expect(coalescer.busy()).toBe(true);

    // Two refreshes land while the first load is still in flight: they share
    // the one follow-up load.
    coalescer.request(load);
    coalescer.request(load);
    expect(started.length).toBe(1);

    started[0]?.resolve();
    await flush();
    expect(started.length).toBe(2);

    started[1]?.resolve();
    await flush();
    expect(started.length).toBe(2);
    expect(coalescer.busy()).toBe(false);
    // The panel stays in its loading state across the hand-off, so the tree
    // never flickers back to a skeleton between the two loads.
    expect(busy).toEqual([true, false]);
  });

  it('starts at once when idle, so a manual refresh is immediate', async () => {
    const started: Deferred[] = [];
    const coalescer = createLoadCoalescer();
    const load = () => {
      const step = deferred();
      started.push(step);
      return step.promise;
    };

    coalescer.request(load);
    started[0]?.resolve();
    await flush();

    coalescer.request(load);
    expect(started.length).toBe(2);
    started[1]?.resolve();
    await flush();
    expect(coalescer.busy()).toBe(false);
  });

  it('keeps draining after a failed load and drops queued work when cancelled', async () => {
    const calls: string[] = [];
    const coalescer = createLoadCoalescer();
    let fail: () => void = () => undefined;
    const failing = () =>
      new Promise<void>((_, reject) => {
        fail = () => reject(new Error('files.list failed'));
      });

    coalescer.request(failing);
    coalescer.request(async () => {
      calls.push('queued');
    });
    fail();
    await flush();
    // A failed load reports itself to the panel but must not wedge the queue.
    expect(calls).toEqual(['queued']);

    const long: Deferred = deferred();
    coalescer.request(() => long.promise);
    coalescer.request(async () => {
      calls.push('dropped');
    });
    coalescer.cancel();
    long.resolve();
    await flush();
    expect(calls).toEqual(['queued']);
    expect(coalescer.busy()).toBe(false);
  });
});

/**
 * One listing can now hold 100k+ paths, so the cache bounds the paths it keeps
 * as well as the number of listings.
 */
describe('files listing cache budget', () => {
  it('evicts by total path count while keeping at least one listing', () => {
    const store = createFilesViewStore();
    const older = listing(120_000);
    const newer = listing(120_000);

    store.setCachedListing('task-a', null, older);
    store.setCachedListing('task-a', 'origin/main', newer);
    // 240k paths together is over the whole-cache budget, so the older entry
    // goes and the newer one stays.
    expect(store.getCachedListing('task-a', null)).toBeNull();
    expect(store.getCachedListing('task-a', 'origin/main')).toBe(newer);

    // One listing larger than the whole budget is still worth keeping: the
    // newest entry always survives its own insertion.
    const giant = listing(250_000);
    store.setCachedListing('task-b', null, giant);
    expect(store.getCachedListing('task-b', null)).toBe(giant);
    expect(store.getCachedListing('task-a', 'origin/main')).toBeNull();
  });

  it('still keeps a handful of small listings below the path budget', () => {
    const store = createFilesViewStore();
    const small = listing(30);
    for (let index = 0; index < 20; index += 1) {
      store.setCachedListing('task-a', `ref-${index}`, small);
    }
    expect(store.getCachedListing('task-a', 'ref-0')).toBe(small);
    expect(store.getCachedListing('task-a', 'ref-19')).toBe(small);
  });

  it('counts a replaced listing once, not twice', () => {
    const store = createFilesViewStore();
    const big = listing(120_000);
    store.setCachedListing('task-a', null, big);
    // The same key twice must not spend the budget twice and evict a
    // neighbour that still fits.
    store.setCachedListing('task-b', null, listing(10));
    store.setCachedListing('task-a', null, big);
    expect(store.getCachedListing('task-b', null)).not.toBeNull();
    expect(store.getCachedListing('task-a', null)).toBe(big);
  });
});
