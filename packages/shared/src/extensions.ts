import { z } from 'zod';
import {
  KebabIdSchema,
  PluginCapabilitySchema,
  PluginCommandContributionSchema,
  PluginPanelContributionSchema,
  PluginSettingDefinitionSchema,
  PluginStatusBarContributionSchema,
} from './plugins.js';

/**
 * Extensions: a folder with `nest-plugin.json` plus theme JSON files.
 *
 * A `data` extension contributes only validated colour values. A `sandbox`
 * extension adds a `main` bundle that runs in its own process and contributes
 * declarative panels, commands and settings through the plugin contracts.
 */

/** Manifest file name inside an extension folder. */
export const EXTENSION_MANIFEST_FILENAME = 'nest-plugin.json';
/** Largest manifest accepted, in bytes. */
export const EXTENSION_MAX_MANIFEST_BYTES = 32 * 1024;
/** Largest single theme file accepted, in bytes. */
export const EXTENSION_MAX_THEME_BYTES = 64 * 1024;
/** Largest extension package (zipped or copied folder) accepted, in bytes. */
export const EXTENSION_MAX_PACKAGE_BYTES = 2 * 1024 * 1024;
/** Themes one extension may contribute. */
export const EXTENSION_MAX_THEMES = 50;

/**
 * Extension and theme ids: lowercase alphanumerics and hyphens, 1..64 chars,
 * no leading or trailing hyphen. Slashes and dots are rejected so an id can
 * never be read as a path. The shape is shared with plugin ids.
 */
export const ExtensionIdSchema = KebabIdSchema;
export type ExtensionId = z.infer<typeof ExtensionIdSchema>;

export const SemverSchema = z
  .string()
  .trim()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);
export type Semver = z.infer<typeof SemverSchema>;

/**
 * CSS custom properties a theme may set. This is the whole surface: anything
 * else in a theme file is rejected, so a theme cannot reach the rest of the UI.
 */
export const ALLOWED_THEME_TOKENS = [
  '--bg',
  '--panel',
  '--panel-2',
  '--border',
  '--border-soft',
  '--text',
  '--muted',
  '--dim',
  '--blue',
  '--green',
  '--purple',
  '--amber',
  '--red',
  '--teal',
  '--surface-input',
  '--surface-elevated',
  '--surface-hover',
  '--surface-sunken',
  '--titlebar-bg',
  '--scrollbar-thumb',
  '--scrollbar-thumb-hover',
  '--border-strong',
  '--accent-btn-bg',
  '--accent-btn-bg-hover',
  '--accent-btn-border',
  '--accent-btn-text',
  '--scrim',
  '--scrim-strong',
] as const;

export const ThemeTokenKeySchema = z.enum(ALLOWED_THEME_TOKENS);
export type ThemeTokenKey = z.infer<typeof ThemeTokenKeySchema>;

const ALLOWED_THEME_TOKEN_SET: ReadonlySet<string> = new Set(ALLOWED_THEME_TOKENS);

export const ThemeBaseSchema = z.enum(['dark', 'dim', 'light']);
export type ThemeBase = z.infer<typeof ThemeBaseSchema>;

const MAX_COLOR_LENGTH = 120;

/**
 * Fragments that never belong in a colour value. `var()`, `url()`, `calc()` and
 * friends would let a theme file escape the palette or load remote resources.
 */
const FORBIDDEN_COLOR_FRAGMENTS = [
  ';',
  '{',
  '}',
  '/*',
  '*/',
  '\\',
  '\r',
  '\n',
  '"',
  "'",
  'url(',
  'var(',
  'calc(',
  'env(',
  'attr(',
  'expression(',
  'light-dark(',
  'from ',
] as const;

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FUNCTIONAL_COLOR = /^(rgb|rgba|hsl|hsla|oklch|oklab)\(([^()]+)\)$/i;
const COLOR_COMPONENT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:%|deg|rad|grad|turn)?$/i;
const COMPONENT_SEPARATOR = /[\s,/]+/;

