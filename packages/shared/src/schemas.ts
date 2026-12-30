import { z } from 'zod';
import { SafeColorSchema } from './extensions.js';

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  setupScript: z.string().nullable(),
  /**
   * Base ref new tasks branch from: `origin/HEAD` when it exists, otherwise the
   * branch that was checked out when the project was registered. Resolved once
   * and stored, so a later checkout of another branch never moves it. Null only
   * for rows registered before the column existed; those resolve on first use.
   */
  defaultBaseRef: z.string().min(1).nullable(),
  /** Position of the project in the sidebar; lower comes first. */
  sortOrder: z.number(),
  /** Collapsed out of the main project list, without removing it. */
  hidden: z.boolean(),
  createdAt: z.string().min(1),
});
export type Project = z.infer<typeof ProjectSchema>;

/**
 * Whether the project default base ref (used when creating new tasks) fits the
 * project's branches: the main checkout branch and every active worktree branch
 * must be the base itself or be cut from it.
 */
export const ProjectBaseCheckSchema = z.object({
  /** Project setting; null means new tasks follow the git-resolved default. */
  defaultBaseRef: z.string().nullable(),
  /** Main checkout branch; null when detached, unborn or unreadable. */
  mainBranch: z.string().nullable(),
  /** Branches that are neither the base nor cut from it, main checkout first. */
  mismatchedBranches: z.array(z.string()),
  /** True when `defaultBaseRef` is null or `mismatchedBranches` is empty. */
  matches: z.boolean(),
});
export type ProjectBaseCheck = z.infer<typeof ProjectBaseCheckSchema>;

export const TaskKindSchema = z.enum(['checkout', 'worktree']);
export type TaskKind = z.infer<typeof TaskKindSchema>;

export const TaskStatusSchema = z.enum(['active', 'archived']);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/** Where a task sits in the review flow, independent of its archived state. */
export const TaskWorkflowStatusSchema = z.enum(['todo', 'in_progress', 'in_review', 'done']);
export type TaskWorkflowStatus = z.infer<typeof TaskWorkflowStatusSchema>;

export const MAIN_CHECKOUT_SLUG = '@main';
export const MAIN_CHECKOUT_TITLE = 'main checkout';

export const TaskSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  kind: TaskKindSchema,
  slug: z.string().min(1),
  title: z.string().min(1),
  branch: z.string().min(1),
  /** Ref the task was created from, if Nest knows it. */
  baseRef: z.string().nullable(),
  workspacePath: z.string().min(1),
  status: TaskStatusSchema,
  setupError: z.string().nullable(),
  workflowStatus: TaskWorkflowStatusSchema,
  /** Kept at the top of its section in the sidebar. */
  pinned: z.boolean(),
  /** Position inside its section; lower comes first. */
  sortOrder: z.number(),
  /** Free-form task notes, shown next to the task in the sidebar. */
  notes: z.string().nullable(),
  /** When the task was archived; null while it is active. */
  archivedAt: z.string().nullable(),
  /** New activity the user has not looked at yet. */
  unread: z.boolean(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Task = z.infer<typeof TaskSchema>;

/**
 * A composite root: a folder whose subdirectories were registered as separate
 * projects. Only the folder itself is stored; membership is derived from the
 * normalized paths of the registered projects, so the table never drifts.
 */
export const ProjectRootSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
  createdAt: z.string().min(1),
});
export type ProjectRoot = z.infer<typeof ProjectRootSchema>;

export const DiscoveryWarningCodeSchema = z.enum([
  'unreadable_directory',
  'bare_repository',
  'linked_worktree',
  'empty_repository',
  'scan_truncated',
]);
export type DiscoveryWarningCode = z.infer<typeof DiscoveryWarningCodeSchema>;

export const DiscoveryWarningSchema = z.object({
  path: z.string().min(1),
  code: DiscoveryWarningCodeSchema,
  message: z.string().min(1),
});
export type DiscoveryWarning = z.infer<typeof DiscoveryWarningSchema>;

