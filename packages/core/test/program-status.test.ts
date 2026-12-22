import { describe, expect, it } from 'vitest';
import { ProgramStatusTracker, type ProgramStatusEvent } from '../src/harness/programStatus.js';

/** Feeds the chunks in order and returns the events the last one produced. */
function feed(tracker: ProgramStatusTracker, ...chunks: string[]): ProgramStatusEvent[] {
  let events: ProgramStatusEvent[] = [];
  for (const chunk of chunks) events = tracker.push(chunk);
  return events;
}

describe('Program Status Protocol (OSC 7501)', () => {
  it('reads a working report', () => {
    const tracker = new ProgramStatusTracker();
    const events = feed(tracker, '\x1b]7501;state=working:app=pi\x1b\\');

    expect(events).toEqual([{ type: 'report', summary: 'working' }]);
    expect(tracker.summary()).toBe('working');
    expect(tracker.hasRecords()).toBe(true);
  });

  it('reads a blocked report with its kind', () => {
    const tracker = new ProgramStatusTracker();
    const events = feed(tracker, '\x1b]7501;state=blocked:kind=permission:msg=QVNL\x1b\\');

    expect(events).toEqual([{ type: 'report', summary: 'blocked' }]);
    expect(tracker.summary()).toBe('blocked');
  });

  it('accepts a BEL terminator', () => {
    const tracker = new ProgramStatusTracker();
    const events = feed(tracker, '\x1b]7501;state=working\x07');

    expect(events).toEqual([{ type: 'report', summary: 'working' }]);
    expect(tracker.summary()).toBe('working');
  });

  it('parses a report split over two chunks', () => {
    const tracker = new ProgramStatusTracker();
    expect(feed(tracker, '\x1b]7501;state=bloc')).toEqual([]);
    const events = feed(tracker, 'ked:kind=question\x1b\\');

    expect(events).toEqual([{ type: 'report', summary: 'blocked' }]);
    expect(tracker.summary()).toBe('blocked');
  });

  it('reports the feature detection query', () => {
    const tracker = new ProgramStatusTracker();
    const events = feed(tracker, '\x1b]7501;?\x1b\\');

    expect(events).toEqual([{ type: 'query' }]);
    expect(tracker.hasRecords()).toBe(false);
  });

  it('ignores a report without a known state', () => {
    const tracker = new ProgramStatusTracker();

    expect(feed(tracker, '\x1b]7501;state=sleeping\x1b\\')).toEqual([]);
    expect(feed(tracker, '\x1b]7501;kind=permission\x1b\\')).toEqual([]);
    expect(tracker.hasRecords()).toBe(false);
  });

  it('keeps the valid pairs of a report with a malformed pair', () => {
    const tracker = new ProgramStatusTracker();
    const events = feed(tracker, '\x1b]7501;state=working:broken:app=pi\x1b\\');

    expect(events).toEqual([{ type: 'report', summary: 'working' }]);
    expect(tracker.summary()).toBe('working');
  });

  it('lets a blocked child record outrank a working root', () => {
    const tracker = new ProgramStatusTracker();

    expect(feed(tracker, '\x1b]7501;state=working\x1b\\')).toEqual([
      { type: 'report', summary: 'working' },
    ]);
    expect(feed(tracker, '\x1b]7501;state=blocked:id=worker/1\x1b\\')).toEqual([
      { type: 'report', summary: 'blocked' },
    ]);
    expect(tracker.summary()).toBe('blocked');

    expect(feed(tracker, '\x1b]7501;state=clear:id=worker/1\x1b\\')).toEqual([
      { type: 'report', summary: 'working' },
    ]);
    expect(tracker.summary()).toBe('working');

    expect(feed(tracker, '\x1b]7501;state=clear\x1b\\')).toEqual([
      { type: 'report', summary: 'none' },
    ]);
    expect(tracker.summary()).toBe('none');
    expect(tracker.hasRecords()).toBe(false);
  });

  it('ignores a report with an invalid id', () => {
    const tracker = new ProgramStatusTracker();

    expect(feed(tracker, '\x1b]7501;state=blocked:id=bad id!\x1b\\')).toEqual([]);
    expect(tracker.hasRecords()).toBe(false);
  });

  it('discards an oversized report and recovers', () => {
    const tracker = new ProgramStatusTracker();
    const oversized = `\x1b]7501;state=working:${'x'.repeat(5000)}\x1b\\`;

    expect(feed(tracker, oversized)).toEqual([]);
    expect(tracker.hasRecords()).toBe(false);
    expect(feed(tracker, '\x1b]7501;state=working\x1b\\')).toEqual([
      { type: 'report', summary: 'working' },
    ]);
    expect(tracker.summary()).toBe('working');
  });

  it('treats done as a completed turn and idle and error as rest', () => {
    const tracker = new ProgramStatusTracker();

    expect(feed(tracker, '\x1b]7501;state=done\x1b\\')).toEqual([
      { type: 'report', summary: 'done' },
    ]);
    expect(tracker.summary()).toBe('done');

    for (const state of ['idle', 'error']) {
      expect(feed(tracker, `\x1b]7501;state=${state}\x1b\\`)).toEqual([
        { type: 'report', summary: 'rest' },
      ]);
      expect(tracker.summary()).toBe('rest');
    }
  });

  it('ignores other OSC sequences', () => {
    const tracker = new ProgramStatusTracker();

    expect(feed(tracker, '\x1b]0;title\x07')).toEqual([]);
    expect(tracker.hasRecords()).toBe(false);
  });
});
