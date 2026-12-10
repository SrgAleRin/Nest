import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { migrate, openDatabase, type Db } from '../src/db/database.js';
import { createCore } from '../src/index.js';
import { ExtensionService } from '../src/services/extensions.js';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-extensions-'));
let counter = 0;

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

interface PackageOptions {
  id?: string;
  version?: string;
  nest?: string;
  title?: string;
  themes?: Array<{ id: string; title: string; path: string; content?: string }>;
}

/** Writes a package folder the way a user would drop one on disk. */
function writePackage(options: PackageOptions = {}): {
  sourceDir: string;
  manifest: Record<string, unknown>;
} {
  const id = options.id ?? 'demo';
  const themes = options.themes ?? [
    { id: 'midnight', title: options.title ?? 'Midnight', path: 'themes/midnight.json' },
  ];
  const manifest = {
    manifestVersion: 1,
    id,
    name: 'Demo Themes',
    version: options.version ?? '1.0.0',
    execution: 'data',
    engines: { nest: options.nest ?? '*' },
    contributes: {
      themes: themes.map(({ id: themeId, title, path: themePath }) => ({
        id: themeId,
        title,
        path: themePath,
      })),
    },
  };

  const sourceDir = path.join(tempRoot, `src-${id}-${(counter += 1)}`);
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(path.join(sourceDir, 'nest-plugin.json'), JSON.stringify(manifest), 'utf8');
  for (const theme of themes) {
    // A manifest may name a path the test wants rejected; only safe ones are
    // written, and the install must refuse the package before touching disk.
    if (!isWritableRelativePath(theme.path)) continue;
    const file = path.join(sourceDir, theme.path);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, theme.content ?? themeJson(), 'utf8');
  }
  return { sourceDir, manifest };
}

function isWritableRelativePath(themePath: string): boolean {
  return !path.isAbsolute(themePath) && !themePath.split(/[\\/]/).includes('..');
}

function themeJson(): string {
  return JSON.stringify({
    schemaVersion: 1,
    base: 'dark',
    tokens: { '--bg': '#101014', '--text': '#e6e6e6' },
    terminal: { background: '#101014', foreground: '#e6e6e6' },
  });
}

