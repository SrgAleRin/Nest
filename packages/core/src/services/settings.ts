import path from 'node:path';
import type {
  AppSettings,
  AppSettingsPatch,
  CustomShell,
  StatusColorSlot,
  StatusPalette,
  TerminalColorOverrides,
} from '@nest/shared';
import {
  AppSettingsSchema,
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_LOGGING_SETTINGS,
  DEFAULT_STATUS_PALETTE,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_UI_ACCENT,
  DEFAULT_UI_FONT_SIZE,
  isSafeColor,
  normalizeTerminalFontFamily,
  STATUS_COLOR_SLOTS,
  UI_DENSITY_MAX,
  UI_DENSITY_MIN,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { normalizeHarnessEnv } from '../harness/env.js';

const SETTINGS_KEY = 'app';

export const DEFAULT_SETTINGS: AppSettings = {
  disabledHarnesses: [],
  customCommand: '',
  harnessArgs: {},
  harnessEnv: {},
  shellCommand: '',
  customShells: [],
  terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
  diffAppearance: { ...DEFAULT_DIFF_APPEARANCE },
  worktreeRoot: '',
  copyEnvFiles: false,
  updateFeedUrl: '',
  updatesEnabled: true,
  newSessionDefault: 'ask',
  uiDensity: 1,
  uiFontSize: DEFAULT_UI_FONT_SIZE,
  uiTheme: 'dark',
  uiFontFamily: '',
  uiAccent: DEFAULT_UI_ACCENT,
  statusPalette: DEFAULT_STATUS_PALETTE,
  logging: { ...DEFAULT_LOGGING_SETTINGS },
};

/**
 * Where new worktrees go: the saved path when one is set, otherwise the root
 * the app was started with. A saved path is made absolute once so the stored
 * task paths and `git worktree` always agree; existing worktrees are never
 * moved. An unusable path is not silently replaced here: creating a task
 * reports it. `defaultRoot` may be empty, meaning the sibling default next to
 * each repository.
 */
export function resolveWorktreesRoot(defaultRoot: string, settingValue: string): string {
  const trimmed = settingValue.trim();
  return trimmed ? path.resolve(trimmed) : defaultRoot;
}

/** Where a worktree parent directory came from, for the dialog to explain it. */
export type WorktreeParentSource = 'explicit' | 'settings' | 'env' | 'sibling';

export interface ResolvedWorktreeParent {
  dir: string;
  source: WorktreeParentSource;
}

/**
 * Picks the directory new worktrees of a project are created in. An explicit
 * request wins, then the saved setting, then the environment override; with
 * none of them the parent of the repository itself is used (one level above
 * the checkout), never a nested container folder.
 */
export function resolveWorktreeParent(options: {
  projectPath: string;
  explicitParentDir?: string;
  settingWorktreeRoot: string;
  envWorktreesRoot?: string;
}): ResolvedWorktreeParent {
  const explicit = options.explicitParentDir?.trim();
  if (explicit) return { dir: path.resolve(explicit), source: 'explicit' };

  const setting = options.settingWorktreeRoot.trim();
  if (setting) return { dir: path.resolve(setting), source: 'settings' };

  const env = options.envWorktreesRoot?.trim();
  if (env) return { dir: path.resolve(env), source: 'env' };

  // A filesystem root is its own parent; `path.dirname` returns it unchanged,
  // so this is stable rather than a special case.
  const project = path.resolve(options.projectPath);
  return { dir: path.dirname(project), source: 'sibling' };
}

/**
 * Small key/value application settings store. One row holds the whole object as
 * JSON so adding a field never needs a migration: the schema fills defaults for
 * rows written by an older build.
 */
export class SettingsService {
  /**
   * The normalized row, kept so `get()` does not parse and validate the stored
   * JSON on every call: the startup path and the update service ask for the
   * settings many times a second. Callers only ever see a clone.
   */
  private cached: AppSettings | null = null;
  /**
   * `total_changes()` of this connection when `cached` was filled. Any write,
   * ours or one made directly through the `Db` (a hand-edited row, a test),
   * moves the counter on, so a stale entry is never handed out.
   */
  private cachedAt = -1;
  private readonly changeCount: () => number;

  constructor(private readonly db: Db) {
    // Prepared once: `SELECT total_changes()` is far cheaper than the row read,
    // the JSON parse and the schema pass it saves.
    const statement = db.prepare('SELECT total_changes() AS total');
    this.changeCount = () => Number((statement.get() as { total: number }).total ?? 0);
  }

  get(): AppSettings {
    const marker = this.changeCount();
    if (this.cached && marker === this.cachedAt) return cloneSettings(this.cached);

    const loaded = this.load();
    this.cached = loaded;
    this.cachedAt = marker;
    return cloneSettings(loaded);
  }

  /** Drops the cached row, for a row changed behind the service's back. */
  invalidate(): void {
    this.cached = null;
    this.cachedAt = -1;
  }

  update(patch: AppSettingsPatch): AppSettings {
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    const next = normalize(AppSettingsSchema.parse({ ...this.get(), ...defined }));
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(SETTINGS_KEY, JSON.stringify(next));
    this.cached = next;
    this.cachedAt = this.changeCount();
    return cloneSettings(next);
  }

  /** Reads and normalizes the stored row; the cache lives in `get()`. */
  private load(): AppSettings {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(SETTINGS_KEY) as
      { value: string } | undefined;
    if (!row) return cloneDefaults();

    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      return cloneDefaults();
    }

    // Rows written by older builds can keep a line height the strict schema now
    // rejects (xterm throws below 1), an empty font family or a UI density the
    // slider cannot reach. Repair just those fields so the rest of the row
    // survives instead of falling back to defaults.
    const result = AppSettingsSchema.safeParse(upgradeLegacyRow(parsed));
    return result.success ? normalize(result.data) : cloneDefaults();
  }
}

