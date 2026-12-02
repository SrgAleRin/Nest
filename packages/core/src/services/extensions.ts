import path from 'node:path';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import {
  EXTENSION_MANIFEST_FILENAME,
  EXTENSION_MAX_MANIFEST_BYTES,
  EXTENSION_MAX_PACKAGE_BYTES,
  EXTENSION_MAX_THEME_BYTES,
  ExtensionIdSchema,
  ExtensionManifestSchema,
  ThemeFileSchema,
  newId,
  nowIso,
  satisfiesNestVersion,
  type ExtensionInstallResult,
  type ExtensionManifest,
  type ExtensionRecord,
  type ExtensionThemeContribution,
  type NestEvent,
  type ResolvedExtensionTheme,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';
import { PATH_OUTSIDE_WORKSPACE, isInside, isSafeRelativePath } from '../paths.js';

/**
 * Data-only extension packages.
 *
 * A package is a folder holding `nest-plugin.json` and the theme files it
 * declares. Nothing in a package is executed, so installing one is a file copy
 * plus a row in SQLite. Copies are staged and swapped in with `rename` so a
 * failed install never leaves half a package behind, and every path coming out
 * of a manifest is checked segment by segment: a symlink or a Windows junction
 * inside a package would otherwise let a theme read anything on disk.
 */

const PACKAGES_DIR = 'packages';
const STAGING_DIR = '.staging';
const BACKUP_DIR = '.backup';

/** Fallback metadata for a row whose files are gone or unreadable. */
const MISSING_FILES_ERROR = 'Package files are missing from disk';

export interface ExtensionServiceOptions {
  db: Db;
  /** Folder that holds `packages/<id>` plus the staging and backup folders. */
  extensionsRoot: string;
  /** Nest version an `engines.nest` range is checked against. */
  currentVersion: string;
  onEvent?: (event: NestEvent) => void;
}

interface ExtensionRow {
  id: string;
  enabled: number;
  source_path: string | null;
  installed_at: string;
  updated_at: string;
}

/** One validated package: manifest, resolved themes and the files to copy. */
interface ValidatedPackage {
  manifest: ExtensionManifest;
  themes: ResolvedExtensionTheme[];
  /** Normalized relative path -> bytes, manifest included, deduplicated. */
  files: Map<string, Buffer>;
}

export class ExtensionService {
  private readonly db: Db;
  private readonly extensionsRoot: string;
  private readonly currentVersion: string;
  private readonly emitEvent: (event: NestEvent) => void;

  constructor(options: ExtensionServiceOptions) {
    this.db = options.db;
    this.extensionsRoot = path.resolve(options.extensionsRoot);
    this.currentVersion = options.currentVersion;
    this.emitEvent = options.onEvent ?? (() => {});
    mkdirSync(this.packagesRoot, { recursive: true });
  }

  private get packagesRoot(): string {
    return path.join(this.extensionsRoot, PACKAGES_DIR);
  }

  /**
   * Every extension the app knows about: folders on disk, rows in SQLite, or
   * both. A broken package is reported, never thrown, so one bad folder cannot
   * keep the app from starting.
   */
  list(): ExtensionRecord[] {
    const rows = this.db.prepare('SELECT * FROM extensions').all() as unknown as ExtensionRow[];
    const rowsById = new Map(rows.map((row) => [row.id, row]));

    const ids = new Set<string>(rowsById.keys());
    for (const name of this.packageFolderNames()) ids.add(name);

    const records = [...ids].map((id) => this.recordFor(id, rowsById.get(id)));
    return records.sort(
      (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
    );
  }

  /** Themes of the enabled, valid extensions; what the UI may apply. */
  activeThemes(): ResolvedExtensionTheme[] {
    return this.list()
      .filter((record) => record.enabled && record.status === 'active')
      .flatMap((record) => record.themes);
  }

  /**
   * Installs or replaces a package from `sourceDir`. Validation runs before the
   * installed copy is touched, so a rejected package leaves the previous
   * version in place.
   */
  async install(sourceDir: string): Promise<ExtensionInstallResult> {
    const source = path.resolve(sourceDir);
    const validated = await validatePackageDirectory(source, {
      currentVersion: this.currentVersion,
      requireEngineMatch: true,
    });
    const { manifest, files } = validated;

    const stagingDir = path.join(this.extensionsRoot, STAGING_DIR, `${manifest.id}-${newId()}`);
    await mkdir(stagingDir, { recursive: true });
    try {
      for (const [relativePath, content] of files) {
        const target = path.join(stagingDir, ...relativePath.split('/'));
        if (!isInside(stagingDir, target)) {
          throw new NestError('invalid_extension_path', `Refusing to stage ${relativePath}`);
        }
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, content);
      }
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }

    const targetDir = path.join(this.packagesRoot, manifest.id);
    const existingRow = this.row(manifest.id);
    const replacedVersion = existsSync(targetDir) ? this.installedVersion(manifest.id) : null;

    let backupDir: string | null = null;
    if (existsSync(targetDir)) {
      await mkdir(path.join(this.extensionsRoot, BACKUP_DIR), { recursive: true });
      backupDir = path.join(this.extensionsRoot, BACKUP_DIR, `${manifest.id}-${newId()}`);
      await rename(targetDir, backupDir);
    }

    try {
      await mkdir(this.packagesRoot, { recursive: true });
      await rename(stagingDir, targetDir);
    } catch (error) {
      if (backupDir) await rename(backupDir, targetDir).catch(() => {});
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }

    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO extensions (id, enabled, source_path, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           source_path = excluded.source_path,
           installed_at = excluded.installed_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        manifest.id,
        existingRow ? existingRow.enabled : 1,
        source,
        existingRow?.installed_at ?? now,
        now,
      );

    if (backupDir) await rm(backupDir, { recursive: true, force: true }).catch(() => {});

    this.emitEvent({ type: 'extensions:changed' });
    return { extension: this.record(manifest.id), replacedVersion };
  }

  /** Flips the stored switch; the package files stay where they are. */
  setEnabled(id: string, enabled: boolean): ExtensionRecord {
    this.assertId(id);
    const existingRow = this.row(id);
    if (!existingRow && !this.packageExists(id)) {
      throw new NestError('extension_not_found', `Extension ${id} is not installed`);
    }

    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO extensions (id, enabled, source_path, installed_at, updated_at)
         VALUES (?, ?, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(id, enabled ? 1 : 0, existingRow?.installed_at ?? now, now);

    this.emitEvent({ type: 'extensions:changed' });
    return this.record(id);
  }

  /** Deletes the row first: a leftover folder is reported, not half-deleted. */
  async remove(id: string): Promise<void> {
    this.assertId(id);
    if (!this.row(id) && !this.packageExists(id)) {
      throw new NestError('extension_not_found', `Extension ${id} is not installed`);
    }

    this.db.prepare('DELETE FROM extensions WHERE id = ?').run(id);
    await rm(path.join(this.packagesRoot, id), { recursive: true, force: true });
    this.emitEvent({ type: 'extensions:changed' });
  }

  private assertId(id: string): void {
    if (!ExtensionIdSchema.safeParse(id).success) {
      throw new NestError('invalid_extension_id', `Invalid extension id: ${id}`);
    }
  }

  private row(id: string): ExtensionRow | undefined {
    return this.db.prepare('SELECT * FROM extensions WHERE id = ?').get(id) as
      ExtensionRow | undefined;
  }

  private record(id: string): ExtensionRecord {
    const found = this.list().find((candidate) => candidate.id === id);
    if (!found) throw new NestError('extension_not_found', `Extension ${id} is not installed`);
    return found;
  }

  private packageExists(id: string): boolean {
    const info = lstatOrNull(path.join(this.packagesRoot, id));
    return Boolean(info?.isDirectory()) && !info?.isSymbolicLink();
  }

  /** Folder names only: staging and backup folders start with a dot. */
  private packageFolderNames(): string[] {
    let entries;
    try {
      entries = readdirSync(this.packagesRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  }

  /** Version of the package already on disk, for the install result. */
  private installedVersion(id: string): string | null {
    try {
      const raw = readFileSync(
        path.join(this.packagesRoot, id, EXTENSION_MANIFEST_FILENAME),
        'utf8',
      );
      const parsed = ExtensionManifestSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data.version : null;
    } catch {
      return null;
    }
  }

  /**
   * Sync validation for `list()`: same checks as the install path, but every
   * failure becomes a status instead of an exception.
   */
  private recordFor(id: string, row: ExtensionRow | undefined): ExtensionRecord {
    const now = nowIso();
    const base: ExtensionRecord = {
      id,
      name: id,
      version: '0.0.0',
      description: null,
      publisher: null,
      license: null,
      execution: 'data',
      engineRange: '*',
      enabled: row ? row.enabled !== 0 : true,
      status: 'error',
      error: MISSING_FILES_ERROR,
      sourcePath: row?.source_path ?? null,
      installedAt: row?.installed_at ?? now,
      updatedAt: row?.updated_at ?? now,
      themes: [],
      pluginApi: null,
      capabilities: [],
      consentGranted: true,
      panels: [],
      commands: [],
      statusBarItems: [],
      settingsSchema: [],
      runtimeError: null,
    };

    const dir = path.join(this.packagesRoot, id);
    const info = lstatOrNull(dir);
    if (!info?.isDirectory() || info.isSymbolicLink()) return base;

    let read: ManifestRead;
    try {
      read = readManifestSync(dir);
    } catch (error) {
      return { ...base, error: errorMessage(error) };
    }

    const { manifest } = read;
    // The folder name is the package id. A manifest that disagrees was renamed
    // or tampered with, and its themes must not appear under another id.
    if (manifest.id !== id) {
      return {
        ...base,
        error: `Manifest id ${manifest.id} does not match folder ${id}`,
        themes: [],
      };
    }

    const metadata = {
      name: manifest.name,
      version: manifest.version,
      description: manifest.description ?? null,
      publisher: manifest.publisher ?? null,
      license: manifest.license ?? null,
      engineRange: manifest.engines.nest,
    };

    if (!satisfiesNestVersion(manifest.engines.nest, this.currentVersion)) {
      return {
        ...base,
        ...metadata,
        status: 'incompatible',
        error: `Requires Nest ${manifest.engines.nest} (current ${this.currentVersion})`,
      };
    }
    let themes: ResolvedExtensionTheme[];
    try {
      themes = readThemesSync(dir, manifest);
    } catch (error) {
      return { ...base, ...metadata, status: 'error', error: errorMessage(error) };
    }

    if (!base.enabled) return { ...base, ...metadata, status: 'disabled', error: null };
    return { ...base, ...metadata, status: 'active', error: null, themes };
  }
}

/**
 * Resolves `relativePath` under `rootDir` and returns its physical path.
 *
 * Every segment is checked with `lstat`, so a symlink or a Windows junction
 * anywhere in the path is rejected even though the final `realpath` would
 * happily resolve it.
 */
export async function assertNoSymlinkSegments(
  rootDir: string,
  relativePath: string,
): Promise<string> {
  const rootInfo = await lstat(rootDir).catch(() => null);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new NestError('invalid_extension_path', `${rootDir} is not a directory`);
  }

  const segments = extensionPathSegments(relativePath);
  let current = rootDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = await lstat(current).catch(() => null);
    if (!info) {
      throw new NestError('invalid_extension_path', `Missing file in extension: ${relativePath}`);
    }
    if (info.isSymbolicLink()) {
      throw new NestError(
        'invalid_extension_path',
        `Refusing ${relativePath}: it passes through a symbolic link`,
      );
    }
  }

  const [realRoot, realTarget] = await Promise.all([realpath(rootDir), realpath(current)]);
  if (!isInside(realRoot, realTarget)) {
    throw new NestError(
      PATH_OUTSIDE_WORKSPACE,
      `Refusing ${relativePath}: it resolves outside the extension folder (${realTarget})`,
    );
  }
  return realTarget;
}

/** Sync twin of `assertNoSymlinkSegments`, used by `list()`. */
function assertNoSymlinkSegmentsSync(rootDir: string, relativePath: string): string {
  const rootInfo = lstatOrNull(rootDir);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new NestError('invalid_extension_path', `${rootDir} is not a directory`);
  }

  const segments = extensionPathSegments(relativePath);
  let current = rootDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    const info = lstatOrNull(current);
    if (!info) {
      throw new NestError('invalid_extension_path', `Missing file in extension: ${relativePath}`);
    }
    if (info.isSymbolicLink()) {
      throw new NestError(
        'invalid_extension_path',
        `Refusing ${relativePath}: it passes through a symbolic link`,
      );
    }
  }

  const realRoot = realpathSync(rootDir);
  const realTarget = realpathSync(current);
  if (!isInside(realRoot, realTarget)) {
    throw new NestError(
      PATH_OUTSIDE_WORKSPACE,
      `Refusing ${relativePath}: it resolves outside the extension folder (${realTarget})`,
    );
  }
  return realTarget;
}