/** A valid theme file padded with spaces to an exact byte size. */
function paddedThemeJson(bytes: number): string {
  const body = themeJson();
  return body + ' '.repeat(bytes - Buffer.byteLength(body));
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

describe('extension service', () => {
  it('copies only the manifest and the declared theme files', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    // Undeclared files in the source folder must never reach the profile.
    writeFileSync(path.join(sourceDir, 'index.js'), 'throw new Error("nope")', 'utf8');
    writeFileSync(path.join(sourceDir, 'notes.txt'), 'hello', 'utf8');
    writeFileSync(path.join(sourceDir, 'themes', 'stray.json'), themeJson(), 'utf8');

    const result = await harness.service.install(sourceDir);

    expect(result.replacedVersion).toBeNull();
    expect(result.extension).toMatchObject({
      id: 'demo',
      name: 'Demo Themes',
      version: '1.0.0',
      enabled: true,
      status: 'active',
      error: null,
      engineRange: '*',
      execution: 'data',
      sourcePath: path.resolve(sourceDir),
    });
    expect(result.extension.themes).toEqual([
      {
        id: 'midnight',
        fullId: 'demo/midnight',
        title: 'Midnight',
        base: 'dark',
        tokens: { '--bg': '#101014', '--text': '#e6e6e6' },
        terminal: { background: '#101014', foreground: '#e6e6e6' },
      },
    ]);

    const installed = installedDir(harness, 'demo');
    expect(existsSync(path.join(installed, 'nest-plugin.json'))).toBe(true);
    expect(existsSync(path.join(installed, 'themes', 'midnight.json'))).toBe(true);
    expect(existsSync(path.join(installed, 'index.js'))).toBe(false);
    expect(existsSync(path.join(installed, 'notes.txt'))).toBe(false);
    expect(existsSync(path.join(installed, 'themes', 'stray.json'))).toBe(false);

    expect(harness.service.activeThemes().map((theme) => theme.fullId)).toEqual(['demo/midnight']);
    harness.db.close();
  });

  it('keeps installed packages across a reopen', async () => {
    const first = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    await first.service.install(sourceDir);
    first.service.setEnabled('demo', false);
    first.db.close();

    const reopenedDb = openDatabase(path.join(first.root, 'nest.db'));
    const reopened = new ExtensionService({
      db: reopenedDb,
      extensionsRoot: path.join(first.root, 'extensions'),
      currentVersion: '0.6.0',
    });
    expect(reopened.list()).toMatchObject([
      { id: 'demo', version: '1.0.0', enabled: false, status: 'disabled' },
    ]);
    reopenedDb.close();

    // The composition root wires the same folder, so it sees the package too.
    const core = createCore({
      dbPath: path.join(first.root, 'nest.db'),
      worktreesRoot: path.join(first.root, 'worktrees'),
      fakeHarnessScript,
      extensionsRoot: path.join(first.root, 'extensions'),
      appVersion: '0.6.0',
    });
    try {
      expect(core.extensions.list().map((record) => record.id)).toEqual(['demo']);
      expect(core.extensions.activeThemes()).toEqual([]);
    } finally {
      core.close();
    }
  });

  it('toggles the switch and drops disabled themes from activeThemes', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    await harness.service.install(sourceDir);

    const disabled = harness.service.setEnabled('demo', false);
    expect(disabled).toMatchObject({ enabled: false, status: 'disabled', error: null, themes: [] });
    expect(harness.service.activeThemes()).toEqual([]);
    const row = harness.db.prepare('SELECT enabled FROM extensions WHERE id = ?').get('demo') as
      { enabled: number } | undefined;
    expect(row?.enabled).toBe(0);

    const enabled = harness.service.setEnabled('demo', true);
    expect(enabled).toMatchObject({ enabled: true, status: 'active' });
    expect(harness.service.activeThemes().map((theme) => theme.fullId)).toEqual(['demo/midnight']);

    expect(() => harness.service.setEnabled('nope', true)).toThrow(/not installed/);
    expect(() => harness.service.setEnabled('../demo', true)).toThrow(/Invalid extension id/);
    harness.db.close();
  });

  it('removes both the row and the package folder', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    await harness.service.install(sourceDir);

    await harness.service.remove('demo');

    expect(harness.db.prepare('SELECT * FROM extensions WHERE id = ?').get('demo')).toBeUndefined();
    expect(existsSync(installedDir(harness, 'demo'))).toBe(false);
    expect(harness.service.list()).toEqual([]);
    await expect(harness.service.remove('demo')).rejects.toThrow(/not installed/);
    harness.db.close();
  });
});

describe('extension path safety', () => {
  it('rejects traversal, absolute and drive-letter theme paths', async () => {
    const harness = openService();
    for (const bad of ['../escape.json', '/etc/passwd', 'C:\\Windows\\win.ini', 'themes/../../x']) {
      const { sourceDir } = writePackage({
        id: 'demo',
        themes: [{ id: 'bad', title: 'Bad', path: bad }],
      });
      await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
        code: 'invalid_extension_path',
      });
    }
    expect(harness.service.list()).toEqual([]);
    harness.db.close();
  });

  it('rejects a theme reached through a symlink', async () => {
    const harness = openService();
    const outside = path.join(tempRoot, 'outside-theme.json');
    writeFileSync(outside, themeJson(), 'utf8');

    const { sourceDir } = writePackage({
      id: 'demo',
      themes: [{ id: 'linked', title: 'Linked', path: 'themes/linked.json' }],
    });
    const linked = path.join(sourceDir, 'themes', 'linked.json');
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
    harness.db.close();
  });

  it('rejects a theme reached through a directory symlink or junction', async () => {
    const harness = openService();
    const outsideDir = path.join(tempRoot, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, 'linked.json'), themeJson(), 'utf8');

    const { sourceDir } = writePackage({
      id: 'demo',
      themes: [{ id: 'linked', title: 'Linked', path: 'themes/linked.json' }],
    });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    rmSync(path.join(sourceDir, 'themes'), { recursive: true, force: true });
    try {
      symlinkSync(outsideDir, path.join(sourceDir, 'themes'), linkType);
    } catch {
      harness.db.close();
      return;
    }

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'invalid_extension_path',
    });
    harness.db.close();
  });

  it('refuses a package folder that is itself a symlink', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    const link = path.join(tempRoot, `link-${(counter += 1)}`);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
      symlinkSync(sourceDir, link, linkType);
    } catch {
      harness.db.close();
      return;
    }

    await expect(harness.service.install(link)).rejects.toMatchObject({
      code: 'invalid_extension',
    });
    harness.db.close();
  });
});

