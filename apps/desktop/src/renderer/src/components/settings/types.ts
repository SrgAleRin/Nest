import { normalizeHarnessEnv } from '@nest/shared';
import type { AppSettings, HarnessId, TerminalColorOverrides } from '@nest/shared';

/**
 * The categories the redesigned settings window navigates. One id is one tab,
 * one pane and one entry of the search index.
 */
export type SettingsCategoryId =
  | 'appearance'
  | 'terminal'
  | 'diff'
  | 'harnesses'
  | 'workspace'
  | 'extensions'
  | 'updates'
  | 'logs';

export interface SettingsCategoryMeta {
  id: SettingsCategoryId;
  /** Tab label. Also the pane heading. */
  label: string;
  /** One line under the pane heading, and part of the search index. */
  description: string;
  /** Extra words the filter matches: synonyms, control labels, profile names. */
  keywords: readonly string[];
}

/**
 * The seven categories in navigation order, with the words the filter matches.
 * The keywords are the control labels and the synonyms a user would type, so a
 * search for "font" finds every pane that carries a font picker.
 */
export const SETTINGS_CATEGORIES: readonly SettingsCategoryMeta[] = [
  {
    id: 'appearance',
    label: 'Appearance',
    description:
      'Window theme, theme pack, UI density, UI font size, UI font and accent colour, plus status colours.',
    keywords: [
      'appearance',
      'theme',
      'themes',
      'theme pack',
      'scheme',
      'dark',
      'dim',
      'light',
      'density',
      'compact',
      'comfortable',
      'ui font',
      'font',
      'font size',
      'text size',
      'readability',
      'typeface',
      'sans',
      'accent',
      'status',
      'statuses',
      'status colour',
      'status colours',
      'status color',
      'status colors',
      'traffic light',
      'running',
      'ready',
      'waiting',
      'failed',
      'idle',
      'git labels',
      'palette',
      'colour',
      'color',
      'swatch',
      'scale',
      'zoom',
      'look',
    ],
  },
  {
    id: 'terminal',
    label: 'Terminal',
    description:
      'Terminal font, size, scrollback, colours, cursor, shell command and custom shells.',
    keywords: [
      'terminal',
      'shell',
      'shell command',
      'custom shell',
      'custom shells',
      'terminal list',
      'cmd',
      'command prompt',
      'pwsh',
      'powershell',
      'bash',
      'login shell',
      'terminal font',
      'font',
      'font size',
      'line height',
      'scrollback',
      'colours',
      'colors',
      'palette',
      'color scheme',
      'colour scheme',
      'background',
      'foreground',
      'selection',
      'selection background',
      'custom color',
      'custom colour',
      'override',
      'overrides',
      'cursor',
      'cursor style',
      'block',
      'underline',
      'bar',
      'blinking cursor',
      'preview',
      'match app theme colours',
    ],
  },
  {
    id: 'diff',
    label: 'Diff',
    description: 'Diff font, size, line height, change contrast and the live preview.',
    keywords: [
      'diff',
      'diff font',
      'font',
      'font size',
      'line height',
      'contrast',
      'change contrast',
      'strong',
      'subtle',
      'patch',
      'preview',
      'reset diff appearance',
    ],
  },
  {
    id: 'harnesses',
    label: 'Harnesses',
    description:
      'Default new tab, built-in harness toggles, launch arguments, environment and a custom command.',
    keywords: [
      'harness',
      'harnesses',
      'agent',
      'agents',
      'profile',
      'profiles',
      'claude',
      'codex',
      'gemini',
      'copilot',
      'aider',
      'qwen',
      'opencode',
      'pi',
      'dsh',
      'deepseek',
      'zcode',
      'fake harness',
      'launch arguments',
      'arguments',
      'args',
      'environment',
      'env',
      'variables',
      'ssl_cert_file',
      'custom command',
      'command',
      'new tab',
      'plus button',
      'default',
      'disable',
      'enable',
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    description: 'Where new worktrees are created, and whether .env files come along.',
    keywords: [
      'workspace',
      'worktree',
      'worktree root',
      'worktrees',
      'path',
      'paths',
      'folder',
      'directory',
      'browse',
      'project',
      'env',
      '.env',
      'copy env files',
      'setup',
    ],
  },
  {
    id: 'extensions',
    label: 'Extensions',
    description:
      'Install theme packs and sandboxed plugins, approve their permissions and edit them.',
    keywords: [
      'extension',
      'extensions',
      'plugin',
      'plugins',
      'theme pack',
      'theme packs',
      'install',
      'install from folder',
      'safe mode',
      'consent',
      'permissions',
      'capabilities',
      'approve',
      'remove',
      'enabled',
      'sandbox',
    ],
  },
  {
    id: 'updates',
    label: 'Updates & About',
    description: 'Update status and feed, automatic checks, and the app and environment info.',
    keywords: [
      'update',
      'updates',
      'update feed',
      'update status',
      'check for updates',
      'install and restart',
      'version',
      'feed',
      'about',
      'environment',
      'electron',
      'platform',
      'profile',
      'database',
      'db',
      'db path',
      'info',
    ],
  },
  {
    id: 'logs',
    label: 'Logs',
    description:
      'Diagnostic file logging: the switch, the folder, the file size and how many files to keep.',
    keywords: [
      'logs',
      'log',
      'logging',
      'diagnostics',
      'diagnostic',
      'profile',
      'profiling',
      'performance',
      'slow',
      'debug',
      'file',
      'folder',
      'directory',
      'rotate',
      'rotation',
      'size',
      'verbose',
      'git commands',
      'troubleshooting',
    ],
  },
];

const CATEGORY_BY_ID = new Map<SettingsCategoryId, SettingsCategoryMeta>(
  SETTINGS_CATEGORIES.map((category) => [category.id, category]),
);

/** The metadata of one category; the ids above are the only ones that exist. */
export function settingsCategoryMeta(id: SettingsCategoryId): SettingsCategoryMeta {
  const meta = CATEGORY_BY_ID.get(id);
  if (!meta) throw new Error(`Unknown settings category: ${id}`);
  return meta;
}

function searchText(meta: SettingsCategoryMeta): string {
  return [meta.label, meta.description, ...meta.keywords].join(' ').toLowerCase();
}

/**
 * The categories whose index holds every word of `query`. An empty query means
 * every category; unknown words mean none, which is what the empty state says.
 */
export function matchSettingsCategories(query: string): SettingsCategoryId[] {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return SETTINGS_CATEGORIES.map((category) => category.id);
  return SETTINGS_CATEGORIES.filter((category) => {
    const text = searchText(category);
    return tokens.every((token) => text.includes(token));
  }).map((category) => category.id);
}

const TERMINAL_OVERRIDE_KEYS = [
  'background',
  'foreground',
  'selectionBackground',
  'cursor',
] as const satisfies ReadonlyArray<keyof TerminalColorOverrides>;

/**
 * The overrides that are worth comparing or sending: empty strings are dropped
 * and an override set that loses every entry becomes `undefined` again. An
 * untouched dialog and a cleared one therefore fingerprint the same.
 */
export function normalizeTerminalColorOverrides(
  overrides: TerminalColorOverrides | undefined,
): TerminalColorOverrides | undefined {
  if (!overrides) return undefined;
  const kept: TerminalColorOverrides = {};
  for (const key of TERMINAL_OVERRIDE_KEYS) {
    const value = overrides[key];
    if (typeof value === 'string' && value.trim().length > 0) kept[key] = value.trim();
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** Recursively sorts object keys so two shapes compare by value, not by order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return Object.fromEntries(entries.map(([key, entry]) => [key, sorted(entry)]));
  }
  return value;
}

/**
 * A stable string for one settings object. The comparison ignores the spelling
 * of the optional fields: empty harness arguments are dropped (save() never
 * sends them), an absent theme id counts the same as null, and empty colour
 * overrides count the same as none, because the store drops both. Without that,
 * a freshly loaded dialog would read as edited.
 */
export function settingsFingerprint(settings: AppSettings): string {
  const harnessArgs = Object.fromEntries(
    Object.entries(settings.harnessArgs).filter(
      ([, value]) => typeof value === 'string' && value.trim().length > 0,
    ),
  );
  // Blank lines, comments and unusable lines are dropped on save, so a cleared
  // or junk-only env block fingerprints the same as an untouched one.
  const harnessEnv = Object.fromEntries(
    Object.entries(settings.harnessEnv)
      .map(([id, text]) => [id, normalizeHarnessEnv(text ?? '')] as const)
      .filter(([, text]) => text.length > 0),
  );
  const { themeId, linkToUiTheme, colorOverrides, ...terminal } = settings.terminal;
  const normalizedOverrides = normalizeTerminalColorOverrides(colorOverrides);
  return JSON.stringify(
    sorted({
      ...settings,
      harnessArgs,
      harnessEnv,
      uiThemeId: settings.uiThemeId ?? null,
      terminal: {
        ...terminal,
        ...(themeId ? { themeId } : {}),
        ...(linkToUiTheme ? { linkToUiTheme } : {}),
        ...(normalizedOverrides ? { colorOverrides: normalizedOverrides } : {}),
      },
    }),
  );
}

/**
 * The environment block to send on save: comments, blank lines and unusable
 * lines are dropped, and a block left empty disappears entirely.
 */
export function harnessEnvPatch(
  env: Partial<Record<HarnessId, string>>,
): AppSettings['harnessEnv'] {
  const patch: AppSettings['harnessEnv'] = {};
  for (const [id, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    const normalized = normalizeHarnessEnv(value);
    if (normalized.length > 0) patch[id as HarnessId] = normalized;
  }
  return patch;
}

/** True when the edited settings differ from what the dialog loaded. */
export function isSettingsDirty(initial: AppSettings | null, current: AppSettings): boolean {
  if (!initial) return false;
  return settingsFingerprint(initial) !== settingsFingerprint(current);
}
