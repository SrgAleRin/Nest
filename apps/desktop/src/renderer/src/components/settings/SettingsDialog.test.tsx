import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import {
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_LOGGING_SETTINGS,
  DEFAULT_STATUS_PALETTE,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_UI_ACCENT,
  isSafeColor,
  listAvailableThemeOptions,
  listTerminalColorSchemes,
  resolveAppearanceStatusPalette,
  resolveTerminalPalette,
  type AppInfo,
  type AppSettings,
  type BundledExtension,
  type CustomShell,
  type ExtensionRecord,
  type HarnessProfile,
  type NestClient,
  type TerminalPreferences,
  type UpdateStatus,
} from '@nest/shared';
import { AppearanceSection } from './AppearanceSection';
import {
  withStatusColor,
  withStatusPreset,
  GIT_LABEL_SLOTS,
  SESSION_STATUS_SLOTS,
} from './StatusPaletteControl';
import { DiffSection } from './DiffSection';
import { ExtensionsSection, describeCapabilities } from './ExtensionsSection';
import { HarnessesSection } from './HarnessesSection';
import { LoggingSection } from './LoggingSection';
import { TerminalSection } from './TerminalSection';
import {
  cleanOverridePatch,
  hasAnyColorOverride,
  parseColorAlpha,
  placeSchemePopover,
  toHexForColorInput,
  withAlpha,
} from './TerminalColorsControl';
import { UpdatesSection, updateTitle } from './UpdatesSection';
import { WorkspaceSection } from './WorkspaceSection';
import {
  harnessEnvPatch,
  isSettingsDirty,
  matchSettingsCategories,
  settingsCategoryMeta,
  settingsFingerprint,
  SETTINGS_CATEGORIES,
} from './types';
import { SettingsDialog, describeCapabilities as dialogCapabilities } from '../SettingsDialog';

const client = {
  invoke: () => new Promise(() => {}),
  on: () => () => {},
} as unknown as NestClient;

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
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
    uiFontSize: 13,
    uiTheme: 'dark',
    uiThemeId: null,
    uiFontFamily: '',
    uiAccent: DEFAULT_UI_ACCENT,
    statusPalette: DEFAULT_STATUS_PALETTE,
    logging: DEFAULT_LOGGING_SETTINGS,
    ...overrides,
  };
}

function profile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'fake',
    label: 'Fake harness',
    description: 'A harness the tests can launch.',
    command: 'fake-harness',
    args: [],
    resumeArgs: [],
    available: true,
    source: 'builtin',
    ...overrides,
  };
}

function extension(overrides: Partial<ExtensionRecord> = {}): ExtensionRecord {
  return {
    id: 'demo-plugin',
    name: 'Demo Plugin',
    version: '1.0.0',
    description: 'A demo sandbox plugin.',
    publisher: null,
    license: null,
    execution: 'sandbox',
    engineRange: '*',
    enabled: false,
    status: 'awaiting_consent',
    error: null,
    sourcePath: null,
    installedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    themes: [],
    pluginApi: 1,
    capabilities: [{ kind: 'storage:own' }],
    consentGranted: false,
    panels: [],
    commands: [],
    statusBarItems: [],
    settingsSchema: [],
    runtimeError: null,
    ...overrides,
  };
}

const appInfo: AppInfo = {
  version: '0.15.0',
  electron: '45.5.0',
  platform: 'win32',
  profile: 'default',
  userData: 'D:/nest/user-data',
  dbPath: 'D:/nest/nest.db',
  worktreesRoot: 'D:/nest/worktrees',
  defaultWorktreesRoot: 'D:/nest/worktrees',
};

const updateStatus: UpdateStatus = {
  state: 'available',
  currentVersion: '0.15.0',
  enabled: true,
  feedUrl: 'https://updates.example.com/nest/',
  availableVersion: '0.16.0',
  percent: null,
  message: null,
  checkedAt: '2026-01-01T00:00:00.000Z',
};

/** The static markup of one section, exactly what the pane would paint. */
function html(node: ReactNode): string {
  return renderToStaticMarkup(node);
}

interface ElementLike {
  props: Record<string, unknown>;
  type: unknown;
}

/** Every element of a hook-free component's tree, for reaching its handlers. */
function elements(node: unknown, found: ElementLike[] = []): ElementLike[] {
  if (node === null || typeof node !== 'object') return found;
  if (Array.isArray(node)) {
    for (const child of node) elements(child, found);
    return found;
  }
  const element = node as ElementLike;
  found.push(element);
  elements(element.props.children, found);
  return found;
}

const noop = (): void => undefined;

function bundled(overrides: Partial<BundledExtension> = {}): BundledExtension {
  return {
    id: 'system-monitor',
    name: 'System Monitor',
    version: '0.1.0',
    description: 'Live CPU and memory meters.',
    execution: 'sandbox',
    capabilities: [{ kind: 'system:metrics' }],
    installedVersion: null,
    updateAvailable: false,
    ...overrides,
  };
}