describe('extension size limits', () => {
  it('rejects an oversized manifest', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    writeFileSync(path.join(sourceDir, 'nest-plugin.json'), ' '.repeat(33 * 1024), 'utf8');

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'extension_too_large',
    });
    harness.db.close();
  });

  it('rejects an oversized theme file', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({
      id: 'demo',
      themes: [
        { id: 'big', title: 'Big', path: 'themes/big.json', content: paddedThemeJson(65 * 1024) },
      ],
    });

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'extension_too_large',
    });
    harness.db.close();
  });

  it('rejects a package whose themes add up to more than the cap', async () => {
    const harness = openService();
    const themes = Array.from({ length: 33 }, (_, index) => ({
      id: `theme-${index}`,
      title: `Theme ${index}`,
      path: `themes/theme-${index}.json`,
      content: paddedThemeJson(64 * 1024),
    }));
    const { sourceDir } = writePackage({ id: 'demo', themes });

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'extension_too_large',
    });
    harness.db.close();
  });

  it('counts a shared theme file only once', async () => {
    const harness = openService();
    const shared = paddedThemeJson(64 * 1024);
    const themes = Array.from({ length: 40 }, (_, index) => ({
      id: `theme-${index}`,
      title: `Theme ${index}`,
      path: 'themes/shared.json',
      content: shared,
    }));
    const { sourceDir } = writePackage({ id: 'demo', themes });

    const result = await harness.service.install(sourceDir);
    expect(result.extension.themes).toHaveLength(40);
    expect(existsSync(path.join(installedDir(harness, 'demo'), 'themes', 'shared.json'))).toBe(
      true,
    );
    harness.db.close();
  });
});

describe('extension engine compatibility', () => {
  it('refuses an install for another Nest version', async () => {
    const harness = openService('0.6.0');
    const { sourceDir } = writePackage({
      id: 'future',
      nest: '>=1.0.0',
    });

    await expect(harness.service.install(sourceDir)).rejects.toMatchObject({
      code: 'incompatible_engine',
    });
    expect(harness.service.list()).toEqual([]);
    harness.db.close();
  });

  it('reports an incompatible package on disk without throwing', async () => {
    const harness = openService('0.6.0');
    const { sourceDir } = writePackage({
      id: 'future',
      nest: '>=1.0.0',
    });
    const target = installedDir(harness, 'future');
    mkdirSync(target, { recursive: true });
    writeFileSync(
      path.join(target, 'nest-plugin.json'),
      readFileSync(path.join(sourceDir, 'nest-plugin.json'), 'utf8'),
      'utf8',
    );

    const core = createCore({
      dbPath: path.join(harness.root, 'nest.db'),
      worktreesRoot: path.join(harness.root, 'worktrees'),
      fakeHarnessScript,
      extensionsRoot: path.join(harness.root, 'extensions'),
      appVersion: '0.6.0',
    });
    try {
      expect(core.extensions.list()).toMatchObject([
        {
          id: 'future',
          status: 'incompatible',
          error: 'Requires Nest >=1.0.0 (current 0.6.0)',
          enabled: true,
        },
      ]);
      expect(core.extensions.activeThemes()).toEqual([]);
    } finally {
      core.close();
    }
    harness.db.close();
  });
});

