import { describe, expect, it } from 'vitest';
import { createCoalescedRead } from './coalescedRead';

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets queued microtasks (the `await` inside the drain loop) run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('createCoalescedRead', () => {
  it('runs the first request at once and reports busy until it settles', async () => {
    const read = createCoalescedRead();
    const gate = deferred();
    let calls = 0;

    read.request('a', () => {
      calls += 1;
      return gate.promise;
    });

    expect(calls).toBe(1);
    expect(read.busy('a')).toBe(true);

    gate.resolve();
    await settle();

    expect(read.busy('a')).toBe(false);
  });

  it('runs one follow-up after the running read settles, never next to it', async () => {
    const read = createCoalescedRead();
    const first = deferred();
    const second = deferred();
    const events: string[] = [];

    read.request('a', () => {
      events.push('first:start');
      return first.promise.then(() => {
        events.push('first:end');
      });
    });
    read.request('a', () => {
      events.push('second:start');
      return second.promise;
    });

    expect(events).toEqual(['first:start']);

    first.resolve();
    await settle();

    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
    expect(read.busy('a')).toBe(true);

    second.resolve();
    await settle();

    expect(read.busy('a')).toBe(false);
    expect(events.filter((event) => event === 'second:start')).toHaveLength(1);
  });

  it('keeps only the newest of several queued requests', async () => {
    const read = createCoalescedRead();
    const first = deferred();
    const last = deferred();
    const ran: string[] = [];

    read.request('a', () => {
      ran.push('first');
      return first.promise;
    });
    read.request('a', () => {
      ran.push('queued-1');
      return Promise.resolve();
    });
    read.request('a', () => {
      ran.push('queued-2');
      return Promise.resolve();
    });
    read.request('a', () => {
      ran.push('last');
      return last.promise;
    });

    expect(ran).toEqual(['first']);

    first.resolve();
    await settle();

    expect(ran).toEqual(['first', 'last']);

    last.resolve();
    await settle();

    expect(ran).toEqual(['first', 'last']);
    expect(read.busy('a')).toBe(false);
  });

  it('runs another key immediately, side by side with the pending one', async () => {
    const read = createCoalescedRead();
    const first = deferred();
    const other = deferred();
    const ran: string[] = [];

    read.request('a', () => {
      ran.push('a');
      return first.promise;
    });
    read.request('b', () => {
      ran.push('b');
      return other.promise;
    });

    expect(ran).toEqual(['a', 'b']);
    expect(read.busy('a')).toBe(true);
    expect(read.busy('b')).toBe(true);

    first.resolve();
    await settle();

    expect(read.busy('a')).toBe(false);
    expect(read.busy('b')).toBe(true);

    other.resolve();
    await settle();

    expect(read.busy('b')).toBe(false);
  });

  it('runs the queued follow-up after the running task rejects', async () => {
    const read = createCoalescedRead();
    const first = deferred();
    const ran: string[] = [];

    read.request('a', () => {
      ran.push('first');
      return first.promise;
    });
    read.request('a', () => {
      ran.push('second');
      return Promise.resolve();
    });

    first.reject(new Error('boom'));
    await settle();

    expect(ran).toEqual(['first', 'second']);
    expect(read.busy('a')).toBe(false);
  });

  it('runs a new request at once after everything settled', async () => {
    const read = createCoalescedRead();
    const first = deferred();
    const later = deferred();
    const ran: string[] = [];

    read.request('a', () => {
      ran.push('first');
      return first.promise;
    });
    read.request('a', () => {
      ran.push('second');
      return Promise.resolve();
    });

    first.resolve();
    await settle();

    expect(ran).toEqual(['first', 'second']);
    expect(read.busy('a')).toBe(false);

    read.request('a', () => {
      ran.push('third');
      return later.promise;
    });

    expect(ran).toEqual(['first', 'second', 'third']);
    expect(read.busy('a')).toBe(true);

    later.resolve();
    await settle();

    expect(read.busy('a')).toBe(false);
  });
});