/**
 * Manifest-declared paths are relative, have no `..`, no drive letter and no
 * NUL, and name at least one real segment.
 */
function extensionPathSegments(relativePath: string): string[] {
  if (
    !isSafeRelativePath(relativePath) ||
    relativePath.includes('\0') ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new NestError('invalid_extension_path', `Refusing extension path: ${relativePath}`);
  }
  const segments = relativePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw new NestError('invalid_extension_path', `Refusing empty extension path`);
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new NestError('invalid_extension_path', `Refusing extension path: ${relativePath}`);
    }
  }
  return segments;
}

interface ManifestRead {
  manifest: ExtensionManifest;
  bytes: Buffer;
  size: number;
}

/** Reads and checks the manifest of a package folder. */
async function readManifest(sourceDir: string): Promise<ManifestRead> {
  const dirInfo = await lstat(sourceDir).catch(() => null);
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) {
    throw new NestError('invalid_extension', `${sourceDir} is not an extension folder`);
  }

  const manifestPath = await assertNoSymlinkSegments(sourceDir, EXTENSION_MANIFEST_FILENAME);
  const manifestInfo = await lstat(manifestPath);
  assertManifestFile(manifestInfo.isFile(), manifestInfo.size);

  const bytes = await readFile(manifestPath);
  return { manifest: parseManifest(bytes), bytes, size: manifestInfo.size };
}

