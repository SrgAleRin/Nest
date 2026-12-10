import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  EXTENSION_MAX_MAIN_BYTES,
  PLUGIN_MAX_STORAGE_BYTES,
  PLUGIN_MAX_STORAGE_KEYS,
  type PluginSettingDefinition,
} from '@nest/shared';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import { ExtensionService } from '../src/services/extensions.js';
import { PluginStoreService } from '../src/services/pluginStore.js';

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-plugins-'));
let counter = 0;

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function themeJson(): string {
  return JSON.stringify({
    schemaVersion: 1,
    base: 'dark',
    tokens: { '--bg': '#101014', '--text': '#e6e6e6' },
  });
}

interface SandboxPackageOptions {
  id?: string;
  version?: string;
  capabilities?: unknown[];
  main?: string;
  mainContent?: string;
  contributes?: Record<string, unknown>;
  themes?: Array<{ id: string; title: string; path: string }>;
}

/** Writes a sandbox package the way a plugin author would ship one. */
function writeSandboxPackage(options: SandboxPackageOptions = {}): {
  sourceDir: string;
  manifest: Record<string, unknown>;
} {
  const id = options.id ?? 'demo-plugin';
  const main = options.main ?? 'main.js';
  const themes = options.themes ?? [{ id: 'night', title: 'Night', path: 'themes/night.json' }];
  const manifest = {
    manifestVersion: 2,
    id,
    name: 'Demo Plugin',
    version: options.version ?? '1.0.0',
    execution: 'sandbox',
    pluginApi: 1,
    main,
    capabilities: options.capabilities ?? [{ kind: 'storage:own' }],
    engines: { nest: '*' },
    contributes: options.contributes ?? {
      themes: themes.map(({ id: themeId, title, path: themePath }) => ({
        id: themeId,
        title,
        path: themePath,
      })),
      commands: [{ id: 'demo.refresh', title: 'Refresh' }],
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      statusBarItems: [{ id: 'demo.status', text: 'Demo', command: 'demo.refresh' }],
      settings: [
        { key: 'apiUrl', type: 'string', title: 'API URL', default: 'https://example.com' },
      ],
    },
  };

  const sourceDir = path.join(tempRoot, `src-${id}-${(counter += 1)}`);
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(path.join(sourceDir, 'nest-plugin.json'), JSON.stringify(manifest), 'utf8');

  const mainFile = path.join(sourceDir, ...main.split('/'));
  mkdirSync(path.dirname(mainFile), { recursive: true });
  writeFileSync(mainFile, options.mainContent ?? 'export function activate() {}\n', 'utf8');

  for (const theme of themes) {
    const file = path.join(sourceDir, ...theme.path.split('/'));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, themeJson(), 'utf8');
  }
  return { sourceDir, manifest };
}

interface Harness {
  db: Db;
  root: string;
  service: ExtensionService;
}

function openService(version = '0.6.0'): Harness {
  const root = path.join(tempRoot, `profile-${(counter += 1)}`);
  mkdirSync(root, { recursive: true });
  const db = openDatabase(path.join(root, 'nest.db'));
  migrate(db);
  const service = new ExtensionService({
    db,
    extensionsRoot: path.join(root, 'extensions'),
    currentVersion: version,
  });
  return { db, root, service };
}

function installedDir(harness: Harness, id: string): string {
  return path.join(harness.root, 'extensions', 'packages', id);
}