/** One repository found below a selected folder, before anything is registered. */
export const ProjectDiscoveryCandidateSchema = z.object({
  path: z.string().min(1),
  relativePath: z.string().min(1),
  name: z.string().min(1),
  alreadyAdded: z.boolean(),
  existingProjectId: z.string().min(1).nullable(),
  eligible: z.boolean(),
  reason: z
    .enum(['empty_repository', 'linked_worktree', 'bare_repository', 'not_a_repository'])
    .nullable(),
  isSubmodule: z.boolean(),
});
export type ProjectDiscoveryCandidate = z.infer<typeof ProjectDiscoveryCandidateSchema>;

export const ProjectDiscoveryResultSchema = z.object({
  rootPath: z.string().min(1),
  rootName: z.string().min(1),
  rootAlreadySaved: z.boolean(),
  candidates: z.array(ProjectDiscoveryCandidateSchema),
  enclosingRepoPath: z.string().min(1).nullable(),
  enclosingProjectId: z.string().min(1).nullable(),
  warnings: z.array(DiscoveryWarningSchema),
  truncated: z.boolean(),
  complete: z.boolean(),
  /** True when the selected folder is a linked git worktree rather than a checkout. */
  rootIsLinkedWorktree: z.boolean().optional(),
});
export type ProjectDiscoveryResult = z.infer<typeof ProjectDiscoveryResultSchema>;

export const ProjectImportSkipReasonSchema = z.enum([
  'outside_root',
  'not_a_directory',
  'not_a_repository',
  'linked_worktree',
  'bare_repository',
  'empty_repository',
  'duplicate_path',
  'insert_failed',
]);
export type ProjectImportSkipReason = z.infer<typeof ProjectImportSkipReasonSchema>;

export const ProjectImportAddedEntrySchema = z.object({
  path: z.string().min(1),
  relativePath: z.string().min(1),
  project: ProjectSchema,
  checkout: TaskSchema,
});

export const ProjectImportExistingEntrySchema = z.object({
  path: z.string().min(1),
  relativePath: z.string().min(1),
  project: ProjectSchema,
  checkout: TaskSchema.nullable(),
});

export const ProjectImportSkippedEntrySchema = z.object({
  path: z.string().min(1),
  relativePath: z.string().min(1),
  reason: ProjectImportSkipReasonSchema,
  message: z.string().min(1),
});

export const ProjectImportResultSchema = z.object({
  root: ProjectRootSchema.nullable(),
  added: z.array(ProjectImportAddedEntrySchema),
  existing: z.array(ProjectImportExistingEntrySchema),
  skipped: z.array(ProjectImportSkippedEntrySchema),
});
export type ProjectImportResult = z.infer<typeof ProjectImportResultSchema>;

/**
 * Ids of the profiles Nest ships with. Dynamic shell profiles (`shell:cmd`,
 * `shell:pwsh`, `shell:<custom-shell-id>`) live alongside them in the same id
 * space, so one prefix is enough to tell a plain terminal from an agent.
 */
export const BUILTIN_HARNESS_IDS = [
  'claude',
  'codex',
  'dsh',
  'opencode',
  'pi',
  'copilot',
  'zcode',
  'qwen',
  'shell',
  'fake',
  'custom',
] as const;
export type BuiltinHarnessId = (typeof BUILTIN_HARNESS_IDS)[number];