describe('matchSettingsCategories', () => {
  it('returns every category for an empty or blank query', () => {
    expect(matchSettingsCategories('')).toEqual(SETTINGS_CATEGORIES.map((entry) => entry.id));
    expect(matchSettingsCategories('   ')).toEqual(SETTINGS_CATEGORIES.map((entry) => entry.id));
  });

  it('matches a font query against every pane that carries a font picker', () => {
    expect(matchSettingsCategories('font')).toEqual(['appearance', 'terminal', 'diff']);
    expect(matchSettingsCategories('font size')).toEqual(['appearance', 'terminal', 'diff']);
  });

  it('matches the readability words of the appearance pane', () => {
    expect(matchSettingsCategories('text size')).toEqual(['appearance']);
    expect(matchSettingsCategories('readability')).toEqual(['appearance']);
  });

  it('matches the status palette words of the appearance pane', () => {
    expect(matchSettingsCategories('status colours')).toEqual(['appearance']);
    expect(matchSettingsCategories('traffic light')).toEqual(['appearance']);
    expect(matchSettingsCategories('git labels')).toEqual(['appearance']);
  });

  it('matches workspace words', () => {
    expect(matchSettingsCategories('worktree')).toEqual(['workspace']);
    expect(matchSettingsCategories('.env')).toEqual(['workspace']);
    expect(matchSettingsCategories('worktree root')).toEqual(['workspace']);
  });

  it('matches harness names and harness words', () => {
    expect(matchSettingsCategories('claude')).toEqual(['harnesses']);
    expect(matchSettingsCategories('launch arguments')).toEqual(['harnesses']);
  });

  it('matches every built-in harness id and its model family', () => {
    for (const id of ['pi', 'dsh', 'zcode', 'deepseek', 'codex', 'opencode', 'qwen', 'copilot']) {
      expect(matchSettingsCategories(id)).toEqual(['harnesses']);
    }
  });

  it('matches the remaining categories by their own words', () => {
    expect(matchSettingsCategories('update')).toEqual(['updates']);
    expect(matchSettingsCategories('plugin')).toEqual(['extensions']);
    expect(matchSettingsCategories('cursor')).toEqual(['terminal']);
    expect(matchSettingsCategories('diff')).toEqual(['diff']);
    expect(matchSettingsCategories('accent')).toEqual(['appearance']);
  });

  it('returns nothing for an unknown query', () => {
    expect(matchSettingsCategories('zzz-nothing-here')).toEqual([]);
  });

  it('combines words across a category index', () => {
    expect(matchSettingsCategories('terminal cursor')).toEqual(['terminal']);
    expect(matchSettingsCategories('terminal worktree')).toEqual([]);
  });

  it('finds the terminal pane through its colour scheme words', () => {
    expect(matchSettingsCategories('background')).toEqual(['terminal']);
    expect(matchSettingsCategories('color scheme')).toContain('terminal');
    expect(matchSettingsCategories('colour scheme')).toContain('terminal');
    expect(matchSettingsCategories('selection background')).toEqual(['terminal']);
    expect(matchSettingsCategories('custom colour')).toEqual(['terminal']);
    expect(matchSettingsCategories('overrides')).toEqual(['terminal']);
  });

  it('exposes metadata for every category id', () => {
    for (const category of SETTINGS_CATEGORIES) {
      expect(settingsCategoryMeta(category.id)).toBe(category);
      expect(category.label.length).toBeGreaterThan(0);
      expect(category.keywords.length).toBeGreaterThan(0);
    }
  });

  it('finds the Logs category by its words', () => {
    expect(matchSettingsCategories('logs')).toContain('logs');
    expect(matchSettingsCategories('rotate')).toContain('logs');
    expect(matchSettingsCategories('diagnostics')).toContain('logs');
    expect(matchSettingsCategories('zzz')).not.toContain('logs');
  });
});

describe('isSettingsDirty', () => {
  it('is clean without a baseline, and clean against an identical baseline', () => {
    const baseline = settings();
    expect(isSettingsDirty(null, baseline)).toBe(false);
    expect(isSettingsDirty(baseline, settings())).toBe(false);
  });

  it('does not count empty harness arguments as a change', () => {
    expect(
      isSettingsDirty(settings(), settings({ harnessArgs: { fake: '   ', custom: '' } })),
    ).toBe(false);
  });

  it('ignores a junk-only environment block and sees a real assignment', () => {
    const baseline = settings();
    const junk = settings({ harnessEnv: { fake: '\n  # comment\nNO_EQUALS\n2BAD=x\n' } });
    const real = settings({ harnessEnv: { fake: 'SSL_CERT_FILE=/tmp/ca.pem' } });

    expect(isSettingsDirty(baseline, junk)).toBe(false);
    expect(settingsFingerprint(junk)).toBe(settingsFingerprint(baseline));
    expect(isSettingsDirty(baseline, real)).toBe(true);
    // Clearing a loaded real assignment is a dirty edit, not a return to clean.
    expect(isSettingsDirty(real, baseline)).toBe(true);
    // A cleared or junk-only block against a clean baseline stays clean.
    expect(isSettingsDirty(junk, baseline)).toBe(false);
    expect(settingsFingerprint(junk)).toBe(settingsFingerprint(baseline));
    expect(isSettingsDirty(real, junk)).toBe(true);
  });

  it('treats removing a variable and emptying it as different edits', () => {
    const remove = settings({ harnessEnv: { fake: 'SSL_CERT_FILE=' } });
    const empty = settings({ harnessEnv: { fake: 'SSL_CERT_FILE=""' } });

    expect(settingsFingerprint(remove)).not.toBe(settingsFingerprint(empty));
    expect(isSettingsDirty(remove, empty)).toBe(true);
  });

  it('treats an absent theme id the same as a cleared one', () => {
    expect(
      isSettingsDirty(
        settings({ uiThemeId: undefined, terminal: { ...DEFAULT_TERMINAL_PREFERENCES } }),
        settings({
          uiThemeId: null,
          terminal: { ...DEFAULT_TERMINAL_PREFERENCES, themeId: null, linkToUiTheme: undefined },
        }),
      ),
    ).toBe(false);
  });

  it('detects appearance changes', () => {
    expect(isSettingsDirty(settings(), settings({ uiTheme: 'light' }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ uiThemeId: 'tokyo-night' }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ uiDensity: 1.2 }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ uiFontSize: 15 }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ uiFontFamily: 'Consolas' }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ uiAccent: '#2ac3de' }))).toBe(true);
    expect(
      isSettingsDirty(settings(), settings({ statusPalette: { preset: 'classic', colors: {} } })),
    ).toBe(true);
    expect(
      isSettingsDirty(
        settings(),
        settings({ statusPalette: { preset: 'accent', colors: { running: '#ff0000' } } }),
      ),
    ).toBe(true);
    expect(
      isSettingsDirty(settings(), settings({ statusPalette: { preset: 'accent', colors: {} } })),
    ).toBe(false);
  });

  it('detects terminal changes', () => {
    expect(
      isSettingsDirty(
        settings(),
        settings({ terminal: { ...DEFAULT_TERMINAL_PREFERENCES, fontSize: 15 } }),
      ),
    ).toBe(true);
    expect(isSettingsDirty(settings(), settings({ shellCommand: 'bash' }))).toBe(true);
  });

  it('ignores empty colour overrides and sees a real one', () => {
    const baseline = settings();
    const emptied = settings({
      terminal: { ...DEFAULT_TERMINAL_PREFERENCES, colorOverrides: {} },
    });
    const blank = settings({
      terminal: { ...DEFAULT_TERMINAL_PREFERENCES, colorOverrides: { foreground: '   ' } },
    });
    const cleared = settings({
      terminal: { ...DEFAULT_TERMINAL_PREFERENCES, colorOverrides: undefined },
    });
    const overridden = settings({
      terminal: {
        ...DEFAULT_TERMINAL_PREFERENCES,
        colorOverrides: { background: '#111111' },
      },
    });

    expect(isSettingsDirty(baseline, emptied)).toBe(false);
    expect(isSettingsDirty(baseline, blank)).toBe(false);
    expect(isSettingsDirty(baseline, cleared)).toBe(false);
    expect(isSettingsDirty(baseline, overridden)).toBe(true);
    // Clearing the last override returns the dialog to its clean state.
    expect(isSettingsDirty(overridden, emptied)).toBe(true);
    expect(settingsFingerprint(emptied)).toBe(settingsFingerprint(baseline));
    expect(settingsFingerprint(blank)).toBe(settingsFingerprint(baseline));
    expect(settingsFingerprint(overridden)).not.toBe(settingsFingerprint(baseline));
  });

  it('detects diff changes', () => {
    expect(
      isSettingsDirty(
        settings(),
        settings({ diffAppearance: { ...DEFAULT_DIFF_APPEARANCE, contrast: 'subtle' } }),
      ),
    ).toBe(true);
  });

  it('detects harness changes', () => {
    expect(isSettingsDirty(settings(), settings({ disabledHarnesses: ['fake'] }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ harnessArgs: { fake: '--demo' } }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ customCommand: 'node' }))).toBe(true);
    expect(
      isSettingsDirty(
        settings(),
        settings({
          customShells: [{ id: 'c1', label: 'Cmd', command: 'cmd.exe', args: '' }],
        }),
      ),
    ).toBe(true);
    expect(isSettingsDirty(settings(), settings({ newSessionDefault: 'fake' }))).toBe(true);
  });

  it('detects workspace changes', () => {
    expect(isSettingsDirty(settings(), settings({ worktreeRoot: 'D:/nest/worktrees' }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ copyEnvFiles: true }))).toBe(true);
  });

  it('detects update changes', () => {
    expect(isSettingsDirty(settings(), settings({ updateFeedUrl: 'https://x/y/' }))).toBe(true);
    expect(isSettingsDirty(settings(), settings({ updatesEnabled: false }))).toBe(true);
  });

  it('counts a changed logging section as dirty', () => {
    expect(
      isSettingsDirty(
        settings(),
        settings({ logging: { ...DEFAULT_LOGGING_SETTINGS, enabled: true } }),
      ),
    ).toBe(true);
  });

  it('fingerprints harness arguments order-independently', () => {
    const left = settings({ harnessArgs: { fake: '--a', custom: '--b' } });
    const right = settings({ harnessArgs: { custom: '--b', fake: '--a' } });
    expect(settingsFingerprint(left)).toBe(settingsFingerprint(right));
  });
});

