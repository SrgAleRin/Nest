import { describe, expect, it, vi } from 'vitest';
import type { MoveDirection } from '../../sidebarMove';
import type { ContextMenuItem } from './ContextMenu';
import { buildMoveMenuItems } from './WorkspaceContextMenu';

/** Reads a menu entry as an action; a separator would fail the cast on purpose. */
function action(item: ContextMenuItem | undefined) {
  expect(item?.kind).not.toBe('separator');
  return item as Exclude<ContextMenuItem, { kind: 'separator' }>;
}

function deferredItems() {
  return buildMoveMenuItems({ canMoveUp: true, canMoveDown: true, onMove: () => undefined });
}

describe('buildMoveMenuItems', () => {
  it('returns exactly the two move items, up first', () => {
    const items = deferredItems();
    expect(items).toHaveLength(2);
    expect(items.map((item) => action(item).label)).toEqual(['Move up', 'Move down']);
  });

  it('offers a key hint for each direction', () => {
    const [up, down] = deferredItems();
    expect(action(up).shortcut).toBe('Alt+↑');
    expect(action(down).shortcut).toBe('Alt+↓');
  });

  it('enables both directions when the card may move both ways', () => {
    const [up, down] = deferredItems();
    expect(action(up).disabled).toBe(false);
    expect(action(down).disabled).toBe(false);
  });

  it('disables a blocked direction and keeps the other one enabled', () => {
    const [up, down] = buildMoveMenuItems({
      canMoveUp: false,
      canMoveDown: true,
      onMove: () => undefined,
    });
    expect(action(up).disabled).toBe(true);
    expect(action(down).disabled).toBe(false);

    const [upOnly] = buildMoveMenuItems({
      canMoveUp: true,
      canMoveDown: false,
      onMove: () => undefined,
    });
    expect(action(upOnly).disabled).toBe(false);
  });

  it('never reports disabled as undefined', () => {
    for (const item of buildMoveMenuItems({
      canMoveUp: false,
      canMoveDown: true,
      onMove: () => undefined,
    })) {
      expect(typeof action(item).disabled).toBe('boolean');
    }
  });

  it('moves with the direction of the item that was selected', () => {
    const calls: MoveDirection[] = [];
    const items = buildMoveMenuItems({
      canMoveUp: true,
      canMoveDown: true,
      onMove: (direction) => calls.push(direction),
    });
    const [up, down] = items;
    action(up).onSelect?.();
    action(down).onSelect?.();
    expect(calls).toEqual(['up', 'down']);
  });

  it('wires its callbacks to the returned items, not to a copy', () => {
    const onMove = vi.fn();
    const items = buildMoveMenuItems({ canMoveUp: true, canMoveDown: true, onMove });
    action(items[0]).onSelect?.();
    expect(onMove).toHaveBeenCalledWith('up');
    action(items[1]).onSelect?.();
    expect(onMove).toHaveBeenCalledWith('down');
    expect(onMove).toHaveBeenCalledTimes(2);
  });
});
