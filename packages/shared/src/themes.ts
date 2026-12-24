import { contrastRatio, hexToOklch, hueDistance, oklchToHex, type Oklch } from './color.js';
import {
  ALLOWED_THEME_TOKENS,
  ThemeFileSchema,
  ThemeTerminalPaletteSchema,
  type ExtensionRecord,
  type ResolvedExtensionTheme,
  type ThemeBase,
  type ThemeTerminalPalette,
  type ThemeTokenKey,
} from './extensions.js';
import {
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_UI_ACCENT,
  DEFAULT_UI_FONT_SIZE,
  STATUS_COLOR_SLOTS,
  STATUS_COLOR_TOKENS,
  type DiffAppearance,
  type StatusColorSlot,
  type StatusPalette,
  type StatusPalettePreset,
  type TerminalColorOverrides,
  type TerminalPreferences,
  type TerminalTheme,
  type UiTheme,
} from './schemas.js';

/**
 * Built-in palettes, catalog themes and the resolvers that turn settings into
 * CSS custom properties and an xterm palette. Everything is pure data plus
 * pure functions so the renderer, main process and tests share one answer.
 */

/** xterm palettes for the three built-in terminal themes. */
export const BUILTIN_TERMINAL_THEMES: Record<TerminalTheme, ThemeTerminalPalette> = {
  nest: {
    background: '#080a0e',
    foreground: '#e7ecf6',
    cursor: '#7aa2f7',
    selectionBackground: 'rgba(122, 162, 247, 0.25)',
    black: '#1b2230',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#c3cbd9',
    brightBlack: '#5d6676',
    brightRed: '#f7768e',
    brightGreen: '#9ece6a',
    brightYellow: '#e0af68',
    brightBlue: '#7aa2f7',
    brightMagenta: '#bb9af7',
    brightCyan: '#7dcfff',
    brightWhite: '#e7ecf6',
  },
  solarized: {
    background: '#002b36',
    foreground: '#93a1a1',
    cursor: '#b58900',
    selectionBackground: 'rgba(147, 161, 161, 0.25)',
    black: '#073642',
    red: '#dc322f',
    green: '#859900',
    yellow: '#b58900',
    blue: '#268bd2',
    magenta: '#d33682',
    cyan: '#2aa198',
    white: '#eee8d5',
    brightBlack: '#586e75',
    brightRed: '#cb4b16',
    brightGreen: '#586e75',
    brightYellow: '#657b83',
    brightBlue: '#839496',
    brightMagenta: '#6c71c4',
    brightCyan: '#93a1a1',
    brightWhite: '#fdf6e3',
  },
  paper: {
    background: '#fbfbfa',
    foreground: '#24292f',
    cursor: '#0969da',
    selectionBackground: 'rgba(9, 105, 218, 0.2)',
    black: '#24292f',
    red: '#cf222e',
    green: '#116329',
    yellow: '#9a6700',
    blue: '#0969da',
    magenta: '#8250df',
    cyan: '#1b7c83',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#1a7f37',
    brightYellow: '#7d4e00',
    brightBlue: '#218bff',
    brightMagenta: '#a475f9',
    brightCyan: '#3192aa',
    brightWhite: '#24292f',
  },
};

/** Every ANSI slot a full 16-colour palette carries. */
export const TERMINAL_ANSI_COLOR_KEYS = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const satisfies ReadonlyArray<keyof ThemeTerminalPalette>;

export interface BuiltinTerminalColorScheme {
  id: string;
  title: string;
  base: ThemeBase;
  palette: ThemeTerminalPalette;
}

/**
 * Terminal-only schemes, ported from the Windows Terminal defaults. They carry
 * no chrome tokens: picking one repaints xterm and leaves the UI alone.
 *
 * `selectionBackground` is a translucent wash wherever the source palette uses
 * a plain white or black, so the selected glyphs stay readable.
 */
