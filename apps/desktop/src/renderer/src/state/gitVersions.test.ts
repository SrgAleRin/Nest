import { describe, expect, it, vi } from 'vitest';
import { createTaskVersionStore } from './gitVersions';

describe('createTaskVersionStore', () => {
  it('counts each task on its own', () => {
    const store = createTaskVersionStore();
    expect(store.get('task-a')).toBe(0);

    expect(store.bump('task-a')).toBe(1);
    expect(store.bump('task-a')).toBe(2);
    expect(store.bump('task-b')).toBe(1);

    expect(store.get('task-a')).toBe(2);
    expect(store.get('task-b')).toBe(1);
    expect(store.get('task-c')).toBe(0);
  });

  it('wakes only the listeners of the bumped task', () => {
    const store = createTaskVersionStore();
    const onA = vi.fn();
    const onB = vi.fn();
    store.subscribe('task-a', onA);
    store.subscribe('task-b', onB);

    store.bump('task-b');

    expect(onA).not.toHaveBeenCalled();
    expect(onB).toHaveBeenCalledTimes(1);
  });

  it('reads the bumped version when a listener moves to the other task', () => {
    const store = createTaskVersionStore();
    store.bump('task-b');
    store.bump('task-b');
    const listener = vi.fn();

    // Switching tasks is a re-subscribe, and the first read must already carry
    // what happened while nobody was listening.
    const unsubscribe = store.subscribe('task-b', listener);
    expect(store.get('task-b')).toBe(2);

    store.bump('task-b');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get('task-b')).toBe(3);

    unsubscribe();
    store.bump('task-b');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('drops an unsubscribed listener so the task map does not leak', () => {
    const store = createTaskVersionStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe('task-a', listener);

    unsubscribe();
    store.bump('task-a');

    expect(listener).not.toHaveBeenCalled();
  });

  it('forgets a removed task without touching the others', () => {
    const store = createTaskVersionStore();
    store.bump('task-a');
    store.bump('task-a');
    store.bump('task-b');

    store.forget('task-a');

    // The forgotten task starts over like a task that never changed.
    expect(store.get('task-a')).toBe(0);
    expect(store.get('task-b')).toBe(1);
    expect(store.bump('task-a')).toBe(1);
  });

  it('wakes a listener still bound to the forgotten task so it sees the reset', () => {
    const store = createTaskVersionStore();
    const onA = vi.fn();
    store.subscribe('task-a', onA);
    store.bump('task-a');

    store.forget('task-a');

    expect(onA).toHaveBeenCalledTimes(2);
    expect(store.get('task-a')).toBe(0);
  });
});
