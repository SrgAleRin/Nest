import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppSettings } from '@nest/shared';
import { DEFAULT_LOGGING_SETTINGS, normalizeTerminalFontFamily } from '@nest/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { migrate, openDatabase } from '../src/db/database.js';
import { HarnessRegistry } from '../src/harness/registry.js';
import { DEFAULT_SETTINGS, SettingsService } from '../src/services/settings.js';

// The fake harness is hidden from lists unless explicitly enabled for tests.
process.env.NEST_ENABLE_FAKE_HARNESS = '1';

const fakeHarnessScript = fileURLToPath(
  new URL('../../../scripts/fake-harness.mjs', import.meta.url),
);

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'nest-settings-'));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function openSettings(file = 'settings.db') {
  const db = openDatabase(path.join(tempRoot, file));
  migrate(db);
  return { db, settings: new SettingsService(db) };
}

describe('settings service', () => {
  it('returns defaults for an empty database', () => {
    const { db, settings } = openSettings('empty.db');
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    db.close();
  });

  it('merges patches, trims the command and dedupes disabled ids', () => {
    const { db, settings } = openSettings('merge.db');

    expect(settings.update({ customCommand: '  my-agent  ' }).customCommand).toBe('my-agent');
    expect(settings.update({ customCommand: '' }).customCommand).toBe('');

    const updated = settings.update({ disabledHarnesses: ['claude', 'codex', 'claude'] });
    expect(updated.disabledHarnesses).toEqual(['claude', 'codex']);
    expect(updated.customCommand).toBe('');
    // A patch that omits a field keeps the stored value.
    expect(settings.update({ customCommand: 'agent' }).disabledHarnesses).toEqual([
      'claude',
      'codex',
    ]);
    expect(
      settings.update({ updateFeedUrl: '  https://updates.example.com/nest/  ' }).updateFeedUrl,
    ).toBe('https://updates.example.com/nest/');
    expect(settings.update({ customCommand: 'agent-2' }).updateFeedUrl).toBe(
      'https://updates.example.com/nest/',
    );
    expect(settings.update({ newSessionDefault: 'shell' }).newSessionDefault).toBe('shell');
    expect(
      settings.update({ harnessArgs: { claude: '  --model opus  ', codex: '   ' } }).harnessArgs,
    ).toEqual({ claude: '--model opus' });
    expect(
      settings.update({
        harnessEnv: {
          codex: '  SSL_CERT_FILE=  \n\n NO_PROXY=localhost  \n',
          claude: '   \n  ',
        },
      }).harnessEnv,
    ).toEqual({ codex: 'SSL_CERT_FILE=\nNO_PROXY=localhost' });
    expect(
      settings.update({
        harnessEnv: {
          codex: '  # Corporate CA\nSSL_CERT_FILE=/ca.pem\nNO_EQUALS\n  NO_PROXY = localhost  \n',
        },
      }).harnessEnv,
    ).toEqual({ codex: 'SSL_CERT_FILE=/ca.pem\nNO_PROXY=localhost' });
    expect(
      settings.update({ harnessEnv: { codex: 'NO_PROXY=""\nSSL_CERT_FILE=' } }).harnessEnv,
    ).toEqual({ codex: 'NO_PROXY=""\nSSL_CERT_FILE=' });
    expect(settings.update({ harnessEnv: { claude: "X=''" } }).harnessEnv).toEqual({
      claude: 'X=""',
    });
    expect(settings.update({ shellCommand: '  pwsh  ' }).shellCommand).toBe('pwsh');
    expect(
      settings.update({
        customShells: [
          { id: 'work', label: '  PowerShell  ', command: '  pwsh  ', args: '  -NoLogo  ' },
          { id: 'work', label: 'Duplicate', command: 'cmd.exe', args: '' },
          { id: 'blank', label: 'No command', command: '   ', args: '--x' },
        ],
      }).customShells,
    ).toEqual([{ id: 'work', label: 'PowerShell', command: 'pwsh', args: '-NoLogo' }]);
    expect(
      settings.update({ terminal: { ...DEFAULT_SETTINGS.terminal, fontSize: 16 } }).terminal,
    ).toMatchObject({ fontSize: 16, theme: 'nest' });
    db.close();
  });

  it('persists across reopen and tolerates a corrupt row', () => {
    const first = openSettings('persist.db');
    first.settings.update({ disabledHarnesses: ['fake'], customCommand: 'agent' });
    first.db.close();

    const second = openSettings('persist.db');
    expect(second.settings.get()).toEqual({
      disabledHarnesses: ['fake'],
      customCommand: 'agent',
      harnessArgs: {},
      harnessEnv: {},
      shellCommand: '',
      customShells: [],
      terminal: DEFAULT_SETTINGS.terminal,
      diffAppearance: DEFAULT_SETTINGS.diffAppearance,
      worktreeRoot: '',
      copyEnvFiles: false,
      updateFeedUrl: '',
      updatesEnabled: true,
      newSessionDefault: 'ask',
      uiDensity: 1,
      uiFontSize: 13,
      uiTheme: 'dark',
      uiFontFamily: '',
      uiAccent: '#7aa2f7',
      statusPalette: DEFAULT_SETTINGS.statusPalette,
      logging: DEFAULT_SETTINGS.logging,
    });

    second.db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('{not json', 'app');
    expect(second.settings.get()).toEqual(DEFAULT_SETTINGS);
    second.db.close();
  });

  it('fills the update feed default for rows written by older builds', () => {
    const { db, settings } = openSettings('legacy.db');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({ disabledHarnesses: ['fake'], customCommand: 'agent' }),
    );
    expect(settings.get()).toEqual({
      disabledHarnesses: ['fake'],
      customCommand: 'agent',
      harnessArgs: {},
      harnessEnv: {},
      shellCommand: '',
      customShells: [],
      terminal: DEFAULT_SETTINGS.terminal,
      diffAppearance: DEFAULT_SETTINGS.diffAppearance,
      worktreeRoot: '',
      copyEnvFiles: false,
      updateFeedUrl: '',
      updatesEnabled: true,
      newSessionDefault: 'ask',
      uiDensity: 1,
      uiFontSize: 13,
      uiTheme: 'dark',
      uiFontFamily: '',
      uiAccent: '#7aa2f7',
      statusPalette: DEFAULT_SETTINGS.statusPalette,
      logging: DEFAULT_SETTINGS.logging,
    });
    db.close();
  });

  it('round-trips the UI appearance and clamps a legacy density', () => {
    const { db, settings } = openSettings('appearance.db');

    // Old rows fill the appearance fields with their defaults.
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent' }),
    );
    expect(settings.get()).toMatchObject({
      uiDensity: 1,
      uiFontSize: 13,
      uiTheme: 'dark',
      uiFontFamily: '',
      uiAccent: '#7aa2f7',
    });

    const updated = settings.update({
      uiDensity: 1.15,
      uiFontSize: 15,
      uiTheme: 'light',
      uiFontFamily: '  IBM Plex Sans, system-ui  ',
      uiAccent: '#2AC3DE',
    });
    expect(updated).toMatchObject({
      uiDensity: 1.15,
      uiFontSize: 15,
      uiTheme: 'light',
      uiFontFamily: 'IBM Plex Sans, system-ui',
      uiAccent: '#2ac3de',
    });
    // An unrelated patch keeps the appearance as it is.
    expect(settings.update({ customCommand: 'other' })).toMatchObject({
      uiDensity: 1.15,
      uiFontSize: 15,
      uiTheme: 'light',
      uiAccent: '#2ac3de',
    });

    // A density outside the slider range is clamped instead of rejected.
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent', uiDensity: 3 }),
      'app',
    );
    expect(settings.get().uiDensity).toBe(1.35);
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent', uiDensity: 0.1 }),
      'app',
    );
    expect(settings.get().uiDensity).toBe(0.85);

    // The schema still rejects a density outside the range on the way in.
    expect(() => settings.update({ uiDensity: 2 })).toThrow();
    db.close();
  });

  it('defaults, persists and lowercases the status palette', () => {
    const { db, settings } = openSettings('status-palette.db');

    // Rows written before the field existed load the default palette.
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent' }),
    );
    expect(settings.get().statusPalette).toEqual({ preset: 'accent', colors: {} });

    const updated = settings.update({
      statusPalette: {
        preset: 'theme',
        colors: { running: '#AABBCC', gitConflict: '#FF00AA' },
      },
    });
    expect(updated.statusPalette).toEqual({
      preset: 'theme',
      colors: { running: '#aabbcc', gitConflict: '#ff00aa' },
    });
    expect(settings.get().statusPalette).toEqual(updated.statusPalette);

    // An unrelated patch keeps the palette as it is.
    expect(settings.update({ customCommand: 'other' }).statusPalette).toEqual({
      preset: 'theme',
      colors: { running: '#aabbcc', gitConflict: '#ff00aa' },
    });
    db.close();
  });

  it('isolates the status palette in a returned clone', () => {
    const { db, settings } = openSettings('status-palette-clone.db');
    settings.update({
      statusPalette: { preset: 'classic', colors: { failed: '#123456' } },
    });

    const first = settings.get();
    first.statusPalette.preset = 'accent';
    first.statusPalette.colors.failed = '#ffffff';
    first.statusPalette.colors.running = '#000000';

    const second = settings.get();
    expect(second.statusPalette).toEqual({
      preset: 'classic',
      colors: { failed: '#123456' },
    });
    expect(second.statusPalette.colors).not.toBe(first.statusPalette.colors);
    // The defaults are isolated too, so a caller cannot corrupt them.
    expect(DEFAULT_SETTINGS.statusPalette).toEqual({ preset: 'accent', colors: {} });
    db.close();
  });

  it('isolates the harness env map in a returned clone', () => {
    const { db, settings } = openSettings('harness-env-clone.db');
    settings.update({ harnessEnv: { claude: 'SSL_CERT_FILE=/ca.pem' } });

    const first = settings.get();
    first.harnessEnv.claude = 'TAMPERED=1';
    first.harnessEnv.codex = 'NEST_ENV_TAMPER=1';

    const second = settings.get();
    expect(second.harnessEnv).toEqual({ claude: 'SSL_CERT_FILE=/ca.pem' });
    expect(second.harnessEnv).not.toBe(first.harnessEnv);
    // The defaults are isolated too, so a caller cannot corrupt them.
    expect(DEFAULT_SETTINGS.harnessEnv).toEqual({});
    db.close();
  });

  it('defaults, persists and clamps the UI font size', () => {
    const { db, settings } = openSettings('ui-font-size.db');

    // Rows written before the field existed load the default.
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent' }),
    );
    expect(settings.get().uiFontSize).toBe(13);

    expect(settings.update({ uiFontSize: 16 }).uiFontSize).toBe(16);
    expect(settings.get().uiFontSize).toBe(16);
    // An unrelated patch keeps it.
    expect(settings.update({ customCommand: 'other' }).uiFontSize).toBe(16);

    // A legacy row outside the range is clamped, and a fraction is rounded.
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent', uiFontSize: 44 }),
      'app',
    );
    expect(settings.get().uiFontSize).toBe(18);
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent', uiFontSize: 4.4 }),
      'app',
    );
    expect(settings.get().uiFontSize).toBe(11);
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent', uiFontSize: 14.6 }),
      'app',
    );
    expect(settings.get().uiFontSize).toBe(15);

    // The schema rejects an out-of-range or fractional size on the way in.
    expect(() => settings.update({ uiFontSize: 19 })).toThrow();
    expect(() => settings.update({ uiFontSize: 10 })).toThrow();
    expect(() => settings.update({ uiFontSize: 13.5 })).toThrow();
    db.close();
  });

  it('round-trips the worktree root, the env copy switch and the updates switch', () => {
    const { db, settings } = openSettings('surface.db');

    // Empty root and no copies are the defaults, so old rows keep behaving.
    expect(settings.get()).toMatchObject({
      worktreeRoot: '',
      copyEnvFiles: false,
      updatesEnabled: true,
    });

    const updated = settings.update({
      worktreeRoot: '  D:\\nest-worktrees  ',
      copyEnvFiles: true,
      updatesEnabled: false,
    });
    expect(updated).toMatchObject({
      worktreeRoot: 'D:\\nest-worktrees',
      copyEnvFiles: true,
      updatesEnabled: false,
    });

    // Both switches stay independent of each other and of an unrelated patch.
    expect(settings.update({ customCommand: 'agent' })).toMatchObject({
      worktreeRoot: 'D:\\nest-worktrees',
      copyEnvFiles: true,
      updatesEnabled: false,
    });

    // A row written by an older build fills the new fields with their defaults.
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ disabledHarnesses: [], customCommand: 'agent' }),
      'app',
    );
    expect(settings.get()).toMatchObject({
      worktreeRoot: '',
      copyEnvFiles: false,
      updatesEnabled: true,
    });
    db.close();
  });

  it('clamps the line height and normalizes the font family', () => {
    const { db, settings } = openSettings('terminal.db');

    const updated = settings.update({
      terminal: { ...DEFAULT_SETTINGS.terminal, lineHeight: 1.6, fontFamily: '3270 Nerd Font' },
    }).terminal;
    expect(updated.lineHeight).toBe(1.6);
    expect(updated.fontFamily).toBe("'3270 Nerd Font'");
    db.close();
  });

  it('upgrades a legacy row whose line height xterm would reject', () => {
    const { db, settings } = openSettings('legacy-terminal.db');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({
        disabledHarnesses: ['fake'],
        customCommand: 'agent',
        terminal: { ...DEFAULT_SETTINGS.terminal, lineHeight: 0.9, fontFamily: 'Fira Code' },
      }),
    );

    // The rest of the row survives: only the rejected field is repaired.
    const loaded = settings.get();
    expect(loaded.disabledHarnesses).toEqual(['fake']);
    expect(loaded.customCommand).toBe('agent');
    expect(loaded.terminal.lineHeight).toBe(1);
    expect(loaded.terminal.fontFamily).toBe("'Fira Code'");
    db.close();
  });

  it('keeps an unset or empty font family usable', () => {
    const { db, settings } = openSettings('empty-font.db');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({
        disabledHarnesses: [],
        customCommand: 'agent',
        terminal: { ...DEFAULT_SETTINGS.terminal, fontFamily: '  ' },
      }),
    );

    const loaded = settings.get();
    expect(loaded.customCommand).toBe('agent');
    expect(loaded.terminal.fontFamily).toBe(DEFAULT_SETTINGS.terminal.fontFamily);
    db.close();
  });

  it('caches the row and hands out a clone a caller may mutate', () => {
    const { db, settings } = openSettings('cache.db');

    const first = settings.get();
    expect(settings.get()).toEqual(first);

    // Mutating a returned row must not reach the cache or the next caller.
    first.customCommand = 'tampered';
    first.disabledHarnesses.push('claude');
    first.harnessArgs.claude = '--model opus';
    first.terminal.fontSize = 30;
    first.terminal.colorOverrides = { background: '#000000' };
    first.diffAppearance.fontSize = 30;

    const second = settings.get();
    expect(second.customCommand).toBe('');
    expect(second.disabledHarnesses).toEqual([]);
    expect(second.harnessArgs).toEqual({});
    expect(second.terminal.fontSize).toBe(DEFAULT_SETTINGS.terminal.fontSize);
    expect(second.terminal).not.toHaveProperty('colorOverrides');
    expect(second.diffAppearance).toEqual(DEFAULT_SETTINGS.diffAppearance);
    // A cached read is still the same value, not the same object.
    expect(settings.get()).not.toBe(settings.get());
    db.close();
  });

  it('returns a clone from update and re-reads after a direct row write', () => {
    const { db, settings } = openSettings('cache-update.db');
    const updated = settings.update({
      customCommand: 'agent',
      disabledHarnesses: ['fake'],
      harnessArgs: { claude: '--model opus' },
    });
    expect(settings.get()).toMatchObject({ customCommand: 'agent', disabledHarnesses: ['fake'] });

    // The row `update()` returned is a copy: it cannot corrupt the cache.
    updated.disabledHarnesses.push('codex');
    updated.harnessArgs.codex = '--fast';
    expect(settings.get().disabledHarnesses).toEqual(['fake']);
    expect(settings.get().harnessArgs).toEqual({ claude: '--model opus' });

    // A write that bypasses the service is still seen: the row changed, so
    // the cached copy is dropped instead of answered from memory.
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ disabledHarnesses: ['claude'], customCommand: 'other' }),
      'app',
    );
    expect(settings.get()).toMatchObject({ customCommand: 'other', disabledHarnesses: ['claude'] });

    // The same holds for a row removed behind the service's back.
    db.prepare('DELETE FROM settings WHERE key = ?').run('app');
    expect(settings.get()).toEqual(DEFAULT_SETTINGS);
    db.close();
  });

  it('invalidates on demand and keeps serving the row', () => {
    const { db, settings } = openSettings('cache-invalidate.db');
    settings.update({ customCommand: 'agent' });
    settings.invalidate();
    expect(settings.get().customCommand).toBe('agent');
    expect(settings.update({ customCommand: '' }).customCommand).toBe('');
    db.close();
  });

  it('does not hand the default settings object to a caller', () => {
    const { db, settings } = openSettings('cache-defaults.db');
    const loaded = settings.get();
    expect(loaded).toEqual(DEFAULT_SETTINGS);
    loaded.terminal.cursorBlink = !DEFAULT_SETTINGS.terminal.cursorBlink;
    expect(settings.get().terminal.cursorBlink).toBe(DEFAULT_SETTINGS.terminal.cursorBlink);
    db.close();
  });

  it('rejects unknown harness ids', () => {
    const { db, settings } = openSettings('invalid.db');
    expect(() => settings.update({ disabledHarnesses: ['nope' as 'claude'] })).toThrow();
    db.close();
  });

  it('stores the UI theme id and drops it again when cleared', () => {
    const { db, settings } = openSettings('ui-theme-id.db');
    expect(settings.get()).not.toHaveProperty('uiThemeId');

    expect(settings.update({ uiThemeId: '  demo/midnight  ' }).uiThemeId).toBe('demo/midnight');
    expect(settings.get().uiThemeId).toBe('demo/midnight');
    // An unrelated patch keeps it.
    expect(settings.update({ customCommand: 'agent' }).uiThemeId).toBe('demo/midnight');

    // Clearing removes the key instead of storing null or an empty string.
    const cleared = settings.update({ uiThemeId: null });
    expect(cleared).not.toHaveProperty('uiThemeId');
    expect(settings.get()).not.toHaveProperty('uiThemeId');
    db.close();
  });

  it('stores the terminal theme id and the link switch', () => {
    const { db, settings } = openSettings('terminal-theme.db');
    const defaults = DEFAULT_SETTINGS.terminal;
    expect(settings.get().terminal).not.toHaveProperty('themeId');
    expect(settings.get().terminal).not.toHaveProperty('linkToUiTheme');

    const updated = settings.update({
      terminal: { ...defaults, themeId: '  demo/midnight  ', linkToUiTheme: true },
    });
    expect(updated.terminal).toMatchObject({ themeId: 'demo/midnight', linkToUiTheme: true });
    expect(settings.get().terminal).toMatchObject({
      themeId: 'demo/midnight',
      linkToUiTheme: true,
    });

    // Clearing both returns the terminal object to its default shape.
    const cleared = settings.update({ terminal: { ...defaults, themeId: null } });
    expect(cleared.terminal).not.toHaveProperty('themeId');
    expect(cleared.terminal).not.toHaveProperty('linkToUiTheme');
    expect(settings.get().terminal).toEqual(DEFAULT_SETTINGS.terminal);
    db.close();
  });

  it('drops unusable theme ids from a legacy row instead of the whole row', () => {
    const { db, settings } = openSettings('legacy-theme-id.db');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({
        disabledHarnesses: ['fake'],
        customCommand: 'agent',
        uiThemeId: 42,
        terminal: { ...DEFAULT_SETTINGS.terminal, themeId: '   ', linkToUiTheme: 'yes' },
      }),
    );

    const loaded = settings.get();
    expect(loaded.customCommand).toBe('agent');
    expect(loaded.disabledHarnesses).toEqual(['fake']);
    expect(loaded).not.toHaveProperty('uiThemeId');
    expect(loaded.terminal).not.toHaveProperty('themeId');
    expect(loaded.terminal).not.toHaveProperty('linkToUiTheme');
    db.close();
  });

  it('stores the terminal colour overrides and drops them again when cleared', () => {
    const { db, settings } = openSettings('terminal-colors.db');
    const defaults = DEFAULT_SETTINGS.terminal;
    expect(settings.get().terminal).not.toHaveProperty('colorOverrides');

    const overrides = {
      background: '#101010',
      foreground: '#f0f0f0',
      selectionBackground: 'rgba(1, 2, 3, 0.4)',
      cursor: '#ff0000',
    };
    const updated = settings.update({ terminal: { ...defaults, colorOverrides: overrides } });
    expect(updated.terminal.colorOverrides).toEqual(overrides);
    expect(settings.get().terminal.colorOverrides).toEqual(overrides);

    // A partial set keeps only the keys the user actually set.
    expect(
      settings.update({
        terminal: { ...defaults, colorOverrides: { background: '#202020', cursor: '#00ff00' } },
      }).terminal.colorOverrides,
    ).toEqual({ background: '#202020', cursor: '#00ff00' });

    // An unrelated patch keeps them.
    expect(settings.update({ customCommand: 'agent' }).terminal.colorOverrides).toEqual({
      background: '#202020',
      cursor: '#00ff00',
    });

    // Clearing removes the key instead of storing an empty object.
    const cleared = settings.update({ terminal: { ...defaults, colorOverrides: {} } });
    expect(cleared.terminal).not.toHaveProperty('colorOverrides');
    expect(settings.get().terminal).not.toHaveProperty('colorOverrides');
    expect(settings.get().terminal).toEqual(DEFAULT_SETTINGS.terminal);

    // An all-undefined object is cleared as well.
    settings.update({ terminal: { ...defaults, colorOverrides: { background: '#101010' } } });
    const undefinedOnly = settings.update({
      terminal: {
        ...defaults,
        colorOverrides: {
          background: undefined,
          foreground: undefined,
          selectionBackground: undefined,
          cursor: undefined,
        },
      },
    });
    expect(undefinedOnly.terminal).not.toHaveProperty('colorOverrides');
    db.close();
  });

  it('repairs unusable colour overrides in a legacy row without losing the rest', () => {
    const { db, settings } = openSettings('legacy-terminal-colors.db');
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'app',
      JSON.stringify({
        disabledHarnesses: ['fake'],
        customCommand: 'agent',
        terminal: {
          ...DEFAULT_SETTINGS.terminal,
          themeId: 'ubuntu',
          colorOverrides: { background: 'url(evil)', foreground: '#fafafa', red: '#ff0000' },
        },
      }),
    );

    // Only the safe, known keys survive; everything else in the row is kept.
    const loaded = settings.get();
    expect(loaded.customCommand).toBe('agent');
    expect(loaded.disabledHarnesses).toEqual(['fake']);
    expect(loaded.terminal.themeId).toBe('ubuntu');
    expect(loaded.terminal.colorOverrides).toEqual({ foreground: '#fafafa' });

    // A non-object value is dropped, and the row still loads.
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({
        disabledHarnesses: ['fake'],
        customCommand: 'agent',
        terminal: { ...DEFAULT_SETTINGS.terminal, colorOverrides: 'bad' },
      }),
      'app',
    );
    const repaired = settings.get();
    expect(repaired.customCommand).toBe('agent');
    expect(repaired.disabledHarnesses).toEqual(['fake']);
    expect(repaired.terminal).not.toHaveProperty('colorOverrides');
    expect(repaired.terminal).toEqual(DEFAULT_SETTINGS.terminal);

    // An array or a wholly unsafe object is dropped as well.
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({
        disabledHarnesses: [],
        customCommand: 'agent',
        terminal: {
          ...DEFAULT_SETTINGS.terminal,
          colorOverrides: { background: 'var(--bg)', cursor: 'not a colour' },
        },
      }),
      'app',
    );
    expect(settings.get().terminal).not.toHaveProperty('colorOverrides');
    db.close();
  });
});

