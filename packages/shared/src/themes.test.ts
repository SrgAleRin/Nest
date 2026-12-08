import { describe, expect, it } from 'vitest';
import {
  ALLOWED_THEME_TOKENS,
  ThemeFileSchema,
  ThemeTerminalPaletteSchema,
  type ExtensionRecord,
  type ResolvedExtensionTheme,
} from './extensions.js';
import {
  BUILTIN_CATALOG_THEMES,
  BUILTIN_TERMINAL_THEMES,
  BUILTIN_WINDOW_BACKGROUNDS,
  computeAppearanceStylePlan,
  listAvailableThemeOptions,
  resolveTerminalPalette,
  resolveUiTheme,
} from './themes.js';
import { DEFAULT_UI_ACCENT, type TerminalPreferences } from './schemas.js';

function extension(overrides: Partial<ExtensionRecord> = {}): ExtensionRecord {
  return {
    id: 'acme-themes',
    name: 'Acme Themes',
    version: '1.0.0',
    description: null,
    publisher: null,
    license: null,
    execution: 'data',
    engineRange: '*',
    enabled: true,
    status: 'active',
    error: null,
    sourcePath: null,
    installedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    themes: [],
    pluginApi: null,
    capabilities: [],
    consentGranted: true,
    panels: [],
    commands: [],
    statusBarItems: [],
    settingsSchema: [],
    runtimeError: null,
    ...overrides,
  };
}

const acmeTheme: ResolvedExtensionTheme = {
  id: 'acme-dark',
  fullId: 'acme-themes/acme-dark',
  title: 'Acme Dark',
  base: 'dark',
  tokens: { '--bg': '#101018', '--text': '#f0f0f0', '--blue': '#3366ff' },
  terminal: { background: '#101018', foreground: '#f0f0f0' },
};

const acmeExtension = extension({ themes: [acmeTheme] });

const terminalPreferences = (
  overrides: Partial<Pick<TerminalPreferences, 'theme' | 'themeId' | 'linkToUiTheme'>> = {},
): Pick<TerminalPreferences, 'theme' | 'themeId' | 'linkToUiTheme'> => ({
  theme: 'nest',
  ...overrides,
});

describe('built-in themes', () => {
  it('validates every catalog theme against the theme file schema', () => {
    expect(BUILTIN_CATALOG_THEMES.map((theme) => theme.id)).toEqual([
      'tokyo-night',
      'catppuccin-mocha',
      'catppuccin-latte',
      'graphite-slate',
    ]);

    for (const theme of BUILTIN_CATALOG_THEMES) {
      expect(() =>
        ThemeFileSchema.parse({
          schemaVersion: 1,
          base: theme.base,
          tokens: theme.tokens,
          terminal: theme.terminal,
        }),
      ).not.toThrow();
      expect(Object.keys(theme.tokens).length).toBeGreaterThan(0);
    }
  });

  it('defines every allowed token in each catalog theme', () => {
    for (const theme of BUILTIN_CATALOG_THEMES) {
      for (const key of ALLOWED_THEME_TOKENS) {
        expect(theme.tokens[key], `${theme.id} ${key}`).toBeTruthy();
      }
    }
  });

  it('keeps the built-in terminal palettes safe', () => {
    for (const palette of Object.values(BUILTIN_TERMINAL_THEMES)) {
      expect(ThemeTerminalPaletteSchema.safeParse(palette).success).toBe(true);
    }
    expect(BUILTIN_TERMINAL_THEMES.nest.selectionBackground).toBe('rgba(122, 162, 247, 0.25)');
    expect(BUILTIN_TERMINAL_THEMES.paper.selectionBackground).toBe('rgba(9, 105, 218, 0.2)');
  });

  it('maps window backgrounds per scheme', () => {
    expect(BUILTIN_WINDOW_BACKGROUNDS).toEqual({
      dark: '#080a0e',
      dim: '#11151d',
      light: '#ffffff',
    });
  });
});

describe('listAvailableThemeOptions', () => {
  it('lists built-in catalog themes first and extension themes after', () => {
    const builtinCount = BUILTIN_CATALOG_THEMES.length;
    const options = listAvailableThemeOptions([acmeExtension]);
    expect(options.slice(0, builtinCount).map((option) => option.source)).toEqual(
      Array.from({ length: builtinCount }, () => 'builtin-catalog'),
    );
    expect(options).toHaveLength(builtinCount + 1);
    expect(options[builtinCount]).toEqual({
      id: 'acme-themes/acme-dark',
      title: 'Acme Dark',
      base: 'dark',
      source: 'extension',
    });
  });

  it('skips extensions that are disabled or not active', () => {
    const builtinCount = BUILTIN_CATALOG_THEMES.length;
    expect(
      listAvailableThemeOptions([extension({ themes: [acmeTheme], enabled: false })]).length,
    ).toBe(builtinCount);
    expect(
      listAvailableThemeOptions([extension({ themes: [acmeTheme], status: 'error' })]).length,
    ).toBe(builtinCount);
    expect(
      listAvailableThemeOptions([extension({ themes: [acmeTheme], status: 'incompatible' })]),
    ).toHaveLength(builtinCount);
    expect(listAvailableThemeOptions([])).toHaveLength(builtinCount);
  });
});