/** Sync twin of `readManifest`, used by `list()`. */
function readManifestSync(sourceDir: string): ManifestRead {
  const dirInfo = lstatOrNull(sourceDir);
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) {
    throw new NestError('invalid_extension', `${sourceDir} is not an extension folder`);
  }

  const manifestPath = assertNoSymlinkSegmentsSync(sourceDir, EXTENSION_MANIFEST_FILENAME);
  const manifestInfo = lstatSync(manifestPath);
  assertManifestFile(manifestInfo.isFile(), manifestInfo.size);

  const bytes = readFileSync(manifestPath);
  return { manifest: parseManifest(bytes), bytes, size: manifestInfo.size };
}

function assertManifestFile(isFile: boolean, size: number): void {
  if (!isFile) {
    throw new NestError('invalid_manifest', `${EXTENSION_MANIFEST_FILENAME} is not a file`);
  }
  if (size > EXTENSION_MAX_MANIFEST_BYTES) {
    throw new NestError(
      'extension_too_large',
      `${EXTENSION_MANIFEST_FILENAME} is larger than ${EXTENSION_MAX_MANIFEST_BYTES} bytes`,
    );
  }
}

interface ThemesRead {
  themes: ResolvedExtensionTheme[];
  files: Map<string, Buffer>;
}