/**
 * A copy safe to hand to a caller: the nested objects a patch may replace are
 * duplicated too, so mutating a returned `terminal` cannot corrupt the cache.
 */
function cloneSettings(settings: AppSettings): AppSettings {
  const { colorOverrides } = settings.terminal;
  return {
    ...settings,
    disabledHarnesses: [...settings.disabledHarnesses],
    harnessArgs: { ...settings.harnessArgs },
    harnessEnv: { ...settings.harnessEnv },
    customShells: settings.customShells.map((shell) => ({ ...shell })),
    terminal: {
      ...settings.terminal,
      ...(colorOverrides ? { colorOverrides: { ...colorOverrides } } : {}),
    },
    diffAppearance: { ...settings.diffAppearance },
    statusPalette: {
      preset: settings.statusPalette.preset,
      colors: { ...settings.statusPalette.colors },
    },
    logging: { ...settings.logging },
  };
}

function cloneDefaults(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    disabledHarnesses: [],
    harnessArgs: {},
    harnessEnv: {},
    customShells: [],
    terminal: { ...DEFAULT_SETTINGS.terminal },
    diffAppearance: { ...DEFAULT_SETTINGS.diffAppearance },
    statusPalette: {
      preset: DEFAULT_SETTINGS.statusPalette.preset,
      colors: { ...DEFAULT_SETTINGS.statusPalette.colors },
    },
    logging: { ...DEFAULT_SETTINGS.logging },
  };
}

/**
 * Pre-clamps values a legacy row may hold, keeping the strict schemas for RPC
 * input while old rows still load.
 */
function upgradeLegacyRow(parsed: unknown): unknown {
  const upgraded = upgradeLegacyTerminal(parsed);
  if (!upgraded || typeof upgraded !== 'object') return upgraded;
  const row: Record<string, unknown> = { ...(upgraded as Record<string, unknown>) };
  const density = row.uiDensity;
  if (typeof density === 'number' && Number.isFinite(density)) {
    row.uiDensity = clampDensity(density);
  }
  const fontSize = row.uiFontSize;
  if (typeof fontSize === 'number' && Number.isFinite(fontSize)) {
    row.uiFontSize = clampUiFontSize(fontSize);
  }
  // A theme id written by a hand-edited row may be anything; a broken id only
  // loses the theme, it must not throw away every other setting.
  if ('uiThemeId' in row && !isUsableThemeId(row.uiThemeId)) delete row.uiThemeId;
  return row;
}

/** Pre-clamps terminal values a legacy row may hold. */
function upgradeLegacyTerminal(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const row = parsed as Record<string, unknown>;
  const terminal = row.terminal;
  if (!terminal || typeof terminal !== 'object') return parsed;

  const next: Record<string, unknown> = { ...(terminal as Record<string, unknown>) };
  const lineHeight = next.lineHeight;
  if (typeof lineHeight === 'number' && Number.isFinite(lineHeight) && lineHeight < 1) {
    next.lineHeight = 1;
  }
  if (typeof next.fontFamily === 'string' && next.fontFamily.trim() === '') {
    next.fontFamily = DEFAULT_TERMINAL_PREFERENCES.fontFamily;
  }
  if ('themeId' in next && !isUsableThemeId(next.themeId)) delete next.themeId;
  if ('linkToUiTheme' in next && typeof next.linkToUiTheme !== 'boolean') {
    delete next.linkToUiTheme;
  }
  // A hand-edited row may carry anything under `colorOverrides`; keep the
  // colours that survive validation and drop the rest, never the whole row.
  if ('colorOverrides' in next) {
    const overrides = cleanColorOverrides(next.colorOverrides);
    if (overrides) next.colorOverrides = overrides;
    else delete next.colorOverrides;
  }

  return { ...row, terminal: next };
}