const TERMINAL_SCHEME_SOURCES = [
  {
    id: 'one-half-dark',
    title: 'One Half Dark',
    base: 'dark',
    palette: {
      background: '#282c34',
      foreground: '#dcdfe4',
      cursor: '#dcdfe4',
      selectionBackground: 'rgba(220, 223, 228, 0.2)',
      black: '#282c34',
      red: '#e06c75',
      green: '#98c379',
      yellow: '#e5c07b',
      blue: '#61afef',
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: '#dcdfe4',
      brightBlack: '#5d677a',
      brightRed: '#e06c75',
      brightGreen: '#98c379',
      brightYellow: '#e5c07b',
      brightBlue: '#61afef',
      brightMagenta: '#c678dd',
      brightCyan: '#56b6c2',
      brightWhite: '#dcdfe4',
    },
  },
  {
    id: 'one-half-light',
    title: 'One Half Light',
    base: 'light',
    palette: {
      background: '#fafafa',
      foreground: '#383a42',
      cursor: '#383a42',
      selectionBackground: 'rgba(56, 58, 66, 0.2)',
      black: '#383a42',
      red: '#e45649',
      green: '#50a14f',
      yellow: '#c18401',
      blue: '#0184bc',
      magenta: '#a626a4',
      cyan: '#0997b3',
      white: '#fafafa',
      brightBlack: '#4f525e',
      brightRed: '#e45649',
      brightGreen: '#50a14f',
      brightYellow: '#c18401',
      brightBlue: '#0184bc',
      brightMagenta: '#a626a4',
      brightCyan: '#0997b3',
      brightWhite: '#ffffff',
    },
  },
  {
    id: 'solarized-light',
    title: 'Solarized Light',
    base: 'light',
    palette: {
      background: '#fdf6e3',
      foreground: '#657b83',
      cursor: '#657b83',
      selectionBackground: 'rgba(101, 123, 131, 0.2)',
      black: '#073642',
      red: '#dc322f',
      green: '#859900',
      yellow: '#b58900',
      blue: '#268bd2',
      magenta: '#d33682',
      cyan: '#2aa198',
      white: '#eee8d5',
      brightBlack: '#002b36',
      brightRed: '#cb4b16',
      brightGreen: '#586e75',
      brightYellow: '#657b83',
      brightBlue: '#839496',
      brightMagenta: '#6c71c4',
      brightCyan: '#93a1a1',
      brightWhite: '#fdf6e3',
    },
  },
  {
    id: 'tango-dark',
    title: 'Tango Dark',
    base: 'dark',
    palette: {
      background: '#000000',
      foreground: '#ffffff',
      cursor: '#ffffff',
      selectionBackground: 'rgba(255, 255, 255, 0.25)',
      black: '#000000',
      red: '#cc0000',
      green: '#4e9a06',
      yellow: '#c4a000',
      blue: '#3465a4',
      magenta: '#75507b',
      cyan: '#06989a',
      white: '#d3d7cf',
      brightBlack: '#555753',
      brightRed: '#ef2929',
      brightGreen: '#8ae234',
      brightYellow: '#fce94f',
      brightBlue: '#729fcf',
      brightMagenta: '#ad7fa8',
      brightCyan: '#34e2e2',
      brightWhite: '#eeeeec',
    },
  },
  {
    id: 'tango-light',
    title: 'Tango Light',
    base: 'light',
    palette: {
      background: '#ffffff',
      foreground: '#000000',
      cursor: '#000000',
      selectionBackground: 'rgba(0, 0, 0, 0.2)',
      black: '#000000',
      red: '#cc0000',
      green: '#4e9a06',
      yellow: '#c4a000',
      blue: '#3465a4',
      magenta: '#75507b',
      cyan: '#06989a',
      white: '#d3d7cf',
      brightBlack: '#555753',
      brightRed: '#ef2929',
      brightGreen: '#8ae234',
      brightYellow: '#fce94f',
      brightBlue: '#729fcf',
      brightMagenta: '#ad7fa8',
      brightCyan: '#34e2e2',
      brightWhite: '#eeeeec',
    },
  },
  {
    id: 'ubuntu',
    title: 'Ubuntu',
    base: 'dark',
    palette: {
      background: '#300a24',
      foreground: '#eeeeec',
      cursor: '#bbbbbb',
      selectionBackground: 'rgba(238, 238, 236, 0.2)',
      black: '#2e3436',
      red: '#cc0000',
      green: '#4e9a06',
      yellow: '#c4a000',
      blue: '#3465a4',
      magenta: '#75507b',
      cyan: '#06989a',
      white: '#d3d7cf',
      brightBlack: '#555753',
      brightRed: '#ef2929',
      brightGreen: '#8ae234',
      brightYellow: '#fce94f',
      brightBlue: '#729fcf',
      brightMagenta: '#ad7fa8',
      brightCyan: '#34e2e2',
      brightWhite: '#eeeeec',
    },
  },
  {
    id: 'vscode-dark-modern',
    title: 'VSCode Dark Modern',
    base: 'dark',
    palette: {
      background: '#1f1f1f',
      foreground: '#cccccc',
      cursor: '#ffffff',
      selectionBackground: 'rgba(204, 204, 204, 0.2)',
      black: '#000000',
      red: '#cd3131',
      green: '#0dbc79',
      yellow: '#e5e510',
      blue: '#2472c8',
      magenta: '#bc3fbc',
      cyan: '#11a8cd',
      white: '#e5e5e5',
      brightBlack: '#666666',
      brightRed: '#f14c4c',
      brightGreen: '#23d18b',
      brightYellow: '#f5f543',
      brightBlue: '#3b8eea',
      brightMagenta: '#d670d6',
      brightCyan: '#29b8db',
      brightWhite: '#e5e5e5',
    },
  },
  {
    id: 'vscode-light-modern',
    title: 'VSCode Light Modern',
    base: 'light',
    palette: {
      background: '#ffffff',
      foreground: '#3b3b3b',
      cursor: '#000000',
      selectionBackground: 'rgba(59, 59, 59, 0.2)',
      black: '#000000',
      red: '#cd3131',
      green: '#00bc00',
      yellow: '#949800',
      blue: '#0451a5',
      magenta: '#bc05bc',
      cyan: '#0598bc',
      white: '#555555',
      brightBlack: '#666666',
      brightRed: '#cd3131',
      brightGreen: '#14ce14',
      brightYellow: '#b5ba00',
      brightBlue: '#0451a5',
      brightMagenta: '#bc05bc',
      brightCyan: '#0598bc',
      brightWhite: '#a5a5a5',
    },
  },
  {
    id: 'campbell',
    title: 'Campbell',
    base: 'dark',
    palette: {
      background: '#0c0c0c',
      foreground: '#cccccc',
      cursor: '#ffffff',
      selectionBackground: 'rgba(255, 255, 255, 0.25)',
      black: '#0c0c0c',
      red: '#c50f1f',
      green: '#13a10e',
      yellow: '#c19c00',
      blue: '#0037da',
      magenta: '#881798',
      cyan: '#3a96dd',
      white: '#cccccc',
      brightBlack: '#767676',
      brightRed: '#e74856',
      brightGreen: '#16c60c',
      brightYellow: '#f9f1a5',
      brightBlue: '#3b78ff',
      brightMagenta: '#b4009e',
      brightCyan: '#61d6d6',
      brightWhite: '#f2f2f2',
    },
  },
  {
    id: 'vintage',
    title: 'Vintage',
    base: 'dark',
    palette: {
      background: '#000000',
      foreground: '#c0c0c0',
      cursor: '#c0c0c0',
      selectionBackground: 'rgba(192, 192, 192, 0.25)',
      black: '#000000',
      red: '#800000',
      green: '#008000',
      yellow: '#808000',
      blue: '#000080',
      magenta: '#800080',
      cyan: '#008080',
      white: '#c0c0c0',
      brightBlack: '#808080',
      brightRed: '#ff0000',
      brightGreen: '#00ff00',
      brightYellow: '#ffff00',
      brightBlue: '#0000ff',
      brightMagenta: '#ff00ff',
      brightCyan: '#00ffff',
      brightWhite: '#ffffff',
    },
  },
  {
    id: 'dracula',
    title: 'Dracula',
    base: 'dark',
    palette: {
      background: '#282a36',
      foreground: '#f8f8f2',
      cursor: '#f8f8f2',
      selectionBackground: '#44475a',
      black: '#21222c',
      red: '#ff5555',
      green: '#50fa7b',
      yellow: '#f1fa8c',
      blue: '#bd93f9',
      magenta: '#ff79c6',
      cyan: '#8be9fd',
      white: '#f8f8f2',
      brightBlack: '#6272a4',
      brightRed: '#ff6e6e',
      brightGreen: '#69ff94',
      brightYellow: '#ffffa5',
      brightBlue: '#d6acff',
      brightMagenta: '#ff92df',
      brightCyan: '#a4ffff',
      brightWhite: '#ffffff',
    },
  },
  {
    id: 'gruvbox-dark',
    title: 'Gruvbox Dark',
    base: 'dark',
    palette: {
      background: '#282828',
      foreground: '#ebdbb2',
      cursor: '#ebdbb2',
      selectionBackground: '#665c54',
      black: '#282828',
      red: '#cc241d',
      green: '#98971a',
      yellow: '#d79921',
      blue: '#458588',
      magenta: '#b16286',
      cyan: '#689d6a',
      white: '#a89984',
      brightBlack: '#928374',
      brightRed: '#fb4934',
      brightGreen: '#b8bb26',
      brightYellow: '#fabd2f',
      brightBlue: '#83a598',
      brightMagenta: '#d3869b',
      brightCyan: '#8ec07c',
      brightWhite: '#ebdbb2',
    },
  },
  {
    id: 'nord',
    title: 'Nord',
    base: 'dark',
    palette: {
      background: '#2e3440',
      foreground: '#d8dee9',
      cursor: '#d8dee9',
      selectionBackground: '#434c5e',
      black: '#3b4252',
      red: '#bf616a',
      green: '#a3be8c',
      yellow: '#ebcb8b',
      blue: '#81a1c1',
      magenta: '#b48ead',
      cyan: '#88c0d0',
      white: '#e5e9f0',
      brightBlack: '#4c566a',
      brightRed: '#bf616a',
      brightGreen: '#a3be8c',
      brightYellow: '#ebcb8b',
      brightBlue: '#81a1c1',
      brightMagenta: '#b48ead',
      brightCyan: '#8fbcbb',
      brightWhite: '#eceff4',
    },
  },
] as const satisfies ReadonlyArray<BuiltinTerminalColorScheme>;

