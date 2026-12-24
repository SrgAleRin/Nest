import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DiffFile,
  GitBranchDiffFile,
  GitBranchDiffFileContent,
  GitBranchDiffSummary,
  GitCommit,
  NestClient,
} from '@nest/shared';
import {
  BranchDiffOverview,
  BranchDiffPanel,
  BranchDiffView,
  branchDiffPathSegments,
  type BranchDiffViewProps,
} from './BranchDiffPanel';
import type { BranchDiffLayout } from '../branchDiffLayout';
import { describeBranchRemoteNotice } from '../branchDiff';
import { EMPTY_BRANCH_DIFF_TARGET } from '../state/centerTabs';

/**
 * The renderer tests run in a node environment: no DOM, no CodeMirror. The
 * container is checked where it renders on its own (no task), and the markup of
 * every state is checked through `BranchDiffView`, which is handed the same
 * props the container builds from git. The editor itself is covered by
 * `CodeMirrorDiffEditor` and `diffEditor/*`; here the states around it — empty
 * branch, binary file, oversized fallback, remote notice, `Ask Agent` — are
 * pinned as markup.
 */

const noop = (): void => undefined;

const client = {
  invoke: () => new Promise(() => {}),
  on: () => () => {},
} as unknown as NestClient;

const layout: BranchDiffLayout = {
  treeWidth: 260,
  treeCollapsed: false,
  setTreeWidth: noop,
  setTreeCollapsed: noop,
  toggleTree: noop,
  resetLayout: noop,
};

function file(path: string, patch: Partial<GitBranchDiffFile> = {}): GitBranchDiffFile {
  return {
    path,
    oldPath: null,
    status: 'modified',
    additions: 3,
    deletions: 1,
    binary: false,
    uncommitted: false,
    ...patch,
  };
}

const COMMITS: GitCommit[] = [
  {
    hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    parents: ['0000000000000000000000000000000000000000'],
    authorName: 'Dev',
    authorEmail: 'dev@example.com',
    authoredAt: '2026-01-01T00:00:00.000Z',
    committedAt: '2026-01-01T00:00:00.000Z',
    subject: 'feat: add retry loop',
    body: '',
    refs: [],
  },
  {
    hash: 'b2c3d4e5f60718293a4b5c6d7e8f9012345678901',
    parents: ['a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'],
    authorName: 'Dev',
    authorEmail: 'dev@example.com',
    authoredAt: '2026-01-01T00:00:00.000Z',
    committedAt: '2026-01-01T00:00:00.000Z',
    subject: 'fix: handle a gone upstream',
    body: '',
    refs: [],
  },
];

function summary(patch: Partial<GitBranchDiffSummary> = {}): GitBranchDiffSummary {
  return {
    base: 'main',
    resolvedBaseName: 'main',
    baseSource: 'topology',
    baseRemoteStatus: null,
    headLabel: 'feat/retry',
    mergeBase: '1111111111111111111111111111111111111111',
    ahead: 2,
    behind: 0,
    commits: COMMITS,
    commitsTruncated: false,
    uncommittedCount: 1,
    files: [
      file('src/app.ts', { uncommitted: true, additions: 12, deletions: 4 }),
      file('src/lib/retry.ts', { status: 'added', additions: 30, deletions: 0 }),
      file('docs/old.md', {
        status: 'renamed',
        oldPath: 'docs/new.md',
        additions: 0,
        deletions: 0,
      }),
    ],
    totalFiles: 3,
    truncated: false,
    ...patch,
  };
}

function content(patch: Partial<GitBranchDiffFileContent> = {}): GitBranchDiffFileContent {
  return {
    path: 'src/app.ts',
    oldPath: null,
    status: 'modified',
    oldText: 'old\n',
    newText: 'new\n',
    binary: false,
    tooLarge: false,
    fromRef: '1111111111111111111111111111111111111111',
    toRef: null,
    ...patch,
  };
}

const patchFile: DiffFile = {
  path: 'src/app.ts',
  oldPath: null,
  status: 'modified',
  staged: false,
  hunks: [
    {
      header: '@@ -1,1 +1,1 @@',
      section: '',
      lines: [
        { type: 'del', oldLine: 1, newLine: null, text: 'old' },
        { type: 'add', oldLine: null, newLine: 1, text: 'new' },
      ],
    },
  ],
  additions: 1,
  deletions: 1,
  raw: '',
};

