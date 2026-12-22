import { describe, expect, it } from 'vitest';
import { mapLimited } from './map-limited.js';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('mapLimited', () => {
  it('keeps input order for an async run', async () => {
    const results = await mapLimited([30, 10, 20, 0], 2, async (delay) => {
      await new Promise((done) => setTimeout(done, delay));
      return `${delay}`;
    });

    expect(results).toEqual(['30', '10', '20', '0']);
  });

  it('never runs more than the limit at once', async () => {
    const items = Array.from({ length: 12 }, (_, index) => index);
    const gates = items.map(() => deferred<number>());
    let inFlight = 0;
    let peak = 0;

    const pending = mapLimited(items, 3, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      const value = await gates[item]!.promise;
      inFlight -= 1;
      return value;
    });

    // Let every worker reach its first gate before releasing anything.
    await new Promise((done) => setTimeout(done, 0));
    expect(inFlight).toBe(3);
    for (const gate of gates) {
      gate.resolve(0);
      await new Promise((done) => setTimeout(done, 0));
      expect(inFlight).toBeLessThanOrEqual(3);
    }

    expect(await pending).toHaveLength(items.length);
    expect(peak).toBe(3);
  });

  it('resolves an empty input to an empty list', async () => {
    expect(await mapLimited([], 4, async () => 1)).toEqual([]);
  });

  it('rejects when one item rejects', async () => {
    const run = mapLimited([1, 2, 3], 2, async (item) => {
      if (item === 2) throw new Error('boom');
      return item;
    });

    await expect(run).rejects.toThrow('boom');
  });
});