/**
 * True for a plain CSS colour literal: hex or a numeric `rgb()`/`hsl()`/
 * `oklch()` function. Named colours, keywords, variables and nested functions
 * are all rejected, so the value can be assigned to a custom property as-is.
 */
export function isSafeColor(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  if (!raw || raw.length > MAX_COLOR_LENGTH) return false;
  if (raw !== raw.trim()) return false;

  const lower = raw.toLowerCase();
  if (FORBIDDEN_COLOR_FRAGMENTS.some((fragment) => lower.includes(fragment))) return false;

  if (HEX_COLOR.test(raw)) return true;

  const functional = FUNCTIONAL_COLOR.exec(raw);
  if (!functional) return false;

  const args = functional[2];
  if (!args) return false;

  const components = args.split(COMPONENT_SEPARATOR).filter((part) => part.length > 0);
  if (components.length < 3 || components.length > 4) return false;
  return components.every((component) => COLOR_COMPONENT.test(component));
}

export const SafeColorSchema = z
  .string()
  .refine(isSafeColor, 'Expected a plain CSS colour literal');

const ThemeTokensSchema = z.record(z.string(), SafeColorSchema).superRefine((tokens, ctx) => {
  for (const key of Object.keys(tokens)) {
    if (!ALLOWED_THEME_TOKEN_SET.has(key)) {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `Unknown theme token: ${key}`,
      });
    }
  }
});

export const ThemeTerminalPaletteSchema = z.strictObject({
  background: SafeColorSchema,
  foreground: SafeColorSchema,
  cursor: SafeColorSchema.optional(),
  cursorAccent: SafeColorSchema.optional(),
  selectionBackground: SafeColorSchema.optional(),
  selectionForeground: SafeColorSchema.optional(),
  black: SafeColorSchema.optional(),
  red: SafeColorSchema.optional(),
  green: SafeColorSchema.optional(),
  yellow: SafeColorSchema.optional(),
  blue: SafeColorSchema.optional(),
  magenta: SafeColorSchema.optional(),
  cyan: SafeColorSchema.optional(),
  white: SafeColorSchema.optional(),
  brightBlack: SafeColorSchema.optional(),
  brightRed: SafeColorSchema.optional(),
  brightGreen: SafeColorSchema.optional(),
  brightYellow: SafeColorSchema.optional(),
  brightBlue: SafeColorSchema.optional(),
  brightMagenta: SafeColorSchema.optional(),
  brightCyan: SafeColorSchema.optional(),
  brightWhite: SafeColorSchema.optional(),
});
export type ThemeTerminalPalette = z.infer<typeof ThemeTerminalPaletteSchema>;

/**
 * A theme file. `tokens` may be partial: whatever it omits comes from `base`,
 * which keeps a theme short and lets the built-in schemes keep working.
 */
export const ThemeFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  base: ThemeBaseSchema,
  tokens: ThemeTokensSchema,
  terminal: ThemeTerminalPaletteSchema.optional(),
});
export type ThemeFile = z.infer<typeof ThemeFileSchema>;

export const ExtensionThemeContributionSchema = z.strictObject({
  id: ExtensionIdSchema,
  title: z.string().trim().min(1).max(120),
  path: z.string().trim().min(1).max(260),
});
export type ExtensionThemeContribution = z.infer<typeof ExtensionThemeContributionSchema>;

const ManifestIdentityShape = {
  manifestVersion: z.union([z.literal(1), z.literal(2)]),
  id: ExtensionIdSchema,
  name: z.string().trim().min(1).max(120),
  version: SemverSchema,
  description: z.string().trim().max(500).optional(),
  publisher: z.string().trim().min(1).max(100).optional(),
  license: z.string().trim().max(100).optional(),
};

const ManifestEnginesSchema = z.strictObject({ nest: z.string().trim().min(1).max(64) });

const DataContributesSchema = z.strictObject({
  themes: z.array(ExtensionThemeContributionSchema).max(EXTENSION_MAX_THEMES).optional(),
});