function props(patch: Partial<BranchDiffViewProps> = {}): BranchDiffViewProps {
  const view: BranchDiffViewProps = {
    client,
    taskId: 'task-a',
    refreshKey: 1,
    active: true,
    target: { ...EMPTY_BRANCH_DIFF_TARGET },
    layout,
    summary: summary(),
    summaryError: null,
    summaryLoading: false,
    branchesBusy: false,
    branchesLocal: ['main', 'feat/retry'],
    branchesRemote: ['origin/main'],
    pickerValue: 'main',
    pickerExtra: [],
    baseSource: 'topology',
    remoteNotice: null,
    filter: '',
    searchOpen: false,
    searchQuery: '',
    searchBusy: false,
    searchResult: null,
    visibleFiles: summary().files,
    selectedFile: null,
    fileContent: null,
    fileError: null,
    fileLoading: false,
    patchFiles: null,
    patchLoading: false,
    editorHandleRef: { current: null },
    sessions: [],
    selectedSessionId: null,
    askAgent: null,
    onNotify: noop,
    onOpenFile: noop,
    onOpenNote: noop,
    onPickScope: noop,
    onPickBase: noop,
    onOpenBasePicker: noop,
    onFindBase: noop,
    onFetch: noop,
    onRefresh: noop,
    onFilterChange: noop,
    onToggleSearch: noop,
    onSearchQueryChange: noop,
    onSearchSubmit: noop,
    onPickSearchMatch: noop,
    onSelectFile: noop,
    revealTarget: null,
    onRevealHandled: noop,
    onCopyName: noop,
    onCopyPath: noop,
    onToggleTree: noop,
    onResizeStart: noop,
    onResizeKeyDown: noop,
    ...patch,
  };
  const selected = view.selectedFile;
  if (selected !== null && view.visibleFiles !== undefined) {
    const found = view.visibleFiles.find((item) => item.path === selected.path);
    if (found === undefined) view.visibleFiles = [...view.visibleFiles, selected];
  }
  return view;
}

function render(patch: Partial<BranchDiffViewProps> = {}): string {
  return renderToStaticMarkup(createElement(BranchDiffView, props(patch)));
}

/** The whole tag of one element, so attributes can be checked in any order. */
function tag(html: string, testId: string): string {
  const index = html.indexOf(`data-testid="${testId}"`);
  if (index === -1) return '';
  const start = html.lastIndexOf('<', index);
  const end = html.indexOf('>', index);
  return html.slice(start, end + 1);
}

describe('branch diff empty states', () => {
  it('asks for a task when the tab is mounted on its own', () => {
    const html = renderToStaticMarkup(
      createElement(BranchDiffPanel, {
        client,
        task: null,
        sessions: [],
        selectedSessionId: null,
        refreshKey: 0,
        active: true,
        target: { ...EMPTY_BRANCH_DIFF_TARGET },
        onUpdateTarget: noop,
        onGitChanged: noop,
        onNotify: noop,
      }),
    );
    expect(html).toContain('No workspace selected');
  });

  it('says there are no changes in the branch against the base', () => {
    const empty = summary({ files: [], totalFiles: 0, ahead: 0, uncommittedCount: 0 });
    const html = render({ summary: empty, visibleFiles: [], selectedFile: null });
    expect(html).toContain('No changes in this branch vs main');
  });

  it('says there are no uncommitted changes on an unborn branch', () => {
    const unborn = summary({
      base: null,
      resolvedBaseName: null,
      files: [],
      totalFiles: 0,
      ahead: 0,
      uncommittedCount: 0,
    });
    const html = render({ summary: unborn, visibleFiles: [], selectedFile: null });
    expect(html).toContain('No uncommitted changes');
  });

  it('names the commit when it touches no files', () => {
    const html = render({
      target: { ...EMPTY_BRANCH_DIFF_TARGET, commitHash: COMMITS[0]!.hash },
      summary: summary({ files: [], totalFiles: 0 }),
      visibleFiles: [],
      selectedFile: null,
    });
    expect(html).toContain('No changes in a1b2c3d');
  });
});