describe('harnessEnvPatch', () => {
  it('normalizes each block and drops the ones that store nothing', () => {
    expect(
      harnessEnvPatch({
        fake: '  SSL_CERT_FILE=/ca.pem  ',
        claude: '   ',
        codex: '# only a comment\nNO_EQUALS',
      }),
    ).toEqual({ fake: 'SSL_CERT_FILE=/ca.pem' });
  });

  it('keeps the empty-value form through the save patch', () => {
    expect(harnessEnvPatch({ fake: 'NO_PROXY=""\nSSL_CERT_FILE=' })).toEqual({
      fake: 'NO_PROXY=""\nSSL_CERT_FILE=',
    });
    expect(harnessEnvPatch({ fake: "X=''" })).toEqual({ fake: 'X=""' });
  });
});

describe('describeCapabilities', () => {
  it('says none for an empty list', () => {
    expect(describeCapabilities([])).toBe('Permissions: none');
  });

  it('names the storage and settings kinds in words', () => {
    expect(describeCapabilities([{ kind: 'storage:own' }, { kind: 'settings:own' }])).toBe(
      'Permissions: own storage, own settings',
    );
  });

  it('names the system metrics kind in words', () => {
    expect(describeCapabilities([{ kind: 'system:metrics' }])).toBe('Permissions: system metrics');
  });

  it('lists the HTTPS hosts a network plugin asked for', () => {
    expect(
      describeCapabilities([
        { kind: 'net:https', hosts: ['api.example.com', 'cdn.example.com'] },
        { kind: 'notifications:show' },
      ]),
    ).toBe('Permissions: HTTPS: api.example.com, cdn.example.com, notifications');
  });
});

describe('status palette helpers', () => {
  it('keeps overrides when the preset changes', () => {
    const palette = { preset: 'accent' as const, colors: { running: '#ff0000' } };
    const next = withStatusPreset(palette, 'theme');
    expect(next).toEqual({ preset: 'theme', colors: { running: '#ff0000' } });
    expect(palette).toEqual({ preset: 'accent', colors: { running: '#ff0000' } });
  });

  it('normalizes colours and removes the key for undefined without mutating', () => {
    const palette = { preset: 'classic' as const, colors: { running: '#AABBCC' } };
    const trimmed = withStatusColor(palette, 'failed', '  #00FF00  ');
    expect(trimmed.colors).toEqual({ running: '#AABBCC', failed: '#00ff00' });
    const cleared = withStatusColor(trimmed, 'running', undefined);
    expect(cleared.colors).toEqual({ failed: '#00ff00' });
    expect('running' in cleared.colors).toBe(false);
    expect(palette.colors).toEqual({ running: '#AABBCC' });
    expect('failed' in palette.colors).toBe(false);
  });
});