/** Prefix of the dynamic plain-shell profiles (`shell:cmd`, `shell:c1`, ...). */
export const SHELL_HARNESS_PREFIX = 'shell:';
const SHELL_HARNESS_ID_PATTERN = /^shell:[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const HarnessIdSchema = z.union([
  z.enum(BUILTIN_HARNESS_IDS),
  z.string().regex(SHELL_HARNESS_ID_PATTERN),
]);
export type HarnessId = string;

/** Plain terminals (the default `shell` and every `shell:*` profile) have no agent TUI. */
export function isShellHarnessId(id: string): boolean {
  return id === 'shell' || id.startsWith(SHELL_HARNESS_PREFIX);
}

export const HarnessProfileSchema = z.object({
  id: HarnessIdSchema,
  label: z.string().min(1),
  description: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  resumeArgs: z.array(z.string()),
  available: z.boolean(),
  source: z.enum(['builtin', 'custom']),
});
export type HarnessProfile = z.infer<typeof HarnessProfileSchema>;

/** Profile started by the plus button without opening the picker. */
export const NewSessionDefaultSchema = z.union([HarnessIdSchema, z.literal('ask')]);
export type NewSessionDefault = z.infer<typeof NewSessionDefaultSchema>;

export const TerminalThemeSchema = z.enum(['nest', 'solarized', 'paper']);
export type TerminalTheme = z.infer<typeof TerminalThemeSchema>;

/** Chrome colour scheme, applied to `document.documentElement[data-theme]`. */
export const UiThemeSchema = z.enum(['dark', 'dim', 'light']);
export type UiTheme = z.infer<typeof UiThemeSchema>;

/** Accent used when the user has not picked a swatch; also the dark default. */
export const DEFAULT_UI_ACCENT = '#7aa2f7';

/**
 * Interface text size in pixels. The scale every panel reads is this value
 * divided by the default, so `13` is 100% and `--font-scale` is `1`.
 */
export const DEFAULT_UI_FONT_SIZE = 13;
export const UI_FONT_SIZE_MIN = 11;
export const UI_FONT_SIZE_MAX = 18;

/** Bounds of the UI scale slider; the schema rejects anything outside them. */
export const UI_DENSITY_MIN = 0.85;
export const UI_DENSITY_MAX = 1.35;

/** Swatches offered in Settings > Appearance. */
export const UI_ACCENT_PRESETS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '#7aa2f7', label: 'Blue' },
  { value: '#2ac3de', label: 'Teal' },
  { value: '#9ece6a', label: 'Green' },
  { value: '#bb9af7', label: 'Purple' },
  { value: '#e0af68', label: 'Amber' },
  { value: '#f7768e', label: 'Rose' },
];

/** How the twelve status slots pick their colours; see `resolveStatusPalette`. */
export const STATUS_PALETTE_PRESETS = ['accent', 'theme', 'classic'] as const;
export const StatusPalettePresetSchema = z.enum(STATUS_PALETTE_PRESETS);
export type StatusPalettePreset = z.infer<typeof StatusPalettePresetSchema>;

/** Every session traffic-light and git label colour the status palette drives. */
export const STATUS_COLOR_SLOTS = [
  'running',
  'ready',
  'waiting',
  'failed',
  'idle',
  'gitAdded',
  'gitModified',
  'gitDeleted',
  'gitConflict',
  'gitRenamed',
  'gitUntracked',
  'gitBehind',
] as const;
export type StatusColorSlot = (typeof STATUS_COLOR_SLOTS)[number];

/** The CSS custom property one slot is written to. */
export const STATUS_COLOR_TOKENS: Readonly<Record<StatusColorSlot, string>> = {
  running: '--status-running',
  ready: '--status-ready',
  waiting: '--status-waiting',
  failed: '--status-failed',
  idle: '--status-idle',
  gitAdded: '--git-added',
  gitModified: '--git-modified',
  gitDeleted: '--git-deleted',
  gitConflict: '--git-conflict',
  gitRenamed: '--git-renamed',
  gitUntracked: '--git-untracked',
  gitBehind: '--git-behind',
};

/** One status colour: six-digit hex, so a slot always parses without guessing. */
const STATUS_COLOR_HEX = /^#[0-9a-fA-F]{6}$/;
const StatusColorHexSchema = z.string().regex(STATUS_COLOR_HEX);

