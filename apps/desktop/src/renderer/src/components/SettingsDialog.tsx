import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  BUILTIN_CATALOG_THEMES,
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_UI_ACCENT,
  DEFAULT_UPDATE_FEED_URL,
  listAvailableThemeOptions,
  normalizeTerminalFontFamily,
  resolveTerminalPalette,
  UI_ACCENT_PRESETS,
  type AppInfo,
  type AppSettings,
  type DiffAppearance,
  type ExtensionRecord,
  type HarnessId,
  type HarnessProfile,
  type NestClient,
  type NewSessionDefault,
  type PluginCapability,
  type PluginSettingDefinition,
  type PluginSettingValues,
  type ResolvedExtensionTheme,
  type TerminalPreferences,
  type UiTheme,
  type UpdateStatus,
} from '@nest/shared';
import { Button } from '@nest/ui';
import { FontField } from './FontField';
import { CloseIcon } from './Icons';
import { SettingsListSkeleton } from './PanelSkeletons';
import {
  applyAppearance,
  collectActiveExtensionThemes,
  type Appearance,
} from '../hooks/useAppBootstrap';
import { errorMessage } from '../utils';

interface SettingsDialogProps {
  client: NestClient;
  onClose: () => void;
  onSaved: (settings: AppSettings) => void;
  /** Extension rows the shell already loaded; the dialog refreshes them anyway. */
  extensions?: ExtensionRecord[];
  /** Themes the shell resolved, used until the dialog's own list arrives. */
  activeExtensionThemes?: ResolvedExtensionTheme[];
  /** True after a plugin fault: sandbox plugins stay paused until a restart. */
  safeMode?: boolean;
}

const UI_THEMES: ReadonlyArray<{ value: UiTheme; label: string }> = [
  { value: 'dark', label: 'Dark' },
  { value: 'dim', label: 'Dim' },
  { value: 'light', label: 'Light' },
];

function themeLabel(theme: UiTheme): string {
  return UI_THEMES.find((option) => option.value === theme)?.label ?? theme;
}

/** Whether a theme id belongs to the given extension package. */
function belongsTo(id: string | null | undefined, extensionId: string): boolean {
  return Boolean(id && id.startsWith(`${extensionId}/`));
}

const CAPABILITY_LABELS: Record<Exclude<PluginCapability['kind'], 'net:https'>, string> = {
  'storage:own': 'own storage',
  'settings:own': 'own settings',
  'notifications:show': 'notifications',
};

/**
 * The permissions a sandbox plugin asked for, in the words the consent box
 * uses. The list comes from the manifest, so the user approves exactly what the
 * plugin may do and nothing else.
 */
export function describeCapabilities(capabilities: readonly PluginCapability[]): string {
  if (capabilities.length === 0) return 'Permissions: none';
  const parts = capabilities.map((capability) =>
    capability.kind === 'net:https'
      ? `HTTPS: ${capability.hosts.join(', ')}`
      : CAPABILITY_LABELS[capability.kind],
  );
  return `Permissions: ${parts.join(', ')}`;
}