describe('AppearanceSection', () => {
  const resolvedFor = (statusPalette = DEFAULT_STATUS_PALETTE) =>
    resolveAppearanceStatusPalette(
      { uiTheme: 'dark', uiThemeId: null, uiAccent: DEFAULT_UI_ACCENT, statusPalette },
      [],
    );

  it('renders the theme picker, density, font size, font and accent controls', () => {
    const markup = html(
      <AppearanceSection
        uiTheme="dark"
        uiThemeId={null}
        themeOptions={listAvailableThemeOptions([])}
        uiDensity={1}
        uiFontSize={13}
        uiFontFamily=""
        uiAccent={DEFAULT_UI_ACCENT}
        statusPalette={DEFAULT_STATUS_PALETTE}
        resolvedStatusPalette={resolvedFor()}
        onSelectBaseTheme={noop}
        onSelectThemePack={noop}
        onDensityChange={noop}
        onFontSizeChange={noop}
        onFontFamilyChange={noop}
        onAccentChange={noop}
        onStatusPaletteChange={noop}
      />,
    );
    expect(markup).toContain('>Dark<');
    expect(markup).toContain('>Dim<');
    expect(markup).toContain('>Light<');
    expect(markup).toContain('Theme pack');
    expect(markup).toContain('Base scheme (Dark)');
    expect(markup).toContain('Tokyo Night');
    expect(markup).toContain('UI density');
    expect(markup).toContain('100%');
    expect(markup).toContain('UI font size');
    expect(markup).toContain('aria-label="UI font size"');
    expect(markup).toContain('13px');
    expect(markup).toContain('13px is the default');
    expect(markup).toContain('UI font');
    expect(markup).toContain('Accent colour');
    expect(markup).toContain('accent-swatch active');
    // The reset link only appears once a preset replaced the theme accent.
    expect(markup).not.toContain('Use theme accent');
  });

  it('offers the accent reset for a custom accent', () => {
    const markup = html(
      <AppearanceSection
        uiTheme="light"
        uiThemeId="tokyo-night"
        themeOptions={listAvailableThemeOptions([])}
        uiDensity={1.2}
        uiFontSize={15}
        uiFontFamily="Consolas"
        uiAccent="#2ac3de"
        statusPalette={DEFAULT_STATUS_PALETTE}
        resolvedStatusPalette={resolvedFor()}
        onSelectBaseTheme={noop}
        onSelectThemePack={noop}
        onDensityChange={noop}
        onFontSizeChange={noop}
        onFontFamilyChange={noop}
        onAccentChange={noop}
        onStatusPaletteChange={noop}
      />,
    );
    expect(markup).toContain('Use theme accent');
    expect(markup).toContain('120%');
    expect(markup).toContain('15px');
    expect(markup).toContain('value="tokyo-night" selected');
  });

  it('renders the status colours group with a preset picker and every slot', () => {
    const markup = html(
      <AppearanceSection
        uiTheme="dark"
        uiThemeId={null}
        themeOptions={listAvailableThemeOptions([])}
        uiDensity={1}
        uiFontSize={13}
        uiFontFamily=""
        uiAccent={DEFAULT_UI_ACCENT}
        statusPalette={DEFAULT_STATUS_PALETTE}
        resolvedStatusPalette={resolvedFor()}
        onSelectBaseTheme={noop}
        onSelectThemePack={noop}
        onDensityChange={noop}
        onFontSizeChange={noop}
        onFontFamilyChange={noop}
        onAccentChange={noop}
        onStatusPaletteChange={noop}
      />,
    );
    expect(markup).toContain('Status colours');
    expect(markup).toContain('Follow accent');
    expect(markup).toContain('Theme palette');
    expect(markup).toContain('Traffic light');
    expect(markup).toContain('aria-label="Status palette"');
    expect(markup).toContain('aria-label="Session status colours"');
    expect(markup).toContain('aria-label="Git label colours"');
    for (const { label } of [...SESSION_STATUS_SLOTS, ...GIT_LABEL_SLOTS]) {
      expect(markup).toContain(`>${label}<`);
    }
    expect(markup).not.toContain('Reset ');
  });

  it('offers a reset for an overridden status colour', () => {
    const palette = { preset: 'accent' as const, colors: { running: '#ff0000' } };
    const markup = html(
      <AppearanceSection
        uiTheme="dark"
        uiThemeId={null}
        themeOptions={listAvailableThemeOptions([])}
        uiDensity={1}
        uiFontSize={13}
        uiFontFamily=""
        uiAccent={DEFAULT_UI_ACCENT}
        statusPalette={palette}
        resolvedStatusPalette={resolvedFor(palette)}
        onSelectBaseTheme={noop}
        onSelectThemePack={noop}
        onDensityChange={noop}
        onFontSizeChange={noop}
        onFontFamilyChange={noop}
        onAccentChange={noop}
        onStatusPaletteChange={noop}
      />,
    );
    expect(markup).toContain('aria-label="Reset Running colour"');
    expect(markup).toContain('value="#ff0000"');
  });
});