/** Runs a call expected to throw and returns the NestError fields. */
function catchError(run: () => unknown): { code?: string; message: string } {
  try {
    run();
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error('Expected the call to throw');
}

describe('sandbox package install', () => {
  it('copies only the manifest, the main bundle and the declared themes', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage();
    // Undeclared files in the source folder must never reach the profile.
    writeFileSync(path.join(sourceDir, 'extra.txt'), 'hello', 'utf8');
    mkdirSync(path.join(sourceDir, 'lib'), { recursive: true });
    writeFileSync(path.join(sourceDir, 'lib', 'other.js'), 'nope', 'utf8');
    writeFileSync(path.join(sourceDir, 'themes', 'stray.json'), themeJson(), 'utf8');

    const result = await harness.service.install(sourceDir);

    expect(result.extension).toMatchObject({
      id: 'demo-plugin',
      name: 'Demo Plugin',
      version: '1.0.0',
      execution: 'sandbox',
      pluginApi: 1,
      enabled: false,
      status: 'awaiting_consent',
      consentGranted: false,
      error: null,
      capabilities: [{ kind: 'storage:own' }],
      panels: [{ id: 'demo-panel', title: 'Demo' }],
      commands: [{ id: 'demo.refresh', title: 'Refresh' }],
      statusBarItems: [{ id: 'demo.status', text: 'Demo', command: 'demo.refresh' }],
      themes: [],
    });
    expect(result.extension.settingsSchema).toHaveLength(1);

    const installed = installedDir(harness, 'demo-plugin');
    expect(existsSync(path.join(installed, 'nest-plugin.json'))).toBe(true);
    expect(existsSync(path.join(installed, 'main.js'))).toBe(true);
    expect(existsSync(path.join(installed, 'themes', 'night.json'))).toBe(true);
    expect(existsSync(path.join(installed, 'extra.txt'))).toBe(false);
    expect(existsSync(path.join(installed, 'lib', 'other.js'))).toBe(false);
    expect(existsSync(path.join(installed, 'themes', 'stray.json'))).toBe(false);
    harness.db.close();
  });

  it('rejects a main bundle reached through a symlink', async () => {
    const harness = openService();
    const outside = path.join(tempRoot, `outside-main-${(counter += 1)}.js`);
    writeFileSync(outside, 'export function activate() {}\n', 'utf8');

    const { sourceDir } = writeSandboxPackage();
    const linked = path.join(sourceDir, 'main.js');
    rmSync(linked);
    try {
      symlinkSync(outside, linked, 'file');
    } catch {
      // Creating file symlinks on Windows needs a privilege we may not have.
      harness.db.close();
      return;
    }

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'invalid_extension_path',
    });
    expect(harness.service.list()).toEqual([]);
    harness.db.close();
  });

  it('rejects an oversized main bundle', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage({
      mainContent: `// ${'x'.repeat(EXTENSION_MAX_MAIN_BYTES)}\n`,
    });

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'extension_too_large',
    });
    harness.db.close();
  });

  it('rejects duplicate contributions and an unknown status bar command', async () => {
    const harness = openService();
    const duplicate = writeSandboxPackage({
      id: 'demo-plugin',
      contributes: {
        panels: [
          { id: 'same-panel', title: 'One' },
          { id: 'same-panel', title: 'Two' },
        ],
      },
    });
    await expect(harness.service.install(duplicate.sourceDir)).rejects.toMatchObject({
      code: 'invalid_manifest',
    });

    const unknownCommand = writeSandboxPackage({
      id: 'demo-plugin',
      contributes: {
        commands: [{ id: 'demo.refresh', title: 'Refresh' }],
        statusBarItems: [{ id: 'demo.status', text: 'Demo', command: 'demo.missing' }],
      },
    });
    await expect(harness.service.install(unknownCommand.sourceDir)).rejects.toMatchObject({
      code: 'invalid_manifest',
    });
    harness.db.close();
  });

  it('accepts a status bar item that targets a declared panel', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage({
      contributes: {
        panels: [{ id: 'demo-panel', title: 'Demo' }],
        statusBarItems: [{ id: 'demo.status', text: 'Demo', panel: 'demo-panel' }],
      },
    });

    const result = await harness.service.install(sourceDir);
    expect(result.extension.statusBarItems).toEqual([
      { id: 'demo.status', text: 'Demo', panel: 'demo-panel' },
    ]);
    harness.db.close();
  });

  it('rejects a status bar item that targets an undeclared panel', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage({
      contributes: {
        panels: [{ id: 'demo-panel', title: 'Demo' }],
        statusBarItems: [{ id: 'demo.status', text: 'Demo', panel: 'missing-panel' }],
      },
    });

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'invalid_manifest',
      message: expect.stringContaining('targets unknown panel missing-panel'),
    });
    expect(harness.service.list()).toEqual([]);
    harness.db.close();
  });
});

