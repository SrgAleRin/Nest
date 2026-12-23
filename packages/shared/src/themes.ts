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

/** Hue, in degrees, each derived slot takes in the `accent` preset. */
const ACCENT_PRESET_HUES: Readonly<Partial<Record<StatusColorSlot, number>>> = {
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

export interface StatusPaletteInput {
  preset: StatusPalettePreset;
  colors: Partial<Record<StatusColorSlot, string>>;
  /** The effective accent: an explicit accent when one is set, otherwise the theme or base blue. */
  accent: string;
  base: ThemeBase;
  /** The theme tokens layered over the base scheme. */
  tokens: Partial<Record<ThemeTokenKey, string>>;
}

/** Every slot as a lowercase `#rrggbb`. Pure. */
export function resolveStatusPalette(input: StatusPaletteInput): Record<StatusColorSlot, string> {
  const accent = input.accent.trim().toLowerCase();
  const palette = {} as Record<StatusColorSlot, string>;
  for (const slot of STATUS_COLOR_SLOTS) {
    const override = input.colors[slot]?.trim().toLowerCase();
    palette[slot] = override || presetColor(slot, input, accent);
  }
  return palette;
}

/** The colour the accent preset derives its hues from: six-digit hex, else the base blue. */
function derivableAccent(accent: string, base: ThemeBase): string {
  return /^#[0-9a-f]{6}$/.test(accent) ? accent : BASE_SCHEME_PALETTE[base]['--blue'];
}

/** The colour one slot takes from the preset, before overrides are applied. */
function presetColor(slot: StatusColorSlot, input: StatusPaletteInput, accent: string): string {
  const base = BASE_SCHEME_PALETTE[input.base];
  const token = STATUS_SLOT_BASE_TOKEN[slot];
  const baseColor = base[token];

  if (input.preset === 'classic') return baseColor;

  if (input.preset === 'theme') {
    if (token === '--blue') return accent;
    const themed = input.tokens[token];
    return themed ? themed.trim().toLowerCase() : baseColor;
  }

  if (token === '--blue') return accent;

  const { s, l } = hexToHsl(derivableAccent(accent, input.base));
  const light = input.base === 'light';
  const saturation = clamp(s, 0.4, light ? 0.75 : 0.8);
  const lightness = light ? clamp(l, 0.25, 0.36) : clamp(l, 0.58, 0.78);
  return hslToHex(ACCENT_PRESET_HUES[slot] ?? 0, saturation, lightness);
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
  return resolveStatusPalette({
    preset: appearance.statusPalette?.preset ?? 'accent',
    colors: appearance.statusPalette?.colors ?? {},
    accent,
    base: resolved.base,
    tokens: resolved.tokens,
  });
}

/** Keeps a value inside the band a readable status colour lives in. */
function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Converts a six-digit hex colour to hue (degrees), saturation and lightness (0..1). */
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

/** Converts hue (degrees), saturation and lightness (0..1) to lowercase `#rrggbb`. */
function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = l - chroma / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) {
    r = chroma;
    g = x;
  } else if (hue < 120) {
    r = x;
    g = chroma;
  } else if (hue < 180) {
    g = chroma;
    b = x;
  } else if (hue < 240) {
    g = x;
    b = chroma;
  } else if (hue < 300) {
    r = x;
    b = chroma;
  } else {
    r = chroma;
    b = x;
  }
  return `#${hexChannel(r + m)}${hexChannel(g + m)}${hexChannel(b + m)}`;
}

/** One 0..1 channel as two lowercase hex digits. */
function hexChannel(value: number): string {
  return clamp(Math.round(value * 255), 0, 255)
    .toString(16)
    .padStart(2, '0');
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