describe('terminal font family normalization', () => {
  it('quotes multi-word and punctuation-bearing family names', () => {
    expect(normalizeTerminalFontFamily('3270 Nerd Font')).toBe("'3270 Nerd Font'");
    expect(normalizeTerminalFontFamily('Terminus (TTF)')).toBe("'Terminus (TTF)'");
    expect(normalizeTerminalFontFamily('Fira Code')).toBe("'Fira Code'");
    expect(normalizeTerminalFontFamily('  Cascadia Code  ')).toBe("'Cascadia Code'");
  });

  it('keeps generic families and already quoted names as they are', () => {
    expect(normalizeTerminalFontFamily('monospace')).toBe('monospace');
    expect(normalizeTerminalFontFamily("'Cascadia Code'")).toBe("'Cascadia Code'");
    // Double quotes are valid CSS too, so they are left alone.
    expect(normalizeTerminalFontFamily('"JetBrains Mono", monospace')).toBe(
      '"JetBrains Mono", monospace',
    );
    expect(normalizeTerminalFontFamily('Consolas, ui-monospace, sans-serif')).toBe(
      'Consolas, ui-monospace, sans-serif',
    );
  });

  it('strips characters xterm would choke on and drops empty entries', () => {
    expect(normalizeTerminalFontFamily("'Cascadia Code';{}")).toBe("'Cascadia Code'");
    expect(normalizeTerminalFontFamily('Consolas,,  , monospace')).toBe('Consolas, monospace');
    expect(normalizeTerminalFontFamily("''")).toBe(DEFAULT_SETTINGS.terminal.fontFamily);
  });

  it('falls back to the default list when nothing usable is left', () => {
    expect(normalizeTerminalFontFamily('')).toBe(DEFAULT_SETTINGS.terminal.fontFamily);
    expect(normalizeTerminalFontFamily(' ;{} ')).toBe(DEFAULT_SETTINGS.terminal.fontFamily);
  });
});

