import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import {
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_UI_ACCENT,
  listAvailableThemeOptions,
  resolveTerminalPalette,
  type AppInfo,
  type AppSettings,
  type ExtensionRecord,
  type HarnessProfile,
  type NestClient,
  type UpdateStatus,
} from '@nest/shared';
import { AppearanceSection } from './AppearanceSection';
import { DiffSection } from './DiffSection';
import { ExtensionsSection, describeCapabilities } from './ExtensionsSection';
import { HarnessesSection } from './HarnessesSection';
import { TerminalSection } from './TerminalSection';
import { UpdatesSection, updateTitle } from './UpdatesSection';
import { WorkspaceSection } from './WorkspaceSection';
import {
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
    shellCommand: '',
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

const noop = (): void => undefined;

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

  it('exposes metadata for every category id', () => {
    for (const category of SETTINGS_CATEGORIES) {
      expect(settingsCategoryMeta(category.id)).toBe(category);
      expect(category.label.length).toBeGreaterThan(0);
      expect(category.keywords.length).toBeGreaterThan(0);
    }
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

  it('fingerprints harness arguments order-independently', () => {
    const left = settings({ harnessArgs: { fake: '--a', custom: '--b' } });
    const right = settings({ harnessArgs: { custom: '--b', fake: '--a' } });
    expect(settingsFingerprint(left)).toBe(settingsFingerprint(right));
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

  it('lists the HTTPS hosts a network plugin asked for', () => {
    expect(
      describeCapabilities([
        { kind: 'net:https', hosts: ['api.example.com', 'cdn.example.com'] },
        { kind: 'notifications:show' },
      ]),
    ).toBe('Permissions: HTTPS: api.example.com, cdn.example.com, notifications');
  });
});

describe('AppearanceSection', () => {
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
        onSelectBaseTheme={noop}
        onSelectThemePack={noop}
        onDensityChange={noop}
        onFontSizeChange={noop}
        onFontFamilyChange={noop}
        onAccentChange={noop}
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
        onSelectBaseTheme={noop}
        onSelectThemePack={noop}
        onDensityChange={noop}
        onFontSizeChange={noop}
        onFontFamilyChange={noop}
        onAccentChange={noop}
      />,
    );
    expect(markup).toContain('Use theme accent');
    expect(markup).toContain('120%');
    expect(markup).toContain('15px');
    expect(markup).toContain('value="tokyo-night" selected');
  });
});

describe('TerminalSection', () => {
  it('renders the font, geometry, colour, cursor and shell controls', () => {
    const markup = html(
      <TerminalSection
        terminal={{ ...DEFAULT_TERMINAL_PREFERENCES }}
        shellCommand=""
        previewPalette={resolveTerminalPalette(DEFAULT_TERMINAL_PREFERENCES, 'dark', null, [])}
        themeChoices={[{ id: 'tokyo-night', title: 'Tokyo Night' }]}
        onTerminalChange={noop}
        onSelectTerminalTheme={noop}
        onShellCommandChange={noop}
      />,
    );
    expect(markup).toContain('Terminal font');
    expect(markup).toContain('Font size');
    expect(markup).toContain('Line height');
    expect(markup).toContain('Scrollback');
    expect(markup).toContain('>Colours<');
    expect(markup).toContain('>Cursor<');
    expect(markup).toContain('>Preview<');
    expect(markup).toContain('Nest dark');
    expect(markup).toContain('Solarized dark');
    expect(markup).toContain('Tokyo Night');
    expect(markup).toContain('Match app theme colours');
    expect(markup).toContain('Blinking cursor');
    expect(markup).toContain('Shell command');
    expect(markup).toContain('terminal-preview');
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
    customCommand: '',
    newSessionDefault: 'ask' as const,
    onToggle: noop,
    onArgsChange: noop,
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
