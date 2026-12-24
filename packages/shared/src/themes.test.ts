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
  BUILTIN_TERMINAL_SCHEMES,
  BUILTIN_TERMINAL_THEMES,
  BUILTIN_WINDOW_BACKGROUNDS,
  TERMINAL_ANSI_COLOR_KEYS,
  applyTerminalColorOverrides,
  computeAppearanceStylePlan,
  listAvailableThemeOptions,
  listTerminalColorSchemes,
  resolveTerminalPalette,
  resolveUiTheme,
} from './themes.js';
import {
  DEFAULT_UI_ACCENT,
  STATUS_COLOR_SLOTS,
  STATUS_COLOR_TOKENS,
  type TerminalPreferences,
} from './schemas.js';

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

/** A chrome-only extension theme: it has no terminal palette of its own. */
const acmeChromeOnlyTheme: ResolvedExtensionTheme = {
  id: 'acme-chrome',
  fullId: 'acme-themes/acme-chrome',
  title: 'Acme Chrome',
  base: 'light',
  tokens: { '--bg': '#fafafa' },
};

const acmeExtension = extension({ themes: [acmeTheme] });

const terminalPreferences = (
  overrides: Partial<
    Pick<TerminalPreferences, 'theme' | 'themeId' | 'linkToUiTheme' | 'colorOverrides'>
  > = {},
): Pick<TerminalPreferences, 'theme' | 'themeId' | 'linkToUiTheme' | 'colorOverrides'> => ({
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

describe('built-in terminal color schemes', () => {
  it('validates every scheme against the terminal palette schema', () => {
    expect(BUILTIN_TERMINAL_SCHEMES.map((scheme) => scheme.id)).toEqual([
      'one-half-dark',
      'one-half-light',
      'solarized-light',
      'tango-dark',
      'tango-light',
      'ubuntu',
      'vscode-dark-modern',
      'vscode-light-modern',
      'campbell',
      'vintage',
      'dracula',
      'gruvbox-dark',
      'nord',
    ]);

    for (const scheme of BUILTIN_TERMINAL_SCHEMES) {
      expect(() => ThemeTerminalPaletteSchema.parse(scheme.palette), scheme.id).not.toThrow();
      expect(scheme.title, scheme.id).not.toBe('');
      expect(['dark', 'dim', 'light']).toContain(scheme.base);
    }
  });

  it('keeps the scheme ids clear of the UI catalog ids', () => {
    const catalogIds = new Set(BUILTIN_CATALOG_THEMES.map((theme) => theme.id));
    for (const scheme of BUILTIN_TERMINAL_SCHEMES) {
      expect(catalogIds.has(scheme.id), scheme.id).toBe(false);
    }
    expect(new Set(BUILTIN_TERMINAL_SCHEMES.map((scheme) => scheme.id)).size).toBe(
      BUILTIN_TERMINAL_SCHEMES.length,
    );
  });

  it('defines all 16 ANSI colours and the chrome colours for every scheme', () => {
    for (const scheme of BUILTIN_TERMINAL_SCHEMES) {
      for (const key of TERMINAL_ANSI_COLOR_KEYS) {
        expect(scheme.palette[key], `${scheme.id} ${key}`).toBeTruthy();
      }
      expect(scheme.palette.background, scheme.id).toBeTruthy();
      expect(scheme.palette.foreground, scheme.id).toBeTruthy();
      expect(scheme.palette.cursor, scheme.id).toBeTruthy();
      expect(scheme.palette.selectionBackground, scheme.id).toBeTruthy();
    }
  });

  it('defines all 16 ANSI colours for the legacy terminal palettes', () => {
    for (const [theme, palette] of Object.entries(BUILTIN_TERMINAL_THEMES)) {
      for (const key of TERMINAL_ANSI_COLOR_KEYS) {
        expect(palette[key], `${theme} ${key}`).toBeTruthy();
      }
    }
  });
});

describe('listTerminalColorSchemes', () => {
  it('lists legacy palettes, built-in schemes, catalog themes and extension themes', () => {
    const schemes = listTerminalColorSchemes([acmeTheme]);

    expect(schemes.slice(0, 3)).toMatchObject([
      {
        value: 'builtin:nest',
        themeId: null,
        builtinTheme: 'nest',
        title: 'Nest Dark',
        base: 'dark',
        source: 'builtin-terminal',
      },
      {
        value: 'builtin:solarized',
        themeId: null,
        builtinTheme: 'solarized',
        title: 'Solarized Dark',
        base: 'dark',
        source: 'builtin-terminal',
      },
      {
        value: 'builtin:paper',
        themeId: null,
        builtinTheme: 'paper',
        title: 'Paper Light',
        base: 'light',
        source: 'builtin-terminal',
      },
    ]);
    expect(schemes[0]?.palette).toEqual(BUILTIN_TERMINAL_THEMES.nest);
    expect(schemes[2]?.palette).toEqual(BUILTIN_TERMINAL_THEMES.paper);

    const builtinSchemes = schemes.slice(3, 3 + BUILTIN_TERMINAL_SCHEMES.length);
    expect(builtinSchemes.map((scheme) => scheme.value)).toEqual(
      BUILTIN_TERMINAL_SCHEMES.map((scheme) => `id:${scheme.id}`),
    );
    expect(builtinSchemes.map((scheme) => scheme.themeId)).toEqual(
      BUILTIN_TERMINAL_SCHEMES.map((scheme) => scheme.id),
    );
    expect(builtinSchemes.every((scheme) => scheme.source === 'builtin-terminal')).toBe(true);
    expect(builtinSchemes.every((scheme) => scheme.builtinTheme === undefined)).toBe(true);

    const catalogStart = 3 + BUILTIN_TERMINAL_SCHEMES.length;
    const catalog = schemes.slice(catalogStart, catalogStart + BUILTIN_CATALOG_THEMES.length);
    expect(catalog.map((scheme) => scheme.value)).toEqual(
      BUILTIN_CATALOG_THEMES.map((theme) => `id:${theme.id}`),
    );
    expect(catalog.every((scheme) => scheme.source === 'builtin-catalog')).toBe(true);
    expect(catalog[0]?.palette).toEqual({
      ...BUILTIN_TERMINAL_THEMES.nest,
      ...BUILTIN_CATALOG_THEMES[0]?.terminal,
    });

    const extensions = schemes.slice(catalogStart + BUILTIN_CATALOG_THEMES.length);
    expect(extensions).toHaveLength(1);
    expect(extensions[0]).toMatchObject({
      value: 'id:acme-themes/acme-dark',
      themeId: 'acme-themes/acme-dark',
      title: 'Acme Dark',
      base: 'dark',
      source: 'extension',
    });
    expect(extensions[0]?.palette).toEqual({
      ...BUILTIN_TERMINAL_THEMES.nest,
      ...acmeTheme.terminal,
    });
  });

  it('skips extension themes that carry no terminal palette', () => {
    const schemes = listTerminalColorSchemes([acmeChromeOnlyTheme]);
    expect(schemes.map((scheme) => scheme.source)).not.toContain('extension');
    expect(schemes).toHaveLength(
      3 + BUILTIN_TERMINAL_SCHEMES.length + BUILTIN_CATALOG_THEMES.length,
    );
  });

  it('lists only the built-in entries without active themes', () => {
    const schemes = listTerminalColorSchemes();
    expect(schemes).toHaveLength(
      3 + BUILTIN_TERMINAL_SCHEMES.length + BUILTIN_CATALOG_THEMES.length,
    );
    expect(schemes.map((scheme) => scheme.value)).toContain('id:ubuntu');
    expect(schemes.map((scheme) => scheme.value)).toContain('id:tokyo-night');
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

  it('writes all twelve status tokens and never clears them', () => {
    const plan = computeAppearanceStylePlan(
      {
        uiTheme: 'dim',
        uiThemeId: 'acme-themes/acme-dark',
        uiDensity: 1,
        uiFontFamily: '',
        uiAccent: DEFAULT_UI_ACCENT,
      },
      [acmeTheme],
    );

    for (const slot of STATUS_COLOR_SLOTS) {
      const token = STATUS_COLOR_TOKENS[slot];
      expect(plan.setProperties[token], slot).toMatch(/^#[0-9a-f]{6}$/);
      expect(plan.removeProperties, slot).not.toContain(token);
    }
  });

  it('keeps every status colour out of the accent and out of theme files', () => {
    for (const slot of STATUS_COLOR_SLOTS) {
      const token = STATUS_COLOR_TOKENS[slot];
      expect(ALLOWED_THEME_TOKENS as readonly string[], token).not.toContain(token);
      expect(
        () =>
          ThemeFileSchema.parse({
            schemaVersion: 1,
            base: 'dark',
            tokens: { [token]: '#123456' },
          }),
        token,
      ).toThrow();
    }

    // An explicit accent writes `--blue` and never lands on a status slot, not
    // even in the classic preset that adapts to it.
    const plan = computeAppearanceStylePlan({
      uiTheme: 'dark',
      uiThemeId: null,
      uiDensity: 1,
      uiFontFamily: '',
      uiAccent: '#E0AF68',
      statusPalette: { preset: 'classic', colors: {} },
    });
    expect(plan.setProperties['--blue']).toBe('#e0af68');
    for (const slot of STATUS_COLOR_SLOTS) {
      const token = STATUS_COLOR_TOKENS[slot];
      const value = plan.setProperties[token];
      expect(value, slot).toMatch(/^#[0-9a-f]{6}$/);
      expect(value, slot).not.toBe('#e0af68');
      expect(plan.removeProperties, slot).not.toContain(token);
    }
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

  it('resolves a terminal-only built-in scheme by id', () => {
    const ubuntu = resolveTerminalPalette(
      terminalPreferences({ themeId: 'ubuntu' }),
      'light',
      null,
      [],
    );
    expect(ubuntu.background).toBe('#300a24');
    expect(ubuntu.foreground).toBe('#eeeeec');
    expect(ubuntu.red).toBe('#cc0000');
    expect(ubuntu.brightCyan).toBe('#34e2e2');

    const vscode = resolveTerminalPalette(
      terminalPreferences({ themeId: 'vscode-dark-modern' }),
      'light',
      null,
      [],
    );
    expect(vscode.background).toBe('#1f1f1f');
    expect(vscode.brightCyan).toBe('#29b8db');
    // A dark scheme still fills the slots it does not spell out from the dark fallback.
    expect(vscode.cursorAccent).toBe(BUILTIN_TERMINAL_THEMES.nest.cursorAccent);
  });

  it('prefers a terminal-only scheme over a catalog theme with the same shape', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ themeId: 'nord' }),
      'dark',
      'nord',
      [],
    );
    expect(palette.background).toBe('#2e3440');
    expect(palette.brightBlue).toBe('#81a1c1');
  });

  it('applies colour overrides over a built-in terminal theme', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({
        theme: 'paper',
        colorOverrides: { background: '#101010', cursor: '#ff0000' },
      }),
      'dark',
      null,
      [],
    );
    expect(palette).toEqual({
      ...BUILTIN_TERMINAL_THEMES.paper,
      background: '#101010',
      cursor: '#ff0000',
    });
    expect(palette.foreground).toBe(BUILTIN_TERMINAL_THEMES.paper.foreground);
  });

  it('applies colour overrides over a terminal-only scheme', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({
        themeId: 'dracula',
        colorOverrides: { background: '#000000', selectionBackground: '#333333' },
      }),
      'light',
      null,
      [],
    );
    expect(palette.background).toBe('#000000');
    expect(palette.selectionBackground).toBe('#333333');
    expect(palette.foreground).toBe('#f8f8f2');
    expect(palette.red).toBe('#ff5555');
  });

  it('applies colour overrides over a catalog and an extension theme', () => {
    const catalog = resolveTerminalPalette(
      terminalPreferences({
        themeId: 'tokyo-night',
        colorOverrides: { foreground: '#ffffff' },
      }),
      'light',
      null,
      [],
    );
    expect(catalog.foreground).toBe('#ffffff');
    expect(catalog.background).toBe('#16161e');

    const fromExtension = resolveTerminalPalette(
      terminalPreferences({
        themeId: 'acme-themes/acme-dark',
        colorOverrides: { background: '#000000', cursor: '#00ff00' },
      }),
      'light',
      null,
      [acmeTheme],
    );
    expect(fromExtension.background).toBe('#000000');
    expect(fromExtension.cursor).toBe('#00ff00');
    expect(fromExtension.foreground).toBe('#f0f0f0');
  });

  it('applies colour overrides while linked to the chrome theme', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({
        linkToUiTheme: true,
        colorOverrides: { background: '#010203', foreground: '#fafafa' },
      }),
      'light',
      'catppuccin-latte',
      [],
    );
    expect(palette.background).toBe('#010203');
    expect(palette.foreground).toBe('#fafafa');
    expect(palette.red).toBe(BUILTIN_CATALOG_THEMES[2]?.terminal.red);

    // Without a theme palette the overrides still land on the base fallback.
    const bare = resolveTerminalPalette(
      terminalPreferences({ linkToUiTheme: true, colorOverrides: { cursor: '#123456' } }),
      'dark',
      null,
      [],
    );
    expect(bare.cursor).toBe('#123456');
    expect(bare.background).toBe(BUILTIN_TERMINAL_THEMES.nest.background);
  });

  it('keeps the base palette untouched for empty overrides', () => {
    const palette = resolveTerminalPalette(
      terminalPreferences({ themeId: 'ubuntu', colorOverrides: {} }),
      'light',
      null,
      [],
    );
    expect(palette).toEqual({
      ...BUILTIN_TERMINAL_THEMES.nest,
      ...BUILTIN_TERMINAL_SCHEMES.find((scheme) => scheme.id === 'ubuntu')?.palette,
    });
    expect(palette.background).toBe('#300a24');
  });
});

describe('applyTerminalColorOverrides', () => {
  it('returns the palette as it is without overrides', () => {
    expect(applyTerminalColorOverrides(BUILTIN_TERMINAL_THEMES.nest, undefined)).toBe(
      BUILTIN_TERMINAL_THEMES.nest,
    );
    expect(applyTerminalColorOverrides(BUILTIN_TERMINAL_THEMES.nest, {})).toEqual(
      BUILTIN_TERMINAL_THEMES.nest,
    );
  });

  it('merges only the defined keys and never mutates the input', () => {
    const base = BUILTIN_TERMINAL_THEMES.solarized;
    const snapshot = { ...base };
    const merged = applyTerminalColorOverrides(base, {
      background: '#000000',
      selectionBackground: 'rgba(1, 2, 3, 0.4)',
    });

    expect(merged.background).toBe('#000000');
    expect(merged.selectionBackground).toBe('rgba(1, 2, 3, 0.4)');
    expect(merged.foreground).toBe(base.foreground);
    expect(merged.cursor).toBe(base.cursor);
    expect(base).toEqual(snapshot);
  });
});