describe('branch diff tree', () => {
  const selected = summary().files[0]!;

  it('draws the status badge, the name, the uncommitted dot and the counts of each row', () => {
    const html = render({ selectedFile: selected });
    expect(html).toContain('data-testid="branch-diff-tree"');
    // `M` for the modified file, `A` for the added one, `R` for the rename.
    expect(html).toContain('>M</span>');
    expect(html).toContain('>A</span>');
    expect(html).toContain('>R</span>');
    expect(html).toContain('>app.ts</span>');
    expect(html).toContain('>retry.ts</span>');
    expect(html).toContain('data-testid="branch-diff-uncommitted"');
    expect(html).toContain('<em>+12</em>');
    expect(html).toContain('<del>-4</del>');
  });

  it('marks the selected row current and prints the visible file count and totals', () => {
    const html = render({ selectedFile: selected });
    const row = html.slice(html.indexOf('data-file-path="src/app.ts"') - 200);
    expect(row).toContain('aria-current="true"');
    const summaryLine = html.slice(html.indexOf('data-testid="branch-diff-summary"'));
    expect(summaryLine).toContain('3 files');
    expect(summaryLine).toContain('<em>+42</em>');
    expect(summaryLine).toContain('<del>-4</del>');
  });

  it('prints bin only for a file git called binary, not for any missing count', () => {
    const uncounted = file('src/app.ts', { additions: null, deletions: null });
    const html = render({
      summary: summary({ files: [uncounted], totalFiles: 1 }),
      visibleFiles: [uncounted],
      selectedFile: uncounted,
    });
    expect(html).not.toContain('>bin</span>');
  });

  it('lists the whole branch work and every commit of the scope selector', () => {
    const html = render({ selectedFile: selected });
    expect(html).toContain('All branch changes (2 commits, 1 uncommitted)');
    expect(html).toContain('a1b2c3d · feat: add retry loop');
    expect(html).toContain('b2c3d4e · fix: handle a gone upstream');
  });

  it('hides the sidebar while the layout is collapsed', () => {
    const html = render({
      selectedFile: selected,
      layout: { ...layout, treeCollapsed: true },
    });
    expect(html).not.toContain('data-testid="branch-diff-sidebar"');
    expect(html).toContain('data-testid="branch-diff-tree-toggle"');
    expect(tag(html, 'branch-diff-tree-toggle')).toContain('aria-label="Toggle file tree"');
  });

  it('offers the filter input and the search toggle', () => {
    const html = render({ selectedFile: selected, filter: 'retry' });
    expect(tag(html, 'branch-diff-filter')).toContain('value="retry"');
    expect(html).toContain('data-testid="branch-diff-search-toggle"');
    expect(html).not.toContain('data-testid="branch-diff-search-input"');
  });

  it('lists the matches of a change search and lets a row jump to them', () => {
    const html = render({
      selectedFile: selected,
      searchOpen: true,
      searchQuery: 'retry',
      searchResult: {
        matches: [{ path: 'src/lib/retry.ts', line: 12, text: 'export function retry() {' }],
        truncated: true,
      },
    });
    expect(html).toContain('data-testid="branch-diff-search-input"');
    const results = html.slice(html.indexOf('data-testid="branch-diff-search-results"'));
    expect(results).toContain('src/lib/retry.ts:12');
    expect(results).toContain('export function retry() {');
    expect(results).toContain('Showing the first matches only');
  });
});

describe('branch diff remote notice', () => {
  const selected = summary().files[0]!;

  it('shows the stale-base banner with a one-click switch to the remote ref', () => {
    const notice = describeBranchRemoteNotice({
      remoteRef: 'origin/main',
      remoteAhead: 3,
      remoteBehind: 0,
      gone: false,
    });
    const html = render({ selectedFile: selected, remoteNotice: notice });
    const note = html.slice(html.indexOf('data-testid="branch-diff-remote-note"'));
    expect(note).toContain('origin/main updated (+3)');
    expect(note).toContain('data-tone="warn"');
    expect(note).toContain('Compare with origin/main');
  });

  it('shows only the headline for a local base ahead of the remote', () => {
    const notice = describeBranchRemoteNotice({
      remoteRef: 'origin/main',
      remoteAhead: 0,
      remoteBehind: 2,
      gone: false,
    });
    const html = render({ selectedFile: selected, remoteNotice: notice });
    expect(html).toContain('Local base +2 ahead of origin/main');
    expect(html).toContain('data-tone="info"');
    expect(html).not.toContain('data-testid="branch-diff-switch-base"');
  });

  it('shows nothing when the base has no remote counterpart', () => {
    const html = render({ selectedFile: selected });
    expect(html).not.toContain('data-testid="branch-diff-remote-note"');
  });
});