describe('sandbox plugin consent', () => {
  it('walks install -> awaiting consent -> granted -> active', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage();
    const installed = await harness.service.install(sourceDir);
    expect(installed.extension).toMatchObject({
      status: 'awaiting_consent',
      enabled: false,
      consentGranted: false,
    });

    const refusal = catchError(() => harness.service.setEnabled('demo-plugin', true));
    expect(refusal.code).toBe('consent_required');
    expect(harness.service.list()).toMatchObject([{ status: 'awaiting_consent', enabled: false }]);

    const granted = harness.service.grantConsent('demo-plugin');
    expect(granted).toMatchObject({
      status: 'active',
      enabled: true,
      consentGranted: true,
      error: null,
    });
    expect(granted.themes.map((theme) => theme.fullId)).toEqual(['demo-plugin/night']);
    expect(harness.service.activeThemes().map((theme) => theme.fullId)).toEqual([
      'demo-plugin/night',
    ]);

    const main = harness.service.readSandboxMain('demo-plugin');
    expect(main.manifest.main).toBe('main.js');
    expect(main.code).toContain('activate');

    // Consent survives a restart: the hash is in the row, not in memory.
    harness.db.close();
    const reopenedDb = openDatabase(path.join(harness.root, 'nest.db'));
    const reopened = new ExtensionService({
      db: reopenedDb,
      extensionsRoot: path.join(harness.root, 'extensions'),
      currentVersion: '0.6.0',
    });
    expect(reopened.list()).toMatchObject([
      { id: 'demo-plugin', status: 'active', enabled: true, consentGranted: true },
    ]);
    reopenedDb.close();
  });

  it('asks for consent before activating a system metrics plugin', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage({
      capabilities: [{ kind: 'system:metrics' }],
    });

    const installed = await harness.service.install(sourceDir);
    expect(installed.extension).toMatchObject({
      status: 'awaiting_consent',
      enabled: false,
      consentGranted: false,
      capabilities: [{ kind: 'system:metrics' }],
    });

    const granted = harness.service.grantConsent('demo-plugin');
    expect(granted).toMatchObject({
      status: 'active',
      enabled: true,
      consentGranted: true,
      capabilities: [{ kind: 'system:metrics' }],
    });
    harness.db.close();
  });

  it('keeps consent for an unchanged capability set, even reordered', async () => {
    const harness = openService();
    const capabilities = [
      { kind: 'storage:own' },
      { kind: 'net:https', hosts: ['a.example.com', 'b.example.com'] },
    ];
    const first = writeSandboxPackage({ capabilities });
    await harness.service.install(first.sourceDir);
    harness.service.grantConsent('demo-plugin');

    const reordered = writeSandboxPackage({
      version: '1.1.0',
      capabilities: [
        { kind: 'net:https', hosts: ['b.example.com', 'a.example.com'] },
        { kind: 'storage:own' },
      ],
    });
    const updated = await harness.service.install(reordered.sourceDir);
    expect(updated.replacedVersion).toBe('1.0.0');
    expect(updated.extension).toMatchObject({
      status: 'active',
      enabled: true,
      consentGranted: true,
    });
    harness.db.close();
  });

  it('asks again when an update adds a capability or a host', async () => {
    const harness = openService();
    const capabilities = [{ kind: 'net:https', hosts: ['a.example.com'] }];
    const first = writeSandboxPackage({ capabilities });
    await harness.service.install(first.sourceDir);
    harness.service.grantConsent('demo-plugin');

    const newHost = writeSandboxPackage({
      version: '1.1.0',
      capabilities: [{ kind: 'net:https', hosts: ['a.example.com', 'b.example.com'] }],
    });
    const hostUpdate = await harness.service.install(newHost.sourceDir);
    expect(hostUpdate.extension).toMatchObject({
      status: 'awaiting_consent',
      enabled: false,
      consentGranted: false,
    });

    harness.service.grantConsent('demo-plugin');
    const newCapability = writeSandboxPackage({
      version: '1.2.0',
      capabilities: [
        { kind: 'net:https', hosts: ['a.example.com', 'b.example.com'] },
        { kind: 'settings:own' },
      ],
    });
    const capabilityUpdate = await harness.service.install(newCapability.sourceDir);
    expect(capabilityUpdate.extension).toMatchObject({
      status: 'awaiting_consent',
      enabled: false,
      consentGranted: false,
    });
    harness.db.close();
  });

  it('refuses to hand out code without consent or while disabled', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage();
    await harness.service.install(sourceDir);

    expect(catchError(() => harness.service.readSandboxMain('demo-plugin')).code).toBe(
      'consent_required',
    );

    harness.service.grantConsent('demo-plugin');
    harness.service.setEnabled('demo-plugin', false);
    expect(catchError(() => harness.service.readSandboxMain('demo-plugin')).code).toBe(
      'extension_not_active',
    );
    harness.db.close();
  });
});