describe('broken packages on disk', () => {
  it('reports a corrupt manifest and a corrupt theme as errors', async () => {
    const harness = openService();
    const brokenManifest = path.join(installedDir(harness, 'broken-manifest'));
    mkdirSync(brokenManifest, { recursive: true });
    writeFileSync(path.join(brokenManifest, 'nest-plugin.json'), '{ not json', 'utf8');

    const brokenTheme = path.join(installedDir(harness, 'broken-theme'));
    mkdirSync(path.join(brokenTheme, 'themes'), { recursive: true });
    writeFileSync(
      path.join(brokenTheme, 'nest-plugin.json'),
      JSON.stringify({
        manifestVersion: 1,
        id: 'broken-theme',
        name: 'Broken Theme',
        version: '1.0.0',
        execution: 'data',
        engines: { nest: '*' },
        contributes: { themes: [{ id: 'bad', title: 'Bad', path: 'themes/bad.json' }] },
      }),
      'utf8',
    );
    writeFileSync(path.join(brokenTheme, 'themes', 'bad.json'), '{ nope', 'utf8');

    const records = harness.service.list();
    expect(records).toHaveLength(2);
    const brokenManifestRecord = records.find((record) => record.id === 'broken-manifest');
    expect(brokenManifestRecord).toMatchObject({
      status: 'error',
      themes: [],
      version: '0.0.0',
      execution: 'data',
      engineRange: '*',
      enabled: true,
    });
    expect(brokenManifestRecord?.error).toContain('not valid JSON');
    const brokenThemeRecord = records.find((record) => record.id === 'broken-theme');
    expect(brokenThemeRecord).toMatchObject({ status: 'error', themes: [] });
    expect(brokenThemeRecord?.error).toContain('not valid JSON');
    expect(harness.service.activeThemes()).toEqual([]);

    // A row whose folder vanished is reported too, never thrown.
    harness.db
      .prepare(
        'INSERT INTO extensions (id, enabled, source_path, installed_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run('gone', 1, null, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    expect(harness.service.list().find((record) => record.id === 'gone')).toMatchObject({
      status: 'error',
      error: 'Package files are missing from disk',
      themes: [],
      version: '0.0.0',
    });
    harness.db.close();
  });

  it('reports a package whose manifest id does not match its folder', () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    // A renamed or tampered folder must not publish themes under its own name.
    cpSync(sourceDir, installedDir(harness, 'renamed'), { recursive: true });

    const record = harness.service.list().find((candidate) => candidate.id === 'renamed');
    expect(record).toMatchObject({
      id: 'renamed',
      status: 'error',
      themes: [],
      error: 'Manifest id demo does not match folder renamed',
    });
    expect(harness.service.list().some((candidate) => candidate.id === 'demo')).toBe(false);
    expect(harness.service.activeThemes()).toEqual([]);
    harness.db.close();
  });

  it('rejects a manifest that breaks the schema and duplicate theme ids', async () => {
    const harness = openService();
    const badSchema = writePackage({ id: 'demo' });
    writeFileSync(
      path.join(badSchema.sourceDir, 'nest-plugin.json'),
      JSON.stringify({ ...badSchema.manifest, execution: 'node' }),
      'utf8',
    );
    await expect(harness.service.install(badSchema.sourceDir)).rejects.toMatchObject({
      code: 'invalid_manifest',
    });

    const duplicate = writePackage({
      id: 'dupe',
      themes: [
        { id: 'same', title: 'One', path: 'themes/one.json' },
        { id: 'same', title: 'Two', path: 'themes/two.json' },
      ],
    });
    await expect(harness.service.install(duplicate.sourceDir)).rejects.toMatchObject({
      code: 'duplicate_theme_id',
    });
    harness.db.close();
  });
});