/** Terminal-only built-in schemes, validated at load like the catalog themes. */
export const BUILTIN_TERMINAL_SCHEMES: ReadonlyArray<BuiltinTerminalColorScheme> = Object.freeze(
  TERMINAL_SCHEME_SOURCES.map((scheme) => ({
    id: scheme.id,
    title: scheme.title,
    base: scheme.base,
    palette: ThemeTerminalPaletteSchema.parse(scheme.palette),
  })),
);

/**
 * Window background per chrome scheme. The window is painted before the
 * renderer runs, so this value cannot come from a CSS custom property.
 */
export const BUILTIN_WINDOW_BACKGROUNDS: Record<UiTheme, string> = {
  dark: '#080a0e',
  dim: '#11151d',
  light: '#ffffff',
};

export interface BuiltinCatalogTheme {
  id: string;
  title: string;
  base: ThemeBase;
  tokens: Partial<Record<ThemeTokenKey, string>>;
  terminal: ThemeTerminalPalette;
}

/**
 * The adapted themes shipped with Nest. `satisfies` keeps the token names and
 * terminal keys checked at compile time; `ThemeFileSchema` then validates the
 * same data at load, so a bad value fails loudly instead of painting the UI.
 */
const CATALOG_THEME_SOURCES = [
  {
    id: 'tokyo-night',
    title: 'Tokyo Night',
    base: 'dark',
    tokens: {
      '--bg': '#1a1b26',
      '--panel': '#16161e',
      '--panel-2': '#1f2335',
      '--border': '#292e42',
      '--border-soft': '#1f2335',
      '--text': '#c0caf5',
      '--muted': '#8c95bd',
      '--dim': '#757da8',
      '--blue': '#7aa2f7',
      '--green': '#9ece6a',
      '--purple': '#bb9af7',
      '--amber': '#e0af68',
      '--red': '#f7768e',
      '--teal': '#73daca',
      '--surface-input': '#14151e',
      '--surface-elevated': '#1b1d2b',
      '--surface-hover': '#24283b',
      '--surface-sunken': '#13141c',
      '--titlebar-bg': '#16161e',
      '--scrollbar-thumb': '#292e42',
      '--scrollbar-thumb-hover': '#3b4261',
      '--border-strong': '#3d59a1',
      '--accent-btn-bg': '#385191',
      '--accent-btn-bg-hover': '#4462ad',
      '--accent-btn-border': '#4e6ec0',
      '--accent-btn-text': '#ffffff',
      '--scrim': 'rgba(10, 11, 18, 0.62)',
      '--scrim-strong': 'rgba(10, 11, 18, 0.78)',
    },
    terminal: {
      background: '#16161e',
      foreground: '#a9b1d6',
      cursor: '#c0caf5',
      selectionBackground: '#282b3b',
      black: '#363b54',
      red: '#f7768e',
      green: '#73daca',
      yellow: '#e0af68',
      blue: '#7aa2f7',
      magenta: '#bb9af7',
      cyan: '#7dcfff',
      white: '#a9b1d6',
      brightBlack: '#565f89',
      brightRed: '#f7768e',
      brightGreen: '#73daca',
      brightYellow: '#e0af68',
      brightBlue: '#7aa2f7',
      brightMagenta: '#bb9af7',
      brightCyan: '#7dcfff',
      brightWhite: '#c0caf5',
    },
  },
  {
    id: 'catppuccin-mocha',
    title: 'Catppuccin Mocha',
    base: 'dark',
    tokens: {
      '--bg': '#1e1e2e',
      '--panel': '#181825',
      '--panel-2': '#313244',
      '--border': '#313244',
      '--border-soft': '#242536',
      '--text': '#cdd6f4',
      '--muted': '#a6adc8',
      '--dim': '#7f849c',
      '--blue': '#89b4fa',
      '--green': '#a6e3a1',
      '--purple': '#cba6f7',
      '--amber': '#f9e2af',
      '--red': '#f38ba8',
      '--teal': '#94e2d5',
      '--surface-input': '#181825',
      '--surface-elevated': '#232336',
      '--surface-hover': '#313244',
      '--surface-sunken': '#11111b',
      '--titlebar-bg': '#181825',
      '--scrollbar-thumb': '#45475a',
      '--scrollbar-thumb-hover': '#585b70',
      '--border-strong': '#585b70',
      '--accent-btn-bg': '#89b4fa',
      '--accent-btn-bg-hover': '#74c7ec',
      '--accent-btn-border': '#b4befe',
      '--accent-btn-text': '#11111b',
      '--scrim': 'rgba(17, 17, 27, 0.62)',
      '--scrim-strong': 'rgba(17, 17, 27, 0.78)',
    },
    terminal: {
      background: '#1e1e2e',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      selectionBackground: 'rgba(180, 190, 254, 0.25)',
      black: '#45475a',
      red: '#f38ba8',
      green: '#a6e3a1',
      yellow: '#f9e2af',
      blue: '#89b4fa',
      magenta: '#f5c2e7',
      cyan: '#94e2d5',
      white: '#bac2de',
      brightBlack: '#585b70',
      brightRed: '#f38ba8',
      brightGreen: '#a6e3a1',
      brightYellow: '#f9e2af',
      brightBlue: '#89b4fa',
      brightMagenta: '#f5c2e7',
      brightCyan: '#94e2d5',
      brightWhite: '#a6adc8',
    },
  },
  {
    id: 'catppuccin-latte',
    title: 'Catppuccin Latte',
    base: 'light',
    tokens: {
      '--bg': '#eff1f5',
      '--panel': '#e6e9ef',
      '--panel-2': '#dce0e8',
      '--border': '#ccd0da',
      '--border-soft': '#d9dde6',
      '--text': '#4c4f69',
      '--muted': '#5c5f77',
      '--dim': '#62657c',
      '--blue': '#195de6',
      '--green': '#2c7a26',
      '--purple': '#8839ef',
      '--amber': '#9a5300',
      '--red': '#d20f39',
      '--teal': '#0f767c',
      '--surface-input': '#ffffff',
      '--surface-elevated': '#ffffff',
      '--surface-hover': '#dce0e8',
      '--surface-sunken': '#e6e9ef',
      '--titlebar-bg': '#e6e9ef',
      '--scrollbar-thumb': '#bcc0cc',
      '--scrollbar-thumb-hover': '#acb0be',
      '--border-strong': '#7287fd',
      '--accent-btn-bg': '#1e66f5',
      '--accent-btn-bg-hover': '#1654d4',
      '--accent-btn-border': '#1654d4',
      '--accent-btn-text': '#ffffff',
      '--scrim': 'rgba(76, 79, 105, 0.32)',
      '--scrim-strong': 'rgba(76, 79, 105, 0.45)',
    },
    terminal: {
      background: '#eff1f5',
      foreground: '#4c4f69',
      cursor: '#dc8a78',
      selectionBackground: 'rgba(114, 135, 253, 0.22)',
      black: '#5c5f77',
      red: '#d20f39',
      green: '#40a02b',
      yellow: '#df8e1d',
      blue: '#1e66f5',
      magenta: '#ea76cb',
      cyan: '#179299',
      white: '#acb0be',
      brightBlack: '#6c6f85',
      brightRed: '#d20f39',
      brightGreen: '#40a02b',
      brightYellow: '#df8e1d',
      brightBlue: '#1e66f5',
      brightMagenta: '#ea76cb',
      brightCyan: '#179299',
      brightWhite: '#bcc0cc',
    },
  },
  {
    id: 'graphite-slate',
    title: 'Graphite Slate',
    base: 'dark',
    tokens: {
      '--bg': '#0d1113',
      '--panel': '#181818',
      '--panel-2': '#232323',
      '--border': '#2f2f2f',
      '--border-soft': '#212121',
      '--text': '#f0f0f0',
      '--muted': '#a9a9a9',
      '--dim': '#7c7c7c',
      '--blue': '#82aaff',
      '--green': '#4ec27a',
      '--purple': '#b06fde',
      '--amber': '#e0a75e',
      '--red': '#ef5f5f',
      '--teal': '#62c6cf',
      '--surface-input': '#141a1b',
      '--surface-elevated': '#1f1f1f',
      '--surface-hover': '#1f2625',
      '--surface-sunken': '#090c0d',
      '--titlebar-bg': '#1c1c1c',
      '--scrollbar-thumb': '#2f2f2f',
      '--scrollbar-thumb-hover': '#3f3f3f',
      '--border-strong': '#44514f',
      '--accent-btn-bg': '#2c4a70',
      '--accent-btn-bg-hover': '#36608f',
      '--accent-btn-border': '#4a7cb5',
      '--accent-btn-text': '#eaf2ff',
      '--scrim': 'rgba(6, 9, 10, 0.62)',
      '--scrim-strong': 'rgba(6, 9, 10, 0.78)',
    },
    terminal: {
      background: '#0d1113',
      foreground: '#f0f0f0',
      cursor: '#82aaff',
      selectionBackground: 'rgba(130, 170, 255, 0.25)',
      black: '#1d2425',
      red: '#ef5f5f',
      green: '#4ec27a',
      yellow: '#e0a75e',
      blue: '#82aaff',
      magenta: '#b06fde',
      cyan: '#62c6cf',
      white: '#c8d3dd',
      brightBlack: '#5f6d75',
      brightRed: '#ff8080',
      brightGreen: '#6ee09a',
      brightYellow: '#f0bd7e',
      brightBlue: '#a2c0ff',
      brightMagenta: '#c99aef',
      brightCyan: '#8adbe2',
      brightWhite: '#f7fafc',
    },
  },
] as const satisfies ReadonlyArray<BuiltinCatalogTheme>;

