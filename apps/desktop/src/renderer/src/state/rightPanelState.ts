import { useSyncExternalStore } from 'react';
import type { BranchSortMode, BranchViewMode } from '../branchesTree';

/**
 * Every way the right column can show a task. It lives here, outside React, so
 * the shell can point a task's panel at a tab and the panel reads the same
 * value on mount: switching task and back restores what the reader had open
 * without prop drilling and without writing anything to disk.
 */
export type BuiltInRightTab =
  'files' | 'source-control' | 'database' | 'sessions' | 'compare' | 'branches';
export type PluginRightTab = `plugin:${string}`;
export type RightTab = BuiltInRightTab | PluginRightTab;

export interface CompareViewState {
  base: string;
  head: string;
  /** The user picked a side by hand: a branch seed must not overwrite the pair. */
  touched: boolean;
  /** Bumped by an explicit `Compare with current` request, so the same pair applies again. */
  nonce: number;
}

export interface BranchesViewState {
  filter: string;
  view: BranchViewMode;
  sortMode: BranchSortMode;
  remoteOpen: boolean;
  localOpen: boolean;
  /** Collapsed folder keys, sorted and unique. A Set is not a snapshot value. */
  collapsed: readonly string[];
}

export interface TaskRightPanelState {
  tab: RightTab;
  compare: CompareViewState;
  branches: BranchesViewState;
}

/**
 * Stable default; `get` returns this very object for an unknown task and for a
 * column that was never pointed anywhere. Only a tab chosen with no workspace
 * selected replaces it.
 */
export const DEFAULT_TASK_RIGHT_PANEL: TaskRightPanelState = {
  tab: 'source-control',
  compare: { base: '', head: '', touched: false, nonce: 0 },
  branches: {
    filter: '',
    view: 'tree',
    sortMode: 'recent',
    remoteOpen: false,
    localOpen: true,
    collapsed: [],
  },
};

/**
 * The slot of a column with no workspace selected. It has no task to belong to,
 * but its tabs still work: installing a plugin in an empty window must open its
 * panel, and a task id is never the empty string.
 */
const NO_TASK_KEY = '';

/** The store slot of a column, whether or not a workspace is selected. */
function slotOf(taskId: string | null): string {
  return taskId ?? NO_TASK_KEY;
}

export interface RightPanelStore {
  subscribe(listener: () => void): () => void;
  get(taskId: string | null): TaskRightPanelState;
  setTab(taskId: string | null, tab: RightTab): void;
  setCompare(taskId: string, patch: Partial<Omit<CompareViewState, 'nonce'>>): void;
  /** `Compare with current`: applies the pair, marks it touched, bumps the nonce. Always notifies. */
  requestCompare(taskId: string, base: string, head: string): void;
  setBranches(taskId: string, patch: Partial<BranchesViewState>): void;
  forgetTask(taskId: string): void;
}

function sameCompare(left: CompareViewState, right: CompareViewState): boolean {
  return left.base === right.base && left.head === right.head && left.touched === right.touched;
}

function sameCollapsed(left: readonly string[], right: readonly string[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

function sameBranches(left: BranchesViewState, right: BranchesViewState): boolean {
  return (
    left.filter === right.filter &&
    left.view === right.view &&
    left.sortMode === right.sortMode &&
    left.remoteOpen === right.remoteOpen &&
    left.localOpen === right.localOpen &&
    sameCollapsed(left.collapsed, right.collapsed)
  );
}

export function createRightPanelStore(): RightPanelStore {
  /** Only tasks whose settings changed have an entry; the rest read the default. */
  let state: Readonly<Record<string, TaskRightPanelState>> = {};
  const listeners = new Set<() => void>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function current(taskId: string | null): TaskRightPanelState {
    return state[slotOf(taskId)] ?? DEFAULT_TASK_RIGHT_PANEL;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get(taskId) {
      return current(taskId);
    },
    setTab(taskId, tab) {
      const key = slotOf(taskId);
      const base = current(taskId);
      if (base.tab === tab) return;
      // Only this task's object is replaced; the others keep their identity for
      // `useSyncExternalStore`, which compares snapshots by reference.
      state = { ...state, [key]: { ...base, tab } };
      emit();
    },
    setCompare(taskId, patch) {
      const base = current(taskId);
      const compare: CompareViewState = { ...base.compare, ...patch };
      if (sameCompare(base.compare, compare)) return;
      state = { ...state, [taskId]: { ...base, compare } };
      emit();
    },
    requestCompare(taskId, baseRef, head) {
      const base = current(taskId);
      // The nonce always moves, so the same pair applies again even when the
      // base and head did not change; this is why the call always notifies.
      const compare: CompareViewState = {
        base: baseRef,
        head,
        touched: true,
        nonce: base.compare.nonce + 1,
      };
      state = { ...state, [taskId]: { ...base, compare } };
      emit();
    },
    setBranches(taskId, patch) {
      const base = current(taskId);
      const branches: BranchesViewState = { ...base.branches, ...patch };
      if (sameBranches(base.branches, branches)) return;
      state = { ...state, [taskId]: { ...base, branches } };
      emit();
    },
    forgetTask(taskId) {
      if (!(taskId in state)) return;
      const next: Record<string, TaskRightPanelState> = { ...state };
      delete next[taskId];
      state = next;
      emit();
    },
  };
}

/** The one store the right panel and the shell share. */
export const rightPanelStore = createRightPanelStore();

/** Facade for call sites that only write. */
export const rightPanelActions = {
  setTab(taskId: string | null, tab: RightTab): void {
    rightPanelStore.setTab(taskId, tab);
  },
  setCompare(taskId: string, patch: Partial<Omit<CompareViewState, 'nonce'>>): void {
    rightPanelStore.setCompare(taskId, patch);
  },
  requestCompare(taskId: string, base: string, head: string): void {
    rightPanelStore.requestCompare(taskId, base, head);
  },
  setBranches(taskId: string, patch: Partial<BranchesViewState>): void {
    rightPanelStore.setBranches(taskId, patch);
  },
  forgetTask(taskId: string): void {
    rightPanelStore.forgetTask(taskId);
  },
};

/** The task's right panel state; a stable reference between changes. */
export function useTaskRightPanel(taskId: string | null): TaskRightPanelState {
  const snapshot = () => rightPanelStore.get(taskId);
  return useSyncExternalStore(rightPanelStore.subscribe, snapshot, snapshot);
}

/**
 * Only the section of a task's panel. A string snapshot, so the shell wakes for
 * a tab change and for nothing else.
 */
export function useTaskRightTab(taskId: string | null): RightTab {
  const snapshot = () => rightPanelStore.get(taskId).tab;
  return useSyncExternalStore(rightPanelStore.subscribe, snapshot, snapshot);
}
