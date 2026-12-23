import { describe, expect, it, vi } from 'vitest';
import type {
  PluginCommandState,
  PluginPanelState,
  PluginSlotSnapshot,
  PluginStatusBarItemState,
} from '@nest/shared';
import {
  EMPTY_PLUGIN_SNAPSHOT,
  createPluginSnapshotStore,
  pluginSnapshot,
  selectPluginCommands,
  selectPluginPanels,
  selectPluginSafeMode,
  selectPluginStatusBarItems,
} from './pluginSnapshot';

function panel(id: string, nodes: PluginPanelState['nodes'] = []): PluginPanelState {
  return {
    extensionId: 'demo',
    panelId: id,
    fullId: `demo/${id}`,
    title: id,
    nodes,
    loading: false,
    error: null,
  };
}

function item(id: string, text: string): PluginStatusBarItemState {
  return { extensionId: 'demo', itemId: id, fullId: `demo/${id}`, text };
}

function command(id: string): PluginCommandState {
  return { extensionId: 'demo', commandId: id, title: id };
}

function snapshotWith(overrides: Partial<PluginSlotSnapshot> = {}): PluginSlotSnapshot {
  return {
    safeMode: false,
    panels: [panel('one')],
    statusBarItems: [item('status', '42%')],
    commands: [command('refresh')],
    ...overrides,
  };
}

describe('pluginSnapshot store', () => {
  it('starts empty and notifies subscribers on set', () => {
    const store = createPluginSnapshotStore();
    expect(store.get()).toBe(EMPTY_PLUGIN_SNAPSHOT);

    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const next = snapshotWith();
    store.set(next);

    expect(store.get()).toBe(next);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.set(snapshotWith());
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('does not notify when the same snapshot object is stored again', () => {
    const store = createPluginSnapshotStore();
    const listener = vi.fn();
    store.subscribe(listener);
    const next = snapshotWith();

    store.set(next);
    store.set(next);

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('wakes a slice listener once for a set that changes its slice', () => {
    const store = createPluginSnapshotStore();
    const panels: PluginPanelState[] = [panel('one')];
    const statusItems: PluginStatusBarItemState[] = [item('status', '42%')];
    store.set(snapshotWith({ panels, statusBarItems: statusItems }));

    const onPanels = vi.fn();
    store.subscribeTo(selectPluginPanels, onPanels);

    // One set that replaces the panels: exactly one notification, never two.
    const nextPanels = [panel('two')];
    store.set(snapshotWith({ panels: nextPanels, statusBarItems: statusItems }));
    expect(onPanels).toHaveBeenCalledTimes(1);
    expect(store.read(selectPluginPanels)).toBe(nextPanels);
  });

  it('keeps a slice listener quiet when its slice keeps the same reference', () => {
    const store = createPluginSnapshotStore();
    const panels: PluginPanelState[] = [panel('one')];
    const statusItems: PluginStatusBarItemState[] = [item('status', '42%')];
    store.set(snapshotWith({ panels, statusBarItems: statusItems }));

    const onPanels = vi.fn();
    const onStatus = vi.fn();
    store.subscribeTo(selectPluginPanels, onPanels);
    store.subscribeTo(selectPluginStatusBarItems, onStatus);

    // A new status bar reading, the panels untouched: the panel slice stays
    // quiet while the status slice is told once.
    store.set(snapshotWith({ panels, statusBarItems: [item('status', '41%')] }));

    expect(onPanels).not.toHaveBeenCalled();
    expect(onStatus).toHaveBeenCalledTimes(1);
  });

  it('stops notifying a slice listener after it unsubscribes', () => {
    const store = createPluginSnapshotStore();
    const onStatus = vi.fn();
    const unsubscribe = store.subscribeTo(selectPluginStatusBarItems, onStatus);

    unsubscribe();
    store.set(snapshotWith({ statusBarItems: [item('status', '41%')] }));

    expect(onStatus).not.toHaveBeenCalled();
  });

  it('never notifies a safe-mode listener while the flag holds its value', () => {
    const store = createPluginSnapshotStore();
    const onSafeMode = vi.fn();
    store.subscribeTo(selectPluginSafeMode, onSafeMode);

    store.set(snapshotWith({ safeMode: false }));
    expect(onSafeMode).not.toHaveBeenCalled();

    store.set(snapshotWith({ safeMode: true }));
    expect(onSafeMode).toHaveBeenCalledTimes(1);
  });
});

describe('plugin snapshot selectors', () => {
  it('pick each slice out of the snapshot by reference', () => {
    const snapshot = snapshotWith();
    expect(selectPluginPanels(snapshot)).toBe(snapshot.panels);
    expect(selectPluginStatusBarItems(snapshot)).toBe(snapshot.statusBarItems);
    expect(selectPluginCommands(snapshot)).toBe(snapshot.commands);
    expect(selectPluginSafeMode(snapshot)).toBe(false);
    expect(selectPluginSafeMode({ ...snapshot, safeMode: true })).toBe(true);
  });

  it('return the very same reference for an unchanged slice of the singleton', () => {
    const panels = [panel('one')];
    pluginSnapshot.set(snapshotWith({ panels }));

    expect(selectPluginPanels(pluginSnapshot.get())).toBe(panels);
    expect(selectPluginPanels(pluginSnapshot.get())).toBe(selectPluginPanels(pluginSnapshot.get()));
  });
});