describe('sandbox plugin runtime errors', () => {
  it('moves an active plugin to faulted and back', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage();
    await harness.service.install(sourceDir);
    harness.service.grantConsent('demo-plugin');

    harness.service.setRuntimeError('demo-plugin', 'Plugin crashed on start');
    expect(harness.service.list()).toMatchObject([
      { id: 'demo-plugin', status: 'faulted', runtimeError: 'Plugin crashed on start' },
    ]);
    expect(catchError(() => harness.service.readSandboxMain('demo-plugin')).code).toBe(
      'extension_not_active',
    );

    harness.service.setRuntimeError('demo-plugin', null);
    expect(harness.service.list()).toMatchObject([
      { id: 'demo-plugin', status: 'active', runtimeError: null },
    ]);
    harness.db.close();
  });

  it('drops the error on a fresh install and on disable', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage();
    await harness.service.install(sourceDir);
    harness.service.grantConsent('demo-plugin');
    harness.service.setRuntimeError('demo-plugin', 'boom');
    harness.service.setEnabled('demo-plugin', false);
    expect(harness.service.list()).toMatchObject([{ status: 'disabled', runtimeError: null }]);

    harness.service.setEnabled('demo-plugin', true);
    harness.service.setRuntimeError('demo-plugin', 'boom again');
    const reinstall = await harness.service.install(sourceDir);
    expect(reinstall.extension).toMatchObject({ runtimeError: null, status: 'active' });
    harness.db.close();
  });
});

