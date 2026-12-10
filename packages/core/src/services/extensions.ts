import { createHash } from 'node:crypto';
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
  EXTENSION_MAX_MAIN_BYTES,
  EXTENSION_MAX_MANIFEST_BYTES,
  EXTENSION_MAX_PACKAGE_BYTES,
  EXTENSION_MAX_SANDBOX_PACKAGE_BYTES,
  EXTENSION_MAX_THEME_BYTES,
  ExtensionIdSchema,
  ExtensionManifestSchema,
  ThemeFileSchema,
  canonicalCapabilitiesJson,
  compareSemver,
  newId,
  nowIso,
  satisfiesNestVersion,
  type BundledExtension,
  type ExtensionInstallResult,
  type ExtensionManifest,
  type ExtensionRecord,
  type ExtensionThemeContribution,
  type NestEvent,
  type PluginCapability,
  type ResolvedExtensionTheme,
  type SandboxExtensionManifest,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';
import { PATH_OUTSIDE_WORKSPACE, isInside, isSafeRelativePath } from '../paths.js';

/**
 * Extension packages.
 *
 * A package is a folder holding `nest-plugin.json` plus what the manifest
 * declares: theme files for a `data` extension, and for a `sandbox` extension
 * also the `main` bundle its plugin process runs. A `data` package executes
 * nothing, so installing one is a file copy plus a row in SQLite. A `sandbox`
 * package is code, so its capability set is hashed and the plugin stays off
 * until the user approves exactly that set.
 *
 * Copies are staged and swapped in with `rename` so a failed install never
 * leaves half a package behind, and every path coming out of a manifest is
 * checked segment by segment: a symlink or a Windows junction inside a package
 * would otherwise let a manifest read anything on disk.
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
  /** Folder of packages shipped with the app, or null when there is none. */
  bundledRoot?: string;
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
  /** Hash of the capability set the user approved; NULL until they do. */
  approved_capabilities_hash: string | null;
}

/** One validated package: manifest, resolved themes and the files to copy. */
export interface ValidatedPackage {
  manifest: ExtensionManifest;
  themes: ResolvedExtensionTheme[];
  /** Normalized relative path -> bytes, manifest included, deduplicated. */
  files: Map<string, Buffer>;
}

/**
 * Consent fingerprint of a capability set.
 *
 * The canonical form sorts capabilities and hosts, so a reordered manifest is
 * the same permission set and keeps its consent, while any added host or
 * capability changes the hash and asks the user again.
 */
export function capabilitiesHash(capabilities: readonly PluginCapability[]): string {
  return createHash('sha256').update(canonicalCapabilitiesJson(capabilities)).digest('hex');
}

export class ExtensionService {
  private readonly db: Db;
  private readonly extensionsRoot: string;
  /** Bundled packages root, or null when the app ships none. */
  private readonly bundledRoot: string | null;
  private readonly currentVersion: string;
  private readonly emitEvent: (event: NestEvent) => void;
  /** Last runtime failure per plugin id; memory only, a restart clears it. */
  private readonly runtimeErrors = new Map<string, string>();
  /**
   * `list()` walks every package folder and parses its manifest and themes on
   * each call, and the window asks for it several times while starting: once
   * per `extensions.list`, `activeThemes()` and the plugin host. The snapshot
   * is kept until a mutation or a package folder changes underneath it.
   */
  private listCache: ExtensionRecord[] | null = null;
  /**
   * Folder and manifest timestamps of the snapshot. Installing, dropping or
   * editing a package by hand moves them, so the next `list()` re-reads disk
   * instead of trusting a folder that no longer matches its row.
   */
  private listFingerprint = '';
  /** `total_changes()` of this connection when the snapshot was taken. */
  private listChanges = -1;
  private readonly changeCount: () => number;