/** Per-slot overrides layered over the preset a palette resolves to. */
export const StatusPaletteColorsSchema = z
  .object({
    running: StatusColorHexSchema.optional(),
    ready: StatusColorHexSchema.optional(),
    waiting: StatusColorHexSchema.optional(),
    failed: StatusColorHexSchema.optional(),
    idle: StatusColorHexSchema.optional(),
    gitAdded: StatusColorHexSchema.optional(),
    gitModified: StatusColorHexSchema.optional(),
    gitDeleted: StatusColorHexSchema.optional(),
    gitConflict: StatusColorHexSchema.optional(),
    gitRenamed: StatusColorHexSchema.optional(),
    gitUntracked: StatusColorHexSchema.optional(),
    gitBehind: StatusColorHexSchema.optional(),
  })
  .default({});

export const StatusPaletteSchema = z.object({
  preset: StatusPalettePresetSchema.default('accent'),
  colors: StatusPaletteColorsSchema.default({}),
});
export type StatusPalette = z.infer<typeof StatusPaletteSchema>;

export const DEFAULT_STATUS_PALETTE: StatusPalette = { preset: 'accent', colors: {} };

export const TerminalCursorStyleSchema = z.enum(['block', 'underline', 'bar']);
export type TerminalCursorStyle = z.infer<typeof TerminalCursorStyleSchema>;

/**
 * CSS generic families are keywords: quoting them would make xterm hand the
 * name to the font matcher instead of the platform default.
 */
const CSS_GENERIC_FAMILIES = new Set([
  'monospace',
  'sans-serif',
  'serif',
  'system-ui',
  'ui-monospace',
  'cursive',
  'fantasy',
  'emoji',
  'math',
  'fangsong',
]);

/** Letters, `-` and `_` only; anything else needs quoting to be a CSS family. */
const BARE_FONT_FAMILY = /^[A-Za-z_-]+$/;

export const DEFAULT_TERMINAL_PREFERENCES = {
  // Cascadia and JetBrains Mono render normal glyphs; the Nerd Font and symbol
  // fallbacks cover Powerline/Nerd/TUI glyphs so they are not drawn as tofu.
  fontFamily:
    "'Cascadia Code', 'JetBrains Mono', 'CaskaydiaCove Nerd Font', 'CaskaydiaMono Nerd Font', 'Cascadia Code NF', 'Cascadia Mono NF', 'JetBrainsMono Nerd Font', 'JetBrainsMono NFM', 'FiraCode Nerd Font', 'MesloLGS Nerd Font', Consolas, 'Segoe UI Symbol', monospace",
  fontSize: 13,
  lineHeight: 1.25,
  scrollback: 10000,
  cursorStyle: 'block' as TerminalCursorStyle,
  cursorBlink: true,
  theme: 'nest' as TerminalTheme,
};

/**
 * Colours layered over the resolved terminal palette. Only the four chrome
 * colours are overridable: the ANSI slots stay with the selected scheme, so a
 * terminal setting cannot repaint program output.
 */
export const TerminalColorOverridesSchema = z.strictObject({
  background: SafeColorSchema.optional(),
  foreground: SafeColorSchema.optional(),
  selectionBackground: SafeColorSchema.optional(),
  cursor: SafeColorSchema.optional(),
});
export type TerminalColorOverrides = z.infer<typeof TerminalColorOverridesSchema>;

export const TerminalPreferencesSchema = z.object({
  fontFamily: z.string().trim().min(1).max(300).default(DEFAULT_TERMINAL_PREFERENCES.fontFamily),
  fontSize: z.number().int().min(8).max(32).default(DEFAULT_TERMINAL_PREFERENCES.fontSize),
  // xterm throws `lineHeight cannot be less than 1`, so the schema stops it here.
  lineHeight: z.number().min(1).max(2).default(DEFAULT_TERMINAL_PREFERENCES.lineHeight),
  scrollback: z
    .number()
    .int()
    .min(1000)
    .max(200_000)
    .default(DEFAULT_TERMINAL_PREFERENCES.scrollback),
  cursorStyle: TerminalCursorStyleSchema.default(DEFAULT_TERMINAL_PREFERENCES.cursorStyle),
  cursorBlink: z.boolean().default(DEFAULT_TERMINAL_PREFERENCES.cursorBlink),
  theme: TerminalThemeSchema.default(DEFAULT_TERMINAL_PREFERENCES.theme),
  /** Catalog or extension theme id; null keeps the built-in `theme`. */
  themeId: z.string().trim().min(1).max(200).nullable().optional(),
  /** Follow the chrome theme instead of `theme`/`themeId`. */
  linkToUiTheme: z.boolean().optional(),
  /** Optional colour overrides layered on top of the resolved terminal palette. */
  colorOverrides: TerminalColorOverridesSchema.optional(),
});
export type TerminalPreferences = z.infer<typeof TerminalPreferencesSchema>;