export const BUILTIN_CATALOG_THEMES: ReadonlyArray<BuiltinCatalogTheme> = Object.freeze(
  CATALOG_THEME_SOURCES.map((theme) => {
    const parsed = ThemeFileSchema.parse({
      schemaVersion: 1,
      base: theme.base,
      tokens: theme.tokens,
      terminal: theme.terminal,
    });
    return {
      id: theme.id,
      title: theme.title,
      base: parsed.base,
      tokens: parsed.tokens as Partial<Record<ThemeTokenKey, string>>,
      terminal: theme.terminal,
    };
  }),
);

export type TerminalColorSchemeSource = 'builtin-terminal' | 'builtin-catalog' | 'extension';

export interface TerminalColorScheme {
  /**
   * Stable selector value: `builtin:<key>` for the Nest legacy palettes, and
   * `id:<id>` for every entry that stores a `terminal.themeId` (built-in
   * terminal schemes, UI catalog themes and extension themes alike).
   */
  value: string;
  /** Raw id stored in `terminal.themeId` (or null for legacy `builtin:*` entries). */
  themeId: string | null;
  /** Built-in fallback `TerminalTheme` when `themeId === null`. */
  builtinTheme?: TerminalTheme;
  title: string;
  base: ThemeBase;
  source: TerminalColorSchemeSource;
  palette: ThemeTerminalPalette;
}