const SandboxContributesSchema = z.strictObject({
  themes: z.array(ExtensionThemeContributionSchema).max(EXTENSION_MAX_THEMES).optional(),
  commands: z.array(PluginCommandContributionSchema).max(50).optional(),
  panels: z.array(PluginPanelContributionSchema).max(10).optional(),
  statusBarItems: z.array(PluginStatusBarContributionSchema).max(10).optional(),
  settings: z.array(PluginSettingDefinitionSchema).max(40).optional(),
});

/** Themes only: nothing in this manifest can execute code. */
export const DataExtensionManifestSchema = z.strictObject({
  ...ManifestIdentityShape,
  execution: z.literal('data'),
  engines: ManifestEnginesSchema,
  contributes: DataContributesSchema,
});
export type DataExtensionManifest = z.infer<typeof DataExtensionManifestSchema>;

/**
 * A code plugin: `main` is the sandbox entry point and `capabilities` is the
 * whole permission surface. Anything it contributes is declarative.
 */
export const SandboxExtensionManifestSchema = z.strictObject({
  ...ManifestIdentityShape,
  execution: z.literal('sandbox'),
  pluginApi: z.literal(1),
  main: z.string().trim().min(1).max(260),
  capabilities: z.array(PluginCapabilitySchema).max(32),
  engines: ManifestEnginesSchema,
  contributes: SandboxContributesSchema,
});
export type SandboxExtensionManifest = z.infer<typeof SandboxExtensionManifestSchema>;

export const ExtensionManifestSchema = z.discriminatedUnion('execution', [
  DataExtensionManifestSchema,
  SandboxExtensionManifestSchema,
]);
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

/** A theme after its file was read and merged with its contribution metadata. */
export const ResolvedExtensionThemeSchema = z.object({
  id: ExtensionIdSchema,
  /** `packageId/themeId`; unique across every installed extension. */
  fullId: z.string().min(1),
  title: z.string().min(1),
  base: ThemeBaseSchema,
  tokens: z.partialRecord(ThemeTokenKeySchema, SafeColorSchema),
  terminal: ThemeTerminalPaletteSchema.optional(),
});
export type ResolvedExtensionTheme = z.infer<typeof ResolvedExtensionThemeSchema>;

export const ExtensionStatusSchema = z.enum([
  'active',
  'disabled',
  'incompatible',
  'error',
  'awaiting_consent',
  'faulted',
]);
export type ExtensionStatus = z.infer<typeof ExtensionStatusSchema>;

export const ExtensionRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().nullable(),
  publisher: z.string().nullable(),
  license: z.string().nullable(),
  execution: z.enum(['data', 'sandbox']),
  engineRange: z.string(),
  enabled: z.boolean(),
  status: ExtensionStatusSchema,
  error: z.string().nullable(),
  sourcePath: z.string().nullable(),
  installedAt: z.string(),
  updatedAt: z.string(),
  themes: z.array(ResolvedExtensionThemeSchema),
  /** Plugin API version the manifest asked for; null for data extensions. */
  pluginApi: z.number().int().nullable().default(null),
  capabilities: z.array(PluginCapabilitySchema).default([]),
  /** False until the user approved the current capability set. */
  consentGranted: z.boolean().default(true),
  panels: z.array(PluginPanelContributionSchema).default([]),
  commands: z.array(PluginCommandContributionSchema).default([]),
  statusBarItems: z.array(PluginStatusBarContributionSchema).default([]),
  settingsSchema: z.array(PluginSettingDefinitionSchema).default([]),
  /** Last runtime failure reported by the sandbox, cleared on a clean start. */
  runtimeError: z.string().nullable().default(null),
});
export type ExtensionRecord = z.infer<typeof ExtensionRecordSchema>;

export const ExtensionInstallResultSchema = z.object({
  extension: ExtensionRecordSchema,
  /** Version this install replaced, or null for a first install. */
  replacedVersion: z.string().nullable(),
});
export type ExtensionInstallResult = z.infer<typeof ExtensionInstallResultSchema>;

