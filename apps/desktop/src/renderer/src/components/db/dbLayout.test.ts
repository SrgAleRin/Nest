import { describe, expect, it } from 'vitest';
import {
  EDITOR_HEIGHT_DEFAULT,
  EDITOR_HEIGHT_MAX,
  EDITOR_HEIGHT_MIN,
  clampEditorHeight,
  clampMenuPosition,
  parseEditorHeight,
} from './dbLayout';

describe('clampEditorHeight', () => {
  it('keeps a value inside the range', () => {
    expect(clampEditorHeight(120)).toBe(120);
  });

  it('clamps a too small value to the minimum', () => {
    expect(clampEditorHeight(10)).toBe(EDITOR_HEIGHT_MIN);
  });

  it('clamps a too large value to the maximum', () => {
    expect(clampEditorHeight(5000)).toBe(EDITOR_HEIGHT_MAX);
  });

  it('falls back to the default for a non-finite value', () => {
    expect(clampEditorHeight(Number.NaN)).toBe(EDITOR_HEIGHT_DEFAULT);
  });

  it('rounds to whole pixels', () => {
    expect(clampEditorHeight(120.6)).toBe(121);
  });
});

describe('parseEditorHeight', () => {
  it('uses the default for a missing value', () => {
    expect(parseEditorHeight(null)).toBe(EDITOR_HEIGHT_DEFAULT);
  });

  it('uses the default for an empty value', () => {
    expect(parseEditorHeight('')).toBe(EDITOR_HEIGHT_DEFAULT);
  });

  it('uses the default for non-numeric text', () => {
    expect(parseEditorHeight('abc')).toBe(EDITOR_HEIGHT_DEFAULT);
  });

  it('parses a stored height', () => {
    expect(parseEditorHeight('200')).toBe(200);
  });

  it('clamps a stored height below the minimum', () => {
    expect(parseEditorHeight('50')).toBe(EDITOR_HEIGHT_MIN);
  });
});

describe('clampMenuPosition', () => {
  const viewport = { width: 1000, height: 800 };

  it('leaves a position inside the viewport unchanged', () => {
    expect(clampMenuPosition(120, 240, 200, 150, viewport)).toEqual({ x: 120, y: 240 });
  });

  it('pulls a position past the right or bottom edge back inside', () => {
    expect(clampMenuPosition(950, 780, 200, 150, viewport)).toEqual({ x: 796, y: 646 });
  });

  it('keeps at least the margin when the viewport is smaller than the menu', () => {
    expect(clampMenuPosition(50, 50, 200, 150, { width: 100, height: 60 })).toEqual({
      x: 4,
      y: 4,
    });
  });

  it('falls back to the margin for a non-finite coordinate', () => {
    expect(clampMenuPosition(Number.NaN, Number.POSITIVE_INFINITY, 200, 150, viewport)).toEqual({
      x: 4,
      y: 4,
    });
  });
});