/** The three original terminal palettes, selectable without a stored id. */
const LEGACY_TERMINAL_SCHEMES: ReadonlyArray<{
  theme: TerminalTheme;
  value: string;
  title: string;
  base: ThemeBase;
}> = [
  { theme: 'nest', value: 'builtin:nest', title: 'Nest Dark', base: 'dark' },
  { theme: 'solarized', value: 'builtin:solarized', title: 'Solarized Dark', base: 'dark' },
  { theme: 'paper', value: 'builtin:paper', title: 'Paper Light', base: 'light' },
];

/**
 * Every palette the terminal picker may offer, in the order it shows them:
 * the legacy Nest palettes, then the terminal-only schemes, then the UI themes
 * that carry a terminal palette of their own, then extension themes.
 */
export function listTerminalColorSchemes(
  activeThemes: readonly ResolvedExtensionTheme[] = [],
): TerminalColorScheme[] {
  const schemes: TerminalColorScheme[] = LEGACY_TERMINAL_SCHEMES.map((legacy) => ({
    value: legacy.value,
    themeId: null,
    builtinTheme: legacy.theme,
    title: legacy.title,
    base: legacy.base,
    source: 'builtin-terminal',
    palette: BUILTIN_TERMINAL_THEMES[legacy.theme],
  }));

  for (const scheme of BUILTIN_TERMINAL_SCHEMES) {
    schemes.push({
      value: `id:${scheme.id}`,
      themeId: scheme.id,
      title: scheme.title,
      base: scheme.base,
      source: 'builtin-terminal',
      palette: { ...terminalFallback(scheme.base), ...scheme.palette },
    });
  }

  for (const theme of BUILTIN_CATALOG_THEMES) {
    schemes.push({
      value: `id:${theme.id}`,
      themeId: theme.id,
      title: theme.title,
      base: theme.base,
      source: 'builtin-catalog',
      palette: { ...terminalFallback(theme.base), ...theme.terminal },
    });
  }

  for (const theme of activeThemes) {
    if (!theme.terminal) continue;
    schemes.push({
      value: `id:${theme.fullId}`,
      themeId: theme.fullId,
      title: theme.title,
      base: theme.base,
      source: 'extension',
      palette: { ...terminalFallback(theme.base), ...theme.terminal },
    });
  }

  return schemes;
}

export type ThemeOptionSource = 'builtin-catalog' | 'extension';

export interface ThemeOption {
  /** Catalog id, or `packageId/themeId` for an extension theme. */
  id: string;
  title: string;
  base: ThemeBase;
  source: ThemeOptionSource;
}

/** Every theme the Appearance picker may offer: built-ins first, then extensions. */
export function listAvailableThemeOptions(extensions: readonly ExtensionRecord[]): ThemeOption[] {
  const options: ThemeOption[] = BUILTIN_CATALOG_THEMES.map((theme) => ({
    id: theme.id,
    title: theme.title,
    base: theme.base,
    source: 'builtin-catalog',
  }));

  for (const extension of extensions) {
    if (!extension.enabled || extension.status !== 'active') continue;
    for (const theme of extension.themes) {
      options.push({
        id: theme.fullId,
        title: theme.title,
        base: theme.base,
        source: 'extension',
      });
    }
  }

  return options;
}

export interface ResolvedUiTheme {
  base: ThemeBase;
  tokens: Partial<Record<ThemeTokenKey, string>>;
  terminal: ThemeTerminalPalette | undefined;
  /** The catalog id or extension theme full id that was applied; null for a plain scheme. */
  resolvedThemeId: string | null;
}

/** The chrome theme a settings pair actually resolves to. */
export function resolveUiTheme(
  uiTheme: UiTheme,
  uiThemeId: string | null | undefined,
  activeThemes: readonly ResolvedExtensionTheme[] = [],
): ResolvedUiTheme {
  if (uiThemeId) {
    const builtin = BUILTIN_CATALOG_THEMES.find((theme) => theme.id === uiThemeId);
    if (builtin) {
      return {
        base: builtin.base,
        tokens: builtin.tokens,
        terminal: builtin.terminal,
        resolvedThemeId: builtin.id,
      };
    }

    const extension = activeThemes.find((theme) => theme.fullId === uiThemeId);
    if (extension) {
      return {
        base: extension.base,
        tokens: extension.tokens,
        terminal: extension.terminal,
        resolvedThemeId: extension.fullId,
      };
    }
  }

  return { base: uiTheme, tokens: {}, terminal: undefined, resolvedThemeId: null };
}

/** The palette tokens of the base schemes; mirrors the three base blocks of `styles.css`. */
export type StatusBaseToken = '--blue' | '--green' | '--amber' | '--red' | '--teal' | '--purple';

export const BASE_SCHEME_PALETTE: Readonly<
  Record<ThemeBase, Readonly<Record<StatusBaseToken, string>>>
> = {
  dark: {
    '--blue': '#7aa2f7',
    '--green': '#9ece6a',
    '--amber': '#e0af68',
    '--red': '#f7768e',
    '--teal': '#73cfc3',
    '--purple': '#bb9af7',
  },
  dim: {
    '--blue': '#7aa2f7',
    '--green': '#9ece6a',
    '--amber': '#e0af68',
    '--red': '#f7768e',
    '--teal': '#73cfc3',
    '--purple': '#bb9af7',
  },
  light: {
    '--blue': '#0969da',
    '--green': '#1a7f37',
    '--amber': '#9a6700',
    '--red': '#cf222e',
    '--teal': '#08766e',
    '--purple': '#8250df',
  },
};

/** The base token each slot takes in the `theme` and `classic` presets. */
export const STATUS_SLOT_BASE_TOKEN: Readonly<Record<StatusColorSlot, StatusBaseToken>> = {
  running: '--blue',
  ready: '--green',
  waiting: '--amber',
  failed: '--red',
  idle: '--teal',
  gitAdded: '--green',
  gitModified: '--amber',
  gitDeleted: '--red',
  gitConflict: '--red',
  gitRenamed: '--purple',
  gitUntracked: '--blue',
  gitBehind: '--blue',
};

