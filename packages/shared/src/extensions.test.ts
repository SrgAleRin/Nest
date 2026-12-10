import { describe, expect, it } from 'vitest';
import {
  ALLOWED_THEME_TOKENS,
  BundledExtensionSchema,
  EXTENSION_MANIFEST_FILENAME,
  ExtensionManifestSchema,
  ExtensionRecordSchema,
  SemverSchema,
  ThemeFileSchema,
  ThemeTerminalPaletteSchema,
  compareSemver,
  isSafeColor,
  satisfiesNestVersion,
} from './extensions.js';

const validManifest = {
  manifestVersion: 1,
  id: 'acme-themes',
  name: 'Acme Themes',
  version: '1.2.3',
  description: 'Extra colour schemes.',
  publisher: 'Acme',
  license: 'MIT',
  execution: 'data',
  engines: { nest: '>=0.6.0' },
  contributes: { themes: [{ id: 'acme-dark', title: 'Acme Dark', path: 'themes/dark.json' }] },
};

describe('extension manifest', () => {
  it('accepts a complete data-only manifest', () => {
    const parsed = ExtensionManifestSchema.parse(validManifest);
    expect(parsed.id).toBe('acme-themes');
    expect(parsed.contributes.themes?.[0]?.path).toBe('themes/dark.json');
    expect(EXTENSION_MANIFEST_FILENAME).toBe('nest-plugin.json');
  });

  it('accepts a manifest without optional metadata or themes', () => {
    const parsed = ExtensionManifestSchema.parse({
      manifestVersion: 1,
      id: 'a',
      name: 'A',
      version: '0.0.1',
      execution: 'data',
      engines: { nest: '*' },
      contributes: {},
    });
    expect(parsed.description).toBeUndefined();
  });

  it('rejects unknown fields at every level', () => {
    expect(ExtensionManifestSchema.safeParse({ ...validManifest, main: 'index.js' }).success).toBe(
      false,
    );
    expect(
      ExtensionManifestSchema.safeParse({ ...validManifest, engines: { nest: '*', node: '>=20' } })
        .success,
    ).toBe(false);
    expect(
      ExtensionManifestSchema.safeParse({
        ...validManifest,
        contributes: { commands: [] },
      }).success,
    ).toBe(false);
  });

  it('rejects unknown executions and manifest versions', () => {
    expect(ExtensionManifestSchema.safeParse({ ...validManifest, execution: 'node' }).success).toBe(
      false,
    );
    // A sandbox manifest needs the plugin fields; `data` stays themes-only.
    expect(
      ExtensionManifestSchema.safeParse({ ...validManifest, execution: 'sandbox' }).success,
    ).toBe(false);
    expect(
      ExtensionManifestSchema.safeParse({ ...validManifest, manifestVersion: 2 }).success,
    ).toBe(true);
    expect(
      ExtensionManifestSchema.safeParse({ ...validManifest, manifestVersion: 3 }).success,
    ).toBe(false);
  });

  it('rejects ids that could escape the extension directory', () => {
    for (const id of ['../evil', 'acme/themes', 'acme.themes', 'Acme', '-acme', 'acme-', '']) {
      expect(ExtensionManifestSchema.safeParse({ ...validManifest, id }).success).toBe(false);
    }
    expect(
      ExtensionManifestSchema.safeParse({ ...validManifest, id: 'a'.repeat(65) }).success,
    ).toBe(false);
  });

  it('rejects malformed versions', () => {
    for (const version of ['1', '1.2', 'v1.2.3', '1.2.3.4', '01.2.3x']) {
      expect(SemverSchema.safeParse(version).success).toBe(false);
    }
    expect(SemverSchema.safeParse('1.2.3-beta.1+build.5').success).toBe(true);
  });

  it('rejects theme contributions with unusable paths', () => {
    const withTheme = (path: string): unknown => ({
      ...validManifest,
      contributes: { themes: [{ id: 'acme-dark', title: 'Acme Dark', path }] },
    });
    expect(ExtensionManifestSchema.safeParse(withTheme('')).success).toBe(false);
    expect(ExtensionManifestSchema.safeParse(withTheme('themes/dark.json')).success).toBe(true);
  });

  it('validates a stored record', () => {
    const record = {
      id: 'acme-themes',
      name: 'Acme Themes',
      version: '1.2.3',
      description: null,
      publisher: null,
      license: null,
      execution: 'data',
      engineRange: '>=0.6.0',
      enabled: true,
      status: 'active',
      error: null,
      sourcePath: 'C:/extensions/acme',
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      themes: [
        {
          id: 'acme-dark',
          fullId: 'acme-themes/acme-dark',
          title: 'Acme Dark',
          base: 'dark',
          tokens: { '--bg': '#101010' },
        },
      ],
    };
    expect(ExtensionRecordSchema.safeParse(record).success).toBe(true);
    expect(
      ExtensionRecordSchema.safeParse({
        ...record,
        themes: [{ ...record.themes[0], tokens: { '--background': '#101010' } }],
      }).success,
    ).toBe(false);
  });
});

