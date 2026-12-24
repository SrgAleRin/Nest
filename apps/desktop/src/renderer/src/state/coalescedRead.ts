/**
 * One read at a time per key, and the newest request wins.
 *
 * A request that arrives while a read of the same key is running is remembered
 * and run exactly once after the running read settles; the running read's own
 * result is always delivered by its own task. A request for another key starts
 * at once, next to the running one.
 */
export interface CoalescedRead {
  /** Runs `task` now, or once after the running read of `key` settles. */
  request(key: string, task: () => Promise<unknown>): void;
  /** True while a read of `key` is running. */
  busy(key: string): boolean;
}

interface Slot {
  running: boolean;
  next: (() => Promise<unknown>) | null;
}

export function createCoalescedRead(): CoalescedRead {
  const slots = new Map<string, Slot>();

  function slotOf(key: string): Slot {
    const existing = slots.get(key);
    if (existing !== undefined) return existing;
    const slot: Slot = { running: false, next: null };
    slots.set(key, slot);
    return slot;
  }

  async function drain(slot: Slot, first: () => Promise<unknown>): Promise<void> {
    let task: (() => Promise<unknown>) | null = first;
    while (task !== null) {
      slot.next = null;
      try {
        await task();
      } catch {
        // The task reports its own failures; one that throws must not stop the
        // follow-up read.
      }
      task = slot.next;
    }
    slot.running = false;
  }

  return {
    busy: (key) => slots.get(key)?.running === true,
    request(key, task) {
      const slot = slotOf(key);
      if (slot.running) {
        slot.next = task;
        return;
      }
      slot.running = true;
      void drain(slot, task);
    },
  };
}