describe('TerminalSection', () => {
  const schemes = listTerminalColorSchemes([]);
  const basePalette = resolveTerminalPalette(
    { ...DEFAULT_TERMINAL_PREFERENCES, colorOverrides: undefined },
    'dark',
    null,
    [],
  );

  function section(
    terminal: TerminalPreferences,
    previewPalette = basePalette,
    fallbackPalette = basePalette,
    customShells: CustomShell[] = [],
  ): string {
    return html(
      <TerminalSection
        terminal={terminal}
        shellCommand=""
        customShells={customShells}
        previewPalette={previewPalette}
        basePalette={fallbackPalette}
        schemes={schemes}
        onTerminalChange={noop}
        onSelectScheme={noop}
        onOverridesChange={noop}
        onResetScheme={noop}
        onShellCommandChange={noop}
        onCustomShellsChange={noop}
      />,
    );
  }

  it('renders the font, geometry, colour scheme, cursor and shell controls', () => {
    const markup = section({ ...DEFAULT_TERMINAL_PREFERENCES });
    expect(markup).toContain('Terminal font');
    expect(markup).toContain('Font size');
    expect(markup).toContain('Line height');
    expect(markup).toContain('Scrollback');
    expect(markup).toContain('Colours and cursor');
    expect(markup).toContain('Color scheme');
    expect(markup).toContain('>Cursor<');
    expect(markup).toContain('Match app theme colours');
    expect(markup).toContain('Blinking cursor');
    expect(markup).toContain('Shell command');
    // The old single-row select and its tiny preview are gone.
    expect(markup).not.toContain('>Colours<');
    expect(markup).not.toContain('>Preview<');
  });

  it('lists custom shell rows with name, command and arguments', () => {
    const markup = section({ ...DEFAULT_TERMINAL_PREFERENCES }, basePalette, basePalette, [
      { id: 'work', label: 'PowerShell (work)', command: 'pwsh', args: '-NoLogo' },
    ]);
    expect(markup).toContain('Custom shells');
    expect(markup).toContain('PowerShell (work)');
    expect(markup).toContain('pwsh');
    expect(markup).toContain('-NoLogo');
    expect(markup).toContain('Add shell');
    expect(markup).toContain('aria-label="Custom shell 1 name"');
    expect(markup).toContain('aria-label="Custom shell 1 command"');
    expect(markup).toContain('aria-label="Custom shell 1 arguments"');
  });

  it('paints the rich multi-line preview from the resolved palette', () => {
    const markup = section({ ...DEFAULT_TERMINAL_PREFERENCES });
    expect(markup).toContain('terminal-preview terminal-preview-rich');
    expect(markup).toContain('data-testid="terminal-color-preview"');
    expect(markup).toContain('Nest Terminal');
    expect(markup).toContain('git diff -w');
    expect(markup).toContain('@@ -1 +1 @@');
    expect(markup).toContain('Selected text');
    expect(markup).toContain('terminal-preview-cursor is-block is-blinking');
    expect(markup).toContain('background:#080a0e');
    expect(markup).toContain('terminal-preview-selection');
    expect(markup).toContain('rgba(122, 162, 247, 0.25)');
  });

  it('shows the current scheme in the combobox with its 2x8 ANSI swatches', () => {
    const markup = section({ ...DEFAULT_TERMINAL_PREFERENCES });
    expect(markup).toContain('role="combobox"');
    expect(markup).toContain('aria-label="Color scheme"');
    expect(markup).toContain('aria-haspopup="listbox"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('Nest Dark');
    expect(markup).toContain('terminal-swatch-strip');
    for (const slot of ['black', 'white', 'brightBlack', 'brightWhite']) {
      expect(markup).toContain(`data-ansi-slot="${slot}"`);
    }
    expect(markup).toContain('aria-label="Toggle colour overrides"');
    expect(markup).toContain('data-testid="terminal-overrides-toggle"');
    // Nothing is overridden yet, so the override panel stays collapsed.
    expect(markup).not.toContain('terminal-overrides-panel');
  });

  it('matches the app theme when the terminal is linked to it', () => {
    const markup = section({ ...DEFAULT_TERMINAL_PREFERENCES, linkToUiTheme: true });
    expect(markup).toContain('Matched to app theme');
    expect(markup).toContain('disabled=""');
    // Overrides still work on top of the matched theme.
    expect(markup).toContain('aria-label="Toggle colour overrides"');
  });

  it('offers a scheme reset once the scheme left the built-in default', () => {
    const markup = section({ ...DEFAULT_TERMINAL_PREFERENCES, themeId: 'one-half-dark' });
    expect(markup).toContain('One Half Dark');
    expect(markup).toContain('terminal-scheme-reset');
  });

  it('opens the four override rows when an override is set', () => {
    const terminal: TerminalPreferences = {
      ...DEFAULT_TERMINAL_PREFERENCES,
      colorOverrides: { background: '#111111', cursor: '#ff0000' },
    };
    const markup = section(terminal, resolveTerminalPalette(terminal, 'dark', null, []));
    expect(markup).toContain('data-testid="terminal-overrides-panel"');
    for (const label of ['Foreground', 'Background', 'Selection background', 'Cursor colour']) {
      expect(markup).toContain(`<span class="terminal-override-label">${label}</span>`);
    }
    expect(markup).toContain('aria-label="Background colour picker"');
    expect(markup).toContain('aria-label="Foreground colour value"');
    expect(markup).toContain('aria-label="Reset Background"');
    expect(markup).toContain('aria-label="Reset Cursor colour"');
    // Only the overridden rows offer a reset.
    expect(markup).not.toContain('aria-label="Reset Foreground"');
    expect(markup).not.toContain('aria-label="Reset Selection background"');
    expect(markup).toContain('aria-label="Selection background opacity"');
    expect(markup).toContain('value="#111111"');
    expect(markup).toContain('value="#ff0000"');
    expect(markup).toContain('background:#111111');
  });

  it('hints that overrides layer over the matched app theme', () => {
    const terminal: TerminalPreferences = {
      ...DEFAULT_TERMINAL_PREFERENCES,
      linkToUiTheme: true,
      colorOverrides: { cursor: '#ff0000', selectionBackground: 'rgba(122, 162, 247, 0.3)' },
    };
    const markup = section(terminal, resolveTerminalPalette(terminal, 'dark', null, []));
    expect(markup).toContain('Overrides apply on top of the matched app theme.');
    expect(markup).toContain('Matched to app theme');
    expect(markup).toContain('data-testid="terminal-overrides-panel"');
    for (const label of ['Foreground', 'Background', 'Selection background', 'Cursor colour']) {
      expect(markup).toContain(`<span class="terminal-override-label">${label}</span>`);
    }
    expect(markup).toContain('aria-label="Reset Cursor colour"');
    expect(markup).toContain('aria-label="Reset Selection background"');
    expect(markup).toContain('30%');
  });

  it('falls back to the scheme blue for a missing selection colour', () => {
    const withoutSelection = { ...basePalette };
    delete withoutSelection.selectionBackground;
    const terminal: TerminalPreferences = {
      ...DEFAULT_TERMINAL_PREFERENCES,
      colorOverrides: { cursor: '#ff0000' },
    };
    const markup = section(
      terminal,
      resolveTerminalPalette(terminal, 'dark', null, []),
      withoutSelection,
    );
    const start = markup.indexOf('data-override-key="selectionBackground"');
    const end = markup.indexOf('data-override-key="cursor"');
    const selectionRow = markup.slice(start, end);
    // The scheme's own selection wash, its accent, and only then the foreground.
    expect(selectionRow).toContain('placeholder="#7aa2f7"');
    expect(selectionRow).not.toContain('placeholder="#080a0e"');
  });

  it('renders a percent readout for the selection opacity slider', () => {
    const markup = section({
      ...DEFAULT_TERMINAL_PREFERENCES,
      colorOverrides: { selectionBackground: 'rgba(122, 162, 247, 0.25)' },
    });
    expect(markup).toContain('aria-label="Selection background opacity"');
    expect(markup).toContain('min="0.1"');
    expect(markup).toContain('max="1"');
    expect(markup).toContain('step="0.05"');
    expect(markup).toContain('25%');
  });
});

describe('TerminalColorsControl helpers', () => {
  it('converts every palette colour shape into a colour input hex', () => {
    expect(toHexForColorInput('#abc', '#000000')).toBe('#aabbcc');
    expect(toHexForColorInput('#112233', '#000000')).toBe('#112233');
    expect(toHexForColorInput('#11223380', '#000000')).toBe('#112233');
    expect(toHexForColorInput('rgba(122, 162, 247, 0.25)', '#000000')).toBe('#7aa2f7');
    expect(toHexForColorInput('rgb(255, 16, 8)', '#000000')).toBe('#ff1008');
    expect(toHexForColorInput('rgb(100% 50% 0%)', '#000000')).toBe('#ff8000');
    expect(toHexForColorInput('not a colour', '#123456')).toBe('#123456');
    expect(toHexForColorInput(undefined, '#ABCDEF')).toBe('#abcdef');
    expect(toHexForColorInput('   ', '#123456')).toBe('#123456');
  });

  it('reads the alpha a colour carries', () => {
    expect(parseColorAlpha(undefined)).toBe(1);
    expect(parseColorAlpha('')).toBe(1);
    expect(parseColorAlpha('#112233')).toBe(1);
    expect(parseColorAlpha('#11223380')).toBeCloseTo(128 / 255, 5);
    expect(parseColorAlpha('rgb(1, 2, 3)')).toBe(1);
    expect(parseColorAlpha('rgba(1, 2, 3, 0.25)')).toBe(0.25);
    expect(parseColorAlpha('rgba(122, 162, 247, 0.25)')).toBe(0.25);
    expect(parseColorAlpha('rgba(1, 2, 3, 50%)')).toBe(0.5);
    expect(parseColorAlpha('rgba(1, 2, 3, 2)')).toBe(1);
  });

  it('keeps an opaque colour as hex and writes a translucent one as rgba', () => {
    expect(withAlpha('#7aa2f7', 1)).toBe('#7aa2f7');
    expect(withAlpha('#7aa2f7', 0.995)).toBe('#7aa2f7');
    expect(withAlpha('#7aa2f7', 0.25)).toBe('rgba(122, 162, 247, 0.25)');
    expect(withAlpha('#7aa2f7', 0.333)).toBe('rgba(122, 162, 247, 0.33)');
    expect(isSafeColor(withAlpha('#7aa2f7', 0.25))).toBe(true);
    expect(parseColorAlpha(withAlpha('#7aa2f7', 0.25))).toBe(0.25);
  });

  it('patches one override and drops the entries that became empty', () => {
    const one = cleanOverridePatch(undefined, 'background', '#111111');
    expect(one).toEqual({ background: '#111111' });
    expect(cleanOverridePatch({ ...one, cursor: '#ff0000' }, 'background', '')).toEqual({
      cursor: '#ff0000',
    });
    expect(cleanOverridePatch(one, 'background', undefined)).toBeUndefined();
    expect(cleanOverridePatch(one, 'background', '   ')).toBeUndefined();
    expect(cleanOverridePatch(one, 'foreground', ' #abcdef ')).toEqual({
      background: '#111111',
      foreground: '#abcdef',
    });

    const source = { background: '#111111' };
    cleanOverridePatch(source, 'cursor', '#00ff00');
    expect(source).toEqual({ background: '#111111' });
  });

  it('knows when at least one override carries a colour', () => {
    expect(hasAnyColorOverride(undefined)).toBe(false);
    expect(hasAnyColorOverride({})).toBe(false);
    expect(hasAnyColorOverride({ foreground: '   ' })).toBe(false);
    expect(hasAnyColorOverride({ cursor: '#ff0000' })).toBe(true);
  });
});

describe('placeSchemePopover', () => {
  const viewport = { width: 800, height: 600 };

  it('hangs under the trigger and stays right-aligned with it', () => {
    const placement = placeSchemePopover(
      { left: 300, right: 500, top: 100, bottom: 130 },
      { width: 320, height: 200 },
      viewport,
    );
    expect(placement.side).toBe('below');
    // trigger bottom 130 + gap 4
    expect(placement.top).toBe(134);
    // right edge 500 - width 320
    expect(placement.left).toBe(180);
    expect(placement.maxHeight).toBeGreaterThanOrEqual(200);
  });

  it('flips above a trigger that sits near the bottom of the window', () => {
    const placement = placeSchemePopover(
      { left: 300, right: 500, top: 540, bottom: 570 },
      { width: 320, height: 240 },
      viewport,
    );
    expect(placement.side).toBe('above');
    // trigger top 540 - height 240 - gap 4
    expect(placement.top).toBe(296);
    expect(placement.maxHeight).toBeGreaterThan(200);
  });

  it('caps maxHeight at the configured list ceiling so a long list scrolls instead of spanning the viewport', () => {
    const placement = placeSchemePopover(
      { left: 300, right: 500, top: 620, bottom: 650 },
      { width: 320, height: 640 },
      { width: 1440, height: 900 },
    );
    expect(placement.maxHeight).toBeLessThanOrEqual(280);
    // Above the trigger, capped at 280px: 620 - 4 - 280 = 336 (never overlaps the trigger).
    expect(placement.side).toBe('above');
    expect(placement.top).toBe(336);
  });

  it('clamps both edges to the window margin', () => {
    expect(
      placeSchemePopover(
        { left: 2, right: 120, top: 100, bottom: 130 },
        { width: 320, height: 200 },
        viewport,
      ).left,
    ).toBe(8);
    expect(
      placeSchemePopover(
        { left: 780, right: 798, top: 100, bottom: 130 },
        { width: 320, height: 200 },
        viewport,
      ).left,
    ).toBe(472);
  });
});

describe('DiffSection', () => {
  it('renders the diff metrics, contrast, preview and reset button', () => {
    const markup = html(
      <DiffSection
        diffAppearance={{ ...DEFAULT_DIFF_APPEARANCE }}
        onChange={noop}
        onReset={noop}
      />,
    );
    expect(markup).toContain('Diff font');
    expect(markup).toContain('Diff font size');
    expect(markup).toContain('Diff line height');
    expect(markup).toContain('Change contrast');
    expect(markup).toContain('>Strong<');
    expect(markup).toContain('>Subtle<');
    expect(markup).toContain('diff-appearance-preview');
    expect(markup).toContain('const retries = 3;');
    expect(markup).toContain('Reset diff appearance');
  });
});

describe('HarnessesSection', () => {
  const common = {
    profiles: [profile(), profile({ id: 'claude', label: 'Claude', command: 'claude' })],
    disabled: new Set<string>(),
    harnessArgs: {},
    harnessEnv: {},
    customCommand: '',
    newSessionDefault: 'ask' as const,
    onToggle: noop,
    onArgsChange: noop,
    onEnvChange: noop,
    onCustomCommandChange: noop,
    onNewSessionDefaultChange: noop,
  };

  it('renders the new tab default, the harness rows and the custom command block', () => {
    const markup = html(<HarnessesSection {...common} />);
    expect(markup).toContain('Plus button starts');
    expect(markup).toContain('Ask every time');
    expect(markup).toContain('Built-in harnesses');
    expect(markup).toContain('Fake harness');
    expect(markup).toContain('fake-harness');
    expect(markup).toContain('Claude');
    expect(markup).toContain('found');
    expect(markup).toContain('Custom command');
    expect(markup).toContain('Launch arguments');
    expect(markup).toContain('Fake harness launch arguments');
    expect(markup).toContain('Environment');
    expect(markup).toContain('Fake harness environment');
  });

  it('marks disabled and missing harnesses', () => {
    const markup = html(
      <HarnessesSection
        {...common}
        disabled={new Set(['fake'])}
        profiles={[profile(), profile({ id: 'claude', available: false })]}
      />,
    );
    expect(markup).toContain('not found');
    expect(markup).toContain('Fake harness (disabled)');
  });

  it('warns about environment lines that will be dropped on save', () => {
    const markup = html(<HarnessesSection {...common} harnessEnv={{ fake: 'NO_EQUALS' }} />);
    expect(markup).toContain('harness-env-warning');
    expect(markup).toContain('Dropped on save');
    expect(markup).toContain('NO_EQUALS');
    expect(markup).toContain('KEY=value per line; KEY= removes it, KEY=&quot;&quot; sets it empty');

    const valid = html(<HarnessesSection {...common} harnessEnv={{ fake: 'SSL_CERT_FILE=' }} />);
    expect(valid).not.toContain('Dropped on save');
    expect(valid).not.toContain('harness-env-warning');

    const empty = html(<HarnessesSection {...common} harnessEnv={{ fake: 'NO_PROXY=""' }} />);
    expect(empty).not.toContain('Dropped on save');
    expect(empty).not.toContain('harness-env-warning');
  });

  it('wires the environment warning to its textarea with ARIA attributes', () => {
    const markup = html(<HarnessesSection {...common} harnessEnv={{ fake: 'NO_EQUALS' }} />);
    expect(markup).toContain('aria-describedby="harness-env-warning-fake"');
    expect(markup).toContain('aria-invalid="true"');
    expect(markup).toContain('id="harness-env-warning-fake"');

    const valid = html(<HarnessesSection {...common} harnessEnv={{ fake: 'SSL_CERT_FILE=' }} />);
    expect(valid).not.toContain('aria-describedby');
    expect(valid).not.toContain('aria-invalid');
  });

  it('keeps the custom command warning outside the label so it does not join the name', () => {
    const markup = html(<HarnessesSection {...common} harnessEnv={{ custom: 'NO_EQUALS' }} />);
    expect(markup).toContain('aria-describedby="harness-env-warning-custom"');
    expect(markup).toContain('id="harness-env-warning-custom"');
    const label = markup.slice(
      markup.indexOf('<label class="field"><span>Environment</span>'),
      markup.indexOf('</label>', markup.indexOf('<label class="field"><span>Environment</span>')),
    );
    expect(label).not.toContain('Dropped on save');
  });

  it('reports typed environment text for the profile', () => {
    const onEnvChange = vi.fn();
    const tree = HarnessesSection({ ...common, onEnvChange });
    const textarea = elements(tree).find(
      (element) => element.props['aria-label'] === 'Fake harness environment',
    );
    expect(textarea).toBeDefined();
    (textarea?.props['onChange'] as (event: { target: { value: string } }) => void)({
      target: { value: 'SSL_CERT_FILE=/tmp/ca.pem' },
    });
    expect(onEnvChange).toHaveBeenCalledWith('fake', 'SSL_CERT_FILE=/tmp/ca.pem');
  });
});

describe('WorkspaceSection', () => {
  it('renders the worktree root field with a Browse button and the .env toggle', () => {
    const markup = html(
      <WorkspaceSection
        client={client}
        worktreeRoot=""
        copyEnvFiles={false}
        defaultWorktreesRoot="D:/nest/worktrees"
        onWorktreeRootChange={noop}
        onCopyEnvFilesChange={noop}
      />,
    );
    expect(markup).toContain('Worktree root');
    expect(markup).toContain('placeholder="D:/nest/worktrees"');
    expect(markup).toContain('Browse…');
    expect(markup).toContain('D:/nest/worktrees');
    expect(markup).toContain('Copy <code>.env</code> files into new worktrees');
  });

  it('renders the chosen root', () => {
    const markup = html(
      <WorkspaceSection
        client={client}
        worktreeRoot="D:/other/worktrees"
        copyEnvFiles
        onWorktreeRootChange={noop}
        onCopyEnvFilesChange={noop}
      />,
    );
    expect(markup).toContain('value="D:/other/worktrees"');
    expect(markup).toContain('checked=""');
  });

  it('names the sibling default when no worktree root is provided', () => {
    const markup = html(
      <WorkspaceSection
        client={client}
        worktreeRoot=""
        copyEnvFiles={false}
        defaultWorktreesRoot=""
        onWorktreeRootChange={noop}
        onCopyEnvFilesChange={noop}
      />,
    );
    expect(markup).toContain('placeholder="One level above each repository"');
    expect(markup).toContain('one level above its repository');
    expect(markup).not.toContain('Empty uses');
  });

  it('names the sibling default when app.info has not answered yet', () => {
    const markup = html(
      <WorkspaceSection
        client={client}
        worktreeRoot=""
        copyEnvFiles={false}
        onWorktreeRootChange={noop}
        onCopyEnvFilesChange={noop}
      />,
    );
    expect(markup).toContain('placeholder="One level above each repository"');
    expect(markup).toContain('one level above its repository');
  });
});

describe('LoggingSection', () => {
  it('renders the logging controls', () => {
    const markup = html(
      <LoggingSection client={client} logging={DEFAULT_LOGGING_SETTINGS} onChange={noop} />,
    );
    expect(markup).toContain('Write diagnostic logs to a file');
    expect(markup).toContain('Log folder');
    expect(markup).toContain('File size (MB)');
    expect(markup).toContain('Files to keep');
    expect(markup).toContain('Log every git command');
    const firstCheckbox = markup.slice(markup.indexOf('<input type="checkbox"'));
    expect(firstCheckbox.slice(0, firstCheckbox.indexOf('>'))).not.toContain('checked=""');
  });
});

describe('ExtensionsSection', () => {
  const base = {
    client,
    safeMode: false,
    installBusy: false,
    installStatus: null,
    consentBusyId: null,
    pluginSettingsId: null,
    busy: false,
    onInstall: noop,
    onToggleEnabled: noop,
    onRemove: noop,
    onGrantConsent: noop,
    onTogglePluginSettings: noop,
    onError: noop,
  };

  it('renders the install button and the empty state', () => {
    const markup = html(<ExtensionsSection {...base} extensionList={[]} />);
    expect(markup).toContain('Install from folder…');
    expect(markup).toContain('No extensions installed');
  });

  it('renders a consent request with its capability list', () => {
    const markup = html(
      <ExtensionsSection
        {...base}
        extensionList={[extension({ capabilities: [{ kind: 'storage:own' }] })]}
      />,
    );
    expect(markup).toContain('Demo Plugin');
    expect(markup).toContain('awaiting_consent');
    expect(markup).toContain('Permissions: own storage');
    expect(markup).toContain('Approve &amp; Enable');
    expect(markup).toContain('Remove');
  });

  it('shows the Safe Mode banner and an active package', () => {
    const markup = html(
      <ExtensionsSection
        {...base}
        safeMode
        extensionList={[
          extension({
            execution: 'data',
            status: 'active',
            enabled: true,
            consentGranted: true,
            capabilities: [],
            themes: [],
          }),
        ]}
      />,
    );
    expect(markup).toContain('extensions-safe-mode');
    expect(markup).toContain('Safe Mode');
    expect(markup).toContain('Enabled');
  });

  it('offers a bundled package that is not installed yet', () => {
    const markup = html(
      <ExtensionsSection {...base} extensionList={[]} bundledExtensions={[bundled()]} />,
    );
    expect(markup).toContain('Included with Nest');
    expect(markup).toContain('extensions-bundled-item');
    expect(markup).toContain('System Monitor');
    expect(markup).toContain('Bundled');
    expect(markup).toContain('Permissions: system metrics');
    expect(markup).toContain('>Install<');
    expect(markup).not.toContain('extensions-item"');
  });

  it('offers an update when the bundled package is newer than the copy', () => {
    const markup = html(
      <ExtensionsSection
        {...base}
        extensionList={[]}
        bundledExtensions={[bundled({ installedVersion: '0.0.9', updateAvailable: true })]}
      />,
    );
    expect(markup).toContain('Included with Nest');
    expect(markup).toContain('Update from v0.0.9');
    expect(markup).toContain('>Update<');
  });

  it('hides the bundled block once the package is installed up to date', () => {
    const markup = html(
      <ExtensionsSection
        {...base}
        extensionList={[extension({ id: 'system-monitor', name: 'System Monitor' })]}
        bundledExtensions={[bundled({ installedVersion: '0.1.0' })]}
      />,
    );
    expect(markup).not.toContain('Included with Nest');
    expect(markup).not.toContain('extensions-bundled-item');
  });
});

describe('UpdatesSection', () => {
  const base = {
    updateStatus,
    updatesEnabled: true,
    updateFeedUrl: '',
    info: appInfo,
    canCheck: true,
    onCheckUpdates: noop,
    onInstallUpdate: noop,
    onUpdatesEnabledChange: noop,
    onFeedUrlChange: noop,
  };

  it('renders the update card, the toggle and the feed field', () => {
    const markup = html(<UpdatesSection {...base} />);
    expect(markup).toContain('Version 0.16.0 found');
    expect(markup).toContain('version 0.15.0 → 0.16.0');
    expect(markup).toContain('feed configured');
    expect(markup).toContain('Check now');
    expect(markup).toContain('Check for updates automatically');
    expect(markup).toContain('Update feed');
  });

  it('offers Install and restart once the download is ready', () => {
    const markup = html(
      <UpdatesSection {...base} updateStatus={{ ...updateStatus, state: 'downloaded' }} />,
    );
    expect(markup).toContain('Install and restart');
  });

  it('shows the app and environment info card', () => {
    const markup = html(<UpdatesSection {...base} />);
    expect(markup).toContain('>About<');
    expect(markup).toContain('0.15.0');
    expect(markup).toContain('45.5.0');
    expect(markup).toContain('win32');
    expect(markup).toContain('default');
    expect(markup).toContain('D:/nest/nest.db');
    expect(markup).toContain('D:/nest/worktrees');
  });

  it('renders placeholders before app.info answers', () => {
    const markup = html(<UpdatesSection {...base} info={null} updateStatus={null} />);
    expect(markup).toContain('Updates unavailable');
    expect(markup).toContain('—');
  });

  it('names the sibling default when no worktree root is reported', () => {
    const markup = html(
      <UpdatesSection
        {...base}
        info={{ ...appInfo, worktreesRoot: '', defaultWorktreesRoot: '' }}
      />,
    );
    expect(markup).toContain('One level above each repository');
  });

  it('names every updater state', () => {
    expect(updateTitle(null)).toBe('Updates unavailable');
    expect(updateTitle({ ...updateStatus, state: 'disabled' })).toBe('Updates disabled');
    expect(updateTitle({ ...updateStatus, state: 'checking' })).toBe('Checking for updates…');
    expect(updateTitle({ ...updateStatus, state: 'not-available' })).toBe('Up to date');
    expect(updateTitle({ ...updateStatus, state: 'downloading', percent: 42 })).toBe(
      'Downloading 42%',
    );
    expect(updateTitle({ ...updateStatus, state: 'downloading', percent: null })).toBe(
      'Downloading…',
    );
    expect(updateTitle({ ...updateStatus, state: 'downloaded' })).toBe('Version 0.16.0 ready');
    expect(updateTitle({ ...updateStatus, state: 'installing' })).toBe('Installing version 0.16.0');
    expect(updateTitle({ ...updateStatus, state: 'error' })).toBe('Update check failed');
  });
});

describe('SettingsDialog shell', () => {
  const markup = html(<SettingsDialog client={client} onClose={noop} onSaved={noop} />);

  it('keeps describeCapabilities on the public SettingsDialog module', () => {
    expect(dialogCapabilities).toBe(describeCapabilities);
  });

  it('paints the two-column shell with a search box, tabs and a sticky footer', () => {
    expect(markup).toContain('class="modal settings-modal"');
    expect(markup).toContain('class="settings-shell"');
    expect(markup).toContain('class="settings-nav"');
    expect(markup).toContain('class="settings-content"');
    expect(markup).toContain('class="modal-foot settings-foot"');
    expect(markup).toContain('Filter settings…');
    expect(markup).toContain('aria-label="Filter settings"');
    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('aria-orientation="vertical"');
    expect(markup).toContain('role="tabpanel"');
    expect(markup).toContain('aria-label="Close settings"');
    expect(markup).toContain('Cancel');
    expect(markup).toContain('Save');
  });

  it('lists one tab per category, with the first one selected', () => {
    for (const category of SETTINGS_CATEGORIES) {
      expect(markup).toContain(`data-settings-tab="${category.id}"`);
    }
    expect(markup).toContain('aria-selected="true"');
    expect(markup).toContain('settings-nav-item');
    expect(markup).toContain('>Appearance<');
    expect(markup).toContain('>Updates &amp; About<');
  });

  it('draws one decorative icon per category, hidden from the tab name', () => {
    const icons = markup.match(/<span class="settings-nav-icon" aria-hidden="true">/g) ?? [];
    expect(icons).toHaveLength(SETTINGS_CATEGORIES.length);
    // Each label stays its own element, so the tab name is still exactly the label.
    for (const category of SETTINGS_CATEGORIES) {
      const escaped = category.label.replace(/&/g, '&amp;');
      expect(markup).toContain(`<span class="settings-nav-label">${escaped}</span>`);
    }
  });
});
