import { useCallback, useSyncExternalStore } from 'react';
import type {
  PluginCommandState,
  PluginPanelState,
  PluginSlotSnapshot,
  PluginStatusBarItemState,
} from '@nest/shared';

/**
 * The plugin slots the host offers, held outside React.
 *
 * `App` used to keep the whole snapshot in state, so a status bar tick that
 * changed one reading re-rendered the entire shell, the right column and every
 * panel table. Here the snapshot lives in a tiny external store and each
 * consumer subscribes to one slice: a panel list that did not change identity
 * never wakes its readers.
 */

/** The empty slots: what the store holds before the host answers and after a failure. */
export const EMPTY_PLUGIN_SNAPSHOT: PluginSlotSnapshot = {
  safeMode: false,
  panels: [],
  statusBarItems: [],
  commands: [],
};

/** Reads one slice out of a snapshot. Pure, so it is testable without React. */
export type PluginSnapshotSelector<T> = (snapshot: PluginSlotSnapshot) => T;

export function selectPluginPanels(snapshot: PluginSlotSnapshot): readonly PluginPanelState[] {
  return snapshot.panels;
}

export function selectPluginStatusBarItems(
  snapshot: PluginSlotSnapshot,
): readonly PluginStatusBarItemState[] {
  return snapshot.statusBarItems;
}

export function selectPluginCommands(snapshot: PluginSlotSnapshot): readonly PluginCommandState[] {
  return snapshot.commands;
}

export function selectPluginSafeMode(snapshot: PluginSlotSnapshot): boolean {
  return snapshot.safeMode;
}

interface SliceSubscription {
  selector: PluginSnapshotSelector<unknown>;
  listener: () => void;
  /** The selected value the listener last saw; compared by identity. */
  value: unknown;
}

export interface PluginSnapshotStore {
  /** The current slots; one stable reference until `set` stores another. */
  get(): PluginSlotSnapshot;
  /** Stores a new snapshot and notifies the whole-store and slice listeners. */
  set(snapshot: PluginSlotSnapshot): void;
  /** Calls `listener` after every `set` that stores a different snapshot. */
  subscribe(listener: () => void): () => void;
  /**
   * Subscribes to one slice: `listener` runs after a `set` only when the value
   * `selector` picks changed identity, so an unchanged slice stays quiet.
   */
  subscribeTo<T>(selector: PluginSnapshotSelector<T>, listener: () => void): () => void;
  /** Reads the slice `selector` picks out of the current snapshot. */
  read<T>(selector: PluginSnapshotSelector<T>): T;
}

export function createPluginSnapshotStore(
  initial: PluginSlotSnapshot = EMPTY_PLUGIN_SNAPSHOT,
): PluginSnapshotStore {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const slices = new Set<SliceSubscription>();

  function get(): PluginSlotSnapshot {
    return snapshot;
  }

  function set(next: PluginSlotSnapshot): void {
    if (next === snapshot) return;
    snapshot = next;
    for (const listener of [...listeners]) listener();
    for (const slice of [...slices]) {
      const value = slice.selector(snapshot);
      if (Object.is(value, slice.value)) continue;
      slice.value = value;
      slice.listener();
    }
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function subscribeTo<T>(selector: PluginSnapshotSelector<T>, listener: () => void): () => void {
    const slice: SliceSubscription = {
      selector: selector as PluginSnapshotSelector<unknown>,
      listener,
      value: selector(snapshot),
    };
    slices.add(slice);
    return () => {
      slices.delete(slice);
    };
  }

  function read<T>(selector: PluginSnapshotSelector<T>): T {
    return selector(snapshot);
  }

  return { get, set, subscribe, subscribeTo, read };
}

/** The renderer-wide plugin slots. */
export const pluginSnapshot = createPluginSnapshotStore();

function usePluginSlice<T>(selector: PluginSnapshotSelector<T>): T {
  // Both the selectors and the store are module-level constants, so the
  // subscribe and read callbacks keep one identity across renders and React
  // does not resubscribe on every render.
  const subscribe = useCallback(
    (listener: () => void) => pluginSnapshot.subscribeTo(selector, listener),
    [selector],
  );
  const getSnapshot = useCallback(() => pluginSnapshot.read(selector), [selector]);
  // The third argument keeps static renders (`renderToStaticMarkup`) safe.
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** The panels the host currently offers; same reference while unchanged. */
export function usePluginPanels(): readonly PluginPanelState[] {
  return usePluginSlice(selectPluginPanels);
}

/** The plugin status bar items; same reference while unchanged. */
export function usePluginStatusBarItems(): readonly PluginStatusBarItemState[] {
  return usePluginSlice(selectPluginStatusBarItems);
}

/** The plugin commands the palette may run; same reference while unchanged. */
export function usePluginCommands(): readonly PluginCommandState[] {
  return usePluginSlice(selectPluginCommands);
}

/** True when the host faulted; a boolean, so it only re-renders on a flip. */
export function usePluginSafeMode(): boolean {
  return usePluginSlice(selectPluginSafeMode);
}