export function SettingsDialog({
  client,
  onClose,
  onSaved,
  extensions: initialExtensions,
  activeExtensionThemes: bootstrapThemes,
  safeMode = false,
}: SettingsDialogProps) {
  const [profiles, setProfiles] = useState<HarnessProfile[] | null>(null);
  const [disabled, setDisabled] = useState<Set<string>>(new Set());
  const [customCommand, setCustomCommand] = useState('');
  const [harnessArgs, setHarnessArgs] = useState<Partial<Record<HarnessId, string>>>({});
  const [shellCommand, setShellCommand] = useState('');
  const [terminal, setTerminal] = useState<TerminalPreferences>({
    ...DEFAULT_TERMINAL_PREFERENCES,
  });
  const [updateFeedUrl, setUpdateFeedUrl] = useState('');
  const [updatesEnabled, setUpdatesEnabled] = useState(true);
  const [worktreeRoot, setWorktreeRoot] = useState('');
  const [copyEnvFiles, setCopyEnvFiles] = useState(false);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [newSessionDefault, setNewSessionDefault] = useState<NewSessionDefault>('ask');
  const [uiTheme, setUiTheme] = useState<UiTheme>('dark');
  const [uiThemeId, setUiThemeId] = useState<string | null>(null);
  const [uiDensity, setUiDensity] = useState(1);
  const [uiFontFamily, setUiFontFamily] = useState('');
  const [uiAccent, setUiAccent] = useState(DEFAULT_UI_ACCENT);
  const [diffAppearance, setDiffAppearance] = useState<DiffAppearance>(DEFAULT_DIFF_APPEARANCE);
  const [extensionList, setExtensionList] = useState<ExtensionRecord[]>(initialExtensions ?? []);
  const [extensionsLoaded, setExtensionsLoaded] = useState(false);
  const [installBusy, setInstallBusy] = useState(false);
  const [installStatus, setInstallStatus] = useState<string | null>(null);
  /** The extension whose consent request is in flight, if any. */
  const [consentBusyId, setConsentBusyId] = useState<string | null>(null);
  /** The extension whose plugin settings form is open, if any. */
  const [pluginSettingsId, setPluginSettingsId] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  /** The appearance the dialog opened with; cancelling puts it back. */
  const savedAppearanceRef = useRef<Appearance | null>(null);
  /** True once the preview may touch the document, and false again on save. */
  const previewRef = useRef(false);

  // The themes the pickers may offer: built-in catalog first, then whatever the
  // active extensions contribute. Until the dialog's own list arrives, the
  // shell's answer stands in, so the preview cannot flash the base scheme.
  const dialogThemes = useMemo(() => collectActiveExtensionThemes(extensionList), [extensionList]);
  const activeThemes = extensionsLoaded ? dialogThemes : (bootstrapThemes ?? dialogThemes);
  const activeThemesRef = useRef<readonly ResolvedExtensionTheme[]>(activeThemes);
  activeThemesRef.current = activeThemes;

  const themeOptions = useMemo(() => listAvailableThemeOptions(extensionList), [extensionList]);
  const previewTerminalTheme = useMemo(
    () => resolveTerminalPalette(terminal, uiTheme, uiThemeId, activeThemes),
    [terminal, uiTheme, uiThemeId, activeThemes],
  );
  /** Catalog and extension themes that carry a terminal palette of their own. */
  const terminalThemeChoices = useMemo(
    () => [
      ...BUILTIN_CATALOG_THEMES.map((theme) => ({ id: theme.id, title: theme.title })),
      ...activeThemes
        .filter((theme) => theme.terminal)
        .map((theme) => ({ id: theme.fullId, title: theme.title })),
    ],
    [activeThemes],
  );
  const terminalThemeValue = terminal.themeId
    ? `id:${terminal.themeId}`
    : `builtin:${terminal.theme}`;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // Closing without saving drops the live preview, including Escape.
      if (savedAppearanceRef.current) {
        applyAppearance(savedAppearanceRef.current, activeThemesRef.current);
      }
    };
  }, []);

  const refreshExtensions = useCallback(async (): Promise<void> => {
    try {
      const list = await client.invoke('extensions.list', {});
      if (!aliveRef.current) return;
      setExtensionList(list);
      setExtensionsLoaded(true);
    } catch {
      // An older preload does not know the method; the list stays as it is.
      if (aliveRef.current) setExtensionsLoaded(true);
    }
  }, [client]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [settings, list, status, appInfo, installed] = await Promise.all([
        client.invoke('settings.get', {}),
        client.invoke('harness.list', { includeDisabled: true }),
        // Updates are optional: an older preload or a failed call must not
        // block harness settings.
        client.invoke('updates.status', {}).catch(() => null),
        // The resolved default root is what an empty field means.
        client.invoke('app.info', {}).catch(() => null),
        // Extensions are optional too: no package is not an error.
        client.invoke('extensions.list', {}).catch(() => [] as ExtensionRecord[]),
      ]);
      if (!aliveRef.current) return;
      // The custom profile is configured through the text field below, not
      // through a checkbox, so it is not part of the toggle list.
      setProfiles(list.filter((profile) => profile.source === 'builtin'));
      setDisabled(new Set(settings.disabledHarnesses));
      setCustomCommand(settings.customCommand);
      setHarnessArgs(settings.harnessArgs);
      setShellCommand(settings.shellCommand);
      setTerminal(settings.terminal);
      setWorktreeRoot(settings.worktreeRoot);
      setCopyEnvFiles(settings.copyEnvFiles);
      setUpdateFeedUrl(settings.updateFeedUrl);
      setUpdatesEnabled(settings.updatesEnabled);
      setNewSessionDefault(settings.newSessionDefault);
      setUiTheme(settings.uiTheme);
      setUiThemeId(settings.uiThemeId ?? null);
      setUiDensity(settings.uiDensity);
      setUiFontFamily(settings.uiFontFamily);
      setUiAccent(settings.uiAccent);
      setDiffAppearance(settings.diffAppearance);
      setExtensionList(installed);
      setExtensionsLoaded(true);
      savedAppearanceRef.current = {
        uiTheme: settings.uiTheme,
        uiThemeId: settings.uiThemeId ?? null,
        uiDensity: settings.uiDensity,
        uiFontFamily: settings.uiFontFamily,
        uiAccent: settings.uiAccent,
        diffAppearance: settings.diffAppearance,
      };
      previewRef.current = true;
      if (status) setUpdateStatus(status);
      if (appInfo) setInfo(appInfo);
    } catch (loadError) {
      if (aliveRef.current) setError(errorMessage(loadError));
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  // D1/D2/D3/D9: every appearance control previews on the real window, so the
  // user judges the density, theme and accent on the layout they will keep.
  useEffect(() => {
    if (!previewRef.current) return;
    applyAppearance(
      { uiTheme, uiThemeId, uiDensity, uiFontFamily, uiAccent, diffAppearance },
      activeThemes,
    );
  }, [uiTheme, uiThemeId, uiDensity, uiFontFamily, uiAccent, diffAppearance, activeThemes]);

  useEffect(() => {
    return client.on((event) => {
      if (event.type === 'updates:status') setUpdateStatus(event.status);
      // A package installed or removed elsewhere changes what the pickers offer.
      if (event.type === 'extensions:changed') void refreshExtensions();
    });
  }, [client, refreshExtensions]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const toggle = (id: HarnessId, enabled: boolean): void => {
    setDisabled((prev) => {
      const next = new Set(prev);
      if (enabled) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const setArgs = (id: HarnessId, value: string): void => {
    setHarnessArgs((prev) => ({ ...prev, [id]: value }));
  };

  const setTerminalValue = <K extends keyof TerminalPreferences>(
    key: K,
    value: TerminalPreferences[K],
  ): void => {
    setTerminal((prev) => ({ ...prev, [key]: value }));
  };

  /** Base schemes clear the theme id; a pack sets the id and its base scheme. */
  const selectBaseTheme = (theme: UiTheme): void => {
    setUiTheme(theme);
    setUiThemeId(null);
  };

  const selectThemePack = (id: string): void => {
    if (!id) {
      setUiThemeId(null);
      return;
    }
    const option = themeOptions.find((candidate) => candidate.id === id);
    if (!option) return;
    setUiThemeId(option.id);
    setUiTheme(option.base);
  };

  /** `builtin:*` picks a Nest palette, `id:*` a catalog or extension theme. */
  const selectTerminalTheme = (value: string): void => {
    if (value.startsWith('builtin:')) {
      const theme = value.slice('builtin:'.length) as TerminalPreferences['theme'];
      setTerminal((prev) => ({ ...prev, theme, themeId: null }));
      return;
    }
    if (value.startsWith('id:')) {
      const themeId = value.slice('id:'.length);
      setTerminal((prev) => ({ ...prev, themeId }));
    }
  };

  /** Drops a selection that belonged to a package that is now gone or disabled. */
  const clearExtensionSelection = useCallback((extensionId: string): void => {
    setUiThemeId((current) => (belongsTo(current, extensionId) ? null : current));
    setTerminal((prev) =>
      belongsTo(prev.themeId, extensionId) ? { ...prev, themeId: null } : prev,
    );
  }, []);

  const installExtension = async (): Promise<void> => {
    setInstallBusy(true);
    setError(null);
    setInstallStatus(null);
    try {
      const result = await client.invoke('extensions.install', {});
      // Null means the folder picker was dismissed, or a browser tab has no
      // picker at all: nothing was installed and nothing went wrong.
      if (!result) return;
      await refreshExtensions();
      setInstallStatus(
        result.replacedVersion
          ? `Updated ${result.extension.name} to v${result.extension.version}`
          : `Installed ${result.extension.name} v${result.extension.version}`,
      );
    } catch (installError) {
      setError(errorMessage(installError));
    } finally {
      if (aliveRef.current) setInstallBusy(false);
    }
  };

  const setExtensionEnabled = async (
    extension: ExtensionRecord,
    enabled: boolean,
  ): Promise<void> => {
    setError(null);
    // The checkbox is controlled, so it must show the new state before the
    // round trip: the click has to change `checked` synchronously, and the
    // toggle should not feel laggy while the main process writes the row.
    setExtensionList((prev) =>
      prev.map((item) => (item.id === extension.id ? { ...item, enabled } : item)),
    );
    // A theme from a package that is no longer active must not stay selected.
    if (!enabled) clearExtensionSelection(extension.id);
    try {
      await client.invoke('extensions.setEnabled', { id: extension.id, enabled });
      await refreshExtensions();
    } catch (toggleError) {
      // The write failed: reload the stored rows so the box snaps back.
      setError(errorMessage(toggleError));
      await refreshExtensions();
    }
  };

  const removeExtension = async (extension: ExtensionRecord): Promise<void> => {
    setError(null);
    try {
      await client.invoke('extensions.remove', { id: extension.id });
      clearExtensionSelection(extension.id);
      await refreshExtensions();
      setInstallStatus(`Removed ${extension.name}`);
    } catch (removeError) {
      setError(errorMessage(removeError));
    }
  };

  /**
   * Approving the declared permissions is what lets a sandbox plugin run: the
   * host keeps it paused until the user agrees to the manifest's capability set.
   */
  const grantConsent = async (extension: ExtensionRecord): Promise<void> => {
    setError(null);
    setConsentBusyId(extension.id);
    try {
      const approved = await client.invoke('extensions.grantConsent', { id: extension.id });
      if (aliveRef.current) {
        setExtensionList((prev) => prev.map((item) => (item.id === approved.id ? approved : item)));
      }
      await refreshExtensions();
      if (aliveRef.current) setInstallStatus(`Approved ${approved.name}`);
    } catch (consentError) {
      setError(errorMessage(consentError));
    } finally {
      if (aliveRef.current) setConsentBusyId(null);
    }
  };

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const args: AppSettings['harnessArgs'] = {};
      for (const [id, value] of Object.entries(harnessArgs)) {
        if (typeof value === 'string' && value.trim()) {
          args[id as HarnessId] = value.trim();
        }
      }

      const normalizedTerminal: TerminalPreferences = {
        ...terminal,
        // An empty stack would leave xterm without any family to fall back to.
        fontFamily: terminal.fontFamily.trim() || DEFAULT_TERMINAL_PREFERENCES.fontFamily,
        // xterm rejects a line height under 1 outright.
        lineHeight: Math.min(2, Math.max(1, terminal.lineHeight)),
      };

      const settings = await client.invoke('settings.update', {
        disabledHarnesses: [...disabled] as HarnessId[],
        customCommand: customCommand.trim(),
        harnessArgs: args,
        shellCommand: shellCommand.trim(),
        terminal: normalizedTerminal,
        diffAppearance,
        worktreeRoot: worktreeRoot.trim(),
        copyEnvFiles,
        updateFeedUrl: updateFeedUrl.trim(),
        updatesEnabled,
        newSessionDefault,
        uiDensity,
        uiTheme,
        uiThemeId: uiThemeId ?? null,
        uiFontFamily: uiFontFamily.trim(),
        uiAccent,
      });
      // The saved values are the new baseline: unmounting must not undo them.
      previewRef.current = false;
      savedAppearanceRef.current = null;
      onSaved(settings);
    } catch (saveError) {
      setError(errorMessage(saveError));
      setBusy(false);
    }
  };

  const checkUpdates = async (): Promise<void> => {
    try {
      setUpdateStatus(await client.invoke('updates.check', {}));
    } catch (checkError) {
      setError(errorMessage(checkError));
    }
  };

  const installUpdate = async (): Promise<void> => {
    try {
      await client.invoke('updates.install', {});
    } catch (installError) {
      setError(errorMessage(installError));
    }
  };

  const updateBusy =
    updateStatus?.state === 'checking' ||
    updateStatus?.state === 'available' ||
    updateStatus?.state === 'downloading' ||
    updateStatus?.state === 'downloaded';
  const canCheck =
    Boolean(updatesEnabled && updateStatus?.enabled && updateStatus.feedUrl) &&
    !busy &&
    !updateBusy;

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div
        className="modal settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <div>
            <h2>Settings</h2>
            <p>
              UI and terminal appearance, extensions, workspace paths, harness launch arguments and
              updates. Disabling a profile only hides it from the start pickers — sessions that
              already exist keep resuming.
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <CloseIcon />
          </button>
        </header>

        {error ? (
          <div className="settings-error">
            <span>{error}</span>
            {profiles === null ? (
              <button type="button" className="link-btn" onClick={() => void load()}>
                Try again
              </button>
            ) : null}
          </div>
        ) : null}

        {profiles === null ? (
          error ? (
            <div className="settings-loading">Could not load settings.</div>
          ) : (
            <SettingsListSkeleton />
          )
        ) : (
          <>
            <div className="settings-section">
              <span className="section-label">Appearance</span>
              <div className="field">
                <span>Theme</span>
                <div className="theme-segmented" role="group" aria-label="UI theme">
                  {UI_THEMES.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className={`theme-seg${
                        uiTheme === option.value && !uiThemeId ? ' active' : ''
                      }`}
                      aria-pressed={uiTheme === option.value && !uiThemeId}
                      onClick={() => selectBaseTheme(option.value)}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <small className="field-hint">
                  Paints the whole window. The terminal keeps its own colours, set below.
                </small>
              </div>

              <label className="field">
                <span>Theme pack</span>
                <select
                  className="settings-select"
                  aria-label="Theme pack"
                  value={uiThemeId ?? ''}
                  onChange={(event) => selectThemePack(event.target.value)}
                >
                  <option value="">Base scheme ({themeLabel(uiTheme)})</option>
                  {themeOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.title}
                      {option.source === 'extension' ? ' (extension)' : ''}
                    </option>
                  ))}
                </select>
                <small className="field-hint">
                  Layers a catalog or installed theme over the base scheme. Disabling or removing
                  the extension that ships it falls back to the scheme.
                </small>
              </label>

              <div className="field">
                <span>UI density</span>
                <div className="density-row">
                  <span className="density-edge">Compact</span>
                  <input
                    type="range"
                    className="density-slider"
                    min={0.85}
                    max={1.2}
                    step={0.05}
                    value={uiDensity}
                    aria-label="UI density"
                    onChange={(event) => setUiDensity(Number(event.target.value))}
                  />
                  <span className="density-edge">Comfortable</span>
                  <span className="density-value">{Math.round(uiDensity * 100)}%</span>
                </div>
                <small className="field-hint">
                  Scales text, rows and both chrome bars together. 100% is the default.
                </small>
              </div>

              <FontField
                label="UI font"
                value={uiFontFamily}
                defaultValue=""
                fallback="sans-serif"
                onChange={setUiFontFamily}
              />

              <div className="field">
                <span>Accent colour</span>
                <div className="accent-row">
                  <div className="accent-swatches" role="group" aria-label="Accent colour">
                    {UI_ACCENT_PRESETS.map((preset) => {
                      const active = uiAccent.toLowerCase() === preset.value;
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          className={`accent-swatch${active ? ' active' : ''}`}
                          style={{ background: preset.value }}
                          aria-pressed={active}
                          aria-label={`${preset.label} accent`}
                          title={preset.label}
                          onClick={() => setUiAccent(preset.value)}
                        />
                      );
                    })}
                  </div>
                  {uiAccent.toLowerCase() !== DEFAULT_UI_ACCENT.toLowerCase() ? (
                    <button
                      type="button"
                      className="link-btn accent-reset"
                      onClick={() => setUiAccent(DEFAULT_UI_ACCENT)}
                    >
                      Use theme accent
                    </button>
                  ) : null}
                </div>
                <small className="field-hint">
                  Used by selections, focus rings and the selected row marker.
                </small>
              </div>
            </div>

            <div className="settings-section">
              <span className="section-label">Diff</span>
              <FontField
                label="Diff font"
                value={diffAppearance.fontFamily}
                defaultValue={DEFAULT_DIFF_APPEARANCE.fontFamily}
                fallback="monospace"
                onChange={(fontFamily) =>
                  setDiffAppearance((current) => ({ ...current, fontFamily }))
                }
              />
              <div className="settings-grid">
                <NumberField
                  label="Diff font size"
                  value={diffAppearance.fontSize}
                  min={9}
                  max={28}
                  onChange={(fontSize) =>
                    setDiffAppearance((current) => ({ ...current, fontSize }))
                  }
                />
                <NumberField
                  label="Diff line height"
                  value={diffAppearance.lineHeight}
                  min={1.2}
                  max={2}
                  step={0.05}
                  onChange={(lineHeight) =>
                    setDiffAppearance((current) => ({ ...current, lineHeight }))
                  }
                />
                <label className="field">
                  <span>Change contrast</span>
                  <select
                    value={diffAppearance.contrast}
                    onChange={(event) => {
                      const contrast = event.target.value === 'subtle' ? 'subtle' : 'strong';
                      setDiffAppearance((current) => ({ ...current, contrast }));
                    }}
                  >
                    <option value="strong">Strong</option>
                    <option value="subtle">Subtle</option>
                  </select>
                </label>
              </div>
              <div className="diff-appearance-preview" role="group" aria-label="Diff preview">
                <div className="diff-line diff-del">
                  <span className="diff-num">1</span>
                  <span className="diff-sign">-</span>
                  <span className="diff-text">const retries = 1;</span>
                </div>
                <div className="diff-line diff-add">
                  <span className="diff-num">1</span>
                  <span className="diff-sign">+</span>
                  <span className="diff-text">const retries = 3;</span>
                </div>
              </div>
              <div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setDiffAppearance(DEFAULT_DIFF_APPEARANCE)}
                >
                  Reset diff appearance
                </Button>
              </div>
            </div>

            <div className="settings-section">
              <span className="section-label">Terminal</span>
              <FontField
                label="Terminal font"
                value={terminal.fontFamily}
                defaultValue={DEFAULT_TERMINAL_PREFERENCES.fontFamily}
                fallback="monospace"
                onChange={(value) => setTerminalValue('fontFamily', value)}
              />
              <div className="settings-grid">
                <NumberField
                  label="Font size"
                  value={terminal.fontSize}
                  min={8}
                  max={32}
                  onChange={(value) => setTerminalValue('fontSize', value)}
                />
                <NumberField
                  label="Line height"
                  value={terminal.lineHeight}
                  min={1}
                  max={2}
                  step={0.05}
                  onChange={(value) => setTerminalValue('lineHeight', value)}
                />
                <NumberField
                  label="Scrollback"
                  value={terminal.scrollback}
                  min={1000}
                  max={200000}
                  step={1000}
                  onChange={(value) => setTerminalValue('scrollback', value)}
                />
              </div>
              <div className="settings-grid">
                <label className="field">
                  <span>Colours</span>
                  <select
                    className="settings-select"
                    value={terminalThemeValue}
                    disabled={Boolean(terminal.linkToUiTheme)}
                    onChange={(event) => selectTerminalTheme(event.target.value)}
                  >
                    <option value="builtin:nest">Nest dark</option>
                    <option value="builtin:solarized">Solarized dark</option>
                    <option value="builtin:paper">Paper light</option>
                    <optgroup label="Themes">
                      {terminalThemeChoices.map((choice) => (
                        <option key={choice.id} value={`id:${choice.id}`}>
                          {choice.title}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </label>
                <label className="field">
                  <span>Cursor</span>
                  <select
                    className="settings-select"
                    value={terminal.cursorStyle}
                    onChange={(event) =>
                      setTerminalValue(
                        'cursorStyle',
                        event.target.value as TerminalPreferences['cursorStyle'],
                      )
                    }
                  >
                    <option value="block">Block</option>
                    <option value="underline">Underline</option>
                    <option value="bar">Bar</option>
                  </select>
                </label>
                <div className="field">
                  <span>Preview</span>
                  <div
                    className="terminal-preview"
                    style={{
                      background: previewTerminalTheme.background,
                      color: previewTerminalTheme.foreground,
                      fontFamily: normalizeTerminalFontFamily(terminal.fontFamily),
                    }}
                    aria-hidden="true"
                  >
                    <span className="terminal-preview-text">$ nest</span>
                    <span
                      className="terminal-preview-cursor"
                      style={{ background: previewTerminalTheme.cursor }}
                    />
                  </div>
                </div>
              </div>
              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={Boolean(terminal.linkToUiTheme)}
                  onChange={(event) =>
                    setTerminalValue('linkToUiTheme', event.target.checked ? true : undefined)
                  }
                />
                Match app theme colours
              </label>
              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={terminal.cursorBlink}
                  onChange={(event) => setTerminalValue('cursorBlink', event.target.checked)}
                />
                Blinking cursor
              </label>
              <label className="field">
                <span>
                  Shell command <em>optional</em>
                </span>
                <input
                  value={shellCommand}
                  onChange={(event) => setShellCommand(event.target.value)}
                  placeholder="Auto: pwsh, powershell or the login shell"
                  maxLength={2000}
                  spellCheck={false}
                />
                <small className="field-hint">
                  Used by the Terminal profile. Leave empty to auto-detect. Extra terminal arguments
                  belong in the Terminal row below.
                </small>
              </label>
            </div>

            <div className="settings-section">
              <div className="extensions-head">
                <span className="section-label">Extensions</span>
                <Button
                  type="button"
                  size="sm"
                  disabled={installBusy || busy}
                  onClick={() => void installExtension()}
                >
                  {installBusy ? 'Installing…' : 'Install from folder…'}
                </Button>
              </div>
              <small className="field-hint">
                Install theme packs and sandboxed plugins from a local folder. A theme pack only
                sets colour values; a plugin runs in its own sandbox process and only draws the
                declarative panels it contributes, never markup of its own.
              </small>
              {safeMode ? (
                <p className="extensions-safe-mode" role="status">
                  Plugins are paused (Safe Mode). Only data themes are active.
                </p>
              ) : null}
              {installStatus ? <p className="extensions-status">{installStatus}</p> : null}
              {extensionList.length === 0 ? (
                <p className="extensions-empty">
                  No extensions installed. The built-in themes are always available in Appearance.
                </p>
              ) : (
                <div className="settings-list extensions-list">
                  {extensionList.map((extension) => (
                    <div className="extensions-item" key={extension.id}>
                      <div className="extensions-item-head">
                        <span className="extensions-item-title">
                          {extension.name}
                          <code>v{extension.version}</code>
                        </span>
                        <span className={`extensions-badge status-${extension.status}`}>
                          {extension.status}
                        </span>
                      </div>
                      <div className="extensions-item-meta">
                        <code>{extension.id}</code>
                        {extension.publisher ? <span>{extension.publisher}</span> : null}
                      </div>
                      {extension.description ? (
                        <p className="extensions-item-desc">{extension.description}</p>
                      ) : null}
                      {extension.themes.length > 0 ? (
                        <p className="extensions-item-themes">
                          Themes: {extension.themes.map((theme) => theme.title).join(', ')}
                        </p>
                      ) : null}
                      {extension.execution === 'sandbox' ? (
                        <>
                          <div className="extensions-item-meta">
                            <span className="extensions-tag">
                              Sandbox API v{extension.pluginApi ?? 1}
                            </span>
                            <span className="extensions-capabilities">
                              {describeCapabilities(extension.capabilities)}
                            </span>
                          </div>
                          {extension.status === 'awaiting_consent' ? (
                            <div className="extensions-consent-box">
                              <p>
                                This plugin stays paused until you approve the permissions above.
                              </p>
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={busy || consentBusyId === extension.id}
                                onClick={() => void grantConsent(extension)}
                              >
                                {consentBusyId === extension.id ? 'Approving…' : 'Approve & Enable'}
                              </Button>
                            </div>
                          ) : null}
                          {extension.runtimeError ? (
                            <p className="extensions-item-error">{extension.runtimeError}</p>
                          ) : null}
                          {extension.settingsSchema.length > 0 && extension.consentGranted ? (
                            <div className="extensions-settings-block">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  setPluginSettingsId((current) =>
                                    current === extension.id ? null : extension.id,
                                  )
                                }
                              >
                                {pluginSettingsId === extension.id
                                  ? 'Hide plugin settings'
                                  : 'Plugin settings'}
                              </Button>
                              {pluginSettingsId === extension.id ? (
                                <PluginSettingsForm
                                  client={client}
                                  extension={extension}
                                  onError={setError}
                                />
                              ) : null}
                            </div>
                          ) : null}
                        </>
                      ) : null}
                      {extension.error ? (
                        <p className="extensions-item-error">{extension.error}</p>
                      ) : null}
                      <div className="extensions-item-actions">
                        <label className="settings-check">
                          <input
                            type="checkbox"
                            checked={extension.enabled}
                            disabled={busy || !extension.consentGranted}
                            onChange={(event) =>
                              void setExtensionEnabled(extension, event.target.checked)
                            }
                          />
                          Enabled
                        </label>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() => void removeExtension(extension)}
                        >
                          Remove
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="settings-section">
              <span className="section-label">Workspace</span>
              <label className="field">
                <span>
                  Worktree root <em>optional</em>
                </span>
                <input
                  value={worktreeRoot}
                  onChange={(event) => setWorktreeRoot(event.target.value)}
                  placeholder={info?.defaultWorktreesRoot ?? 'Default worktree folder'}
                  maxLength={2000}
                  spellCheck={false}
                />
                <small className="field-hint">
                  New worktrees are created here. Empty uses{' '}
                  <code>{info?.defaultWorktreesRoot ?? 'the default worktree folder'}</code>.
                  Existing worktrees keep their paths; nothing is moved. An unusable folder is
                  reported when a task is created.
                </small>
              </label>
              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={copyEnvFiles}
                  onChange={(event) => setCopyEnvFiles(event.target.checked)}
                />
                Copy <code>.env</code> files into new worktrees
              </label>
              <small className="field-hint">
                Off by default: copied keys can end up in a workspace that does not ignore them.
                Copies are always refused when either file resolves outside the project or the
                worktree.
              </small>
            </div>

            <div className="settings-section">
              <span className="section-label">Harnesses</span>
              <div className="settings-list harness-list">
                {profiles.map((profile) => {
                  const enabled = !disabled.has(profile.id);
                  return (
                    <div className="settings-harness" key={profile.id}>
                      <label className="settings-row">
                        <input
                          type="checkbox"
                          checked={enabled}
                          onChange={(event) => toggle(profile.id, event.target.checked)}
                        />
                        <span className="settings-row-main">
                          <span className="settings-row-title">
                            {profile.label}
                            <code>{profile.command}</code>
                          </span>
                          <span className="settings-row-sub">{profile.description}</span>
                        </span>
                        <span className={`settings-avail ${profile.available ? 'ok' : ''}`}>
                          {profile.available ? 'found' : 'not found'}
                        </span>
                      </label>
                      <input
                        className="harness-args"
                        value={harnessArgs[profile.id] ?? ''}
                        onChange={(event) => setArgs(profile.id, event.target.value)}
                        placeholder="Extra launch arguments, e.g. --model opus"
                        maxLength={2000}
                        spellCheck={false}
                        aria-label={`${profile.label} launch arguments`}
                      />
                    </div>
                  );
                })}
              </div>
              <small className="field-hint">
                Arguments are added after the profile command and before resume flags. Quotes keep
                words together.
              </small>
            </div>

            <div className="settings-section">
              <span className="section-label">New tab</span>
              <label className="field">
                <span>Plus button starts</span>
                <select
                  className="settings-select"
                  value={newSessionDefault}
                  onChange={(event) =>
                    setNewSessionDefault(event.target.value as NewSessionDefault)
                  }
                >
                  <option value="ask">Ask every time</option>
                  {profiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.label}
                      {disabled.has(profile.id)
                        ? ' (disabled)'
                        : profile.available
                          ? ''
                          : ' (not found)'}
                    </option>
                  ))}
                </select>
                <small className="field-hint">
                  The plus button starts this profile directly. The arrow next to it always opens
                  the full picker. A disabled or missing default opens the picker instead.
                </small>
              </label>
            </div>

            <div className="settings-section">
              <span className="section-label">Custom command</span>
              <label className="field">
                <span>
                  Command <em>optional</em>
                </span>
                <input
                  value={customCommand}
                  onChange={(event) => setCustomCommand(event.target.value)}
                  placeholder="my-agent or C:\Tools\my-agent.cmd"
                  maxLength={2000}
                  spellCheck={false}
                />
                <small className="field-hint">
                  An executable on PATH or a full path. It starts in the task workspace and has no
                  resume support. Clear the field to hide it.
                </small>
              </label>
              <label className="field">
                <span>Launch arguments</span>
                <input
                  value={harnessArgs.custom ?? ''}
                  onChange={(event) => setArgs('custom', event.target.value)}
                  placeholder="Extra launch arguments"
                  maxLength={2000}
                  spellCheck={false}
                />
              </label>
            </div>

            <div className="settings-section">
              <span className="section-label">Updates</span>
              <div className="update-card">
                <div className="update-head">
                  <div className="update-main">
                    <span className={`update-state state-${updateStatus?.state ?? 'idle'}`}>
                      {updateTitle(updateStatus)}
                    </span>
                    <span className="update-meta">
                      version {updateStatus?.currentVersion ?? '—'}
                      {updateStatus?.availableVersion ? ` → ${updateStatus.availableVersion}` : ''}
                      {' · '}
                      {updateStatus?.feedUrl ? 'feed configured' : 'no feed'}
                    </span>
                  </div>
                  <div className="update-actions">
                    {updateStatus?.state === 'downloaded' ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="primary"
                        onClick={() => void installUpdate()}
                      >
                        Install and restart
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      disabled={!canCheck}
                      onClick={() => void checkUpdates()}
                    >
                      {updateStatus?.state === 'checking' ? 'Checking…' : 'Check now'}
                    </Button>
                  </div>
                </div>
                {updateStatus?.message ? (
                  <p className="update-message">{updateStatus.message}</p>
                ) : null}
                {typeof updateStatus?.percent === 'number' ? (
                  <div className="update-progress">
                    <span style={{ width: `${updateStatus.percent}%` }} />
                  </div>
                ) : null}
              </div>
              <label className="settings-check">
                <input
                  type="checkbox"
                  checked={updatesEnabled}
                  onChange={(event) => setUpdatesEnabled(event.target.checked)}
                />
                Check for updates automatically
              </label>
              <label className="field">
                <span>
                  Update feed <em>optional</em>
                </span>
                <input
                  value={updateFeedUrl}
                  onChange={(event) => setUpdateFeedUrl(event.target.value)}
                  placeholder={DEFAULT_UPDATE_FEED_URL}
                  maxLength={2000}
                  spellCheck={false}
                />
                <small className="field-hint">
                  A static directory serving electron-updater&apos;s <code>latest.yml</code>.
                  Packaged builds use the built-in GitHub Releases feed when this is empty and check
                  on launch and every six hours. Turning the switch off stops every check and drops
                  a downloaded installer; <code>NEST_UPDATE_URL</code> overrides the address.
                </small>
              </label>
            </div>
          </>
        )}

        <footer className="modal-foot">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={busy || profiles === null}
            onClick={() => void save()}
          >
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </footer>
      </div>
    </div>
  );
}

/**
 * The typed form of one plugin's settings. The host draws the inputs, so a
 * plugin declares keys, types and defaults but never renders a field itself.
 */
function PluginSettingsForm({
  client,
  extension,
  onError,
}: {
  client: NestClient;
  extension: ExtensionRecord;
  onError: (message: string) => void;
}) {
  const [values, setValues] = useState<PluginSettingValues | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void client
      .invoke('extensions.getPluginSettings', { id: extension.id })
      .then((loaded) => {
        if (cancelled) return;
        // Declared defaults fill the keys the plugin has not written yet.
        const next: PluginSettingValues = {};
        for (const definition of extension.settingsSchema) {
          next[definition.key] = definition.default;
        }
        setValues({ ...next, ...loaded });
      })
      .catch((loadError: unknown) => {
        if (!cancelled) onError(errorMessage(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [client, extension.id, extension.settingsSchema, onError]);

  const setValue = (key: string, value: string | number | boolean): void => {
    setValues((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const save = async (): Promise<void> => {
    if (!values) return;
    setBusy(true);
    setStatus(null);
    try {
      const saved = await client.invoke('extensions.updatePluginSettings', {
        id: extension.id,
        values,
      });
      if (!aliveRef.current) return;
      setValues(saved);
      setStatus('Plugin settings saved');
    } catch (saveError) {
      if (aliveRef.current) onError(errorMessage(saveError));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  if (!values) return <p className="extensions-settings-loading">Loading plugin settings…</p>;

  return (
    <div className="extensions-settings">
      {extension.settingsSchema.map((definition) => (
        <PluginSettingField
          key={definition.key}
          definition={definition}
          value={values[definition.key] ?? definition.default}
          onChange={(value) => setValue(definition.key, value)}
        />
      ))}
      <div className="extensions-settings-actions">
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save plugin settings'}
        </Button>
        {status ? <span className="extensions-settings-status">{status}</span> : null}
      </div>
    </div>
  );
}

/** One declared setting, drawn as the input its type asks for. */
function PluginSettingField({
  definition,
  value,
  onChange,
}: {
  definition: PluginSettingDefinition;
  value: string | number | boolean;
  onChange: (value: string | number | boolean) => void;
}) {
  const hint = definition.description ? (
    <small className="field-hint">{definition.description}</small>
  ) : null;

  if (definition.type === 'boolean') {
    return (
      <div className="extensions-settings-row">
        <label className="settings-check">
          <input
            type="checkbox"
            checked={Boolean(value)}
            onChange={(event) => onChange(event.target.checked)}
          />
          {definition.title}
        </label>
        {hint}
      </div>
    );
  }

  if (definition.type === 'string') {
    return (
      <label className="field">
        <span>{definition.title}</span>
        <input
          value={String(value)}
          maxLength={definition.maxLength}
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
        {hint}
      </label>
    );
  }

  return (
    <PluginNumberField
      title={definition.title}
      value={Number(value)}
      integer={definition.type === 'integer'}
      min={definition.minimum}
      max={definition.maximum}
      hint={hint}
      onChange={onChange}
    />
  );
}

/**
 * A declared numeric setting. The box keeps its own text so the user can clear
 * it and retype freely: a finite number inside the declared range reaches the
 * plugin on every valid keystroke, and blur or Enter commits a clamped value.
 */
function PluginNumberField({
  title,
  value,
  integer,
  min,
  max,
  hint,
  onChange,
}: {
  title: string;
  value: number;
  integer: boolean;
  min?: number | undefined;
  max?: number | undefined;
  hint: ReactNode;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));

  // A saved value, or one reloaded from the plugin, is the new baseline.
  useEffect(() => {
    setText(String(value));
  }, [value]);

  const inRange = (parsed: number): boolean =>
    (min === undefined || parsed >= min) && (max === undefined || parsed <= max);

  const commit = (): void => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    let clamped = parsed;
    if (min !== undefined) clamped = Math.max(min, clamped);
    if (max !== undefined) clamped = Math.min(max, clamped);
    if (integer) clamped = Math.round(clamped);
    onChange(clamped);
    setText(String(clamped));
  };

  return (
    <label className="field">
      <span>{title}</span>
      <input
        type="number"
        value={text}
        min={min}
        max={max}
        step={integer ? 1 : 'any'}
        onChange={(event) => {
          // The box keeps what was typed, including an empty one, so digits can
          // be deleted; only a finite in-range number is passed on.
          const next = event.target.value;
          setText(next);
          if (next.trim() === '') return;
          const parsed = Number(next);
          if (!Number.isFinite(parsed) || !inRange(parsed)) return;
          onChange(parsed);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
      />
      {hint}
    </label>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
}) {
  const [text, setText] = useState(String(value));

  useEffect(() => {
    setText(String(value));
  }, [value]);

  const commit = (): void => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    onChange(clamped);
    setText(String(clamped));
  };

  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        value={text}
        min={min}
        max={max}
        step={step}
        onChange={(event) => {
          // A valid in-range value applies immediately so the terminal preview
          // follows the field; clamping still happens on blur and Enter.
          const next = event.target.value;
          setText(next);
          if (next.trim() === '') return;
          const parsed = Number(next);
          if (Number.isFinite(parsed) && parsed >= min && parsed <= max) onChange(parsed);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
      />
    </label>
  );
}

function updateTitle(status: UpdateStatus | null): string {
  if (!status) return 'Updates unavailable';
  switch (status.state) {
    case 'idle':
      return 'Ready to check';
    case 'disabled':
      return 'Updates disabled';
    case 'checking':
      return 'Checking for updates…';
    case 'available':
      return `Version ${status.availableVersion ?? 'new'} found`;
    case 'not-available':
      return 'Up to date';
    case 'downloading':
      return status.percent === null ? 'Downloading…' : `Downloading ${status.percent}%`;
    case 'downloaded':
      return `Version ${status.availableVersion ?? 'new'} ready`;
    case 'error':
      return 'Update check failed';
    default:
      return 'Updates unavailable';
  }
}