function normalize(settings: AppSettings): AppSettings {
  // Optional theme fields are omitted rather than set to null so a cleared
  // value disappears from the stored row and from every equality check.
  const uiThemeId = normalizeThemeId(settings.uiThemeId);
  const terminalThemeId = normalizeThemeId(settings.terminal.themeId);
  const colorOverrides = normalizeColorOverrides(settings.terminal.colorOverrides);
  const {
    themeId: _themeId,
    linkToUiTheme: _linkToUiTheme,
    colorOverrides: _colorOverrides,
    ...terminal
  } = settings.terminal;

  return {
    customCommand: settings.customCommand.trim(),
    disabledHarnesses: [...new Set(settings.disabledHarnesses)],
    harnessArgs: Object.fromEntries(
      Object.entries(settings.harnessArgs)
        .map(([id, args]) => [id, (args ?? '').trim()] as const)
        .filter(([, args]) => args.length > 0),
    ),
    harnessEnv: Object.fromEntries(
      Object.entries(settings.harnessEnv)
        .map(([id, text]) => [id, normalizeHarnessEnv(text ?? '')] as const)
        .filter(([, text]) => text.trim().length > 0),
    ),
    shellCommand: settings.shellCommand.trim(),
    customShells: normalizeCustomShells(settings.customShells),
    terminal: {
      ...terminal,
      fontFamily: normalizeTerminalFontFamily(terminal.fontFamily),
      lineHeight: Math.min(2, Math.max(1, terminal.lineHeight)),
      ...(terminalThemeId ? { themeId: terminalThemeId } : {}),
      ...(settings.terminal.linkToUiTheme === true ? { linkToUiTheme: true } : {}),
      ...(colorOverrides ? { colorOverrides } : {}),
    },
    worktreeRoot: settings.worktreeRoot.trim(),
    diffAppearance: { ...settings.diffAppearance },
    copyEnvFiles: settings.copyEnvFiles,
    updateFeedUrl: settings.updateFeedUrl.trim(),
    updatesEnabled: settings.updatesEnabled,
    newSessionDefault: settings.newSessionDefault,
    uiDensity: clampDensity(settings.uiDensity),
    uiFontSize: clampUiFontSize(settings.uiFontSize),
    uiTheme: settings.uiTheme,
    ...(uiThemeId ? { uiThemeId } : {}),
    uiFontFamily: settings.uiFontFamily.trim(),
    uiAccent: settings.uiAccent.toLowerCase(),
    statusPalette: normalizeStatusPalette(settings.statusPalette),
    logging: { ...settings.logging, directory: settings.logging.directory.trim() },
  };
}

/** Keeps the preset and lowercases every slot override that was set. */
function normalizeStatusPalette(palette: StatusPalette): StatusPalette {
  const colors: Partial<Record<StatusColorSlot, string>> = {};
  for (const slot of STATUS_COLOR_SLOTS) {
    const raw = palette.colors[slot];
    if (typeof raw !== 'string') continue;
    const value = raw.trim().toLowerCase();
    if (value) colors[slot] = value;
  }
  return { preset: palette.preset, colors };
}

/**
 * Trimmed, de-duplicated custom shells with a command: an empty row is not a
 * terminal, and two rows sharing an id would fight over the same saved session.
 */
function normalizeCustomShells(shells: readonly CustomShell[]): CustomShell[] {
  const seen = new Set<string>();
  const kept: CustomShell[] = [];
  for (const shell of shells) {
    const id = shell.id.trim();
    const command = shell.command.trim();
    if (!id || !command || seen.has(id)) continue;
    seen.add(id);
    kept.push({ id, label: shell.label.trim(), command, args: shell.args.trim() });
  }
  return kept;
}

/** Trimmed theme id, or null when there is nothing usable to store. */
function normalizeThemeId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** A legacy row keeps a theme id only when it is a non-empty string. */
function isUsableThemeId(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** The four colours a terminal override may set. */
const COLOR_OVERRIDE_KEYS = [
  'background',
  'foreground',
  'selectionBackground',
  'cursor',
] as const satisfies ReadonlyArray<keyof TerminalColorOverrides>;

/**
 * Repairs a stored `colorOverrides` value: keeps a plain object holding only the
 * four known keys with trimmed, safe colour literals, or null when nothing is
 * left to keep.
 */
function cleanColorOverrides(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const source = value as Record<string, unknown>;
  const cleaned: Record<string, string> = {};
  for (const key of COLOR_OVERRIDE_KEYS) {
    const raw = source[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || !isSafeColor(trimmed)) continue;
    cleaned[key] = trimmed;
  }

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

/** Trimmed overrides, or null when every key is empty, so the field is omitted. */
function normalizeColorOverrides(
  overrides: TerminalColorOverrides | undefined,
): TerminalColorOverrides | null {
  if (!overrides) return null;

  const cleaned: TerminalColorOverrides = {};
  for (const key of COLOR_OVERRIDE_KEYS) {
    const value = overrides[key];
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) cleaned[key] = trimmed;
  }

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

/** Keeps the scale inside what the slider and the CSS both expect. */
function clampDensity(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(UI_DENSITY_MAX, Math.max(UI_DENSITY_MIN, value));
}

/** Rounds to a whole pixel and keeps the size inside the slider range. */
function clampUiFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UI_FONT_SIZE;
  return Math.min(UI_FONT_SIZE_MAX, Math.max(UI_FONT_SIZE_MIN, Math.round(value)));
}