describe('resolveUiTheme', () => {
  it('falls back to the plain scheme without a theme id', () => {
    expect(resolveUiTheme('dim', null, [acmeTheme])).toEqual({
      base: 'dim',
      tokens: {},
      terminal: undefined,
      resolvedThemeId: null,
    });
    expect(resolveUiTheme('light', 'missing-theme', []).resolvedThemeId).toBeNull();
  });

  it('resolves catalog themes by id and extension themes by full id', () => {
    const catalog = resolveUiTheme('dark', 'catppuccin-latte', []);
    expect(catalog.base).toBe('light');
    expect(catalog.resolvedThemeId).toBe('catppuccin-latte');
    expect(catalog.tokens['--bg']).toBe('#eff1f5');

    const fromExtension = resolveUiTheme('dark', 'acme-themes/acme-dark', [acmeTheme]);
    expect(fromExtension.resolvedThemeId).toBe('acme-themes/acme-dark');
    expect(fromExtension.tokens['--bg']).toBe('#101018');
    expect(fromExtension.terminal?.foreground).toBe('#f0f0f0');
  });
});

describe('computeAppearanceStylePlan', () => {
  it('clears every token when no theme is selected', () => {
    const plan = computeAppearanceStylePlan({
      uiTheme: 'dark',
      uiThemeId: null,
      uiDensity: 1,
      uiFontFamily: '',
      uiAccent: DEFAULT_UI_ACCENT,
    });

    expect(plan.dataTheme).toBe('dark');
    expect(plan.resolvedThemeId).toBeNull();
    expect(plan.setProperties).toMatchObject({ '--density': '1', '--diff-font-size': '13px' });
    expect([...plan.removeProperties].sort()).toEqual(
      [...ALLOWED_THEME_TOKENS, '--sans', '--diff-font'].sort(),
    );
    expect(plan.windowBackground).toBe(BUILTIN_WINDOW_BACKGROUNDS.dark);
  });

  it('clears all stale tokens when switching back to a built-in scheme', () => {
    for (const uiTheme of ['dark', 'dim', 'light'] as const) {
      const plan = computeAppearanceStylePlan(
        {
          uiTheme,
          uiThemeId: null,
          uiDensity: 1.1,
          uiFontFamily: 'Inter',
          uiAccent: DEFAULT_UI_ACCENT,
        },
        [acmeTheme],
      );

      expect(plan.setProperties).toMatchObject({ '--density': '1.1', '--sans': 'Inter' });
      expect(plan.removeProperties).toContain('--bg');
      expect(plan.removeProperties).toContain('--blue');
      expect(plan.removeProperties.filter((key) => key !== '--diff-font')).toHaveLength(
        ALLOWED_THEME_TOKENS.length,
      );
      expect(plan.windowBackground).toBe(BUILTIN_WINDOW_BACKGROUNDS[uiTheme]);
    }
  });

  it('applies the theme tokens over the base scheme', () => {
    const plan = computeAppearanceStylePlan({
      uiTheme: 'dim',
      uiThemeId: 'tokyo-night',
      uiDensity: 1,
      uiFontFamily: '  ',
      uiAccent: DEFAULT_UI_ACCENT,
    });

    expect(plan.dataTheme).toBe('dark');
    expect(plan.resolvedThemeId).toBe('tokyo-night');
    expect(plan.setProperties['--bg']).toBe('#1a1b26');
    expect(plan.setProperties['--blue']).toBe('#7aa2f7');
    expect(plan.setProperties['--density']).toBe('1');
    expect(plan.removeProperties).toEqual(['--diff-font', '--sans']);
    expect(plan.windowBackground).toBe('#1a1b26');
  });

  it('lets an explicit accent win over the theme blue', () => {
    const plan = computeAppearanceStylePlan(
      {
        uiTheme: 'dark',
        uiThemeId: 'acme-themes/acme-dark',
        uiDensity: 1,
        uiFontFamily: 'Inter',
        uiAccent: '#E0AF68',
      },
      [acmeTheme],
    );

    expect(plan.setProperties['--blue']).toBe('#e0af68');
    expect(plan.setProperties['--bg']).toBe('#101018');
    expect(plan.removeProperties).not.toContain('--blue');
    expect(plan.removeProperties).toContain('--panel');
  });

  it('drops the blue when the theme has none and the accent is the default', () => {
    const plan = computeAppearanceStylePlan({
      uiTheme: 'light',
      uiThemeId: 'catppuccin-latte',
      uiDensity: 1,
      uiFontFamily: '',
      uiAccent: DEFAULT_UI_ACCENT,
    });

    expect(plan.dataTheme).toBe('light');
    expect(plan.setProperties['--blue']).toBe('#195de6');
    expect(plan.windowBackground).toBe('#eff1f5');

    const bare = computeAppearanceStylePlan({
      uiTheme: 'dark',
      uiThemeId: null,
      uiDensity: 1,
      uiFontFamily: '',
      uiAccent: DEFAULT_UI_ACCENT.toUpperCase(),
    });
    expect(bare.removeProperties).toContain('--blue');
    expect(bare.removeProperties).toContain('--sans');
  });

  it('writes the interface font size and its scale at the default', () => {
    const plan = computeAppearanceStylePlan({
      uiTheme: 'dark',
      uiThemeId: null,
      uiDensity: 1,
      uiFontFamily: '',
      uiAccent: DEFAULT_UI_ACCENT,
    });

    expect(plan.setProperties['--ui-font-size']).toBe('13px');
    expect(plan.setProperties['--font-scale']).toBe('1');
  });

  it('scales the interface text from a custom font size', () => {
    const plan = computeAppearanceStylePlan({
      uiTheme: 'dark',
      uiThemeId: null,
      uiDensity: 1,
      uiFontSize: 15,
      uiFontFamily: '',
      uiAccent: DEFAULT_UI_ACCENT,
    });

    expect(plan.setProperties['--ui-font-size']).toBe('15px');
    expect(plan.setProperties['--font-scale']).toBe('1.1538');
  });

  it('prefers the theme background over the base window colour', () => {
    const plan = computeAppearanceStylePlan(
      {
        uiTheme: 'dark',
        uiThemeId: 'acme-themes/acme-dark',
        uiDensity: 1,
        uiFontFamily: '',
        uiAccent: DEFAULT_UI_ACCENT,
      },
      [acmeTheme],
    );
    expect(plan.windowBackground).toBe('#101018');
  });
});

