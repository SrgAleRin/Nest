import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_TASK_RIGHT_PANEL,
  createRightPanelStore,
  rightPanelActions,
  rightPanelStore,
  useTaskRightTab,
  type TaskRightPanelState,
} from './rightPanelState';

describe('right panel state', () => {
  it('returns the stable default for null and unknown tasks', () => {
    const store = createRightPanelStore();
    expect(store.get(null)).toBe(DEFAULT_TASK_RIGHT_PANEL);
    expect(store.get('unknown')).toBe(DEFAULT_TASK_RIGHT_PANEL);
    expect(DEFAULT_TASK_RIGHT_PANEL).toEqual({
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
    });
  });

  it('keeps the tab, compare pair and branches view isolated per task', () => {
    const store = createRightPanelStore();
    store.setTab('a', 'branches');
    store.setCompare('a', { base: 'main', head: 'feat' });
    store.setBranches('a', { filter: 'fix', view: 'list' });

    expect(store.get('b')).toBe(DEFAULT_TASK_RIGHT_PANEL);
    expect(store.get('b').tab).toBe('source-control');
    expect(store.get('b').compare).toEqual({ base: '', head: '', touched: false, nonce: 0 });
    expect(store.get('b').branches.filter).toBe('');

    store.setTab('b', 'files');
    expect(store.get('a').tab).toBe('branches');
    expect(store.get('b').tab).toBe('files');
  });

  it('keeps the object of an untouched task identical when another task changes', () => {
    const store = createRightPanelStore();
    store.setTab('a', 'sessions');
    const before = store.get('a');
    store.setTab('b', 'compare');
    expect(store.get('a')).toBe(before);
  });

  it('opens a tab in a column that has no workspace selected', () => {
    const store = createRightPanelStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.setTab(null, 'plugin:hello-panel/hello');
    expect(store.get(null).tab).toBe('plugin:hello-panel/hello');
    expect(listener).toHaveBeenCalledTimes(1);

    // The slot belongs to the empty column alone: a task keeps its own tab.
    expect(store.get('a')).toBe(DEFAULT_TASK_RIGHT_PANEL);
    expect(store.get(null).compare).toEqual(DEFAULT_TASK_RIGHT_PANEL.compare);
  });

  it('does not notify or replace the object on a no-op mutation', () => {
    const store = createRightPanelStore();
    store.setTab('a', 'files');
    const before = store.get('a');
    const listener = vi.fn();
    store.subscribe(listener);

    store.setTab('a', 'files');
    store.setCompare('a', {});
    store.setBranches('a', { collapsed: [] });

    expect(listener).not.toHaveBeenCalled();
    expect(store.get('a')).toBe(before);
  });

  it('merges setCompare without touching the nonce', () => {
    const store = createRightPanelStore();
    store.setCompare('a', { base: 'main', head: 'feat', touched: true });
    const state = store.get('a');
    expect(state.compare).toEqual({ base: 'main', head: 'feat', touched: true, nonce: 0 });
  });

  it('bumps the nonce, marks touched and always notifies on requestCompare', () => {
    const store = createRightPanelStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.requestCompare('a', 'main', 'feat');
    expect(store.get('a').compare).toEqual({ base: 'main', head: 'feat', touched: true, nonce: 1 });
    expect(listener).toHaveBeenCalledTimes(1);

    // The same pair again still moves the nonce and wakes listeners.
    store.requestCompare('a', 'main', 'feat');
    expect(store.get('a').compare.nonce).toBe(2);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('drops an entry on forgetTask, notifying once, and silently ignores unknown tasks', () => {
    const store = createRightPanelStore();
    store.setTab('a', 'branches');
    const listener = vi.fn();
    store.subscribe(listener);

    store.forgetTask('a');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get('a')).toBe(DEFAULT_TASK_RIGHT_PANEL);

    store.forgetTask('a');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('writes through rightPanelActions into the shared store', () => {
    const taskId = 'actions-task';
    rightPanelActions.setTab(taskId, 'branches');
    rightPanelActions.setCompare(taskId, { base: 'main', head: 'feat', touched: true });
    rightPanelActions.setBranches(taskId, { filter: 'x', view: 'list' });
    rightPanelActions.requestCompare(taskId, 'dev', 'next');

    const state: TaskRightPanelState = rightPanelStore.get(taskId);
    expect(state.tab).toBe('branches');
    expect(state.compare).toEqual({ base: 'dev', head: 'next', touched: true, nonce: 1 });
    expect(state.branches.filter).toBe('x');
    expect(state.branches.view).toBe('list');

    rightPanelActions.forgetTask(taskId);
    expect(rightPanelStore.get(taskId)).toBe(DEFAULT_TASK_RIGHT_PANEL);
  });
});

/**
 * The renderer tests run in a node environment, so the two hooks are checked as
 * markup. This probe prints the section a task resolves to and nothing else,
 * which is exactly what the shell subscribes to.
 */
function SectionProbe({ taskId }: { taskId: string | null }) {
  return createElement('span', null, useTaskRightTab(taskId));
}

function printSections(first: string, second: string): string {
  return renderToStaticMarkup(
    createElement(
      'div',
      null,
      createElement(SectionProbe, { taskId: first, key: 'first' }),
      createElement(SectionProbe, { taskId: second, key: 'second' }),
    ),
  );
}

describe('useTaskRightTab', () => {
  const FIRST = 'section-task-a';
  const SECOND = 'section-task-b';

  it('prints each task its own section and ignores the compare and branches slices', () => {
    rightPanelActions.forgetTask(FIRST);
    rightPanelActions.forgetTask(SECOND);

    // No entry yet: both tasks read the same default section.
    expect(printSections(FIRST, SECOND)).toBe(
      '<div><span>source-control</span><span>source-control</span></div>',
    );

    rightPanelActions.setTab(SECOND, 'files');
    expect(printSections(FIRST, SECOND)).toBe(
      '<div><span>source-control</span><span>files</span></div>',
    );

    const before = printSections(FIRST, SECOND);
    // The panels write these on every keystroke; the shell must not move.
    rightPanelActions.setCompare(FIRST, { base: 'main', head: 'feat', touched: true });
    rightPanelActions.setBranches(FIRST, { filter: 'typed', view: 'list', localOpen: false });
    rightPanelActions.requestCompare(FIRST, 'dev', 'next');
    expect(printSections(FIRST, SECOND)).toBe(before);

    rightPanelActions.setTab(FIRST, 'branches');
    expect(printSections(FIRST, SECOND)).toBe(
      '<div><span>branches</span><span>files</span></div>',
    );

    rightPanelActions.forgetTask(FIRST);
    rightPanelActions.forgetTask(SECOND);
  });
});