/** The eight semantic families the twelve status slots are grouped into. */
export type StatusFamily =
  'info' | 'active' | 'ok' | 'warn' | 'error' | 'critical' | 'neutral' | 'renamed';

/** Order in which family hues are placed and pushed away from collisions. */
export const STATUS_FAMILY_ORDER: readonly StatusFamily[] = [
  'info',
  'active',
  'ok',
  'warn',
  'error',
  'critical',
  'neutral',
  'renamed',
];

/** The family each slot belongs to. */
export const STATUS_SLOT_FAMILY: Readonly<Record<StatusColorSlot, StatusFamily>> = {
  running: 'active',
  ready: 'ok',
  waiting: 'warn',
  failed: 'error',
  idle: 'neutral',
  gitAdded: 'ok',
  gitModified: 'warn',
  gitDeleted: 'error',
  gitConflict: 'critical',
  gitRenamed: 'renamed',
  gitUntracked: 'info',
  gitBehind: 'info',
};

/** OKLCH hue anchors of the `classic` preset, in degrees. */
export const CLASSIC_FAMILY_HUES: Readonly<Record<StatusFamily, number>> = {
  info: 235,
  active: 275,
  ok: 145,
  warn: 75,
  error: 27,
  critical: 350,
  neutral: 195,
  renamed: 305,
};

/** Minimum hue distance, in degrees, kept from the accent and between families. */
export const STATUS_FAMILY_HUE_GAPS = { accent: 30, family: 26 } as const;

/** Minimum WCAG contrast every slot keeps against the theme background and panel. */
export const STATUS_MIN_CONTRAST = 4.5;

/** Leftmost slot of each family. */
const FAMILY_PRIMARY_SLOT: Readonly<Record<StatusFamily, StatusColorSlot>> = {
  active: 'running',
  ok: 'ready',
  warn: 'waiting',
  error: 'failed',
  critical: 'gitConflict',
  neutral: 'idle',
  renamed: 'gitRenamed',
  info: 'gitUntracked',
};

/** Second slot of the families that carry one; it shares the hue, not the lightness. */
const FAMILY_SECONDARY_SLOT: Readonly<Partial<Record<StatusFamily, StatusColorSlot>>> = {
  ok: 'gitAdded',
  warn: 'gitModified',
  error: 'gitDeleted',
  info: 'gitBehind',
};

/** Per-family chroma multiplier applied to the family base chroma. */
const FAMILY_CHROMA_SCALE: Readonly<Record<StatusFamily, number>> = {
  info: 0.9,
  active: 1,
  ok: 1,
  warn: 1,
  error: 1,
  critical: 1,
  neutral: 0.55,
  renamed: 0.9,
};

/** Theme tokens the `theme` preset takes its family anchors and chroma from. */
const THEME_FAMILY_TOKENS = {
  ok: '--green',
  warn: '--amber',
  error: '--red',
  neutral: '--teal',
  renamed: '--purple',
  info: '--blue',
} as const satisfies Record<Exclude<StatusFamily, 'active' | 'critical'>, StatusBaseToken>;

export interface StatusPaletteInput {
  preset: StatusPalettePreset;
  colors: Partial<Record<StatusColorSlot, string>>;
  /** The effective accent: an explicit accent when one is set, otherwise the theme or base blue. */
  accent: string;
  base: ThemeBase;
  /** The theme tokens layered over the base scheme. */
  tokens: Partial<Record<ThemeTokenKey, string>>;
  /** The background the slots are painted on; unparsable values fall back to the base scheme. */
  background: string;
  /** The panel the slots are painted on; defaults to the background. */
  surface?: string;
}

/** Every slot as a lowercase `#rrggbb`. Pure. */
export function resolveStatusPalette(input: StatusPaletteInput): Record<StatusColorSlot, string> {
  const accent = input.accent.trim().toLowerCase();
  const computed = presetColors(input, accent);
  const palette = {} as Record<StatusColorSlot, string>;
  for (const slot of STATUS_COLOR_SLOTS) {
    const override = input.colors[slot]?.trim().toLowerCase();
    palette[slot] = override || computed[slot];
  }
  return palette;
}