/**
 * A package that ships with the app, offered from the Settings list.
 *
 * `installedVersion` is the copy in the profile, or null when the bundled
 * package was never installed; `updateAvailable` says the bundled version is
 * newer than that copy.
 */
export const BundledExtensionSchema = z.object({
  id: ExtensionIdSchema,
  name: z.string().min(1),
  version: SemverSchema,
  description: z.string().nullable(),
  execution: z.enum(['data', 'sandbox']),
  capabilities: z.array(PluginCapabilitySchema),
  installedVersion: z.string().nullable(),
  updateAvailable: z.boolean(),
});
export type BundledExtension = z.infer<typeof BundledExtensionSchema>;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const COMPARATOR_PATTERN =
  /^(\^|~|>=|<=|>|<|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

function parseVersion(raw: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(raw.trim());
  if (!match) return null;
  const [, major, minor, patch, prerelease] = match;
  if (major === undefined || minor === undefined || patch === undefined) return null;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease ? prerelease.split('.') : [],
  };
}

/** Semver ordering: numbers first, then prerelease identifiers, then build. */
function compareVersions(left: ParsedVersion, right: ParsedVersion): number {
  const numeric = left.major - right.major || left.minor - right.minor || left.patch - right.patch;
  if (numeric !== 0) return numeric;

  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  // A release outranks any prerelease of the same version.
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;

  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.prerelease[index];
    const b = right.prerelease[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    if (a === b) continue;

    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return Number(a) - Number(b);
    if (aNumeric) return -1;
    if (bNumeric) return 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

/**
 * Semver ordering of two version strings: negative when `left` is older, zero
 * when they are the same, positive when `left` is newer, and `null` when either
 * string is not a version. Build metadata is ignored, as semver requires.
 */
export function compareSemver(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  return compareVersions(a, b);
}

function satisfiesComparator(comparator: string, version: ParsedVersion): boolean {
  if (comparator === '*') return true;

  const match = COMPARATOR_PATTERN.exec(comparator);
  if (!match) return false;
  const operator = match[1] ?? '';
  const target = parseVersion(match[2] ?? '');
  if (!target) return false;

  const comparison = compareVersions(version, target);
  switch (operator) {
    case '':
    case '=':
      return comparison === 0;
    case '>=':
      return comparison >= 0;
    case '<=':
      return comparison <= 0;
    case '>':
      return comparison > 0;
    case '<':
      return comparison < 0;
    case '~': {
      // Patch-level changes: >= x.y.z and < x.(y+1).0
      const upper: ParsedVersion = {
        major: target.major,
        minor: target.minor + 1,
        patch: 0,
        prerelease: [],
      };
      return comparison >= 0 && compareVersions(version, upper) < 0;
    }
    case '^': {
      // Left-most non-zero component may not change.
      const upper: ParsedVersion =
        target.major > 0
          ? { major: target.major + 1, minor: 0, patch: 0, prerelease: [] }
          : target.minor > 0
            ? { major: 0, minor: target.minor + 1, patch: 0, prerelease: [] }
            : { major: 0, minor: 0, patch: target.patch + 1, prerelease: [] };
      return comparison >= 0 && compareVersions(version, upper) < 0;
    }
    default:
      return false;
  }
}

/**
 * Whether a manifest's `engines.nest` range accepts `currentVersion`.
 *
 * Supports `*`, an exact version, `=`, `>`, `>=`, `<`, `<=`, `^` and `~`, plus
 * space-separated comparator sets that must all hold. Anything malformed — or
 * a current version that is not semver — returns false rather than guessing.
 */
export function satisfiesNestVersion(range: string, currentVersion: string): boolean {
  const current = parseVersion(currentVersion);
  if (!current) return false;

  const comparators = range
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0);
  if (comparators.length === 0) return false;

  return comparators.every((comparator) => satisfiesComparator(comparator, current));
}