describe('branch diff base source', () => {
  const selected = summary().files[0]!;

  it('labels a task, picked and git-resolved base', () => {
    const task = render({ selectedFile: selected, baseSource: 'task' });
    expect(tag(task, 'branch-diff-base-source')).toContain('title="task"');
    expect(task).toContain('>task base</span>');

    const picked = render({ selectedFile: selected, baseSource: 'explicit' });
    expect(tag(picked, 'branch-diff-base-source')).toContain('title="explicit"');
    expect(picked).toContain('>picked</span>');

    const git = render({ selectedFile: selected, baseSource: 'topology' });
    expect(tag(git, 'branch-diff-base-source')).toContain('title="topology"');
    expect(git).toContain('>from git</span>');
  });

  it('draws no source label before the summary arrives', () => {
    const loading = render({ selectedFile: selected, baseSource: null });
    expect(loading).not.toContain('data-testid="branch-diff-base-source"');
  });

  it('offers Find base beside the base picker', () => {
    const html = render({ selectedFile: selected });
    expect(tag(html, 'branch-diff-find-base')).toContain('title="Detect the base branch again"');
    expect(html).toContain('>Find base</button>');
  });
});

describe('branch diff file header', () => {
  const added = summary().files[1]!;

  it('draws the breadcrumbs, the status, the copy button and the counts of the file', () => {
    const html = render({ selectedFile: added, fileContent: null, fileLoading: true });
    const header = html.slice(
      html.indexOf('data-testid="branch-diff-file-header"'),
      html.indexOf('data-testid="branch-diff-body"'),
    );
    expect(header).toContain('src');
    expect(header).toContain('lib');
    expect(header).toContain('retry.ts');
    expect(header).toContain('data-testid="branch-diff-copy-path"');
    expect(header).toContain('>ADDED</span>');
    expect(header).toContain('<em>+30</em>');
  });

  it('draws the file name copy button before the copy path button', () => {
    const html = render({ selectedFile: added, fileContent: null, fileLoading: true });
    const header = html.slice(
      html.indexOf('data-testid="branch-diff-file-header"'),
      html.indexOf('data-testid="branch-diff-body"'),
    );
    const nameIndex = header.indexOf('data-testid="branch-diff-copy-name"');
    const pathIndex = header.indexOf('data-testid="branch-diff-copy-path"');
    expect(nameIndex).toBeGreaterThanOrEqual(0);
    expect(pathIndex).toBeGreaterThan(nameIndex);
  });

  it('marks a rename with its old path', () => {
    const renamed = summary().files[2]!;
    const html = render({ selectedFile: renamed, fileContent: null, fileLoading: true });
    expect(html).toContain('>RENAMED</span>');
    expect(html).toContain('← docs/new.md');
  });

  it('disables Open file for a deleted file', () => {
    const deleted = file('src/gone.ts', { status: 'deleted', deletions: 5, additions: 0 });
    const html = render({ selectedFile: deleted, fileContent: null, fileLoading: true });
    expect(tag(html, 'branch-diff-open-file')).toContain('disabled');
  });

  it('keeps Open file enabled on an unborn branch, where the preview reads the disk', () => {
    const added = file('src/fresh.ts', { status: 'added', additions: 8, deletions: 0 });
    const unborn = summary({
      base: null,
      resolvedBaseName: null,
      files: [added],
      totalFiles: 1,
      ahead: 0,
      uncommittedCount: 1,
    });
    const html = render({
      summary: unborn,
      visibleFiles: [added],
      selectedFile: added,
      fileContent: null,
      fileLoading: true,
    });
    expect(tag(html, 'branch-diff-open-file')).not.toContain('disabled');
  });

  it('keeps the change navigation disabled until the editor reports chunks', () => {
    const html = render({ selectedFile: added, fileContent: null, fileLoading: true });
    expect(tag(html, 'branch-diff-prev-change')).toContain('disabled');
    expect(tag(html, 'branch-diff-next-change')).toContain('disabled');
  });

  it('offers the Ask Agent action as soon as content is there, with the line range in the label', () => {
    const loading = render({ selectedFile: added, fileContent: null, fileLoading: true });
    expect(tag(loading, 'branch-diff-ask')).toContain('disabled');
    expect(loading).toContain('>Ask Agent</button>');
    // The range label itself is `branchDiffAskLabel`, pinned in `branchDiff.test.ts`.
  });

  it('offers the Notes toggle in the toolbar, closed until asked', () => {
    const html = render({ selectedFile: added, fileContent: null, fileLoading: true });
    const button = tag(html, 'branch-diff-notes-toggle');
    expect(button).toContain('aria-pressed="false"');
    expect(button).toContain('title="Notes"');
    expect(html).toContain('>Notes</button>');
    expect(html).not.toContain('data-testid="notes-drawer"');
  });

  it('offers Prev file and Next file only where there is a neighbour', () => {
    const first = render({ selectedFile: summary().files[0]!, fileContent: null });
    expect(tag(first, 'branch-diff-prev-file')).toContain('disabled');
    expect(tag(first, 'branch-diff-next-file')).not.toContain('disabled');

    const last = render({ selectedFile: summary().files[2]!, fileContent: null });
    expect(tag(last, 'branch-diff-prev-file')).not.toContain('disabled');
    expect(tag(last, 'branch-diff-next-file')).toContain('disabled');
  });
});