describe('satisfiesNestVersion', () => {
  it('accepts wildcards and exact versions', () => {
    expect(satisfiesNestVersion('*', '0.6.0')).toBe(true);
    expect(satisfiesNestVersion('0.6.0', '0.6.0')).toBe(true);
    expect(satisfiesNestVersion('=0.6.0', '0.6.0')).toBe(true);
    expect(satisfiesNestVersion('0.6.0', '0.6.1')).toBe(false);
  });

  it('handles ordering comparators', () => {
    expect(satisfiesNestVersion('>=0.6.0', '0.6.0')).toBe(true);
    expect(satisfiesNestVersion('>=0.6.0', '0.5.9')).toBe(false);
    expect(satisfiesNestVersion('>0.6.0', '0.6.0')).toBe(false);
    expect(satisfiesNestVersion('<=0.6.0', '0.6.0')).toBe(true);
    expect(satisfiesNestVersion('<0.6.0', '0.6.0')).toBe(false);
  });

  it('handles caret and tilde ranges', () => {
    expect(satisfiesNestVersion('^0.6.0', '0.6.9')).toBe(true);
    expect(satisfiesNestVersion('^0.6.0', '0.7.0')).toBe(false);
    expect(satisfiesNestVersion('^0.0.3', '0.0.3')).toBe(true);
    expect(satisfiesNestVersion('^0.0.3', '0.0.4')).toBe(false);
    expect(satisfiesNestVersion('^1.2.3', '1.9.0')).toBe(true);
    expect(satisfiesNestVersion('^1.2.3', '2.0.0')).toBe(false);
    expect(satisfiesNestVersion('~1.2.3', '1.2.9')).toBe(true);
    expect(satisfiesNestVersion('~1.2.3', '1.3.0')).toBe(false);
  });

  it('requires every comparator in a space-separated set', () => {
    expect(satisfiesNestVersion('>=0.5.0 <0.7.0', '0.6.0')).toBe(true);
    expect(satisfiesNestVersion('>=0.5.0 <0.7.0', '0.7.0')).toBe(false);
    expect(satisfiesNestVersion('>=0.5.0   <=0.6.0', '0.6.0')).toBe(true);
  });

  it('orders prereleases below their release', () => {
    expect(satisfiesNestVersion('>=0.6.0', '0.6.0-beta.1')).toBe(false);
    expect(satisfiesNestVersion('>=0.6.0-beta.1', '0.6.0-beta.2')).toBe(true);
    expect(satisfiesNestVersion('<0.6.0', '0.6.0-rc.1')).toBe(true);
    expect(satisfiesNestVersion('^0.6.0-alpha', '0.6.0')).toBe(true);
  });

  it('ignores build metadata on the current version', () => {
    expect(satisfiesNestVersion('=0.6.0', '0.6.0+20260101')).toBe(true);
    expect(satisfiesNestVersion('^0.6.0', '0.6.0+build.7')).toBe(true);
  });

  it('returns false for malformed ranges and versions', () => {
    for (const range of ['', '   ', 'latest', '>=0.6', '^', '0.6.0 || 0.7.0', '>= 0.6.0']) {
      expect(satisfiesNestVersion(range, '0.6.0')).toBe(false);
    }
    for (const current of ['', '0.6', 'v0.6.0', 'six']) {
      expect(satisfiesNestVersion('*', current)).toBe(false);
    }
  });
});