  constructor(options: ExtensionServiceOptions) {
    this.db = options.db;
    this.extensionsRoot = path.resolve(options.extensionsRoot);
    this.bundledRoot = options.bundledRoot ? path.resolve(options.bundledRoot) : null;
    this.currentVersion = options.currentVersion;
    this.emitEvent = options.onEvent ?? (() => {});
    mkdirSync(this.packagesRoot, { recursive: true });
    // Prepared once: the counter check is far cheaper than re-reading disk.
    const statement = this.db.prepare('SELECT total_changes() AS total');
    this.changeCount = () => Number((statement.get() as { total: number }).total ?? 0);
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
    const fingerprint = this.diskFingerprint();
    const changes = this.changeCount();
    if (this.listCache && fingerprint === this.listFingerprint && changes === this.listChanges) {
      return this.listCache.map(cloneRecord);
    }

    const records = this.readList();
    this.listCache = records;
    this.listFingerprint = fingerprint;
    this.listChanges = changes;
    return records.map(cloneRecord);
  }

  /** Drops the cached snapshot, e.g. after files were changed elsewhere. */
  invalidate(): void {
    this.listCache = null;
    this.listFingerprint = '';
    this.listChanges = -1;
  }

  /** The uncached walk over SQLite and the package folders. */
  private readList(): ExtensionRecord[] {
    const rows = this.db.prepare('SELECT * FROM extensions').all() as unknown as ExtensionRow[];
    const rowsById = new Map(rows.map((row) => [row.id, row]));

    const ids = new Set<string>(rowsById.keys());
    for (const name of this.packageFolderNames()) ids.add(name);

    const records = [...ids].map((id) => this.recordFor(id, rowsById.get(id)));
    return records.sort(
      (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
    );
  }

  /**
   * Cheap stand-in for "the packages folder is what it was": the folder list
   * plus one `mtimeMs` per package folder and for its manifest. A package
   * added, removed, renamed, replaced (an install renames a staging folder
   * into place) or a hand-edited manifest changes it, which costs a single
   * `readdir` and two `stat` calls per package instead of reading, parsing and
   * validating every manifest and theme. A theme file rewritten in place is
   * not covered; nothing writes those behind the install path, and
   * `readSandboxMain()` re-reads its bundle from disk regardless.
   */
  private diskFingerprint(): string {
    let entries;
    try {
      entries = readdirSync(this.packagesRoot, { withFileTypes: true });
    } catch {
      return 'missing';
    }

    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => {
        const dir = path.join(this.packagesRoot, entry.name);
        const info = lstatOrNull(dir);
        const manifest = lstatOrNull(path.join(dir, EXTENSION_MANIFEST_FILENAME));
        return `${entry.name}:${info ? Math.trunc(info.mtimeMs) : 'gone'}:${
          manifest ? `${Math.trunc(manifest.mtimeMs)}:${manifest.size}` : 'gone'
        }`;
      })
      .sort()
      .join('\n');
  }

  /** Themes of the enabled, valid extensions; what the UI may apply. */
  activeThemes(): ResolvedExtensionTheme[] {
    return this.list()
      .filter((record) => record.enabled && record.status === 'active')
      .flatMap((record) => record.themes);
  }

  /**
   * The packages that ship with the app.
   *
   * This is the Settings list: a bundled package is described by its own
   * manifest plus what the profile holds. A folder that fails validation, is
   * incompatible with this Nest version, or disagrees with its own name is
   * skipped: one bad bundled folder must never break Settings.
   */
  async listBundled(): Promise<BundledExtension[]> {
    if (!this.bundledRoot) return [];
    const rootInfo = lstatOrNull(this.bundledRoot);
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) return [];