describe('extension list cache', () => {
  it('hands every caller its own copy of the snapshot', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    await harness.service.install(sourceDir);

    const first = harness.service.list();
    expect(first).toMatchObject([{ id: 'demo', status: 'active' }]);

    // A caller that edits what it got must not reach the cached snapshot.
    const [record] = first;
    record!.status = 'error';
    record!.themes.length = 0;
    record!.themes.push({ ...record!.themes[0]! });

    const second = harness.service.list();
    expect(second).toMatchObject([{ id: 'demo', status: 'active' }]);
    expect(second[0]?.themes.map((theme) => theme.fullId)).toEqual(['demo/midnight']);
    expect(harness.service.activeThemes().map((theme) => theme.fullId)).toEqual(['demo/midnight']);
    harness.db.close();
  });

  it('notices a package dropped into the folder by hand', () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    expect(harness.service.list()).toEqual([]);

    cpSync(sourceDir, installedDir(harness, 'demo'), { recursive: true });
    expect(harness.service.list()).toMatchObject([{ id: 'demo', status: 'active' }]);
    harness.db.close();
  });

  it('notices a manifest edited behind the install path', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    await harness.service.install(sourceDir);
    expect(harness.service.list()).toMatchObject([{ id: 'demo', status: 'active' }]);

    writeFileSync(
      path.join(installedDir(harness, 'demo'), 'nest-plugin.json'),
      '{ not json',
      'utf8',
    );

    const [record] = harness.service.list();
    expect(record).toMatchObject({ id: 'demo', status: 'error', themes: [] });
    expect(record?.error).toContain('not valid JSON');
    harness.db.close();
  });

  it('serves the snapshot until a mutation drops it, then re-reads disk', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    await harness.service.install(sourceDir);
    expect(harness.service.activeThemes().map((theme) => theme.fullId)).toEqual(['demo/midnight']);

    // Rewriting a theme in place changes neither the package folder nor the
    // manifest, so a repeated read is answered from the snapshot.
    writeFileSync(
      path.join(installedDir(harness, 'demo'), 'themes', 'midnight.json'),
      '{ nope',
      'utf8',
    );
    expect(harness.service.activeThemes().map((theme) => theme.fullId)).toEqual(['demo/midnight']);

    // A mutation drops it; the next read sees the broken theme.
    harness.service.setEnabled('demo', true);
    const [record] = harness.service.list();
    expect(record).toMatchObject({ id: 'demo', status: 'error', themes: [] });
    expect(record?.error).toContain('not valid JSON');
    harness.db.close();
  });

  it('drops the snapshot when the plugin runtime state changes', async () => {
    const harness = openService();
    const { sourceDir } = writePackage({ id: 'demo' });
    await harness.service.install(sourceDir);
    expect(harness.service.list()).toMatchObject([{ status: 'active' }]);

    // A runtime error is memory only: no row and no folder changes, so only
    // the explicit invalidation can make it visible.
    harness.service.setRuntimeError('demo', 'Plugin crashed on start');
    expect(harness.service.list()).toMatchObject([
      { id: 'demo', status: 'faulted', runtimeError: 'Plugin crashed on start' },
    ]);

    harness.service.setRuntimeError('demo', null);
    expect(harness.service.list()).toMatchObject([{ id: 'demo', status: 'active' }]);
    harness.db.close();
  });
});

describe('atomic replacement', () => {
  it('keeps the installed version when a replacement fails', async () => {
    const harness = openService();
    const first = writePackage({
      id: 'demo',
      version: '1.0.0',
      title: 'Midnight',
    });
    await harness.service.install(first.sourceDir);

    // A broken theme file aborts the install before anything is copied.
    const broken = writePackage({
      id: 'demo',
      version: '2.0.0',
      themes: [
        { id: 'midnight', title: 'Midnight', path: 'themes/midnight.json', content: '{ nope' },
      ],
    });
    await expect(harness.service.install(broken.sourceDir)).rejects.toMatchObject({
      code: 'invalid_theme',
    });

    // An engine mismatch aborts it too.
    const incompatible = writePackage({
      id: 'demo',
      version: '2.0.0',
      nest: '>=1.0.0',
    });
    await expect(harness.service.install(incompatible.sourceDir)).rejects.toMatchObject({
      code: 'incompatible_engine',
    });

    const stillInstalled = readFileSync(
      path.join(installedDir(harness, 'demo'), 'nest-plugin.json'),
      'utf8',
    );
    expect(JSON.parse(stillInstalled).version).toBe('1.0.0');
    expect(harness.service.list()).toMatchObject([{ id: 'demo', version: '1.0.0' }]);
    expect(harness.service.activeThemes()).toMatchObject([{ fullId: 'demo/midnight' }]);

    // A valid replacement swaps the files and reports what it replaced.
    const next = writePackage({
      id: 'demo',
      version: '2.0.0',
      title: 'Midnight v2',
    });
    const result = await harness.service.install(next.sourceDir);
    expect(result.replacedVersion).toBe('1.0.0');
    expect(result.extension).toMatchObject({ version: '2.0.0', status: 'active' });
    expect(result.extension.themes[0]?.title).toBe('Midnight v2');
    expect(
      JSON.parse(readFileSync(path.join(installedDir(harness, 'demo'), 'nest-plugin.json'), 'utf8'))
        .version,
    ).toBe('2.0.0');
    expect(harness.service.list()).toMatchObject([{ id: 'demo', version: '2.0.0' }]);
    harness.db.close();
  });
});