/**
 * Reads every declared theme, counting each distinct file once towards the
 * package size: themes may share one file, and a shared file is copied once.
 */
async function readThemes(
  sourceDir: string,
  manifest: ExtensionManifest,
  manifestBytes: Buffer,
  manifestSize: number,
): Promise<ThemesRead> {
  const files = new Map<string, Buffer>([[EXTENSION_MANIFEST_FILENAME, manifestBytes]]);
  let totalBytes = manifestSize;
  const themes: ResolvedExtensionTheme[] = [];
  const themeIds = new Set<string>();

  for (const contribution of manifest.contributes.themes ?? []) {
    assertUniqueThemeId(themeIds, manifest.id, contribution.id);

    const themePath = await assertNoSymlinkSegments(sourceDir, contribution.path);
    const themeInfo = await lstat(themePath);
    assertThemeFile(themeInfo.isFile(), themeInfo.size, contribution.path);

    const themeBytes = await readFile(themePath);
    const normalized = contribution.path.replace(/\\/g, '/');
    if (!files.has(normalized)) {
      totalBytes += themeInfo.size;
      if (totalBytes > EXTENSION_MAX_PACKAGE_BYTES) {
        throw new NestError(
          'extension_too_large',
          `Extension ${manifest.id} is larger than ${EXTENSION_MAX_PACKAGE_BYTES} bytes`,
        );
      }
      files.set(normalized, themeBytes);
    }

    themes.push(resolveTheme(manifest.id, contribution, themeBytes));
  }

  return { themes, files };
}