    let entries;
    try {
      entries = readdirSync(this.bundledRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const bundled: BundledExtension[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!ExtensionIdSchema.safeParse(entry.name).success) continue;

      let validated: ValidatedPackage;
      try {
        validated = await validatePackageDirectory(path.join(this.bundledRoot, entry.name), {
          currentVersion: this.currentVersion,
          requireEngineMatch: true,
        });
      } catch {
        continue;
      }

      const { manifest } = validated;
      // The folder name is the package id; a manifest that disagrees was
      // renamed and must not be offered under another id.
      if (manifest.id !== entry.name) continue;

      const installedVersion = this.packageExists(manifest.id)
        ? this.installedVersion(manifest.id)
        : null;
      bundled.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description ?? null,
        execution: manifest.execution,
        capabilities: manifest.execution === 'sandbox' ? manifest.capabilities : [],
        installedVersion,
        updateAvailable:
          installedVersion !== null && (compareSemver(manifest.version, installedVersion) ?? 0) > 0,
      });
    }

    return bundled.sort(
      (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
    );
  }

  /**
   * Installs one package that ships with the app, by folder name.
   *
   * Only a folder directly inside the bundled root is eligible: the id is a
   * single kebab segment, so it can name no path, and the resolved folder is
   * checked for symlinks before the copy. A bundled manifest must agree with
   * its folder name, otherwise nothing is copied into the profile.
   */
  async installBundled(id: string): Promise<ExtensionInstallResult> {
    this.assertId(id);
    const notAvailable = (): NestError =>
      new NestError('extension_not_found', `Bundled extension ${id} is not available`);

    if (!this.bundledRoot) throw notAvailable();
    const rootInfo = lstatOrNull(this.bundledRoot);
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw notAvailable();

    let sourceDir: string;
    try {
      sourceDir = await assertNoSymlinkSegments(this.bundledRoot, id);
    } catch {
      throw notAvailable();
    }
    const sourceInfo = await lstat(sourceDir).catch(() => null);
    if (!sourceInfo?.isDirectory()) throw notAvailable();

    const validated = await validatePackageDirectory(sourceDir, {
      currentVersion: this.currentVersion,
      requireEngineMatch: true,
    });
    if (validated.manifest.id !== id) {
      throw new NestError(
        'invalid_manifest',
        `Manifest id ${validated.manifest.id} does not match bundled folder ${id}`,
      );
    }

    return this.install(sourceDir);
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
    const consent = this.consentForInstall(manifest, existingRow);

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
        `INSERT INTO extensions
           (id, enabled, source_path, installed_at, updated_at, approved_capabilities_hash)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           source_path = excluded.source_path,
           installed_at = excluded.installed_at,
           updated_at = excluded.updated_at,
           approved_capabilities_hash = excluded.approved_capabilities_hash`,
      )
      .run(
        manifest.id,
        consent.enabled,
        source,
        existingRow?.installed_at ?? now,
        now,
        consent.approvedCapabilitiesHash,
      );

    // A fresh package has not run yet, so an error from the previous version
    // says nothing about it.
    this.runtimeErrors.delete(manifest.id);

    if (backupDir) await rm(backupDir, { recursive: true, force: true }).catch(() => {});

    this.invalidate();
    this.emitEvent({ type: 'extensions:changed' });
    return { extension: this.record(manifest.id), replacedVersion };
  }

  /**
   * What the install stores for `enabled` and the approved hash.
   *
   * A data extension keeps its switch. A sandbox plugin keeps both only while
   * the capability set is unchanged: a first install, or an update that adds a
   * permission or a host, lands disabled and awaits consent.
   */
  private consentForInstall(
    manifest: ExtensionManifest,
    existingRow: ExtensionRow | undefined,
  ): { enabled: number; approvedCapabilitiesHash: string | null } {
    if (manifest.execution !== 'sandbox') {
      return { enabled: existingRow ? existingRow.enabled : 1, approvedCapabilitiesHash: null };
    }

    const hash = capabilitiesHash(manifest.capabilities);
    if (existingRow?.approved_capabilities_hash === hash) {
      return { enabled: existingRow.enabled, approvedCapabilitiesHash: hash };
    }
    return { enabled: 0, approvedCapabilitiesHash: null };
  }

  /**
   * Flips the stored switch; the package files stay where they are.
   *
   * Enabling a sandbox plugin whose current permissions were never approved is
   * refused: the user has to grant consent explicitly, not through a toggle.
   */
  setEnabled(id: string, enabled: boolean): ExtensionRecord {
    this.assertId(id);
    const existingRow = this.row(id);
    if (!existingRow && !this.packageExists(id)) {
      throw new NestError('extension_not_found', `Extension ${id} is not installed`);
    }

    if (enabled) {
      const current = this.record(id);
      if (
        current.execution === 'sandbox' &&
        !current.consentGranted &&
        current.status !== 'error' &&
        current.status !== 'incompatible'
      ) {
        throw new NestError(
          'consent_required',
          'Plugin permissions must be approved before enabling',
        );
      }
    } else {
      this.runtimeErrors.delete(id);
    }

    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO extensions (id, enabled, source_path, installed_at, updated_at)
         VALUES (?, ?, NULL, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(id, enabled ? 1 : 0, existingRow?.installed_at ?? now, now);

    this.invalidate();
    this.emitEvent({ type: 'extensions:changed' });
    return this.record(id);
  }

  /**
   * Records that the user approved this plugin's current capability set.
   *
   * The package is validated again first: consent must describe what is on
   * disk now, not what was installed earlier. A data extension has nothing to
   * approve and is returned unchanged.
   */
  grantConsent(id: string): ExtensionRecord {
    this.assertId(id);
    if (!this.packageExists(id)) {
      throw new NestError('extension_not_found', `Extension ${id} is not installed`);
    }

    const current = this.record(id);
    if (current.status === 'incompatible') {
      throw new NestError(
        'incompatible_engine',
        current.error ?? `Extension ${id} requires another Nest version`,
      );
    }
    if (current.status === 'error') {
      throw new NestError('invalid_extension', current.error ?? `Extension ${id} is not valid`);
    }
    if (current.execution !== 'sandbox') return current;

    const existingRow = this.row(id);
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO extensions
           (id, enabled, source_path, installed_at, updated_at, approved_capabilities_hash)
         VALUES (?, 1, NULL, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = 1,
           approved_capabilities_hash = excluded.approved_capabilities_hash,
           updated_at = excluded.updated_at`,
      )
      .run(id, existingRow?.installed_at ?? now, now, capabilitiesHash(current.capabilities));

    this.runtimeErrors.delete(id);
    this.invalidate();
    this.emitEvent({ type: 'extensions:changed' });
    return this.record(id);
  }

  /** Last runtime failure of a plugin, or null once it starts cleanly again. */
  setRuntimeError(id: string, error: string | null): void {
    this.assertId(id);
    if (error === null) this.runtimeErrors.delete(id);
    else this.runtimeErrors.set(id, error);
    this.invalidate();
    this.emitEvent({ type: 'extensions:changed' });
  }

  /**
   * The bundle a sandboxed plugin may run, or a refusal.
   *
   * Only an active plugin with granted consent gets code, and the file is
   * re-checked at read time so a bundle replaced after the install is caught.
   */
  readSandboxMain(id: string): { manifest: SandboxExtensionManifest; code: string } {
    const record = this.record(id);
    if (record.execution !== 'sandbox') {
      throw new NestError('invalid_extension', `Extension ${id} is not a sandbox plugin`);
    }
    if (!record.consentGranted) {
      throw new NestError(
        'consent_required',
        'Plugin permissions must be approved before enabling',
      );
    }
    if (record.status !== 'active') {
      throw new NestError(
        'extension_not_active',
        `Extension ${id} is not active (${record.status})`,
      );
    }

    const dir = path.join(this.packagesRoot, id);
    const { manifest } = readManifestSync(dir);
    if (manifest.execution !== 'sandbox') {
      throw new NestError('invalid_extension', `Extension ${id} is not a sandbox plugin`);
    }

    const mainPath = assertNoSymlinkSegmentsSync(dir, manifest.main);
    const info = lstatSync(mainPath);
    assertMainFile(info.isFile(), info.size, manifest.main);
    const bytes = readFileSync(mainPath);
    assertUtf8(bytes, manifest.main);
    return { manifest, code: bytes.toString('utf8') };
  }

  /** Deletes the row first: a leftover folder is reported, not half-deleted. */
  async remove(id: string): Promise<void> {
    this.assertId(id);
    if (!this.row(id) && !this.packageExists(id)) {
      throw new NestError('extension_not_found', `Extension ${id} is not installed`);
    }

    // plugin_storage and plugin_settings go with the row through ON DELETE CASCADE.
    this.db.prepare('DELETE FROM extensions WHERE id = ?').run(id);
    await rm(path.join(this.packagesRoot, id), { recursive: true, force: true });
    this.runtimeErrors.delete(id);
    this.invalidate();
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
      execution: manifest.execution,
    };

    // Contributions and consent describe a sandbox plugin; a data package has
    // none of them and nothing to approve.
    const consentGranted =
      manifest.execution === 'sandbox'
        ? row?.approved_capabilities_hash === capabilitiesHash(manifest.capabilities)
        : true;
    const contributes = manifest.execution === 'sandbox' ? manifest.contributes : null;
    const plugin = {
      pluginApi: manifest.execution === 'sandbox' ? manifest.pluginApi : null,
      capabilities: manifest.execution === 'sandbox' ? manifest.capabilities : [],
      consentGranted,
      panels: contributes?.panels ?? [],
      commands: contributes?.commands ?? [],
      statusBarItems: contributes?.statusBarItems ?? [],
      settingsSchema: contributes?.settings ?? [],
      runtimeError: this.runtimeErrors.get(id) ?? null,
    };

    if (!satisfiesNestVersion(manifest.engines.nest, this.currentVersion)) {
      return {
        ...base,
        ...metadata,
        ...plugin,
        status: 'incompatible',
        error: `Requires Nest ${manifest.engines.nest} (current ${this.currentVersion})`,
      };
    }

    let themes: ResolvedExtensionTheme[];
    try {
      themes = readThemesSync(dir, manifest);
      assertUniqueContributions(manifest);
      if (manifest.execution === 'sandbox') assertSandboxMainSync(dir, manifest);
    } catch (error) {
      return { ...base, ...metadata, ...plugin, status: 'error', error: errorMessage(error) };
    }

    // Consent comes first: a plugin the user never approved is not "disabled",
    // it is waiting, and its themes stay out of the palette either way.
    if (!consentGranted) {
      return {
        ...base,
        ...metadata,
        ...plugin,
        status: 'awaiting_consent',
        error: null,
        themes: [],
      };
    }
    if (!base.enabled) {
      return { ...base, ...metadata, ...plugin, status: 'disabled', error: null, themes: [] };
    }
    if (plugin.runtimeError) {
      return { ...base, ...metadata, ...plugin, status: 'faulted', error: null, themes };
    }
    return { ...base, ...metadata, ...plugin, status: 'active', error: null, themes };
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
  /** Bytes counted so far: the manifest plus every distinct theme file. */
  totalBytes: number;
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
  maxBytes: number,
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
      assertPackageSize(manifest.id, totalBytes, maxBytes);
      files.set(normalized, themeBytes);
    }

    themes.push(resolveTheme(manifest.id, contribution, themeBytes));
  }

  return { themes, files, totalBytes };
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

  assertUniqueContributions(manifest);

  const maxBytes = packageSizeLimit(manifest);
  const { themes, files, totalBytes } = await readThemes(
    sourceDir,
    manifest,
    read.bytes,
    read.size,
    maxBytes,
  );

  if (manifest.execution === 'sandbox') {
    const main = await readMain(sourceDir, manifest);
    if (!files.has(main.path)) {
      assertPackageSize(manifest.id, totalBytes + main.size, maxBytes);
      files.set(main.path, main.bytes);
    }
  }

  return { manifest, themes, files };
}

/** A `data` package is themes only; code bundles get the larger allowance. */
function packageSizeLimit(manifest: ExtensionManifest): number {
  return manifest.execution === 'sandbox'
    ? EXTENSION_MAX_SANDBOX_PACKAGE_BYTES
    : EXTENSION_MAX_PACKAGE_BYTES;
}

function assertPackageSize(extensionId: string, totalBytes: number, maxBytes: number): void {
  if (totalBytes > maxBytes) {
    throw new NestError(
      'extension_too_large',
      `Extension ${extensionId} is larger than ${maxBytes} bytes`,
    );
  }
}

interface MainRead {
  /** Normalized relative path, so the copy step never sees a backslash. */
  path: string;
  bytes: Buffer;
  size: number;
}

/** Reads the sandbox entry point: a plain file, size-capped and UTF-8 text. */
async function readMain(sourceDir: string, manifest: SandboxExtensionManifest): Promise<MainRead> {
  const mainPath = await assertNoSymlinkSegments(sourceDir, manifest.main);
  const info = await lstat(mainPath);
  assertMainFile(info.isFile(), info.size, manifest.main);

  const bytes = await readFile(mainPath);
  assertUtf8(bytes, manifest.main);
  return { path: manifest.main.replace(/\\/g, '/'), bytes, size: info.size };
}

/** Sync twin of `readMain`, used by `list()` and `readSandboxMain`. */
function assertSandboxMainSync(sourceDir: string, manifest: SandboxExtensionManifest): void {
  const mainPath = assertNoSymlinkSegmentsSync(sourceDir, manifest.main);
  const info = lstatSync(mainPath);
  assertMainFile(info.isFile(), info.size, manifest.main);
  assertUtf8(readFileSync(mainPath), manifest.main);
}

function assertMainFile(isFile: boolean, size: number, mainPath: string): void {
  if (!isFile) {
    throw new NestError('invalid_extension', `main ${mainPath} is not a file`);
  }
  if (size > EXTENSION_MAX_MAIN_BYTES) {
    throw new NestError(
      'extension_too_large',
      `main ${mainPath} is larger than ${EXTENSION_MAX_MAIN_BYTES} bytes`,
    );
  }
}

/** A bundle is source text: a stray byte would make the sandbox load junk. */
function assertUtf8(bytes: Buffer, mainPath: string): void {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new NestError('invalid_extension', `main ${mainPath} is not valid UTF-8`);
  }
}

/**
 * Ids a sandbox contributes must be unique, and a status bar item may only
 * point at a command the same manifest declares.
 */
function assertUniqueContributions(manifest: ExtensionManifest): void {
  if (manifest.execution !== 'sandbox') return;
  const { contributes } = manifest;

  assertUniqueIds(
    manifest.id,
    'panel',
    (contributes.panels ?? []).map((panel) => panel.id),
  );
  const commandIds = (contributes.commands ?? []).map((command) => command.id);
  assertUniqueIds(manifest.id, 'command', commandIds);
  assertUniqueIds(
    manifest.id,
    'status bar item',
    (contributes.statusBarItems ?? []).map((item) => item.id),
  );
  assertUniqueIds(
    manifest.id,
    'setting',
    (contributes.settings ?? []).map((setting) => setting.key),
  );

  const known = new Set(commandIds);
  const panelIds = new Set((contributes.panels ?? []).map((panel) => panel.id));
  for (const item of contributes.statusBarItems ?? []) {
    if (item.command !== undefined && !known.has(item.command)) {
      throw new NestError(
        'invalid_manifest',
        `Extension ${manifest.id} status bar item ${item.id} calls unknown command ${item.command}`,
      );
    }
    if (item.panel !== undefined && !panelIds.has(item.panel)) {
      throw new NestError(
        'invalid_manifest',
        `Extension ${manifest.id} status bar item ${item.id} targets unknown panel ${item.panel}`,
      );
    }
  }
}

function assertUniqueIds(extensionId: string, kind: string, ids: readonly string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      throw new NestError(
        'invalid_manifest',
        `Extension ${extensionId} declares ${kind} ${id} twice`,
      );
    }
    seen.add(id);
  }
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

/** A copy a caller may mutate without reaching into the cached snapshot. */
function cloneRecord(record: ExtensionRecord): ExtensionRecord {
  return structuredClone(record);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