export const DEFAULT_DIFF_APPEARANCE = {
  fontFamily: '',
  fontSize: 13,
  lineHeight: 1.4,
  contrast: 'strong' as const,
};

export const DiffAppearanceSchema = z.object({
  fontFamily: z.string().trim().max(300).default(DEFAULT_DIFF_APPEARANCE.fontFamily),
  fontSize: z.number().min(9).max(28).default(DEFAULT_DIFF_APPEARANCE.fontSize),
  lineHeight: z.number().min(1.2).max(2).default(DEFAULT_DIFF_APPEARANCE.lineHeight),
  contrast: z.enum(['subtle', 'strong']).default(DEFAULT_DIFF_APPEARANCE.contrast),
});
export type DiffAppearance = z.infer<typeof DiffAppearanceSchema>;

/**
 * Turns whatever the user typed into a CSS `font-family` list xterm accepts.
 *
 * A hand-written value is often `3270 Nerd Font` or `Terminus (TTF)`: unquoted,
 * CSS reads that as several families and the font never resolves. So every
 * multi-word or punctuation-bearing name is wrapped in single quotes, while
 * generic keywords stay bare and already valid lists are kept as they were.
 */
export function normalizeTerminalFontFamily(raw: string): string {
  const tokens = splitFontFamilies(raw.replace(/[;{}]/g, '').trim());
  const normalized = tokens.flatMap((token) => {
    const family = normalizeFontFamilyToken(token);
    return family ? [family] : [];
  });
  return normalized.length > 0 ? normalized.join(', ') : DEFAULT_TERMINAL_PREFERENCES.fontFamily;
}

/** Splits on commas that sit outside single or double quotes. */
function splitFontFamilies(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let openQuote: string | null = null;

  for (const char of value) {
    if (openQuote) {
      current += char;
      if (char === openQuote) openQuote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      openQuote = char;
      current += char;
      continue;
    }
    if (char === ',') {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);

  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** Returns the token as CSS, or null when nothing usable is left in it. */
function normalizeFontFamilyToken(token: string): string | null {
  const value = token.trim();
  if (!value) return null;

  const first = value[0];
  if ((first === "'" || first === '"') && value.endsWith(first) && value.length > 1) {
    const inner = value.slice(1, -1).trim();
    return inner ? `${first}${inner}${first}` : null;
  }

  if (CSS_GENERIC_FAMILIES.has(value.toLowerCase())) return value;
  if (BARE_FONT_FAMILY.test(value)) return value;

  return `'${value.replace(/'/g, "\\'")}'`;
}

/**
 * One user-declared terminal. The id is stable so saved sessions keep resolving
 * to it; an empty label falls back to the command in the pickers.
 */
export const CustomShellSchema = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  label: z.string().max(80).default(''),
  command: z.string().max(2000).default(''),
  args: z.string().max(2000).default(''),
});
export type CustomShell = z.infer<typeof CustomShellSchema>;

/** Smallest log file size, in megabytes. */
export const LOG_FILE_SIZE_MB_MIN = 1;
/** Largest log file size, in megabytes. */
export const LOG_FILE_SIZE_MB_MAX = 500;
/** Fewest rotated log files kept beside the current one. */
export const LOG_FILES_MIN = 1;
/** Most rotated log files kept beside the current one. */
export const LOG_FILES_MAX = 50;

