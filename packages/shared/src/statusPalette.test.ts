import { describe, expect, it } from 'vitest';
import {
  contrastRatio,
  hexToOklch,
  hueDistance,
  oklabDistance,
  oklchToHex,
  type Oklch,
} from './color.js';
import type { ThemeBase, ThemeTokenKey } from './extensions.js';
import {
  BASE_SCHEME_PALETTE,
  BUILTIN_CATALOG_THEMES,
  BUILTIN_WINDOW_BACKGROUNDS,
  resolveAppearanceStatusPalette,
  resolveStatusPalette,
  type StatusPaletteInput,
} from './themes.js';
import {
  DEFAULT_UI_ACCENT,
  STATUS_COLOR_SLOTS,
  STATUS_PALETTE_PRESETS,
  UI_ACCENT_PRESETS,
  type StatusColorSlot,
  type StatusPalettePreset,
} from './schemas.js';

const HEX = /^#[0-9a-f]{6}$/;

/** Parses a hex colour, failing loudly instead of asserting non-null everywhere. */
function lch(hex: string): Oklch {
  const parsed = hexToOklch(hex);
  if (!parsed) throw new Error(`not a hex colour: ${hex}`);
  return parsed;
}

const BASE_SCHEMES: readonly ThemeBase[] = ['dark', 'dim', 'light'];

/** 36 hues times three lightness/chroma pairs. */
const GENERATED_ACCENTS: string[] = [];
for (let hue = 0; hue <= 350; hue += 10) {
  for (const [l, c] of [
    [0.6, 0.15],
    [0.85, 0.12],
    [0.35, 0.12],
  ] as const) {
    GENERATED_ACCENTS.push(oklchToHex({ l, c, h: hue }));
  }
}

const GRID_ACCENTS: readonly string[] = [
  ...UI_ACCENT_PRESETS.map((preset) => preset.value),
  '#808080',
  '#f5f5f5',
  '#0a0a0a',
  ...GENERATED_ACCENTS,
];

interface GridTheme {
  name: string;
  base: ThemeBase;
  tokens: Partial<Record<ThemeTokenKey, string>>;
  background: string;
  surface: string;
}

const GRID_THEMES: readonly GridTheme[] = [
  ...BASE_SCHEMES.map((base) => ({
    name: base,
    base,
    tokens: BASE_SCHEME_PALETTE[base],
    background: BUILTIN_WINDOW_BACKGROUNDS[base],
    surface: BUILTIN_WINDOW_BACKGROUNDS[base],
  })),
  ...BUILTIN_CATALOG_THEMES.map((theme) => {
    const background = theme.tokens['--bg'] ?? BUILTIN_WINDOW_BACKGROUNDS[theme.base];
    const surface = theme.tokens['--panel'] ?? background;
    return { name: theme.id, base: theme.base, tokens: theme.tokens, background, surface };
  }),
];

function resolve(
  preset: StatusPalettePreset,
  accent: string,
  overrides: Partial<StatusPaletteInput> = {},
): Record<StatusColorSlot, string> {
  return resolveStatusPalette({
    preset,
    colors: {},
    accent,
    base: 'dark',
    tokens: {},
    background: BUILTIN_WINDOW_BACKGROUNDS.dark,
    surface: BUILTIN_WINDOW_BACKGROUNDS.dark,
    ...overrides,
  });
}

