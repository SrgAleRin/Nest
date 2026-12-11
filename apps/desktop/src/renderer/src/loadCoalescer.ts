/**
 * Single-flight runner for a panel reload.
 *
 * The parent of a panel re-renders it on every git change, and each of those
 * bumps `refreshKey`, so a busy workspace asks for a reload many times per
 * second. Running each request would start one `files.list` per event, all of
 * them for the same listing. This helper keeps at most one step in flight,
 * remembers only the newest request that arrived while it ran, and starts
 * exactly one more step when it settles.
 *
 * It holds no React state: the caller passes a step and hears about busy
 * transitions, which keeps the queue testable without a DOM.
 */
export interface LoadCoalescer {
  /**
   * Runs `step` now when nothing is in flight. While a step runs, only the
   * newest requested step is remembered for afterwards; older ones are
   * dropped, so a storm of requests costs exactly one extra run.
   */
  request(step: () => Promise<void>): void;
  /**
   * Forgets the remembered step and stops the running queue from starting
   * another one. The step already in flight still settles and reports itself.
   */
  cancel(): void;
  /** True while a step runs or a remembered one is waiting. */
  busy(): boolean;
}

export interface LoadCoalescerOptions {
  /** Called with `true` when a run starts and `false` once the queue drains. */
  onBusyChange?: (busy: boolean) => void;
}

export function createLoadCoalescer(options: LoadCoalescerOptions = {}): LoadCoalescer {
  const { onBusyChange } = options;
  let inFlight = false;
  /** The newest step that arrived while another one ran, if any. */
  let queued: (() => Promise<void>) | null = null;
  /** Set by `cancel()`, cleared by the next `request()`, so a pump can drain. */
  let stopped = false;

  async function pump(first: () => Promise<void>): Promise<void> {
    inFlight = true;
    onBusyChange?.(true);
    let step: (() => Promise<void>) | null = first;
    while (step !== null) {
      try {
        await step();
      } catch {
        // A step reports its own failure to the panel. A rejected step must
        // not wedge the queue, so the loop keeps draining here.
      }
      if (stopped) {
        queued = null;
        break;
      }
      step = queued;
      queued = null;
    }
    inFlight = false;
    onBusyChange?.(false);
  }

  return {
    request(step) {
      // A later request revives a cancelled queue, so a remounting panel (React
      // runs its effects twice in development) still loads.
      stopped = false;
      if (inFlight) {
        queued = step;
        return;
      }
      void pump(step);
    },
    cancel() {
      stopped = true;
      queued = null;
    },
    busy() {
      return inFlight || queued !== null;
    },
  };
}