describe('logging settings', () => {
  it('is off by default with the default file settings', () => {
    const { db, settings } = openSettings('logging-defaults.db');
    expect(settings.get().logging).toEqual({
      enabled: false,
      directory: '',
      maxFileSizeMb: 10,
      maxFiles: 5,
      verbose: false,
    });
    db.close();
  });

  it('saves, trims and returns a copy', () => {
    const { db, settings } = openSettings('logging-save.db');

    const updated = settings.update({
      logging: {
        enabled: true,
        directory: '  C:\\logs  ',
        maxFileSizeMb: 25,
        maxFiles: 3,
        verbose: true,
      },
    });
    expect(updated.logging).toEqual({
      enabled: true,
      directory: 'C:\\logs',
      maxFileSizeMb: 25,
      maxFiles: 3,
      verbose: true,
    });

    // A patch that omits the section keeps it.
    expect(settings.update({ customCommand: 'agent' }).logging).toEqual(updated.logging);

    // Mutating the object handed out does not reach the next read.
    const first = settings.get();
    first.logging.enabled = false;
    first.logging.maxFiles = 1;
    expect(settings.get().logging).toEqual(updated.logging);
    db.close();
  });

  it('refuses values outside the allowed range', () => {
    const { db, settings } = openSettings('logging-range.db');
    settings.update({
      logging: {
        enabled: true,
        directory: 'C:\\logs',
        maxFileSizeMb: 25,
        maxFiles: 3,
        verbose: true,
      },
    });

    expect(() =>
      settings.update({ logging: { ...DEFAULT_LOGGING_SETTINGS, maxFileSizeMb: 0 } }),
    ).toThrow();
    expect(() =>
      settings.update({ logging: { ...DEFAULT_LOGGING_SETTINGS, maxFiles: 51 } }),
    ).toThrow();

    // The stored row survives a rejected patch.
    expect(settings.get().logging).toEqual({
      enabled: true,
      directory: 'C:\\logs',
      maxFileSizeMb: 25,
      maxFiles: 3,
      verbose: true,
    });
    db.close();
  });
});

