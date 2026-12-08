import { describe, expect, it } from 'vitest';
import { finishRemoval, isRemoving, startRemoval, type TaskRemovals } from './taskRemovals';

describe('taskRemovals', () => {
  it('marks a task as being removed', () => {
    const removals: TaskRemovals = {};
    const next = startRemoval(removals, 't1');
    expect(isRemoving(next, 't1')).toBe(true);
    expect(next).toEqual({ t1: true });
  });

  it('returns the same object when the task is already being removed', () => {
    const removals = startRemoval({}, 't1');
    expect(startRemoval(removals, 't1')).toBe(removals);
  });

  it('clears a removal that finished', () => {
    const removals = startRemoval({}, 't1');
    const next = finishRemoval(removals, 't1');
    expect(isRemoving(next, 't1')).toBe(false);
    expect(next).toEqual({});
  });

  it('returns the same object when the task is not being removed', () => {
    const removals: TaskRemovals = { t2: true };
    expect(finishRemoval(removals, 't1')).toBe(removals);
  });

  it('reports false for a task that is not being removed', () => {
    expect(isRemoving({}, 't1')).toBe(false);
  });

  it('never mutates its input', () => {
    const removals: TaskRemovals = {};
    const started = startRemoval(removals, 't1');
    expect(removals).toEqual({});
    expect(started).not.toBe(removals);
    const finished = finishRemoval(started, 't1');
    expect(started).toEqual({ t1: true });
    expect(finished).toEqual({});
  });
});