describe('resolveTerminalPalette', () => {
  it('follows the chrome theme when linked', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ linkToUiTheme: true }),
      'dark',
      'catppuccin-latte',
      [],
    );
    expect(palette).toEqual({
      ...BUILTIN_TERMINAL_THEMES.paper,
      ...BUILTIN_CATALOG_THEMES[2]?.terminal,
    });
  });

  it('returns the base fallback when the linked theme has no terminal palette', () => {
    const dark = resolveTerminalPalette(
      terminalPreferences({ linkToUiTheme: true }),
      'dim',
      null,
      [],
    );
    expect(dark).toEqual(BUILTIN_TERMINAL_THEMES.nest);

    const light = resolveTerminalPalette(
      terminalPreferences({ linkToUiTheme: true }),
      'light',
      null,
      [],
    );
    expect(light).toEqual(BUILTIN_TERMINAL_THEMES.paper);
  });

  it('merges an extension theme terminal palette over the base fallback when linked', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ linkToUiTheme: true }),
      'light',
      'acme-themes/acme-dark',
      [acmeTheme],
    );
    expect(palette.background).toBe('#101018');
    expect(palette.foreground).toBe('#f0f0f0');
    expect(palette.red).toBe(BUILTIN_TERMINAL_THEMES.nest.red);
  });

  it('ignores the chrome theme when not linked', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ linkToUiTheme: false, theme: 'solarized' }),
      'light',
      'catppuccin-latte',
      [],
    );
    expect(palette).toEqual(BUILTIN_TERMINAL_THEMES.solarized);
  });

  it('uses a catalog theme terminal palette by theme id', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ themeId: 'tokyo-night' }),
      'light',
      null,
      [],
    );
    expect(palette.background).toBe('#16161e');
    expect(palette.foreground).toBe('#a9b1d6');
    expect(palette.red).toBe('#f7768e');
  });

  it('uses an extension theme terminal palette by full id', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ themeId: 'acme-themes/acme-dark' }),
      'light',
      null,
      [acmeTheme],
    );
    expect(palette.background).toBe('#101018');
    expect(palette.green).toBe(BUILTIN_TERMINAL_THEMES.nest.green);
  });

  it('falls back to the built-in theme when the theme id is unavailable', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ theme: 'paper', themeId: 'gone-theme' }),
      'dark',
      null,
      [acmeTheme],
    );
    expect(palette).toEqual(BUILTIN_TERMINAL_THEMES.paper);
  });
});
