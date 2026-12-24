import { describe, expect, it } from 'vitest';
import {
  contrastRatio,
  hexToOklch,
  hueDistance,
  oklabDistance,
  oklchToHex,
  type Oklch,
} from './color.js';

function hexToChannels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function requireOklch(hex: string): Oklch {
  const color = hexToOklch(hex);
  if (!color) throw new Error(`expected ${hex} to parse`);
  return color;
}

describe('hexToOklch', () => {
  it('maps white to full lightness and no chroma', () => {
    const color = requireOklch('#ffffff');
    expect(color.l).toBeCloseTo(1, 2);
    expect(color.c).toBeCloseTo(0, 3);
  });

  it('maps black to zero lightness and no chroma', () => {
    const color = requireOklch('#000000');
    expect(color.l).toBeCloseTo(0, 3);
    expect(color.c).toBeCloseTo(0, 3);
  });

  it('matches the reference OKLCH values for pure red', () => {
    const color = requireOklch('#ff0000');
    expect(color.l).toBeCloseTo(0.628, 2);
    expect(color.c).toBeCloseTo(0.258, 2);
    expect(Math.abs(color.h - 29.2)).toBeLessThan(1);
    expect(color.l).toBeGreaterThan(0.618);
    expect(color.l).toBeLessThan(0.638);
    expect(color.c).toBeGreaterThan(0.248);
    expect(color.c).toBeLessThan(0.268);
  });

  it('accepts upper-case six-digit hex', () => {
    expect(hexToOklch('#7AA2F7')).toEqual(hexToOklch('#7aa2f7'));
  });

  it('rejects anything that is not six-digit hex', () => {
    expect(hexToOklch('#fff')).toBeNull();
    expect(hexToOklch('rgb(122, 162, 247)')).toBeNull();
    expect(hexToOklch('oklch(0.7 0.1 200)')).toBeNull();
    expect(hexToOklch('')).toBeNull();
    expect(hexToOklch('7aa2f7')).toBeNull();
    expect(hexToOklch('#7aa2f7ff')).toBeNull();
  });

  it('keeps hue inside [0, 360)', () => {
    for (const hex of ['#7aa2f7', '#9ece6a', '#e0af68', '#f7768e', '#808080']) {
      const color = requireOklch(hex);
      expect(color.h).toBeGreaterThanOrEqual(0);
      expect(color.h).toBeLessThan(360);
    }
  });
});

describe('oklchToHex', () => {
  const samples = ['#7aa2f7', '#9ece6a', '#e0af68', '#f7768e', '#808080', '#000000', '#ffffff'];

  it('round-trips hex colours within one 8-bit channel', () => {
    for (const hex of samples) {
      const converted = oklchToHex(requireOklch(hex));
      expect(converted).toMatch(/^#[0-9a-f]{6}$/);
      const expected = hexToChannels(hex);
      const actual = hexToChannels(converted);
      for (let i = 0; i < 3; i += 1) {
        expect(Math.abs((actual[i] as number) - (expected[i] as number))).toBeLessThanOrEqual(1);
      }
    }
  });

  it('gamut-maps an out-of-gamut request into a valid hex', () => {
    const hex = oklchToHex({ l: 0.7, c: 0.4, h: 150 });
    expect(hex).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('clamps lightness and normalises hue', () => {
    const clamped = oklchToHex({ l: 1.4, c: 0.1, h: 400 });
    const expected = oklchToHex({ l: 1, c: 0.1, h: 40 });
    expect(clamped).toBe(expected);
  });
});

describe('contrastRatio', () => {
  it('is 21 between white and black', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
  });

  it('is 1 for a colour against itself', () => {
    expect(contrastRatio('#7aa2f7', '#7aa2f7')).toBeCloseTo(1, 5);
  });

  it('is symmetric', () => {
    const forward = contrastRatio('#7aa2f7', '#080a0e');
    const backward = contrastRatio('#080a0e', '#7aa2f7');
    expect(forward).toBeCloseTo(backward, 10);
    expect(forward).toBeGreaterThan(7);
  });

  it('returns 1 when an argument is not six-digit hex', () => {
    expect(contrastRatio('#fff', '#000000')).toBe(1);
    expect(contrastRatio('#000000', 'not-a-colour')).toBe(1);
    expect(contrastRatio('', '')).toBe(1);
  });
});

describe('hueDistance', () => {
  it('measures the circular distance', () => {
    expect(hueDistance(10, 350)).toBe(20);
    expect(hueDistance(0, 180)).toBe(180);
    expect(hueDistance(20, 20)).toBe(0);
    expect(hueDistance(350, 10)).toBe(20);
  });

  it('wraps values above 360', () => {
    expect(hueDistance(370, 10)).toBe(0);
    expect(hueDistance(400, 10)).toBe(30);
    expect(hueDistance(710, 350)).toBe(0);
  });
});

describe('oklabDistance', () => {
  it('is zero for equal colours', () => {
    const color = requireOklch('#7aa2f7');
    expect(oklabDistance(color, { ...color })).toBeCloseTo(0, 10);
  });

  it('is symmetric', () => {
    const a = requireOklch('#7aa2f7');
    const b = requireOklch('#e0af68');
    expect(oklabDistance(a, b)).toBeCloseTo(oklabDistance(b, a), 10);
    expect(oklabDistance(a, b)).toBeGreaterThan(0.1);
  });

  it('ignores hue-wrapping for the same colour', () => {
    const base: Oklch = { l: 0.6, c: 0.12, h: 20 };
    expect(oklabDistance(base, { l: 0.6, c: 0.12, h: 380 })).toBeCloseTo(0, 10);
  });
});
