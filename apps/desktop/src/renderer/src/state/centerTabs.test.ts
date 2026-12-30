import { describe, expect, it, vi } from 'vitest';
import {
  EMPTY_BRANCH_DIFF_TARGET,
  EMPTY_CENTER_STATE,
  activateCenterSurface,
  backToGraph,
  closeCenterTab,
  createCenterTabsStore,
  forgetTaskCenter,
  forgetTaskViews,
  openBranchDiff,
  openCompareDiff,
  openConflict,
  openGraph,
  openHistoryDiff,
  openWorkingDiff,
  updateBranchDiff,
  type CenterTabsStore,
} from './centerTabs';
import { dbQueryTabs } from './dbQueryTabs';
import { dbTabs } from './dbTabsStore';

describe('center tabs', () => {
  describe('pure transitions', () => {
    it('opens the working diff and drops a compare target it replaced', () => {
      const compared = openCompareDiff(EMPTY_CENTER_STATE, {
        base: 'main',
        head: 'nest/a',
        path: 'app.ts',
      });
      expect(compared.active).toBe('diff');
      expect(compared.diffOpen).toBe(true);
      expect(compared.compareTarget).toEqual({ base: 'main', head: 'nest/a', path: 'app.ts' });

      const working = openWorkingDiff(compared);
      expect(working).toEqual({
        ...EMPTY_CENTER_STATE,
        active: 'diff',
        diffOpen: true,
        compareTarget: null,
      });
      // The input is untouched: the reducers never mutate what they are given.
      expect(compared.compareTarget).not.toBeNull();
    });

    it('opens a compare diff without closing the graph tab', () => {
      const graph = openGraph(EMPTY_CENTER_STATE, { ref: 'origin/main' });
      const compared = openCompareDiff(graph, { base: 'main', head: 'origin/main', path: null });

      expect(compared.active).toBe('diff');
      expect(compared.graphOpen).toBe(true);
      expect(compared.graphRef).toBe('origin/main');
    });

    it('opens the graph on the current branch by default and on a ref when asked', () => {
      const all = openGraph(EMPTY_CENTER_STATE);
      expect(all.active).toBe('graph');
      expect(all.graphOpen).toBe(true);
      expect(all.graphScope).toBe('head');
      expect(all.graphRef).toBeNull();

      const onRef = openGraph(EMPTY_CENTER_STATE, { ref: 'nest/b' });
      expect(onRef.graphScope).toBe('ref');
      expect(onRef.graphRef).toBe('nest/b');

      const onHead = openGraph(onRef, { scope: 'head' });
      expect(onHead.graphScope).toBe('head');
      // A scope that is not a ref cannot carry a ref name.
      expect(onHead.graphRef).toBeNull();

      // Reopening an open graph keeps what it shows, unless the focus says else.
      expect(openGraph(onHead)).toEqual(onHead);
      expect(openGraph(onHead, { scope: 'branches' }).graphScope).toBe('branches');
    });

    it('selects a commit in the graph it opens', () => {
      const focused = openGraph(EMPTY_CENTER_STATE, { commitHash: 'abc123' });
      expect(focused.active).toBe('graph');
      expect(focused.selectedCommitHash).toBe('abc123');
      // One commit is the whole selection, and it is the anchor too.
      expect(focused.selectedCommitHashes).toEqual(['abc123']);
      expect(focused.selectionAnchorHash).toBe('abc123');
      // A later focus without a commit keeps the selection; another scope is
      // another list of rows, so the selection cannot survive it.
      expect(openGraph(focused, {}).selectedCommitHash).toBe('abc123');
      expect(openGraph(focused, { scope: 'branches' }).selectedCommitHashes).toEqual([]);
      expect(openGraph(focused, { scope: 'branches' }).selectionAnchorHash).toBeNull();
    });

    /**
     * `Back` in the detail pane is `commitHash: null`, not the absence of a
     * commit: the key says the user wants an empty pane, and a focus without
     * the key stays out of the way.
     */
    it('clears a selected commit when the focus asks for none', () => {
      const focused = openGraph(EMPTY_CENTER_STATE, { commitHash: 'abc123' });

      const cleared = openGraph(focused, { commitHash: null });
      expect(cleared.selectedCommitHash).toBeNull();
      expect(cleared.graphOpen).toBe(true);
      expect(cleared.active).toBe('graph');
      // The commit is still the one the list needs nothing from: only the
      // detail pane went away, and the input is untouched.
      expect(focused.selectedCommitHash).toBe('abc123');

      expect(openGraph(focused, {}).selectedCommitHash).toBe('abc123');
      // A scope or ref change is another list of rows, so the multi-selection
      // goes with it; no action may run on a hash that left the screen.
      expect(openGraph(focused, { ref: 'main' }).selectedCommitHashes).toEqual([]);
      expect(openGraph(focused, { scope: 'branches' }).selectedCommitHash).toBeNull();

      // Re-selecting after a clear works like the first selection.
      expect(openGraph(cleared, { commitHash: 'def456' }).selectedCommitHash).toBe('def456');
    });

    it('replaces the navigation list when the same commit opens with another selection', () => {
      const graph = openGraph(EMPTY_CENTER_STATE, { commitHash: 'abc123' });
      const first = openHistoryDiff(graph, {
        hash: 'abc123',
        path: null,
        commitHashes: ['abc123', 'def456'],
      });
      const second = openHistoryDiff(first, {
        hash: 'abc123',
        path: null,
        commitHashes: ['abc123', 'def456', 'fedcba'],
      });

      expect(first.historyTarget?.commitHashes).toEqual(['abc123', 'def456']);
      expect(second.historyTarget?.commitHashes).toEqual(['abc123', 'def456', 'fedcba']);
    });

    it('falls back to the terminal when the active tab closes', () => {
      const both = openGraph(
        openCompareDiff(EMPTY_CENTER_STATE, { base: 'main', head: 'nest/a', path: null }),
        {},
      );
      expect(both.active).toBe('graph');

      const closedGraph = closeCenterTab(both, 'graph');
      expect(closedGraph.active).toBe('terminal');
      expect(closedGraph.graphOpen).toBe(false);
      expect(closedGraph.selectedCommitHash).toBeNull();
      // The diff tab keeps its payload and its open state.
      expect(closedGraph.diffOpen).toBe(true);
      expect(closedGraph.compareTarget).toEqual({ base: 'main', head: 'nest/a', path: null });

      const closedDiff = closeCenterTab(closedGraph, 'diff');
      expect(closedDiff).toEqual(EMPTY_CENTER_STATE);
    });

    it('keeps the active tab when the other one closes', () => {
      const onDiff = openCompareDiff(openGraph(EMPTY_CENTER_STATE, { ref: 'main' }), {
        base: 'main',
        head: 'HEAD',
        path: null,
      });

      const closedGraph = closeCenterTab(onDiff, 'graph');
      expect(closedGraph.active).toBe('diff');
      expect(closedGraph.diffOpen).toBe(true);

      const closedDiff = closeCenterTab(onDiff, 'diff');
      expect(closedDiff.active).toBe('terminal');
      expect(closedDiff.diffOpen).toBe(false);
      expect(closedDiff.graphOpen).toBe(true);
    });

    it('closing a tab that is not open changes nothing', () => {
      expect(closeCenterTab(EMPTY_CENTER_STATE, 'graph')).toBe(EMPTY_CENTER_STATE);
      expect(closeCenterTab(EMPTY_CENTER_STATE, 'diff')).toBe(EMPTY_CENTER_STATE);
      expect(closeCenterTab(EMPTY_CENTER_STATE, 'conflict')).toBe(EMPTY_CENTER_STATE);
      expect(closeCenterTab(EMPTY_CENTER_STATE, 'branch-diff')).toBe(EMPTY_CENTER_STATE);
    });

    it('opens the branch diff tab and merges the requested target', () => {
      const opened = openBranchDiff(EMPTY_CENTER_STATE, { base: 'main', baseTouched: true });
      expect(opened.active).toBe('branch-diff');
      expect(opened.branchDiffOpen).toBe(true);
      expect(opened.branchDiffTarget).toEqual({
        base: 'main',
        baseTouched: true,
        commitHash: null,
        selectedPath: null,
      });

      // Opening without a target keeps what the user already chose.
      expect(openBranchDiff(opened)).toBe(opened);

      // Retargeting the open tab moves only the fields it names.
      const retargeted = openBranchDiff(opened, { selectedPath: 'src/a.ts' });
      expect(retargeted.branchDiffTarget).toEqual({
        base: 'main',
        baseTouched: true,
        commitHash: null,
        selectedPath: 'src/a.ts',
      });

      // An explicit `null` clears a field, so the commit selector can go back
      // to the whole branch work.
      const committed = openBranchDiff(opened, { commitHash: 'abc123' });
      expect(committed.branchDiffTarget.commitHash).toBe('abc123');
      expect(
        openBranchDiff(committed, { commitHash: null }).branchDiffTarget.commitHash,
      ).toBeNull();
    });

    it('updates the branch diff target without changing the active surface', () => {
      const opened = openBranchDiff(EMPTY_CENTER_STATE, { base: 'main' });
      const onTerminal = activateCenterSurface(opened, 'terminal');

      const updated = updateBranchDiff(onTerminal, { selectedPath: 'src/app.ts' });
      expect(updated.active).toBe('terminal');
      expect(updated.branchDiffTarget).toEqual({
        base: 'main',
        baseTouched: false,
        commitHash: null,
        selectedPath: 'src/app.ts',
      });

      // Writing the same values again is not a change.
      expect(updateBranchDiff(updated, { selectedPath: 'src/app.ts' })).toBe(updated);
      expect(updateBranchDiff(updated, {})).toBe(updated);
    });

    it('closes the branch diff tab and remembers its target', () => {
      const opened = openBranchDiff(openWorkingDiff(EMPTY_CENTER_STATE), {
        base: 'origin/main',
        baseTouched: true,
        selectedPath: 'src/a.ts',
      });

      const closed = closeCenterTab(opened, 'branch-diff');
      expect(closed.active).toBe('terminal');
      expect(closed.branchDiffOpen).toBe(false);
      // The other tabs keep their payload and their open state.
      expect(closed.diffOpen).toBe(true);
      // The chosen base and file stay on the task for the next open.
      expect(closed.branchDiffTarget).toEqual({
        base: 'origin/main',
        baseTouched: true,
        commitHash: null,
        selectedPath: 'src/a.ts',
      });
      expect(openBranchDiff(closed)).toMatchObject({
        active: 'branch-diff',
        branchDiffOpen: true,
      });

      // Closing it from another surface keeps that surface.
      const elsewhere = closeCenterTab({ ...opened, active: 'diff' }, 'branch-diff');
      expect(elsewhere.active).toBe('diff');
      expect(elsewhere.branchDiffOpen).toBe(false);
    });

    it('activates the branch diff surface only while the tab is open', () => {
      expect(activateCenterSurface(EMPTY_CENTER_STATE, 'branch-diff')).toBe(EMPTY_CENTER_STATE);

      const opened = openBranchDiff(EMPTY_CENTER_STATE);
      const onTerminal = activateCenterSurface(opened, 'terminal');
      expect(onTerminal.active).toBe('terminal');
      expect(activateCenterSurface(onTerminal, 'branch-diff').active).toBe('branch-diff');

      const closed = closeCenterTab(opened, 'branch-diff');
      expect(activateCenterSurface(closed, 'branch-diff')).toBe(closed);
    });

    it('opens a historical diff from the graph and returns to it', () => {
      const graph = openGraph(EMPTY_CENTER_STATE, { commitHash: 'abc123' });
      const history = openHistoryDiff(
        graph,
        { hash: 'abc123', path: 'src/app.ts', oldPath: null },
        { fromGraph: true },
      );

      expect(history.active).toBe('diff');
      expect(history.diffOpen).toBe(true);
      // A historical diff is neither the working diff nor a compare diff.
      expect(history.compareTarget).toBeNull();
      expect(history.historyTarget).toEqual({ hash: 'abc123', path: 'src/app.ts', oldPath: null });
      expect(history.diffReturnToGraph).toBe(true);
      // The graph keeps its selection, so going back lands on the same commit.
      expect(history.selectedCommitHash).toBe('abc123');

      const back = backToGraph(history);
      expect(back.active).toBe('graph');
      expect(back.diffOpen).toBe(true);
      expect(back.historyTarget).toEqual(history.historyTarget);

      const closed = closeCenterTab(history, 'diff');
      expect(closed.active).toBe('graph');
      expect(closed.diffOpen).toBe(false);
      expect(closed.historyTarget).toBeNull();
      expect(closed.diffReturnToGraph).toBe(false);
    });

    it('closing a working diff still returns to the terminal', () => {
      const graph = openGraph(EMPTY_CENTER_STATE, { ref: 'main' });
      const working = openWorkingDiff(graph);
      expect(working.historyTarget).toBeNull();
      expect(working.diffReturnToGraph).toBe(false);

      const closed = closeCenterTab(working, 'diff');
      expect(closed.active).toBe('terminal');
      expect(closed.graphOpen).toBe(true);
    });

    it('closing a historical diff falls back to the terminal without a graph', () => {
      const history = openHistoryDiff(
        EMPTY_CENTER_STATE,
        { hash: 'abc123', path: null },
        { fromGraph: true },
      );
      expect(backToGraph(history)).toBe(history);

      const closed = closeCenterTab(history, 'diff');
      expect(closed.active).toBe('terminal');
      expect(closed.historyTarget).toBeNull();
    });

    it('a working diff drops a historical target it replaced', () => {
      const graph = openGraph(EMPTY_CENTER_STATE, { commitHash: 'abc123' });
      const history = openHistoryDiff(graph, { hash: 'abc123', path: null }, { fromGraph: true });
      const working = openWorkingDiff(history);

      expect(working.historyTarget).toBeNull();
      expect(working.diffReturnToGraph).toBe(false);
      expect(working.compareTarget).toBeNull();
    });

    it('opens the conflict editor on one path and retargets it', () => {
      const opened = openConflict(EMPTY_CENTER_STATE, 'src/a.ts');
      expect(opened.active).toBe('conflict');
      expect(opened.conflictTarget).toEqual({ path: 'src/a.ts' });
      // The same path twice is not a change: the tab is already showing it.
      expect(openConflict(opened, 'src/a.ts')).toBe(opened);

      const retargeted = openConflict(opened, 'src/b.ts');
      expect(retargeted.active).toBe('conflict');
      expect(retargeted.conflictTarget).toEqual({ path: 'src/b.ts' });
      // The input is untouched: the reducers never mutate what they are given.
      expect(opened.conflictTarget).toEqual({ path: 'src/a.ts' });
    });

    it('closes the conflict editor without touching the other tabs', () => {
      const opened = openConflict(openWorkingDiff(EMPTY_CENTER_STATE), 'src/a.ts');

      const closed = closeCenterTab(opened, 'conflict');
      expect(closed.active).toBe('terminal');
      expect(closed.conflictTarget).toBeNull();
      expect(closed.diffOpen).toBe(true);

      // Closing it from another surface keeps that surface.
      const elsewhere = closeCenterTab({ ...opened, active: 'diff' }, 'conflict');
      expect(elsewhere.active).toBe('diff');
      expect(elsewhere.conflictTarget).toBeNull();
    });

    it('activates the conflict surface only while a path is open', () => {
      expect(activateCenterSurface(EMPTY_CENTER_STATE, 'conflict')).toBe(EMPTY_CENTER_STATE);

      const opened = openConflict(EMPTY_CENTER_STATE, 'src/a.ts');
      const onTerminal = activateCenterSurface(opened, 'terminal');
      expect(onTerminal.active).toBe('terminal');
      expect(onTerminal.conflictTarget).toEqual({ path: 'src/a.ts' });
      expect(activateCenterSurface(onTerminal, 'conflict').active).toBe('conflict');
    });

    it('activates an open surface only', () => {
      const open = openGraph(openWorkingDiff(EMPTY_CENTER_STATE), { scope: 'branches' });
      expect(activateCenterSurface(open, 'diff').active).toBe('diff');
      expect(activateCenterSurface(open, 'terminal').active).toBe('terminal');
      expect(activateCenterSurface(open, 'graph')).toBe(open);
      // A closed tab has no surface to show: opening is a transition of its own.
      expect(activateCenterSurface(EMPTY_CENTER_STATE, 'diff')).toBe(EMPTY_CENTER_STATE);
    });

    it('forgets one task without touching the others', () => {
      const states = {
        a: openWorkingDiff(EMPTY_CENTER_STATE),
        b: openGraph(EMPTY_CENTER_STATE, { ref: 'nest/b' }),
      };

      expect(forgetTaskCenter(states, 'a')).toEqual({ b: states.b });
      expect(forgetTaskCenter(states, 'missing')).toBe(states);
    });
  });

  describe('store', () => {
    function makeStore(): CenterTabsStore {
      return createCenterTabsStore();
    }

    it('keeps the center context of each task A → B → A', () => {
      const store = makeStore();
      store.openCompareDiff('a', { base: 'main', head: 'nest/a', path: 'src/a.ts' });
      store.openGraph('b', { ref: 'nest/b' });
      store.openGraph('a', { scope: 'branches' });

      expect(store.getTask('a')).toEqual({
        active: 'graph',
        diffOpen: true,
        compareTarget: { base: 'main', head: 'nest/a', path: 'src/a.ts' },
        historyTarget: null,
        diffReturnToGraph: false,
        graphOpen: true,
        databaseOpen: false,
        graphScope: 'branches',
        graphRef: null,
        selectedCommitHash: null,
        selectedCommitHashes: [],
        selectionAnchorHash: null,
        fileTarget: null,
        conflictTarget: null,
        branchDiffOpen: false,
        branchDiffTarget: EMPTY_BRANCH_DIFF_TARGET,
      });
      expect(store.getTask('b').graphRef).toBe('nest/b');
      expect(store.getTask('b').diffOpen).toBe(false);
      expect(store.getTask('b').active).toBe('graph');
    });

    it('opens a per-task file preview and replaces it when another file is picked', () => {
      const store = makeStore();
      store.openGraph('a');
      const branchFile = { path: 'src/index.ts', ref: 'feature' };
      store.openFilePreview('a', branchFile);
      expect(store.getTask('a')).toMatchObject({
        active: 'file',
        graphOpen: true,
        fileTarget: branchFile,
      });
      expect(store.getTask('b')).toBe(EMPTY_CENTER_STATE);

      const workingFile = { path: 'src/index.ts', ref: null };
      store.openFilePreview('a', workingFile);
      expect(store.getTask('a').fileTarget).toEqual(workingFile);

      // Jumping to a specific line on the already-open file updates the target.
      const atLine = { path: 'src/index.ts', ref: null, line: 42, lineNonce: 1 };
      store.openFilePreview('a', atLine);
      expect(store.getTask('a').fileTarget).toEqual(atLine);
      const repeatLine = { path: 'src/index.ts', ref: null, line: 42, lineNonce: 2 };
      store.openFilePreview('a', repeatLine);
      expect(store.getTask('a').fileTarget).toEqual(repeatLine);

      store.closeCenterTab('a', 'file');
      store.activateCenterSurface('a', 'file');
      expect(store.getTask('a')).toMatchObject({
        active: 'terminal',
        graphOpen: true,
        fileTarget: null,
      });
    });

    it('keeps one conflict target per task', () => {
      const store = makeStore();
      store.openConflict('a', 'src/a.ts');
      store.openConflict('b', 'src/b.ts');

      expect(store.getTask('a')).toMatchObject({
        active: 'conflict',
        conflictTarget: { path: 'src/a.ts' },
      });
      expect(store.getTask('b')).toMatchObject({
        active: 'conflict',
        conflictTarget: { path: 'src/b.ts' },
      });

      store.closeCenterTab('a', 'conflict');
      expect(store.getTask('a')).toMatchObject({ active: 'terminal', conflictTarget: null });
      expect(store.getTask('b')).toMatchObject({ conflictTarget: { path: 'src/b.ts' } });
    });

    it('keeps one branch diff target per task', () => {
      const store = makeStore();
      store.openBranchDiff('a', { base: 'main', baseTouched: true });
      store.openBranchDiff('b');
      store.updateBranchDiff('a', { commitHash: 'abc123', selectedPath: 'src/a.ts' });

      expect(store.getTask('a')).toMatchObject({
        active: 'branch-diff',
        branchDiffOpen: true,
        branchDiffTarget: {
          base: 'main',
          baseTouched: true,
          commitHash: 'abc123',
          selectedPath: 'src/a.ts',
        },
      });
      // Task B opens on the defaults and never sees task A's choices.
      expect(store.getTask('b')).toMatchObject({
        active: 'branch-diff',
        branchDiffOpen: true,
        branchDiffTarget: EMPTY_BRANCH_DIFF_TARGET,
      });

      store.closeCenterTab('a', 'branch-diff');
      expect(store.getTask('a')).toMatchObject({ active: 'terminal', branchDiffOpen: false });
      expect(store.getTask('a').branchDiffTarget.base).toBe('main');
      expect(store.getTask('b').branchDiffOpen).toBe(true);
    });

    it('does not notify when the branch diff target does not change', () => {
      const store = makeStore();
      store.openBranchDiff('a', { base: 'main' });
      let changes = 0;
      store.subscribe(() => {
        changes += 1;
      });

      store.updateBranchDiff('a', { base: 'main' });
      store.updateBranchDiff('a', {});
      expect(changes).toBe(0);
      store.updateBranchDiff('a', { selectedPath: 'src/a.ts' });
      expect(changes).toBe(1);
    });

    it('keeps the graph selection of each task apart', () => {
      const store = makeStore();
      store.openGraph('a', { commitHash: 'a1' });
      store.setCommitSelection('a', {
        activeHash: 'a2',
        selectedHashes: ['a1', 'a2'],
        anchorHash: 'a1',
      });

      // Task B never sees what task A selected.
      expect(store.getTask('b').selectedCommitHashes).toEqual([]);
      expect(store.getTask('b').selectedCommitHash).toBeNull();
      store.openGraph('b', { commitHash: 'b1' });
      expect(store.getTask('b').selectedCommitHashes).toEqual(['b1']);

      // Going back to A restores its own multi-selection.
      expect(store.getTask('a')).toMatchObject({
        selectedCommitHash: 'a2',
        selectedCommitHashes: ['a1', 'a2'],
        selectionAnchorHash: 'a1',
      });
    });

    it('drops the selection with Escape and keeps the graph tab open', () => {
      const store = makeStore();
      store.openGraph('a', { commitHash: 'a1' });
      store.setCommitSelection('a', {
        activeHash: 'a2',
        selectedHashes: ['a1', 'a2'],
        anchorHash: 'a1',
      });

      store.clearCommitSelection('a');
      expect(store.getTask('a')).toMatchObject({
        active: 'graph',
        graphOpen: true,
        selectedCommitHash: null,
        selectedCommitHashes: [],
        selectionAnchorHash: null,
      });
    });

    it('never creates a task entry for a no-op transition', () => {
      const store = makeStore();
      let changes = 0;
      store.subscribe(() => {
        changes += 1;
      });

      store.openWorkingDiff('a');
      expect(changes).toBe(1);
      store.openWorkingDiff('a');
      expect(changes).toBe(1);
      store.activateCenterSurface('b', 'diff');
      expect(changes).toBe(1);
      expect(store.getSnapshot()).toEqual({ a: store.getTask('a') });
    });

    it('replaces the snapshot and notifies on every change', () => {
      const store = makeStore();
      const seen: unknown[] = [];
      const stop = store.subscribe(() => seen.push(store.getSnapshot()));

      store.openGraph('a', { commitHash: 'abc123' });
      store.closeCenterTab('a', 'graph');
      expect(seen).toHaveLength(2);
      expect(seen[0]).not.toBe(seen[1]);
      expect(store.getTask('a')).not.toBe(EMPTY_CENTER_STATE);
      expect(store.getTask('a')).toEqual(EMPTY_CENTER_STATE);

      stop();
      store.openWorkingDiff('a');
      expect(seen).toHaveLength(2);
    });

    it('defaults an unknown task and forgets a deleted one', () => {
      const store = makeStore();
      expect(store.getTask(null)).toBe(EMPTY_CENTER_STATE);
      expect(store.getTask('missing')).toBe(EMPTY_CENTER_STATE);

      store.openGraph('a', { ref: 'main' });
      store.forgetTaskCenter('a');
      expect(store.getSnapshot()).toEqual({});
      expect(store.getTask('a')).toBe(EMPTY_CENTER_STATE);
    });
  });

  describe('forget task views', () => {
    it('drops the git snapshot, the center state and the viewed revision together', () => {
      const center = createCenterTabsStore();
      const forgotten: string[] = [];
      const cleared: string[] = [];
      const git = {
        forgetTask(taskId: string) {
          forgotten.push(taskId);
        },
      };
      const files = {
        clear(taskId: string) {
          cleared.push(taskId);
        },
      };

      center.openGraph('task-a', { ref: 'nest/a' });
      center.openWorkingDiff('task-b');
      forgetTaskViews({ git, center, files }, 'task-a');

      expect(forgotten).toEqual(['task-a']);
      expect(cleared).toEqual(['task-a']);
      expect(center.getSnapshot()).not.toHaveProperty('task-a');
      // The other task keeps its own surface: only the removed one is dropped.
      expect(center.getTask('task-b').active).toBe('diff');
    });

    it('clears the cached conversation list of the removed task', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };
      const history = { clear: vi.fn() };

      forgetTaskViews({ git, center, files, history }, 'task-a');

      expect(history.clear).toHaveBeenCalledTimes(1);
      expect(history.clear).toHaveBeenCalledWith('task-a');
    });

    it('drops the drafts of the removed task', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };
      const drafts = { clearTask: vi.fn() };

      forgetTaskViews({ git, center, files, drafts }, 'task-a');

      expect(drafts.clearTask).toHaveBeenCalledTimes(1);
      expect(drafts.clearTask).toHaveBeenCalledWith('task-a');
    });

    it('drops the conflict drafts of the removed task', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };
      const conflicts = { forgetTask: vi.fn() };

      forgetTaskViews({ git, center, files, conflicts }, 'task-a');

      expect(conflicts.forgetTask).toHaveBeenCalledTimes(1);
      expect(conflicts.forgetTask).toHaveBeenCalledWith('task-a');
    });

    it('drops the diff cache of the removed task', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };
      const diffCache = { clearTask: vi.fn() };

      forgetTaskViews({ git, center, files, diffCache }, 'task-a');

      expect(diffCache.clearTask).toHaveBeenCalledTimes(1);
      expect(diffCache.clearTask).toHaveBeenCalledWith('task-a');
    });

    it('drops the right panel state of the removed task', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };
      const rightPanel = { forgetTask: vi.fn() };

      forgetTaskViews({ git, center, files, rightPanel }, 'task-a');

      expect(rightPanel.forgetTask).toHaveBeenCalledTimes(1);
      expect(rightPanel.forgetTask).toHaveBeenCalledWith('task-a');
    });

    it('works without a right panel target, so older callers keep their shape', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };

      expect(() => forgetTaskViews({ git, center, files }, 'task-a')).not.toThrow();
    });

    it('works without a history cache, so older callers keep their shape', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };

      expect(() => forgetTaskViews({ git, center, files }, 'task-a')).not.toThrow();
    });

    it('leaves the global query tabs alone when a task is removed', () => {
      const center = createCenterTabsStore();
      const git = { forgetTask: () => undefined };
      const files = { clear: () => undefined };
      const tabId = dbQueryTabs.open();
      dbTabs.patch(tabId, { connectionId: 'c1', database: 'shop' });
      try {
        forgetTaskViews({ git, center, files }, tabId);
        expect(dbQueryTabs.getSnapshot().order).toContain(tabId);
        expect(dbTabs.getTab(tabId).connectionId).toBe('c1');
      } finally {
        dbQueryTabs.close(tabId);
        dbTabs.closeTab(tabId);
      }
    });
  });
});