describe('compareSemver', () => {
  it('returns zero for the same version', () => {
    expect(compareSemver('1.2.3', '1.2.3')).toBe(0);
    expect(compareSemver('0.0.0', '0.0.0')).toBe(0);
  });

  it('orders patch, minor and major bumps', () => {
    expect(compareSemver('1.2.4', '1.2.3')).toBeGreaterThan(0);
    expect(compareSemver('1.2.3', '1.2.4')).toBeLessThan(0);
    expect(compareSemver('1.3.0', '1.2.9')).toBeGreaterThan(0);
    expect(compareSemver('2.0.0', '1.99.99')).toBeGreaterThan(0);
    expect(compareSemver('0.10.0', '0.9.9')).toBeGreaterThan(0);
  });

  it('orders prereleases below their release', () => {
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0-rc.1', '1.0.0')).toBeLessThan(0);
    expect(compareSemver('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0);
    expect(compareSemver('1.0.0-beta.2', '1.0.0-beta.10')).toBeLessThan(0);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha')).toBeGreaterThan(0);
  });

  it('ignores build metadata', () => {
    expect(compareSemver('1.2.3+build.7', '1.2.3+build.9')).toBe(0);
    expect(compareSemver('1.2.4+abc', '1.2.3')).toBeGreaterThan(0);
  });

  it('returns null when either side is not a version', () => {
    for (const value of ['', '1', '1.2', 'v1.2.3', 'latest', '1.2.3.4']) {
      expect(compareSemver(value, '1.2.3')).toBeNull();
      expect(compareSemver('1.2.3', value)).toBeNull();
    }
  });
});

describe('bundled extension', () => {
  const bundled = {
    id: 'acme-themes',
    name: 'Acme Themes',
    version: '1.2.3',
    description: null,
    execution: 'data',
    capabilities: [],
    installedVersion: null,
    updateAvailable: false,
  };

  it('validates a bundled entry', () => {
    expect(BundledExtensionSchema.safeParse(bundled).success).toBe(true);
    expect(
      BundledExtensionSchema.safeParse({
        ...bundled,
        execution: 'sandbox',
        capabilities: [{ kind: 'storage:own' }],
        installedVersion: '1.2.0',
        updateAvailable: true,
      }).success,
    ).toBe(true);
  });

  it('rejects a bad id, version, execution or capability', () => {
    for (const patch of [
      { id: '../evil' },
      { version: '1.2' },
      { execution: 'node' },
      { name: '' },
      { updateAvailable: 'yes' },
      { capabilities: [{ kind: 'root' }] },
    ]) {
      expect(BundledExtensionSchema.safeParse({ ...bundled, ...patch }).success).toBe(false);
    }
  });
});

describe('isSafeColor', () => {
  it('accepts hex colours of every length', () => {
    for (const value of ['#fff', '#ffff', '#ffffff', '#ffffffff', '#7AA2F7']) {
      expect(isSafeColor(value)).toBe(true);
    }
  });

  it('accepts numeric functional colours', () => {
    for (const value of [
      'rgb(10, 20, 30)',
      'rgba(122, 162, 247, 0.25)',
      'rgb(122 162 247 / 25%)',
      'hsl(220, 80%, 60%)',
      'hsla(220deg, 80%, 60%, 0.5)',
      'oklch(0.7 0.15 240)',
      'oklab(0.7 -0.1 0.1)',
    ]) {
      expect(isSafeColor(value)).toBe(true);
    }
  });

  it('rejects variables, functions, keywords and injection attempts', () => {
    for (const value of [
      'var(--bg)',
      'url(x)',
      'calc(1 + 2)',
      'env(safe-area-inset-top)',
      'attr(data-color)',
      'expression(alert(1))',
      'light-dark(#fff, #000)',
      'oklch(from #fff l c h)',
      'red',
      'CanvasText',
      'transparent',
      'currentColor',
      'rgb()',
      'rgb(1)',
      'rgb(1, 2, 3, 4, 5)',
      'rgb(1, 2, x)',
      '#12',
      '#12345',
      'red; background: url(x)',
      '#fff }',
      '/* x */ #fff',
      '"#fff"',
      '',
      ' #fff',
      '#fff ',
      '#'.repeat(200),
    ]) {
      expect(isSafeColor(value)).toBe(false);
    }
  });

  it('backs the palette and theme schemas', () => {
    expect(
      ThemeTerminalPaletteSchema.safeParse({
        background: '#000',
        foreground: '#fff',
        cursor: 'var(--bg)',
      }).success,
    ).toBe(false);
    expect(ThemeTerminalPaletteSchema.safeParse({ background: '#000' }).success).toBe(false);
    expect(
      ThemeTerminalPaletteSchema.safeParse({
        background: 'rgba(0, 0, 0, 0.5)',
        foreground: '#fff',
        unknownKey: '#fff',
      }).success,
    ).toBe(false);
  });
});

describe('theme files', () => {
  it('accepts a partial token map', () => {
    const parsed = ThemeFileSchema.parse({
      schemaVersion: 1,
      base: 'dark',
      tokens: { '--bg': '#101010', '--text': '#f0f0f0' },
    });
    expect(Object.keys(parsed.tokens)).toEqual(['--bg', '--text']);
    expect(parsed.terminal).toBeUndefined();
  });

  it('accepts an empty token map and a terminal palette', () => {
    expect(
      ThemeFileSchema.safeParse({
        schemaVersion: 1,
        base: 'light',
        tokens: {},
        terminal: { background: '#fff', foreground: '#000', selectionBackground: '#eee' },
      }).success,
    ).toBe(true);
  });

  it('rejects unknown token keys', () => {
    const result = ThemeFileSchema.safeParse({
      schemaVersion: 1,
      base: 'dark',
      tokens: { '--bg': '#101010', '--background-image': 'url(x)' },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.some((issue) => issue.message.includes('--background-image'))).toBe(
      true,
    );
  });

  it('rejects unknown top-level fields and wrong schema versions', () => {
    expect(
      ThemeFileSchema.safeParse({ schemaVersion: 1, base: 'dark', tokens: {}, extra: 1 }).success,
    ).toBe(false);
    expect(ThemeFileSchema.safeParse({ schemaVersion: 2, base: 'dark', tokens: {} }).success).toBe(
      false,
    );
    expect(ThemeFileSchema.safeParse({ schemaVersion: 1, base: 'blue', tokens: {} }).success).toBe(
      false,
    );
  });

  it('lists the 28 custom properties the UI uses', () => {
    expect(ALLOWED_THEME_TOKENS).toHaveLength(28);
    expect(new Set(ALLOWED_THEME_TOKENS).size).toBe(28);
  });
});
