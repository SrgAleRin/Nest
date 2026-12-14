import { describe, expect, it } from 'vitest';
import { manualMoveKey } from '../Sidebar';

function key(
  value: string,
  modifiers: { alt?: boolean; ctrl?: boolean; meta?: boolean } = {},
): Parameters<typeof manualMoveKey>[0] {
  return {
    key: value,
    altKey: modifiers.alt ?? false,
    ctrlKey: modifiers.ctrl ?? false,
    metaKey: modifiers.meta ?? false,
  };
}

describe('manualMoveKey', () => {
  it('moves up on Alt+ArrowUp', () => {
    expect(manualMoveKey(key('ArrowUp', { alt: true }))).toBe('up');
  });

  it('moves down on Alt+ArrowDown', () => {
    expect(manualMoveKey(key('ArrowDown', { alt: true }))).toBe('down');
  });

  it('ignores plain arrows, which only move the focus', () => {
    expect(manualMoveKey(key('ArrowUp'))).toBeNull();
    expect(manualMoveKey(key('ArrowDown'))).toBeNull();
  });

  it('ignores horizontal arrows even with Alt', () => {
    expect(manualMoveKey(key('ArrowLeft', { alt: true }))).toBeNull();
    expect(manualMoveKey(key('ArrowRight', { alt: true }))).toBeNull();
  });

  it('ignores Ctrl and Meta, which belong to other shortcuts', () => {
    expect(manualMoveKey(key('ArrowUp', { alt: true, ctrl: true }))).toBeNull();
    expect(manualMoveKey(key('ArrowDown', { alt: true, meta: true }))).toBeNull();
  });

  it('ignores a letter with Alt', () => {
    expect(manualMoveKey(key('a', { alt: true }))).toBeNull();
  });
});