/** Normalises an angle to [0, 360). */
function normalizeHue(hue: number): number {
  const wrapped = hue % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/** Keeps a value inside the band a readable status colour lives in. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Places every family hue: an anchor that collides with the accent or with an
 * already placed family walks outward in one-degree steps until it fits.
 */
function resolveFamilyHues(
  anchors: Readonly<Record<StatusFamily, number>>,
  accentHue: number,
  accentGap: number = STATUS_FAMILY_HUE_GAPS.accent,
  familyGap: number = STATUS_FAMILY_HUE_GAPS.family,
): Record<StatusFamily, number> {
  const placed: number[] = [];
  const result = {} as Record<StatusFamily, number>;
  for (const family of STATUS_FAMILY_ORDER) {
    const start = normalizeHue(anchors[family]);
    const acceptable = (candidate: number): boolean =>
      hueDistance(candidate, accentHue) >= accentGap &&
      placed.every((other) => hueDistance(candidate, other) >= familyGap);
    let chosen = start;
    if (!acceptable(start)) {
      for (let step = 1; step <= 180; step += 1) {
        const forward = normalizeHue(start + step);
        if (acceptable(forward)) {
          chosen = forward;
          break;
        }
        const backward = normalizeHue(start - step);
        if (acceptable(backward)) {
          chosen = backward;
          break;
        }
      }
    }
    placed.push(chosen);
    result[family] = chosen;
  }
  return result;
}

/** Family anchors and base chroma for a preset. */
function presetFamilies(
  input: StatusPaletteInput,
  accentLch: Oklch,
): { anchors: Record<StatusFamily, number>; chroma: Record<StatusFamily, number> } {
  const uniformChroma = (value: number): Record<StatusFamily, number> => {
    const record = {} as Record<StatusFamily, number>;
    for (const family of STATUS_FAMILY_ORDER) record[family] = value;
    return record;
  };

  if (input.preset === 'accent') {
    return {
      anchors: { ...CLASSIC_FAMILY_HUES, info: accentLch.h },
      chroma: uniformChroma(clamp(accentLch.c, 0.11, 0.17)),
    };
  }

  if (input.preset === 'classic') {
    return { anchors: { ...CLASSIC_FAMILY_HUES }, chroma: uniformChroma(0.15) };
  }

  const basePalette = BASE_SCHEME_PALETTE[input.base];
  const fromTheme = (family: keyof typeof THEME_FAMILY_TOKENS): { h: number; c: number } => {
    const token = THEME_FAMILY_TOKENS[family];
    const themed = input.tokens[token]?.trim();
    const raw = themed && hexToOklch(themed) ? themed : basePalette[token];
    const lch = hexToOklch(raw) ?? { l: 0.5, c: 0, h: 0 };
    return { h: lch.h, c: clamp(lch.c, 0.11, 0.17) };
  };
  const ok = fromTheme('ok');
  const warn = fromTheme('warn');
  const error = fromTheme('error');
  const neutral = fromTheme('neutral');
  const renamed = fromTheme('renamed');
  const info = fromTheme('info');
  return {
    anchors: {
      info: info.h,
      active: normalizeHue(info.h + 40),
      ok: ok.h,
      warn: warn.h,
      error: error.h,
      critical: normalizeHue(error.h - 37),
      neutral: neutral.h,
      renamed: renamed.h,
    },
    chroma: {
      info: info.c,
      active: info.c,
      ok: ok.c,
      warn: warn.c,
      error: error.c,
      critical: error.c,
      neutral: neutral.c,
      renamed: renamed.c,
    },
  };
}

/** Whether an OKLCH colour is readable on every background. */
function passesContrast(h: number, c: number, l: number, backgrounds: readonly string[]): boolean {
  const hex = oklchToHex({ l, c, h });
  return backgrounds.every((bg) => contrastRatio(hex, bg) >= STATUS_MIN_CONTRAST);
}

/**
 * Picks the lightness closest to the preferred one that still reaches the
 * minimum contrast on every background, moving away from the background.
 */
function solveLightness(
  h: number,
  c: number,
  preferred: number,
  dark: boolean,
  backgrounds: readonly string[],
): number {
  if (passesContrast(h, c, preferred, backgrounds)) return preferred;
  const extreme = dark ? 1 : 0;
  if (!passesContrast(h, c, extreme, backgrounds)) return extreme;
  let lo = dark ? preferred : 0;
  let hi = dark ? 1 : preferred;
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    if (passesContrast(h, c, mid, backgrounds)) {
      if (dark) hi = mid;
      else lo = mid;
    } else if (dark) lo = mid;
    else hi = mid;
  }
  return dark ? hi : lo;
}

/** The preset colours of every slot, before overrides. */
function presetColors(input: StatusPaletteInput, accent: string): Record<StatusColorSlot, string> {
  const accentHex = /^#[0-9a-f]{6}$/.test(accent)
    ? accent
    : BASE_SCHEME_PALETTE[input.base]['--blue'];
  const accentLch = hexToOklch(accentHex) ?? { l: 0.5, c: 0, h: 0 };

  const parsedBackgrounds: string[] = [];
  for (const candidate of [input.background, input.surface]) {
    if (typeof candidate === 'string' && hexToOklch(candidate)) parsedBackgrounds.push(candidate);
  }
  const backgrounds =
    parsedBackgrounds.length > 0 ? parsedBackgrounds : [BUILTIN_WINDOW_BACKGROUNDS[input.base]];
  const firstBackground = backgrounds[0] ?? BUILTIN_WINDOW_BACKGROUNDS[input.base];
  const dark =
    contrastRatio('#ffffff', firstBackground) >= contrastRatio('#000000', firstBackground);

  const { anchors, chroma } = presetFamilies(input, accentLch);
  const hues = resolveFamilyHues(anchors, accentLch.h);

  const preferredPrimary = dark ? 0.76 : 0.48;
  const palette = {} as Record<StatusColorSlot, string>;
  for (const family of STATUS_FAMILY_ORDER) {
    const hue = hues[family];
    const familyChroma = chroma[family] * FAMILY_CHROMA_SCALE[family];
    const primaryLightness = solveLightness(hue, familyChroma, preferredPrimary, dark, backgrounds);
    palette[FAMILY_PRIMARY_SLOT[family]] = oklchToHex({
      l: primaryLightness,
      c: familyChroma,
      h: hue,
    });

    const secondary = FAMILY_SECONDARY_SLOT[family];
    if (!secondary) continue;
    const secondaryChroma = familyChroma * 0.85;
    const preferredSecondary = clamp(primaryLightness + (dark ? 0.09 : -0.09), 0, 1);
    const secondaryLightness = solveLightness(
      hue,
      secondaryChroma,
      preferredSecondary,
      dark,
      backgrounds,
    );
    palette[secondary] = oklchToHex({ l: secondaryLightness, c: secondaryChroma, h: hue });
  }
  return palette;
}

/** The palette one appearance resolves to; `computeAppearanceStylePlan` uses it. */
export function resolveAppearanceStatusPalette(
  appearance: Pick<AppearanceInput, 'uiTheme' | 'uiThemeId' | 'uiAccent' | 'statusPalette'>,
  activeThemes: readonly ResolvedExtensionTheme[] = [],
): Record<StatusColorSlot, string> {
  const resolved = resolveUiTheme(appearance.uiTheme, appearance.uiThemeId, activeThemes);
  const accent =
    appearance.uiAccent.toLowerCase() === DEFAULT_UI_ACCENT.toLowerCase()
      ? (resolved.tokens['--blue'] ?? BASE_SCHEME_PALETTE[resolved.base]['--blue'])
      : appearance.uiAccent.toLowerCase();
  const background = resolved.tokens['--bg'] ?? BUILTIN_WINDOW_BACKGROUNDS[resolved.base];
  const surface = resolved.tokens['--panel'] ?? background;
  return resolveStatusPalette({
    preset: appearance.statusPalette?.preset ?? 'accent',
    colors: appearance.statusPalette?.colors ?? {},
    accent,
    base: resolved.base,
    tokens: resolved.tokens,
    background,
    surface,
  });
}

export interface AppearanceInput {
  uiTheme: UiTheme;
  uiThemeId?: string | null;
  uiDensity: number;
  /** Interface text size in pixels; omitted keeps `DEFAULT_UI_FONT_SIZE`. */
  uiFontSize?: number;
  uiFontFamily: string;
  uiAccent: string;
  diffAppearance?: DiffAppearance;
  /** Status and git label colours; omitted resolves the default accent preset. */
  statusPalette?: StatusPalette;
}

