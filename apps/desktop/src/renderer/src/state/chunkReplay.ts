/**
 * Replaying a large terminal payload without blocking the frame.
 *
 * A remounted terminal writes its whole scrollback back into xterm. One huge
 * `write` call keeps the main thread busy for the whole payload; splitting it
 * into slices spread over animation frames lets the UI paint in between.
 *
 * The slices are ordered and lossless: chunk boundaries never split a UTF-16
 * surrogate pair, and the returned cancel function stops every chunk that is
 * still scheduled, so a disposed terminal is never written to.
 */

/** One screenful-sized slice: big enough to be cheap, small enough to yield. */
const DEFAULT_CHUNK_SIZE = 32 * 1024;

const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;

/**
 * Runs `callback` on the next frame, or on the next macrotask where frames do
 * not exist (Node, tests). Returns the canceller for that one callback.
 */
function scheduleChunk(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const frame = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(frame);
  }
  const timer = setTimeout(callback, 0);
  return () => clearTimeout(timer);
}

/** End of the slice that starts at `start`, never inside a surrogate pair. */
function sliceEnd(data: string, start: number, chunkSize: number): number {
  const end = Math.min(start + chunkSize, data.length);
  if (end >= data.length) return data.length;
  const last = data.charCodeAt(end - 1);
  // A high surrogate at the boundary owns the unit after it: keep the pair whole.
  if (last >= HIGH_SURROGATE_START && last <= HIGH_SURROGATE_END) return end + 1;
  return end;
}

/**
 * Writes `data` through `write`, one slice per frame for a large payload.
 * A payload that fits in one slice is written synchronously, so the common
 * case costs nothing. The returned function cancels the pending slices.
 */
export function replayTerminal(
  write: (chunk: string) => void,
  data: string,
  chunkSize = DEFAULT_CHUNK_SIZE,
): () => void {
  if (chunkSize <= 0 || data.length <= chunkSize) {
    write(data);
    return () => {};
  }

  let offset = 0;
  let cancelled = false;
  let cancelScheduled: (() => void) | null = null;

  const step = (): void => {
    cancelScheduled = null;
    if (cancelled) return;
    const start = offset;
    const end = sliceEnd(data, start, chunkSize);
    offset = end;
    write(data.slice(start, end));
    if (offset < data.length) cancelScheduled = scheduleChunk(step);
  };

  step();

  return () => {
    cancelled = true;
    cancelScheduled?.();
    cancelScheduled = null;
  };
}