/** Sync twin of `readThemes`, used by `list()`. */
function readThemesSync(sourceDir: string, manifest: ExtensionManifest): ResolvedExtensionTheme[] {
  const themes: ResolvedExtensionTheme[] = [];
  const themeIds = new Set<string>();

  for (const contribution of manifest.contributes.themes ?? []) {
    assertUniqueThemeId(themeIds, manifest.id, contribution.id);

    const themePath = assertNoSymlinkSegmentsSync(sourceDir, contribution.path);
    const themeInfo = lstatSync(themePath);
    assertThemeFile(themeInfo.isFile(), themeInfo.size, contribution.path);

    themes.push(resolveTheme(manifest.id, contribution, readFileSync(themePath)));
  }

  return themes;
}

function assertUniqueThemeId(seen: Set<string>, extensionId: string, themeId: string): void {
  if (seen.has(themeId)) {
    throw new NestError(
      'duplicate_theme_id',
      `Extension ${extensionId} declares theme ${themeId} twice`,
    );
  }
  seen.add(themeId);
}

function assertThemeFile(isFile: boolean, size: number, themePath: string): void {
  if (!isFile) {
    throw new NestError('invalid_theme', `Theme ${themePath} is not a file`);
  }
  if (size > EXTENSION_MAX_THEME_BYTES) {
    throw new NestError(
      'extension_too_large',
      `Theme ${themePath} is larger than ${EXTENSION_MAX_THEME_BYTES} bytes`,
    );
  }
}

/** Reads and checks one package folder; throws on the first problem. */
export async function validatePackageDirectory(
  sourceDir: string,
  options: { currentVersion: string; requireEngineMatch: boolean },
): Promise<ValidatedPackage> {
  const read = await readManifest(sourceDir);
  const { manifest } = read;

  if (
    options.requireEngineMatch &&
    !satisfiesNestVersion(manifest.engines.nest, options.currentVersion)
  ) {
    throw new NestError(
      'incompatible_engine',
      `Extension ${manifest.id} requires Nest ${manifest.engines.nest} (current ${options.currentVersion})`,
    );
  }

  const { themes, files } = await readThemes(sourceDir, manifest, read.bytes, read.size);
  return { manifest, themes, files };
}

function parseManifest(bytes: Buffer): ExtensionManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new NestError(
      'invalid_manifest',
      `${EXTENSION_MANIFEST_FILENAME} is not valid JSON: ${errorMessage(error)}`,
    );
  }

  const parsed = ExtensionManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new NestError(
      'invalid_manifest',
      `${EXTENSION_MANIFEST_FILENAME} is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'manifest'} ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

function resolveTheme(
  extensionId: string,
  contribution: ExtensionThemeContribution,
  bytes: Buffer,
): ResolvedExtensionTheme {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new NestError(
      'invalid_theme',
      `Theme ${contribution.path} is not valid JSON: ${errorMessage(error)}`,
    );
  }

  const parsed = ThemeFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new NestError(
      'invalid_theme',
      `Theme ${contribution.path} is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'theme'} ${issue.message}`)
        .join('; ')}`,
    );
  }

  return {
    id: contribution.id,
    fullId: `${extensionId}/${contribution.id}`,
    title: contribution.title,
    base: parsed.data.base,
    tokens: parsed.data.tokens,
    terminal: parsed.data.terminal,
  };
}

function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
