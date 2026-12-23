import { describe, expect, it } from 'vitest';
import { DEFAULT_UI_ACCENT, STATUS_COLOR_SLOTS, type StatusColorSlot } from './schemas.js';
import {
  BASE_SCHEME_PALETTE,
  STATUS_SLOT_BASE_TOKEN,
  resolveAppearanceStatusPalette,
  resolveStatusPalette,
} from './themes.js';

/**
 * A local HSL conversion so the assertions do not reuse the implementation they
 * check. Rounding a colour to 8-bit bytes moves the derived hue, saturation and
 * lightness slightly, so every band assertion allows a small tolerance.
 */
function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const value = hex.replace('#', '');
  const r = parseInt(value.slice(0, 2), 16) / 255;
  const g = parseInt(value.slice(2, 4), 16) / 255;
  const b = parseInt(value.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  if (delta === 0) return { h: 0, s: 0, l };

  const s = delta / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / delta) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

function hueDistance(left: number, right: number): number {
  const diff = Math.abs(left - right) % 360;
  return diff > 180 ? 360 - diff : diff;
}

const ACCENT_SLOTS: readonly StatusColorSlot[] = ['running', 'gitUntracked', 'gitBehind'];
const DERIVED_SLOTS = STATUS_COLOR_SLOTS.filter((slot) => !ACCENT_SLOTS.includes(slot));

/** The hue each derived slot keeps in the `accent` preset, in degrees. */
const PINNED_HUES: Partial<Record<StatusColorSlot, number>> = {
  ready: 115,
  waiting: 40,
  failed: 350,
  idle: 175,
  gitAdded: 115,
  gitModified: 40,
  gitDeleted: 350,
  gitConflict: 5,
  gitRenamed: 265,
};

/** Tolerance that covers the 8-bit rounding of every hex channel. */
const ROUNDING = 0.01;