/**
 * Diagnostic file logging. Off by default: nothing is written and no profiling
 * runs until it is switched on, and the files stay on disk until they rotate
 * out or the folder is emptied.
 */
export const LoggingSettingsSchema = z.object({
  /** Writes diagnostics to a file; off by default. */
  enabled: z.boolean().default(false),
  /** Folder the log files live in; empty means `logs` inside the app's data folder. */
  directory: z.string().max(2000).default(''),
  /** Size of one file in megabytes; a full file is rotated. */
  maxFileSizeMb: z.number().int().min(LOG_FILE_SIZE_MB_MIN).max(LOG_FILE_SIZE_MB_MAX).default(10),
  /** Number of rotated files kept beside the current one. */
  maxFiles: z.number().int().min(LOG_FILES_MIN).max(LOG_FILES_MAX).default(5),
  /** Writes one line per git command with its duration and queue wait. */
  verbose: z.boolean().default(false),
});
export type LoggingSettings = z.infer<typeof LoggingSettingsSchema>;

export const DEFAULT_LOGGING_SETTINGS: LoggingSettings = {
  enabled: false,
  directory: '',
  maxFileSizeMb: 10,
  maxFiles: 5,
  verbose: false,
};

export const AppSettingsSchema = z.object({
  /** Harness ids hidden from the start pickers; existing sessions still resume. */
  disabledHarnesses: z.array(HarnessIdSchema),
  /** Executable on PATH or a full path, started without arguments. */
  customCommand: z.string().max(2000),
  /** Extra CLI arguments per harness id, parsed as words with optional quotes. */
  harnessArgs: z.partialRecord(HarnessIdSchema, z.string().max(2000)).default({}),
  /**
   * Environment overrides per harness id, one assignment per line. `KEY=value`
   * sets the variable (value trimmed, quotes kept as written); `KEY=` or a
   * whitespace-only value removes it; `KEY=""` or `KEY=''` sets an empty string.
   */
  harnessEnv: z.partialRecord(HarnessIdSchema, z.string().max(4000)).default({}),
  /** Plain-terminal command; empty auto-detects pwsh, powershell or the login shell. */
  shellCommand: z.string().max(2000).default(''),
  /** User-declared terminals; each one becomes a `shell:<id>` profile in the pickers. */
  customShells: z.array(CustomShellSchema).default([]),
  /** Fonts, cursor and colours used by every xterm instance. */
  terminal: TerminalPreferencesSchema.default(DEFAULT_TERMINAL_PREFERENCES),
  diffAppearance: DiffAppearanceSchema.default(DEFAULT_DIFF_APPEARANCE),
  /**
   * Directory new worktrees are created in. When empty, new worktrees default to
   * the repository's parent directory (one level above the repo), or to
   * `NEST_WORKTREES_ROOT` when that environment variable is set. Existing
   * worktrees are never moved.
   */
  worktreeRoot: z.string().max(2000).default(''),
  /** Copy `.env`/`.env.local` from the project into a new worktree. Off by default. */
  copyEnvFiles: z.boolean().default(false),
  /** Generic update feed (electron-updater latest.yml); empty uses the built-in feed. */
  updateFeedUrl: z.string().max(2000).default(''),
  /** Automatic update checks; false turns them off completely. */
  updatesEnabled: z.boolean().default(true),
  /** What the new-tab plus button starts: ask every time or a specific profile. */
  newSessionDefault: NewSessionDefaultSchema.default('ask'),
  /** UI scale multiplier for type, rows and chrome heights. */
  uiDensity: z.number().min(UI_DENSITY_MIN).max(UI_DENSITY_MAX).default(1),
  /** Interface text size in pixels, independent of the density scale. */
  uiFontSize: z
    .number()
    .int()
    .min(UI_FONT_SIZE_MIN)
    .max(UI_FONT_SIZE_MAX)
    .default(DEFAULT_UI_FONT_SIZE),
  /** Chrome colour scheme; the terminal has its own theme. */
  uiTheme: UiThemeSchema.default('dark'),
  /** Catalog or extension theme id layered over `uiTheme`; null keeps the scheme. */
  uiThemeId: z.string().trim().min(1).max(200).nullable().optional(),
  /** UI font stack; empty keeps the built-in sans stack. */
  uiFontFamily: z.string().max(300).default(''),
  /** Accent colour for selections, links and focus rings. */
  uiAccent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default(DEFAULT_UI_ACCENT),
  /** Status and git label colours: a preset plus per-slot overrides. */
  statusPalette: StatusPaletteSchema.default(DEFAULT_STATUS_PALETTE),
  /** Diagnostic file logging; off by default. */
  logging: LoggingSettingsSchema.default(DEFAULT_LOGGING_SETTINGS),
});
export type AppSettings = z.infer<typeof AppSettingsSchema>;