export interface AppearanceStylePlan {
  /** Value for `document.documentElement[data-theme]`. */
  dataTheme: UiTheme;
  resolvedThemeId: string | null;
  /** Custom properties to write, including the ones that are always set. */
  setProperties: Record<string, string>;
  /** Custom properties to clear, so a previous theme cannot leak through. */
  removeProperties: string[];
  /** Colour the window is painted with before the renderer styles anything. */
  windowBackground: string;
}

/**
 * Turns appearance settings into the CSS custom properties the renderer writes.
 *
 * Precedence is base scheme, then the selected theme, then an explicit accent:
 * a user-picked accent wins over the theme's `--blue`, and every token the
 * theme does not define is cleared so the base scheme shows through.
 */
export function computeAppearanceStylePlan(
  appearance: AppearanceInput,
  activeThemes: readonly ResolvedExtensionTheme[] = [],
): AppearanceStylePlan {
  const resolved = resolveUiTheme(appearance.uiTheme, appearance.uiThemeId, activeThemes);
  const diff = appearance.diffAppearance ?? DEFAULT_DIFF_APPEARANCE;
  const strong = diff.contrast === 'strong';
  const fontSize = appearance.uiFontSize ?? DEFAULT_UI_FONT_SIZE;

  const setProperties: Record<string, string> = {
    '--density': String(appearance.uiDensity),
    '--ui-font-size': `${fontSize}px`,
    '--font-scale': String(Number((fontSize / DEFAULT_UI_FONT_SIZE).toFixed(4))),
    '--diff-font-size': `${diff.fontSize}px`,
    '--diff-line-height': String(diff.lineHeight),
    '--diff-change-fill': strong ? '29%' : '16%',
    '--diff-change-fill-light': strong ? '20%' : '10%',
    '--diff-change-edge': strong ? '3px' : '1px',
  };
  const removeProperties: string[] = [];
  if (diff.fontFamily) setProperties['--diff-font'] = diff.fontFamily;
  else removeProperties.push('--diff-font');

  const fontFamily = appearance.uiFontFamily.trim();
  if (fontFamily) {
    setProperties['--sans'] = fontFamily;
  } else {
    removeProperties.push('--sans');
  }

  const accent = appearance.uiAccent.toLowerCase();
  const hasExplicitAccent = accent !== DEFAULT_UI_ACCENT.toLowerCase();

  for (const key of ALLOWED_THEME_TOKENS) {
    if (key === '--blue' && hasExplicitAccent) {
      setProperties[key] = accent;
      continue;
    }
    const value = resolved.tokens[key];
    if (value) {
      setProperties[key] = value;
    } else {
      removeProperties.push(key);
    }
  }

  // The status palette is always resolved and written; its twelve tokens stay
  // out of `ALLOWED_THEME_TOKENS`, so no theme file and no `removeProperties`
  // entry can touch them.
  const statusPalette = resolveAppearanceStatusPalette(appearance, activeThemes);
  for (const slot of STATUS_COLOR_SLOTS) {
    setProperties[STATUS_COLOR_TOKENS[slot]] = statusPalette[slot];
  }

  return {
    dataTheme: resolved.base,
    resolvedThemeId: resolved.resolvedThemeId,
    setProperties,
    removeProperties,
    windowBackground: resolved.tokens['--bg'] ?? BUILTIN_WINDOW_BACKGROUNDS[resolved.base],
  };
}

function terminalFallback(base: ThemeBase): ThemeTerminalPalette {
  return base === 'light' ? BUILTIN_TERMINAL_THEMES.paper : BUILTIN_TERMINAL_THEMES.nest;
}

/**
 * Layers the four overridable colours over a resolved palette. The input is
 * never mutated, so the caller can keep sharing the built-in objects.
 */
export function applyTerminalColorOverrides(
  palette: ThemeTerminalPalette,
  overrides: TerminalColorOverrides | undefined,
): ThemeTerminalPalette {
  if (!overrides) return palette;

  const next: ThemeTerminalPalette = { ...palette };
  if (overrides.background) next.background = overrides.background;
  if (overrides.foreground) next.foreground = overrides.foreground;
  if (overrides.selectionBackground) next.selectionBackground = overrides.selectionBackground;
  if (overrides.cursor) next.cursor = overrides.cursor;
  return next;
}

/**
 * The xterm palette for the terminal settings. A terminal may follow the chrome
 * theme or pick its own; in both cases the theme's terminal colours are merged
 * over the built-in palette for the matching base scheme, and the user's
 * colour overrides are applied last so they work either way.
 */
export function resolveTerminalPalette(
  terminal: Pick<TerminalPreferences, 'theme' | 'themeId' | 'linkToUiTheme' | 'colorOverrides'>,
  uiTheme: UiTheme,
  uiThemeId: string | null | undefined,
  activeThemes: readonly ResolvedExtensionTheme[] = [],
): ThemeTerminalPalette {
  if (terminal.linkToUiTheme) {
    const resolved = resolveUiTheme(uiTheme, uiThemeId, activeThemes);
    const fallback = terminalFallback(resolved.base);
    const linked = resolved.terminal ? { ...fallback, ...resolved.terminal } : fallback;
    return applyTerminalColorOverrides(linked, terminal.colorOverrides);
  }

  if (terminal.themeId) {
    const scheme = BUILTIN_TERMINAL_SCHEMES.find((entry) => entry.id === terminal.themeId);
    if (scheme) {
      return applyTerminalColorOverrides(
        { ...terminalFallback(scheme.base), ...scheme.palette },
        terminal.colorOverrides,
      );
    }

    const builtin = BUILTIN_CATALOG_THEMES.find((theme) => theme.id === terminal.themeId);
    if (builtin) {
      return applyTerminalColorOverrides(
        { ...terminalFallback(builtin.base), ...builtin.terminal },
        terminal.colorOverrides,
      );
    }

    const extension = activeThemes.find((theme) => theme.fullId === terminal.themeId);
    if (extension?.terminal) {
      return applyTerminalColorOverrides(
        { ...terminalFallback(extension.base), ...extension.terminal },
        terminal.colorOverrides,
      );
    }
  }

  return applyTerminalColorOverrides(
    BUILTIN_TERMINAL_THEMES[terminal.theme],
    terminal.colorOverrides,
  );
}