describe('resolveStatusPalette', () => {
  it('derives readable hues from the default accent on dark', () => {
    const palette = resolveStatusPalette({
      preset: 'accent',
      colors: {},
      accent: DEFAULT_UI_ACCENT,
      base: 'dark',
      tokens: {},
    });

    for (const slot of ACCENT_SLOTS) {
      expect(palette[slot], slot).toBe('#7aa2f7');
    }
    for (const slot of DERIVED_SLOTS) {
      const color = palette[slot];
      expect(color, slot).toMatch(/^#[0-9a-f]{6}$/);
      expect(color, slot).not.toBe('#7aa2f7');

      const { h, s, l } = hexToHsl(color);
      expect(hueDistance(h, PINNED_HUES[slot] ?? 0), slot).toBeLessThanOrEqual(2);
      expect(s, slot).toBeGreaterThanOrEqual(0.4 - ROUNDING);
      expect(s, slot).toBeLessThanOrEqual(0.8 + ROUNDING);
      expect(l, slot).toBeGreaterThanOrEqual(0.58 - ROUNDING);
      expect(l, slot).toBeLessThanOrEqual(0.78 + ROUNDING);
    }
  });

  it('keeps derived slots dark enough for the light scheme', () => {
    const palette = resolveStatusPalette({
      preset: 'accent',
      colors: {},
      accent: '#0969da',
      base: 'light',
      tokens: {},
    });

    expect(palette.running).toBe('#0969da');
    for (const slot of DERIVED_SLOTS) {
      const { s, l } = hexToHsl(palette[slot]);
      expect(l, slot).toBeGreaterThanOrEqual(0.25 - ROUNDING);
      expect(l, slot).toBeLessThanOrEqual(0.36 + ROUNDING);
      expect(s, slot).toBeGreaterThanOrEqual(0.4 - ROUNDING);
      expect(s, slot).toBeLessThanOrEqual(0.75 + ROUNDING);
    }
  });

  it('clamps a grey accent into a saturated readable band', () => {
    const palette = resolveStatusPalette({
      preset: 'accent',
      colors: {},
      accent: '#808080',
      base: 'dark',
      tokens: {},
    });

    for (const slot of DERIVED_SLOTS) {
      const { s, l } = hexToHsl(palette[slot]);
      expect(s, slot).toBeGreaterThanOrEqual(0.4 - ROUNDING);
      expect(s, slot).toBeLessThanOrEqual(0.4 + ROUNDING);
      expect(l, slot).toBeGreaterThanOrEqual(0.58 - ROUNDING);
      expect(l, slot).toBeLessThanOrEqual(0.58 + ROUNDING);
    }
  });

  it('derives from the base blue for a functional accent it cannot parse', () => {
    const accent = 'oklch(0.7 0.1 250)';
    const palette = resolveStatusPalette({
      preset: 'accent',
      colors: {},
      accent,
      base: 'dark',
      tokens: {},
    });

    for (const slot of DERIVED_SLOTS) {
      expect(palette[slot], slot).toMatch(/^#[0-9a-f]{6}$/);
      expect(palette[slot], slot).not.toContain('NaN');
      expect(palette[slot], slot).toBe(
        resolveStatusPalette({
          preset: 'accent',
          colors: {},
          accent: BASE_SCHEME_PALETTE.dark['--blue'],
          base: 'dark',
          tokens: {},
        })[slot],
      );
    }
    for (const slot of ACCENT_SLOTS) {
      expect(palette[slot], slot).toBe(accent);
    }
  });

  it('derives from the base blue for a three-digit accent', () => {
    const palette = resolveStatusPalette({
      preset: 'accent',
      colors: {},
      accent: '#abc',
      base: 'light',
      tokens: {},
    });

    for (const slot of DERIVED_SLOTS) {
      expect(palette[slot], slot).toMatch(/^#[0-9a-f]{6}$/);
      expect(palette[slot], slot).toBe(
        resolveStatusPalette({
          preset: 'accent',
          colors: {},
          accent: BASE_SCHEME_PALETTE.light['--blue'],
          base: 'light',
          tokens: {},
        })[slot],
      );
    }
    expect(palette.running).toBe('#abc');
  });

  it('layers theme tokens over the base scheme in the theme preset', () => {
    const palette = resolveStatusPalette({
      preset: 'theme',
      colors: {},
      accent: DEFAULT_UI_ACCENT,
      base: 'dark',
      tokens: { '--green': '#123456', '--amber': '#abcdef' },
    });

    expect(palette.ready).toBe('#123456');
    expect(palette.gitAdded).toBe('#123456');
    expect(palette.waiting).toBe('#abcdef');
    expect(palette.gitModified).toBe('#abcdef');
    expect(palette.failed).toBe('#f7768e');
    expect(palette.gitConflict).toBe('#f7768e');
    expect(palette.idle).toBe(BASE_SCHEME_PALETTE.dark['--teal']);
    expect(palette.gitRenamed).toBe(BASE_SCHEME_PALETTE.dark['--purple']);

    // The three `--blue` slots follow the accent instead of the theme blue.
    const accented = resolveStatusPalette({
      preset: 'theme',
      colors: {},
      accent: '#e0af68',
      base: 'dark',
      tokens: { '--blue': '#123456' },
    });
    for (const slot of ACCENT_SLOTS) {
      expect(accented[slot], slot).toBe('#e0af68');
    }
  });

  it('ignores the accent and the theme tokens in the classic preset', () => {
    const palette = resolveStatusPalette({
      preset: 'classic',
      colors: {},
      accent: '#e0af68',
      base: 'light',
      tokens: { '--green': '#123456', '--amber': '#abcdef', '--blue': '#010203' },
    });

    for (const slot of STATUS_COLOR_SLOTS) {
      const expected = BASE_SCHEME_PALETTE.light[STATUS_SLOT_BASE_TOKEN[slot]];
      expect(palette[slot], slot).toBe(expected);
    }
  });

  it('applies a trimmed lowercase override over every preset', () => {
    for (const preset of ['accent', 'theme', 'classic'] as const) {
      const palette = resolveStatusPalette({
        preset,
        colors: { running: '  #AABBCC  ', gitDeleted: '#FF00AA' },
        accent: '#e0af68',
        base: 'dark',
        tokens: { '--green': '#123456' },
      });

      expect(palette.running, preset).toBe('#aabbcc');
      expect(palette.gitDeleted, preset).toBe('#ff00aa');

      // An untouched slot still comes from the preset.
      const reference = resolveStatusPalette({
        preset,
        colors: {},
        accent: '#e0af68',
        base: 'dark',
        tokens: { '--green': '#123456' },
      });
      expect(palette.ready, preset).toBe(reference.ready);
      expect(palette.waiting, preset).toBe(reference.waiting);
    }
  });
});

describe('resolveAppearanceStatusPalette', () => {
  it('resolves the accent preset when no status palette is set', () => {
    const resolved = resolveAppearanceStatusPalette({
      uiTheme: 'dark',
      uiThemeId: null,
      uiAccent: DEFAULT_UI_ACCENT,
    });

    expect(resolved).toEqual(
      resolveStatusPalette({
        preset: 'accent',
        colors: {},
        accent: '#7aa2f7',
        base: 'dark',
        tokens: {},
      }),
    );
  });

  it('uses the selected theme blue as the accent when none is explicit', () => {
    const resolved = resolveAppearanceStatusPalette({
      uiTheme: 'dark',
      uiThemeId: 'tokyo-night',
      uiAccent: DEFAULT_UI_ACCENT,
    });

    expect(resolved).toEqual(
      resolveStatusPalette({
        preset: 'accent',
        colors: {},
        accent: '#7aa2f7',
        base: 'dark',
        tokens: { '--blue': '#7aa2f7' },
      }),
    );

    // A theme whose blue differs from the base blue proves the theme wins.
    const latte = resolveAppearanceStatusPalette({
      uiTheme: 'light',
      uiThemeId: 'catppuccin-latte',
      uiAccent: DEFAULT_UI_ACCENT,
    });
    expect(latte.running).toBe('#195de6');
    expect(latte.gitUntracked).toBe('#195de6');
    expect(latte.gitBehind).toBe('#195de6');
  });

  it('carries the preset, the overrides and an explicit accent', () => {
    const resolved = resolveAppearanceStatusPalette({
      uiTheme: 'dark',
      uiThemeId: 'tokyo-night',
      uiAccent: '#E0AF68',
      statusPalette: { preset: 'theme', colors: { failed: '#123456' } },
    });

    expect(resolved.running).toBe('#e0af68');
    expect(resolved.ready).toBe('#9ece6a');
    expect(resolved.failed).toBe('#123456');
  });
});