describe('plugin store', () => {
  function openStore(): { db: Db; store: PluginStoreService } {
    const root = path.join(tempRoot, `store-${(counter += 1)}`);
    mkdirSync(root, { recursive: true });
    const db = openDatabase(path.join(root, 'nest.db'));
    migrate(db);
    const now = '2026-01-01T00:00:00.000Z';
    for (const id of ['alpha', 'beta']) {
      db.prepare(
        'INSERT INTO extensions (id, enabled, source_path, installed_at, updated_at) VALUES (?, 1, NULL, ?, ?)',
      ).run(id, now, now);
    }
    return { db, store: new PluginStoreService(db) };
  }

  it('keeps storage separate per extension', () => {
    const { db, store } = openStore();
    store.setStorage('alpha', 'state', { count: 2, tags: ['a'] });

    expect(store.getStorage('alpha', 'state')).toEqual({ count: 2, tags: ['a'] });
    expect(store.getStorage('beta', 'state')).toBeNull();

    store.deleteStorage('alpha', 'state');
    expect(store.getStorage('alpha', 'state')).toBeNull();
    db.close();
  });

  it('rejects keys and values that are not storable JSON', () => {
    const { db, store } = openStore();
    expect(catchError(() => store.setStorage('alpha', '../key', 1)).code).toBe(
      'invalid_plugin_storage',
    );
    expect(catchError(() => store.setStorage('alpha', 'key', undefined)).code).toBe(
      'invalid_plugin_storage',
    );
    expect(catchError(() => store.setStorage('alpha', 'key', () => 1)).code).toBe(
      'invalid_plugin_storage',
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(catchError(() => store.setStorage('alpha', 'key', circular)).code).toBe(
      'invalid_plugin_storage',
    );
    expect(catchError(() => store.getStorage('alpha', '')).code).toBe('invalid_plugin_storage');
    expect(catchError(() => store.setStorage('Bad/Id', 'key', 1)).code).toBe(
      'invalid_extension_id',
    );
    db.close();
  });

  it('enforces the value, key count and total size quotas', () => {
    const { db, store } = openStore();

    expect(catchError(() => store.setStorage('alpha', 'big', 'x'.repeat(300_000))).code).toBe(
      'plugin_storage_quota',
    );

    for (let index = 0; index < PLUGIN_MAX_STORAGE_KEYS; index += 1) {
      store.setStorage('alpha', `key-${index}`, index);
    }
    expect(catchError(() => store.setStorage('alpha', 'one-more', 1)).code).toBe(
      'plugin_storage_quota',
    );
    // Replacing a key that already exists is not a new key.
    store.setStorage('alpha', 'key-0', 'replaced');
    expect(store.getStorage('alpha', 'key-0')).toBe('replaced');

    // A total quota check counts the replaced value once, not twice.
    const chunk = 'y'.repeat(200_000);
    for (let index = 0; index < 5; index += 1) {
      store.setStorage('beta', `chunk-${index}`, chunk);
    }
    expect(catchError(() => store.setStorage('beta', 'chunk-5', chunk)).code).toBe(
      'plugin_storage_quota',
    );
    store.setStorage('beta', 'chunk-0', 'small');
    expect(store.getStorage('beta', 'chunk-0')).toBe('small');
    expect(PLUGIN_MAX_STORAGE_BYTES).toBe(1024 * 1024);
    db.close();
  });

  it('serves setting defaults and validates every update', () => {
    const { db, store } = openStore();
    const definitions: PluginSettingDefinition[] = [
      {
        key: 'apiUrl',
        type: 'string',
        title: 'API URL',
        default: 'https://api.example.com',
        maxLength: 20,
      },
      { key: 'limit', type: 'integer', title: 'Limit', default: 10, minimum: 1, maximum: 100 },
      { key: 'ratio', type: 'number', title: 'Ratio', default: 0.5, minimum: 0, maximum: 1 },
      { key: 'enabled', type: 'boolean', title: 'Enabled', default: false },
    ];

    expect(store.getSettings('alpha', definitions)).toEqual({
      apiUrl: 'https://api.example.com',
      limit: 10,
      ratio: 0.5,
      enabled: false,
    });

    const updated = store.updateSettings('alpha', definitions, { limit: 42, enabled: true });
    expect(updated).toMatchObject({ limit: 42, enabled: true, ratio: 0.5 });

    // Another plugin keeps its own defaults.
    expect(store.getSettings('beta', definitions)).toMatchObject({ limit: 10, enabled: false });

    expect(
      catchError(() => store.updateSettings('alpha', definitions, { missing: 1 })).message,
    ).toContain('Unknown setting: missing');
    expect(catchError(() => store.updateSettings('alpha', definitions, { limit: 1.5 })).code).toBe(
      'invalid_plugin_settings',
    );
    expect(catchError(() => store.updateSettings('alpha', definitions, { limit: 500 })).code).toBe(
      'invalid_plugin_settings',
    );
    expect(catchError(() => store.updateSettings('alpha', definitions, { ratio: 2 })).code).toBe(
      'invalid_plugin_settings',
    );
    expect(
      catchError(() => store.updateSettings('alpha', definitions, { apiUrl: 'z'.repeat(21) })).code,
    ).toBe('invalid_plugin_settings');
    expect(
      catchError(() => store.updateSettings('alpha', definitions, { enabled: 'yes' })).code,
    ).toBe('invalid_plugin_settings');

    // A rejected patch writes nothing.
    expect(store.getSettings('alpha', definitions)).toMatchObject({ limit: 42, enabled: true });

    // A value stored by an older build that no longer validates falls back.
    db.prepare(
      `INSERT INTO plugin_settings (extension_id, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(extension_id, key) DO UPDATE SET value = excluded.value`,
    ).run('alpha', 'limit', '"not-a-number"', '2026-01-01T00:00:00.000Z');
    db.prepare(
      'INSERT INTO plugin_settings (extension_id, key, value, updated_at) VALUES (?, ?, ?, ?)',
    ).run('alpha', 'gone', '1', '2026-01-01T00:00:00.000Z');
    expect(store.getSettings('alpha', definitions)).toMatchObject({ limit: 10 });
    db.close();
  });

  it('removes stored rows with the extension', async () => {
    const harness = openService();
    const { sourceDir } = writeSandboxPackage();
    await harness.service.install(sourceDir);
    harness.service.grantConsent('demo-plugin');

    const store = new PluginStoreService(harness.db);
    store.setStorage('demo-plugin', 'state', 1);
    store.updateSettings(
      'demo-plugin',
      [
        {
          key: 'apiUrl',
          type: 'string',
          title: 'API URL',
          default: 'https://example.com',
        },
      ],
      { apiUrl: 'https://changed.example.com' },
    );

    await harness.service.remove('demo-plugin');
    expect(store.getStorage('demo-plugin', 'state')).toBeNull();
    expect(
      store.getSettings('demo-plugin', [
        { key: 'apiUrl', type: 'string', title: 'API URL', default: 'https://example.com' },
      ]),
    ).toEqual({ apiUrl: 'https://example.com' });
    harness.db.close();
  });
});