export const AppSettingsPatchSchema = z.object({
  disabledHarnesses: z.array(HarnessIdSchema).optional(),
  customCommand: z.string().max(2000).optional(),
  harnessArgs: z.partialRecord(HarnessIdSchema, z.string().max(2000)).optional(),
  harnessEnv: z.partialRecord(HarnessIdSchema, z.string().max(4000)).optional(),
  shellCommand: z.string().max(2000).optional(),
  customShells: z.array(CustomShellSchema).optional(),
  terminal: TerminalPreferencesSchema.optional(),
  diffAppearance: DiffAppearanceSchema.optional(),
  worktreeRoot: z.string().max(2000).optional(),
  copyEnvFiles: z.boolean().optional(),
  updateFeedUrl: z.string().max(2000).optional(),
  updatesEnabled: z.boolean().optional(),
  newSessionDefault: NewSessionDefaultSchema.optional(),
  uiDensity: z.number().min(UI_DENSITY_MIN).max(UI_DENSITY_MAX).optional(),
  uiFontSize: z.number().int().min(UI_FONT_SIZE_MIN).max(UI_FONT_SIZE_MAX).optional(),
  uiTheme: UiThemeSchema.optional(),
  uiThemeId: z.string().trim().min(1).max(200).nullable().optional(),
  uiFontFamily: z.string().max(300).optional(),
  uiAccent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  statusPalette: StatusPaletteSchema.optional(),
  logging: LoggingSettingsSchema.optional(),
});
export type AppSettingsPatch = z.infer<typeof AppSettingsPatchSchema>;

export const UpdateStateSchema = z.enum([
  'idle',
  'disabled',
  'checking',
  'available',
  'not-available',
  'downloading',
  'downloaded',
  'installing',
  'error',
]);
export type UpdateState = z.infer<typeof UpdateStateSchema>;

export const UpdateStatusSchema = z.object({
  state: UpdateStateSchema,
  currentVersion: z.string(),
  /** False in development or when NEST_DISABLE_UPDATES=1. */
  enabled: z.boolean(),
  feedUrl: z.string().nullable(),
  availableVersion: z.string().nullable(),
  /** Download progress, 0..100, only while downloading. */
  percent: z.number().min(0).max(100).nullable(),
  message: z.string().nullable(),
  checkedAt: z.string().nullable(),
});
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