describe('settings-aware harness registry', () => {
  const state: Pick<
    AppSettings,
    'disabledHarnesses' | 'customCommand' | 'harnessArgs' | 'shellCommand' | 'customShells'
  > = {
    disabledHarnesses: [],
    customCommand: '',
    harnessArgs: {},
    shellCommand: '',
    customShells: [],
  };
  const registry = new HarnessRegistry({
    fakeHarnessScript,
    getSettings: () => state,
  });

  it('hides the fake harness unless it is enabled for tests', () => {
    const enabled = process.env.NEST_ENABLE_FAKE_HARNESS;
    const sessionDir = process.env.NEST_FAKE_SESSION_DIR;
    delete process.env.NEST_ENABLE_FAKE_HARNESS;
    delete process.env.NEST_FAKE_SESSION_DIR;

    try {
      expect(
        registry.list({ includeDisabled: true }).some((profile) => profile.id === 'fake'),
      ).toBe(false);
      expect(registry.get('fake', { allowDisabled: true }).id).toBe('fake');
    } finally {
      if (enabled === undefined) delete process.env.NEST_ENABLE_FAKE_HARNESS;
      else process.env.NEST_ENABLE_FAKE_HARNESS = enabled;
      if (sessionDir === undefined) delete process.env.NEST_FAKE_SESSION_DIR;
      else process.env.NEST_FAKE_SESSION_DIR = sessionDir;
    }
  });

  it('hides disabled profiles but keeps them for settings and resume', () => {
    state.disabledHarnesses = ['fake'];
    expect(registry.list().some((profile) => profile.id === 'fake')).toBe(false);
    expect(registry.list({ includeDisabled: true }).some((profile) => profile.id === 'fake')).toBe(
      true,
    );

    expect(() => registry.get('fake')).toThrow(/disabled in Settings/);
    expect(registry.get('fake', { allowDisabled: true }).id).toBe('fake');
    state.disabledHarnesses = [];
  });

  it('updates the custom profile from settings without recreating the registry', () => {
    expect(registry.list().some((profile) => profile.id === 'custom')).toBe(false);

    state.customCommand = process.execPath;
    const profile = registry.list().find((candidate) => candidate.id === 'custom');
    expect(profile?.command).toBe(process.execPath);
    expect(profile?.available).toBe(true);
    expect(profile?.source).toBe('custom');

    state.customCommand = '';
    expect(registry.list().some((candidate) => candidate.id === 'custom')).toBe(false);
  });

  it('appends launch arguments from settings and overrides the shell command', () => {
    state.harnessArgs = { claude: '--model "gpt 4"' };
    const claude = registry.list().find((profile) => profile.id === 'claude');
    expect(claude?.args).toEqual(['--model', 'gpt 4']);

    state.shellCommand = process.execPath;
    const shell = registry.list().find((profile) => profile.id === 'shell');
    expect(shell?.command).toBe(process.execPath);
    expect(shell?.available).toBe(true);

    state.harnessArgs = {};
    state.shellCommand = '';
  });

  it('caches PATH lookups until invalidated', () => {
    const ghost = path.join(tempRoot, 'ghost-agent.exe');
    state.customCommand = ghost;

    const before = () => registry.list().find((candidate) => candidate.id === 'custom');
    expect(before()?.available).toBe(false);

    writeFileSync(ghost, '', 'utf8');
    expect(before()?.available).toBe(false);

    registry.invalidate();
    expect(before()?.available).toBe(true);
    state.customCommand = '';
  });
});