describe('resolveStatusPalette', () => {
  it('keeps every palette invariant across the accent, preset and theme grid', () => {
    for (const preset of STATUS_PALETTE_PRESETS) {
      for (const accent of GRID_ACCENTS) {
        for (const theme of GRID_THEMES) {
          const label = `${preset} / ${accent} / ${theme.name}`;
          const palette = resolveStatusPalette({
            preset,
            colors: {},
            accent,
            base: theme.base,
            tokens: theme.tokens,
            background: theme.background,
            surface: theme.surface,
          });
          const accentColor = lch(accent);

          for (const slot of STATUS_COLOR_SLOTS) {
            const color = palette[slot];
            expect(color, `${label} ${slot}`).toMatch(HEX);
            expect(color, `${label} ${slot}`).not.toBe(accent.toLowerCase());
            expect(
              oklabDistance(lch(color), accentColor),
              `${label} ${slot}`,
            ).toBeGreaterThanOrEqual(0.035);
            expect(
              contrastRatio(color, theme.background),
              `${label} ${slot} bg`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(
              contrastRatio(color, theme.surface),
              `${label} ${slot} panel`,
            ).toBeGreaterThanOrEqual(4.5);
          }

          for (let i = 0; i < STATUS_COLOR_SLOTS.length; i += 1) {
            for (let j = i + 1; j < STATUS_COLOR_SLOTS.length; j += 1) {
              const left = STATUS_COLOR_SLOTS[i];
              const right = STATUS_COLOR_SLOTS[j];
              if (!left || !right) continue;
              expect(
                oklabDistance(lch(palette[left]), lch(palette[right])),
                `${label} ${left} vs ${right}`,
              ).toBeGreaterThanOrEqual(0.03);
            }
          }
        }
      }
    }
  });

  it('keeps family slots on one hue and splits them by lightness', () => {
    const pairs: readonly (readonly [StatusColorSlot, StatusColorSlot])[] = [
      ['ready', 'gitAdded'],
      ['waiting', 'gitModified'],
      ['failed', 'gitDeleted'],
      ['gitUntracked', 'gitBehind'],
    ];
    for (const base of BASE_SCHEMES) {
      for (const preset of STATUS_PALETTE_PRESETS) {
        const palette = resolve(preset, '#7aa2f7', {
          base,
          background: BUILTIN_WINDOW_BACKGROUNDS[base],
          surface: BUILTIN_WINDOW_BACKGROUNDS[base],
        });
        for (const [primary, secondary] of pairs) {
          const label = `${preset} / ${base} ${primary} vs ${secondary}`;
          expect(palette[primary], label).not.toBe(palette[secondary]);
          expect(
            hueDistance(lch(palette[primary]).h, lch(palette[secondary]).h),
            label,
          ).toBeLessThanOrEqual(3);
        }
      }
    }
  });

  it('does not derive running from the accent in the classic preset', () => {
    // Both accents sit in the one hue window no classic anchor uses, so no
    // family is pushed and the anchors show through untouched.
    const first = resolve('classic', oklchToHex({ l: 0.6, c: 0.15, h: 110 }));
    const second = resolve('classic', oklchToHex({ l: 0.85, c: 0.12, h: 112 }));
    expect(hueDistance(lch(first.running).h, 275)).toBeLessThanOrEqual(3);
    expect(first.running).toBe(second.running);

    // An accent near the info anchor pushes that family, so gitUntracked moves.
    const colliding = resolve('classic', oklchToHex({ l: 0.6, c: 0.15, h: 235 }));
    expect(hueDistance(lch(colliding.gitUntracked).h, lch(first.gitUntracked).h)).toBeGreaterThan(
      3,
    );
  });

  it('adapts the classic palette to the accent', () => {
    const green = resolve('classic', '#9ece6a');
    const blue = resolve('classic', '#7aa2f7');
    expect(green.ready).not.toBe(blue.ready);
    for (const slot of STATUS_COLOR_SLOTS) {
      expect(green[slot], slot).not.toBe('#9ece6a');
      expect(blue[slot], slot).not.toBe('#7aa2f7');
    }
  });

  it('takes family hues from the theme tokens in the theme preset', () => {
    // `--blue` is moved away from the green token so the ok family is not
    // pushed off its anchor by the info family placed before it.
    const palette = resolve('theme', '#e0af68', {
      tokens: { '--green': '#123456', '--blue': '#9ece6a' },
    });
    const tokenHue = lch('#123456').h;
    expect(hueDistance(lch(palette.ready).h, tokenHue)).toBeLessThanOrEqual(3);
    expect(hueDistance(lch(palette.gitAdded).h, tokenHue)).toBeLessThanOrEqual(3);
    expect(palette.gitAdded).not.toBe(palette.ready);
  });

  it('follows the accent in the accent preset', () => {
    const blue = resolve('accent', '#7aa2f7');
    const amber = resolve('accent', '#e0af68');
    expect(blue.gitUntracked).not.toBe(amber.gitUntracked);
    expect(blue.running).not.toBe(amber.running);
  });

  it('applies a trimmed lowercase override over every preset and keeps the rest', () => {
    for (const preset of STATUS_PALETTE_PRESETS) {
      const palette = resolve(preset, '#e0af68', {
        colors: { running: '  #AABBCC  ', gitDeleted: '#FF00AA' },
        tokens: { '--green': '#123456' },
      });
      expect(palette.running, preset).toBe('#aabbcc');
      expect(palette.gitDeleted, preset).toBe('#ff00aa');

      const reference = resolve(preset, '#e0af68', { tokens: { '--green': '#123456' } });
      for (const slot of STATUS_COLOR_SLOTS) {
        if (slot === 'running' || slot === 'gitDeleted') continue;
        expect(palette[slot], `${preset} ${slot}`).toBe(reference[slot]);
      }
    }
  });

  it('falls back to the base blue for accents it cannot parse', () => {
    for (const accent of ['oklch(0.7 0.1 250)', '#abc']) {
      for (const base of BASE_SCHEMES) {
        const palette = resolve('accent', accent, {
          base,
          background: BUILTIN_WINDOW_BACKGROUNDS[base],
          surface: BUILTIN_WINDOW_BACKGROUNDS[base],
        });
        const reference = resolve('accent', BASE_SCHEME_PALETTE[base]['--blue'], {
          base,
          background: BUILTIN_WINDOW_BACKGROUNDS[base],
          surface: BUILTIN_WINDOW_BACKGROUNDS[base],
        });
        for (const slot of STATUS_COLOR_SLOTS) {
          const color = palette[slot];
          expect(color, `${accent} ${slot}`).toMatch(HEX);
          expect(color, `${accent} ${slot}`).not.toContain('NaN');
          expect(color, `${accent} ${slot}`).toBe(reference[slot]);
        }
      }
    }
  });

  it('falls back to the base window background for an unparsable background', () => {
    for (const base of BASE_SCHEMES) {
      const palette = resolve('accent', '#7aa2f7', {
        base,
        background: 'rgb(10, 10, 10)',
        surface: undefined,
      });
      const reference = resolve('accent', '#7aa2f7', {
        base,
        background: BUILTIN_WINDOW_BACKGROUNDS[base],
        surface: BUILTIN_WINDOW_BACKGROUNDS[base],
      });
      for (const slot of STATUS_COLOR_SLOTS) {
        expect(palette[slot], `${base} ${slot}`).toMatch(HEX);
        expect(palette[slot], `${base} ${slot}`).toBe(reference[slot]);
      }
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
        background: BUILTIN_WINDOW_BACKGROUNDS.dark,
        surface: BUILTIN_WINDOW_BACKGROUNDS.dark,
      }),
    );
  });

  it('uses the selected theme blue as the accent when none is explicit', () => {
    const latte = resolveAppearanceStatusPalette({
      uiTheme: 'light',
      uiThemeId: 'catppuccin-latte',
      uiAccent: DEFAULT_UI_ACCENT,
    });
    const plainLight = resolveAppearanceStatusPalette({
      uiTheme: 'light',
      uiThemeId: null,
      uiAccent: DEFAULT_UI_ACCENT,
    });
    expect(latte.gitUntracked).not.toBe(plainLight.gitUntracked);
    expect(latte.running).not.toBe('#195de6');
  });

  it('carries the preset, the overrides and an explicit accent', () => {
    const resolved = resolveAppearanceStatusPalette({
      uiTheme: 'dark',
      uiThemeId: 'tokyo-night',
      uiAccent: '#E0AF68',
      statusPalette: { preset: 'theme', colors: { failed: '#123456' } },
    });

    expect(resolved.failed).toBe('#123456');
    expect(resolved.running).toMatch(HEX);
    expect(resolved.running).not.toBe('#e0af68');
    for (const slot of STATUS_COLOR_SLOTS) {
      expect(resolved[slot], slot).toMatch(HEX);
    }
    // The theme preset keeps the tokyo-night green family hue.
    expect(hueDistance(lch(resolved.ready).h, lch('#9ece6a').h)).toBeLessThanOrEqual(3);
  });
});
