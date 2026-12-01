import { afterEach, describe, expect, it, vi } from 'vitest';
import { replayTerminal } from './chunkReplay';

/** Collects what the replay hands to xterm. */
function recorder(): { chunks: string[]; write: (chunk: string) => void } {
  const chunks: string[] = [];
  return { chunks, write: (chunk) => chunks.push(chunk) };
}

function isLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

describe('replayTerminal', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes a small payload synchronously in one call', () => {
    const { chunks, write } = recorder();

    replayTerminal(write, 'hello');

    expect(chunks).toEqual(['hello']);
  });

  it('splits a large payload into ordered chunks', async () => {
    vi.useFakeTimers();
    const { chunks, write } = recorder();
    const data = 'abcdefghij'.repeat(10_000);

    replayTerminal(write, data, 32 * 1024);
    // The first chunk is written at once, the rest waits for a frame.
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toHaveLength(32 * 1024);

    await vi.runAllTimersAsync();
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(data);
  });

  it('never splits a surrogate pair at a chunk boundary', async () => {
    vi.useFakeTimers();
    const { chunks, write } = recorder();
    // 'a' + a two-unit pair + 'b': a 2-unit chunk would cut the pair in half.
    const data = `a\u{1f600}b\u{1f600}c`;

    replayTerminal(write, data, 2);
    await vi.runAllTimersAsync();

    expect(chunks.join('')).toBe(data);
    for (const chunk of chunks) expect(isLoneSurrogate(chunk)).toBe(false);
  });

  it('stops the pending chunks when cancelled', async () => {
    vi.useFakeTimers();
    const { chunks, write } = recorder();
    const data = 'x'.repeat(100);

    const cancel = replayTerminal(write, data, 10);
    expect(chunks).toHaveLength(1);

    cancel();
    await vi.runAllTimersAsync();

    expect(chunks).toHaveLength(1);
  });
});