describe('branch diff file content', () => {
  const selected = summary().files[0]!;

  it('draws an empty state for a binary file', () => {
    const html = render({
      selectedFile: selected,
      fileContent: content({ binary: true, oldText: '', newText: '' }),
    });
    expect(html).toContain('Binary file changed');
  });

  it('falls back to the git patch for a file too large for the editor', () => {
    const html = render({
      selectedFile: selected,
      fileContent: content({ tooLarge: true, oldText: '', newText: '' }),
      patchFiles: [patchFile],
    });
    expect(html).toContain('data-testid="branch-diff-toolarge-fallback"');
    expect(html).toContain('too large for the in-place editor');
    expect(html).toContain('diff-line diff-del');
    expect(html).toContain('diff-line diff-add');
  });

  it('says the oversized patch is still loading before git answers', () => {
    const html = render({
      selectedFile: selected,
      fileContent: content({ tooLarge: true, oldText: '', newText: '' }),
      patchFiles: null,
      patchLoading: true,
    });
    expect(html).toContain('Loading patch…');
  });

  it('draws the working-tree patch of an oversized uncommitted file', () => {
    // `git.compareDiff` has no patch for work that is not committed; the
    // working diff is what the fallback falls back to (see `branchDiffPatchPlan`).
    const uncommitted = file('src/huge.ts', { uncommitted: true });
    const html = render({
      selectedFile: uncommitted,
      fileContent: content({ path: 'src/huge.ts', tooLarge: true, oldText: '', newText: '' }),
      patchFiles: [{ ...patchFile, path: 'src/huge.ts' }],
    });
    expect(html).toContain('data-testid="branch-diff-toolarge-fallback"');
    expect(html).toContain('diff-line diff-del');
    expect(html).toContain('diff-line diff-add');
  });

  it('surfaces a read error with a retry', () => {
    const html = render({ selectedFile: selected, fileContent: null, fileError: 'boom' });
    expect(html).toContain('Could not load the file');
    expect(html).toContain('boom');
    expect(html).toContain('Try again');
  });
});

describe('branch diff overview', () => {
  it('jumps to the line of the clicked mark', () => {
    const jumps: number[] = [];
    const tree = BranchDiffOverview({
      marks: [
        { slot: 10, line: 12, add: true, del: false },
        { slot: 40, line: 80, add: false, del: true },
      ],
      onJump: (line) => jumps.push(line),
    });
    const html = renderToStaticMarkup(tree);
    expect(html).toContain('data-testid="branch-diff-overview"');
    expect(html.match(/data-testid="branch-diff-overview-mark"/g)).toHaveLength(2);
    expect(html).toContain('Jump to change near line 12');
    expect(html).toContain('top:8.333333333333332%');
  });

  it('draws nothing without chunks', () => {
    const tree = BranchDiffOverview({ marks: [], onJump: noop });
    expect(tree).toBe(null);
  });
});

describe('branchDiffPathSegments', () => {
  it('splits a path on either separator', () => {
    expect(branchDiffPathSegments('src/lib/retry.ts')).toEqual(['src', 'lib', 'retry.ts']);
    expect(branchDiffPathSegments('src\\lib\\retry.ts')).toEqual(['src', 'lib', 'retry.ts']);
    expect(branchDiffPathSegments('')).toEqual([]);
  });
});