export const SessionStatusSchema = z.enum([
  'starting',
  'running',
  'idle',
  'needs_input',
  'ready',
  'exited',
  'failed',
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

/** True while the session still owns a live PTY process. */
export function isLiveSessionStatus(status: SessionStatus): boolean {
  return (
    status === 'starting' ||
    status === 'running' ||
    status === 'idle' ||
    status === 'needs_input' ||
    status === 'ready'
  );
}

/**
 * `exact` — the conversation provably belongs to this session (the launched
 * process named it, or it was the only one that appeared after the launch).
 * `heuristic` — a best-effort guess: usable on request, never applied
 * automatically. `latest` — no id was found, the CLI continues its newest
 * conversation.
 */
export const ResumeModeSchema = z.enum(['exact', 'heuristic', 'latest']);
export type ResumeMode = z.infer<typeof ResumeModeSchema>;

/**
 * Where a session title comes from: `default` is the harness label, `auto` a
 * title discovered from the conversation, `user` one the user typed. The
 * renderer does not need it — a rename always wins — but core keeps it so a
 * later discovery attempt can never overwrite a user title.
 */
export const SessionTitleSourceSchema = z.enum(['default', 'auto', 'user']);
export type SessionTitleSource = z.infer<typeof SessionTitleSourceSchema>;

export const SessionSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  harnessId: HarnessIdSchema,
  title: z.string().min(1),
  status: SessionStatusSchema,
  /** True when the tab was live at shutdown and should resume when opened. */
  resumeOnStart: z.boolean().optional(),
  cwd: z.string().min(1),
  exitCode: z.number().int().nullable(),
  harnessSessionId: z.string().min(1).nullable(),
  resumeMode: ResumeModeSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type Session = z.infer<typeof SessionSchema>;

export const HarnessConversationSchema = z.object({
  harnessId: HarnessIdSchema,
  id: z.string().min(1),
  title: z.string().min(1),
  updatedAt: z.string().nullable(),
  canCopyContext: z.boolean(),
});
export type HarnessConversation = z.infer<typeof HarnessConversationSchema>;

export const CommentSideSchema = z.enum(['old', 'new']);
export type CommentSide = z.infer<typeof CommentSideSchema>;

export const CommentStatusSchema = z.enum(['open', 'resolved']);
export type CommentStatus = z.infer<typeof CommentStatusSchema>;

/**
 * What a note is attached to: one row of the patch, or the whole file. A file
 * note keeps `line: 1`, `endLine: 1` and `side: 'new'` as sentinels, so the
 * scope — never the line numbers — says what the note is about.
 */
export const CommentScopeSchema = z.enum(['line', 'file']);
export type CommentScope = z.infer<typeof CommentScopeSchema>;

/**
 * Comparison a note was anchored against: the working-diff modes plus `branch`
 * for the Branch Diff comparison (base ref → worktree or selected commit).
 */
export const CommentAnchorModeSchema = z.enum(['both', 'unstaged', 'staged', 'base', 'branch']);
export type CommentAnchorMode = z.infer<typeof CommentAnchorModeSchema>;

/**
 * Bulk cleanup of a task's notes: resolve or delete the ones whose hunk left
 * the current view, or drop every note of the task.
 */
export const CommentBulkActionSchema = z.enum([
  'resolve_stale',
  'clear_resolved',
  'clear_stale',
  'clear_all',
]);
export type CommentBulkAction = z.infer<typeof CommentBulkActionSchema>;

export const ReviewCommentSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  filePath: z.string().min(1),
  line: z.number().int().positive(),
  /** Last line of a multi-line comment; equals `line` for single-line notes. */
  endLine: z.number().int().positive(),
  side: CommentSideSchema,
  scope: CommentScopeSchema,
  body: z.string(),
  status: CommentStatusSchema,
  /** The anchored text was removed or replaced; stored line numbers are a hint. */
  stale: z.boolean(),
  /** Text of the anchored block at creation; null when the content was unreadable. */
  excerpt: z.string().nullable(),
  /**
   * Diff comparison the note was written against. Anchoring reads the sides of
   * *that* comparison, not a fixed `HEAD` → workspace pair. Null on rows
   * created before the comparison was recorded.
   */
  anchorMode: CommentAnchorModeSchema.nullable(),
  /** ISO timestamp when this note was last sent to an agent; null when unsent or edited since sending. */
  sentAt: z.string().min(1).nullable(),
  /** Session ID the note was last sent to, when known. */
  sentSessionId: z.string().min(1).nullable(),
  /** Readable session label captured when sent (e.g. `pi #1`), kept after the tab closes. */
  sentSessionTitle: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type ReviewComment = z.infer<typeof ReviewCommentSchema>;
