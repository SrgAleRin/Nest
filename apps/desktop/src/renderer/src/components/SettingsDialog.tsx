import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  DEFAULT_DIFF_APPEARANCE,
  DEFAULT_LOGGING_SETTINGS,
  DEFAULT_STATUS_PALETTE,
  DEFAULT_TERMINAL_PREFERENCES,
  DEFAULT_UI_ACCENT,
  DEFAULT_UI_FONT_SIZE,
  listAvailableThemeOptions,
  listTerminalColorSchemes,
  resolveAppearanceStatusPalette,
  resolveTerminalPalette,
  type AppInfo,
  type AppSettings,
  type BundledExtension,
  type CustomShell,
  type DiffAppearance,
  type ExtensionRecord,
  type HarnessId,
  type HarnessProfile,
  type LoggingSettings,
  type NestClient,
  type NewSessionDefault,
  type ResolvedExtensionTheme,
  type StatusPalette,
  type TerminalColorOverrides,
  type TerminalPreferences,
  type UiTheme,
  type UpdateStatus,
} from '@nest/shared';
import { Button } from '@nest/ui';
import {
  CloseIcon,
  DiffSplitIcon,
  EyeIcon,
  FolderIcon,
  FolderOpenIcon,
  GearIcon,
  PlayIcon,
  RefreshIcon,
  TerminalIcon,
} from './Icons';
import { SettingsListSkeleton } from './PanelSkeletons';
import {
  applyAppearance,
  collectActiveExtensionThemes,
  type Appearance,
} from '../hooks/useAppBootstrap';
import { errorMessage } from '../utils';
import { AppearanceSection } from './settings/AppearanceSection';
import { DiffSection } from './settings/DiffSection';
import { ExtensionsSection } from './settings/ExtensionsSection';
import { HarnessesSection } from './settings/HarnessesSection';
import { LoggingSection } from './settings/LoggingSection';
import { TerminalSection } from './settings/TerminalSection';
import { UpdatesSection } from './settings/UpdatesSection';
import { WorkspaceSection } from './settings/WorkspaceSection';
import {
  harnessEnvPatch,
  isSettingsDirty,
  matchSettingsCategories,
  normalizeTerminalColorOverrides,
  settingsCategoryMeta,
  SETTINGS_CATEGORIES,
  type SettingsCategoryId,
} from './settings/types';

export { describeCapabilities } from './settings/ExtensionsSection';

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

/** Whether a theme id belongs to the given extension package. */
function belongsTo(id: string | null | undefined, extensionId: string): boolean {
  return Boolean(id && id.startsWith(`${extensionId}/`));
}

/**
 * The glyph beside one category label. It is decoration only: the tab keeps its
 * exact label as its accessible name, so `role="tab"` queries stay unchanged.
 */
function SettingsCategoryIcon({ id }: { id: SettingsCategoryId }) {
  const size = 13;
  switch (id) {
    case 'appearance':
      return <EyeIcon size={size} />;
    case 'terminal':
      return <TerminalIcon size={size} />;
    case 'diff':
      return <DiffSplitIcon size={size} />;
    case 'harnesses':
      return <PlayIcon size={size} />;
    case 'workspace':
      return <FolderIcon size={size} />;
    case 'extensions':
      return <GearIcon size={size} />;
    case 'updates':
      return <RefreshIcon size={size} />;
    case 'logs':
      return <FolderOpenIcon size={size} />;
    default:
      return null;
  }
}

/**
 * Memoized: the shell re-renders on every git status tick and session status
 * change, and the settings tree is large. The shell passes stable callbacks, so
 * only the dialog's own state re-renders it.
 */
export const SettingsDialog = memo(function SettingsDialog({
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
  const [harnessEnv, setHarnessEnv] = useState<Partial<Record<HarnessId, string>>>({});
  const [shellCommand, setShellCommand] = useState('');
  const [customShells, setCustomShells] = useState<CustomShell[]>([]);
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
  const [uiFontSize, setUiFontSize] = useState(DEFAULT_UI_FONT_SIZE);
  const [uiFontFamily, setUiFontFamily] = useState('');
  const [uiAccent, setUiAccent] = useState(DEFAULT_UI_ACCENT);
  const [diffAppearance, setDiffAppearance] = useState<DiffAppearance>(DEFAULT_DIFF_APPEARANCE);
  const [statusPalette, setStatusPalette] = useState<StatusPalette>(DEFAULT_STATUS_PALETTE);
  const [logging, setLogging] = useState<LoggingSettings>(DEFAULT_LOGGING_SETTINGS);
  const [extensionList, setExtensionList] = useState<ExtensionRecord[]>(initialExtensions ?? []);
  /** The packages that ship with the app, offered whether or not they are installed. */
  const [bundledExtensions, setBundledExtensions] = useState<BundledExtension[]>([]);
  /** The bundled package whose install is in flight, if any. */
  const [bundledBusyId, setBundledBusyId] = useState<string | null>(null);
  const [extensionsLoaded, setExtensionsLoaded] = useState(false);
  const [installBusy, setInstallBusy] = useState(false);
  const [installStatus, setInstallStatus] = useState<string | null>(null);
  /** The extension whose consent request is in flight, if any. */
  const [consentBusyId, setConsentBusyId] = useState<string | null>(null);
  /** The extension whose plugin settings form is open, if any. */
  const [pluginSettingsId, setPluginSettingsId] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  /** What the dialog loaded, so the footer can tell an edit from the baseline. */
  const [loadedSettings, setLoadedSettings] = useState<AppSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeCategory, setActiveCategory] = useState<SettingsCategoryId>('appearance');
  const [query, setQuery] = useState('');
  const aliveRef = useRef(true);
  /** The appearance the dialog opened with; cancelling puts it back. */
  const savedAppearanceRef = useRef<Appearance | null>(null);
  /** True once the preview may touch the document, and false again on save. */
  const previewRef = useRef(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef(new Map<SettingsCategoryId, HTMLButtonElement | null>());
  const queryRef = useRef(query);
  queryRef.current = query;

  // The themes the pickers may offer: built-in catalog first, then whatever the
  // active extensions contribute. Until the dialog's own list arrives, the
  // shell's answer stands in, so the preview cannot flash the base scheme.
  const dialogThemes = useMemo(() => collectActiveExtensionThemes(extensionList), [extensionList]);
  const activeThemes = extensionsLoaded ? dialogThemes : (bootstrapThemes ?? dialogThemes);
  const activeThemesRef = useRef<readonly ResolvedExtensionTheme[]>(activeThemes);
  activeThemesRef.current = activeThemes;

  const themeOptions = useMemo(() => listAvailableThemeOptions(extensionList), [extensionList]);
  const resolvedStatusPalette = useMemo(
    () =>
      resolveAppearanceStatusPalette({ uiTheme, uiThemeId, uiAccent, statusPalette }, activeThemes),
    [uiTheme, uiThemeId, uiAccent, statusPalette, activeThemes],
  );
  const previewTerminalTheme = useMemo(
    () => resolveTerminalPalette(terminal, uiTheme, uiThemeId, activeThemes),
    [terminal, uiTheme, uiThemeId, activeThemes],
  );
  /** The scheme palette without the overrides: the override rows reset to it. */
  const baseTerminalPalette = useMemo(
    () =>
      resolveTerminalPalette(
        { ...terminal, colorOverrides: undefined },
        uiTheme,
        uiThemeId,
        activeThemes,
      ),
    [terminal, uiTheme, uiThemeId, activeThemes],
  );
  /** Every scheme the picker offers: legacy palettes, terminal schemes, catalog and extensions. */
  const terminalColorSchemes = useMemo(
    () => listTerminalColorSchemes(activeThemes),
    [activeThemes],
  );

  /** The categories the content pane paints: all matches while searching. */
  const matchingCategories = useMemo(() => matchSettingsCategories(query), [query]);
  const searching = query.trim().length > 0;
  const visibleCategories: SettingsCategoryId[] = searching ? matchingCategories : [activeCategory];

  const currentSettings = useMemo<AppSettings>(
    () => ({
      disabledHarnesses: [...disabled] as HarnessId[],
      customCommand,
      harnessArgs,
      harnessEnv,
      shellCommand,
      customShells,
      terminal,
      diffAppearance,
      worktreeRoot,
      copyEnvFiles,
      updateFeedUrl,
      updatesEnabled,
      newSessionDefault,
      uiDensity,
      uiFontSize,
      uiTheme,
      uiThemeId,
      uiFontFamily,
      uiAccent,
      statusPalette,
      logging,
    }),
    [
      disabled,
      customCommand,
      harnessArgs,
      harnessEnv,
      shellCommand,
      customShells,
      terminal,
      diffAppearance,
      worktreeRoot,
      copyEnvFiles,
      updateFeedUrl,
      updatesEnabled,
      newSessionDefault,
      uiDensity,
      uiFontSize,
      uiTheme,
      uiThemeId,
      uiFontFamily,
      uiAccent,
      statusPalette,
      logging,
    ],
  );
  const dirty = useMemo(
    () => isSettingsDirty(loadedSettings, currentSettings),
    [loadedSettings, currentSettings],
  );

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
    try {
      // The bundled list carries no installed copy, so it is reloaded after any
      // change to say which packages are still on offer.
      const bundled = await client.invoke('extensions.listBundled', {});
      if (aliveRef.current) setBundledExtensions(bundled);
    } catch {
      // An older preload does not ship packages; nothing is offered.
      if (aliveRef.current) setBundledExtensions([]);
    }
  }, [client]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [settings, list, status, appInfo, installed, bundled] = await Promise.all([
        client.invoke('settings.get', {}),
        client.invoke('harness.list', { includeDisabled: true }),
        // Updates are optional: an older preload or a failed call must not
        // block harness settings.
        client.invoke('updates.status', {}).catch(() => null),
        // The resolved default root is what an empty field means.
        client.invoke('app.info', {}).catch(() => null),
        // Extensions are optional too: no package is not an error.
        client.invoke('extensions.list', {}).catch(() => [] as ExtensionRecord[]),
        client.invoke('extensions.listBundled', {}).catch(() => [] as BundledExtension[]),
      ]);
      if (!aliveRef.current) return;
      // The custom profile is configured through the text field, not
      // through a checkbox, so it is not part of the toggle list.
      setProfiles(list.filter((profile) => profile.source === 'builtin'));
      setDisabled(new Set(settings.disabledHarnesses));
      setCustomCommand(settings.customCommand);
      setHarnessArgs(settings.harnessArgs);
      setHarnessEnv(settings.harnessEnv);
      setShellCommand(settings.shellCommand);
      setCustomShells(settings.customShells);
      setTerminal(settings.terminal);
      setWorktreeRoot(settings.worktreeRoot);
      setCopyEnvFiles(settings.copyEnvFiles);
      setUpdateFeedUrl(settings.updateFeedUrl);
      setUpdatesEnabled(settings.updatesEnabled);
      setNewSessionDefault(settings.newSessionDefault);
      setUiTheme(settings.uiTheme);
      setUiThemeId(settings.uiThemeId ?? null);
      setUiDensity(settings.uiDensity);
      setUiFontSize(settings.uiFontSize);
      setUiFontFamily(settings.uiFontFamily);
      setUiAccent(settings.uiAccent);
      setDiffAppearance(settings.diffAppearance);
      setStatusPalette(settings.statusPalette);
      setLogging(settings.logging);
      setExtensionList(installed);
      setBundledExtensions(bundled);
      setExtensionsLoaded(true);
      setLoadedSettings(settings);
      savedAppearanceRef.current = {
        uiTheme: settings.uiTheme,
        uiThemeId: settings.uiThemeId ?? null,
        uiDensity: settings.uiDensity,
        uiFontSize: settings.uiFontSize,
        uiFontFamily: settings.uiFontFamily,
        uiAccent: settings.uiAccent,
        diffAppearance: settings.diffAppearance,
        statusPalette: settings.statusPalette,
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
  // The write is coalesced into one animation frame: a slider drag fires an
  // input event per pixel, and each `applyAppearance` invalidates the computed
  // style of the whole document.
  useEffect(() => {
    if (!previewRef.current) return;
    const appearance = {
      uiTheme,
      uiThemeId,
      uiDensity,
      uiFontSize,
      uiFontFamily,
      uiAccent,
      diffAppearance,
      statusPalette,
    };
    const frame = requestAnimationFrame(() => applyAppearance(appearance, activeThemes));
    return () => cancelAnimationFrame(frame);
  }, [
    uiTheme,
    uiThemeId,
    uiDensity,
    uiFontSize,
    uiFontFamily,
    uiAccent,
    diffAppearance,
    statusPalette,
    activeThemes,
  ]);

  useEffect(() => {
    return client.on((event) => {
      if (event.type === 'updates:status') setUpdateStatus(event.status);
      // A package installed or removed elsewhere changes what the pickers offer.
      if (event.type === 'extensions:changed') void refreshExtensions();
    });
  }, [client, refreshExtensions]);

  // Every switch of category starts at the top of its pane.
  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [activeCategory, query]);

  const saveRef = useRef<() => void>(() => {});
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A control that already acted on the key (a plugin form, a select) keeps
      // the event: Escape must not also close the window under it.
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        // The filter box swallows the first Escape to clear itself.
        if (
          searchRef.current &&
          document.activeElement === searchRef.current &&
          queryRef.current.trim()
        ) {
          setQuery('');
          event.preventDefault();
          return;
        }
        closeRef.current();
        return;
      }
      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        (event.code === 'KeyS' || event.key.toLowerCase() === 's')
      ) {
        event.preventDefault();
        saveRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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

  const setEnv = (id: HarnessId, value: string): void => {
    setHarnessEnv((prev) => ({ ...prev, [id]: value }));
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

  /** `builtin:*` picks a Nest palette, `id:*` a terminal, catalog or extension scheme. */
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

  /** Back to the default scheme; the colour overrides the user picked stay on top. */
  const resetTerminalScheme = (): void => {
    setTerminal((prev) => ({
      ...prev,
      theme: DEFAULT_TERMINAL_PREFERENCES.theme,
      themeId: null,
    }));
  };

  const setTerminalOverrides = (next: TerminalColorOverrides | undefined): void => {
    setTerminal((prev) => ({ ...prev, colorOverrides: next }));
  };

  const updateDiffAppearance = (patch: Partial<DiffAppearance>): void => {
    setDiffAppearance((current) => ({ ...current, ...patch }));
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

  const installBundledExtension = async (bundled: BundledExtension): Promise<void> => {
    setBundledBusyId(bundled.id);
    setError(null);
    setInstallStatus(null);
    try {
      const result = await client.invoke('extensions.installBundled', { id: bundled.id });
      await refreshExtensions();
      if (!aliveRef.current) return;
      setInstallStatus(
        result.replacedVersion
          ? `Updated ${result.extension.name} to v${result.extension.version}`
          : `Installed ${result.extension.name} v${result.extension.version}`,
      );
    } catch (installError) {
      setError(errorMessage(installError));
    } finally {
      if (aliveRef.current) setBundledBusyId(null);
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
        // An override set that lost every entry is stored as "no overrides".
        colorOverrides: normalizeTerminalColorOverrides(terminal.colorOverrides),
      };

      const settings = await client.invoke('settings.update', {
        disabledHarnesses: [...disabled] as HarnessId[],
        customCommand: customCommand.trim(),
        harnessArgs: args,
        harnessEnv: harnessEnvPatch(harnessEnv),
        shellCommand: shellCommand.trim(),
        customShells: customShells.map((shell) => ({
          ...shell,
          label: shell.label.trim(),
          command: shell.command.trim(),
          args: shell.args.trim(),
        })),
        terminal: normalizedTerminal,
        diffAppearance,
        worktreeRoot: worktreeRoot.trim(),
        copyEnvFiles,
        updateFeedUrl: updateFeedUrl.trim(),
        updatesEnabled,
        newSessionDefault,
        uiDensity,
        uiFontSize,
        uiTheme,
        uiThemeId: uiThemeId ?? null,
        uiFontFamily: uiFontFamily.trim(),
        uiAccent,
        statusPalette,
        logging,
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

  saveRef.current = () => {
    if (profiles === null || busy) return;
    void save();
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
    updateStatus?.state === 'downloaded' ||
    updateStatus?.state === 'installing';
  const canCheck =
    Boolean(updatesEnabled && updateStatus?.enabled && updateStatus.feedUrl) &&
    !busy &&
    !updateBusy;

  /** Switching to a category leaves the filter, so the pane shows that one. */
  const selectCategory = (id: SettingsCategoryId): void => {
    setActiveCategory(id);
    setQuery('');
    tabRefs.current.get(id)?.focus();
  };

  const onTablistKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const index = SETTINGS_CATEGORIES.findIndex((category) => category.id === activeCategory);
    let next = -1;
    if (event.key === 'ArrowDown') next = (index + 1) % SETTINGS_CATEGORIES.length;
    else if (event.key === 'ArrowUp')
      next = (index - 1 + SETTINGS_CATEGORIES.length) % SETTINGS_CATEGORIES.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = SETTINGS_CATEGORIES.length - 1;
    if (next < 0) return;
    const meta = SETTINGS_CATEGORIES[next];
    if (!meta) return;
    event.preventDefault();
    selectCategory(meta.id);
  };

  const renderSection = (id: SettingsCategoryId): ReactNode => {
    switch (id) {
      case 'appearance':
        return (
          <AppearanceSection
            uiTheme={uiTheme}
            uiThemeId={uiThemeId}
            themeOptions={themeOptions}
            uiDensity={uiDensity}
            uiFontSize={uiFontSize}
            uiFontFamily={uiFontFamily}
            uiAccent={uiAccent}
            statusPalette={statusPalette}
            resolvedStatusPalette={resolvedStatusPalette}
            onSelectBaseTheme={selectBaseTheme}
            onSelectThemePack={selectThemePack}
            onDensityChange={setUiDensity}
            onFontSizeChange={setUiFontSize}
            onFontFamilyChange={setUiFontFamily}
            onAccentChange={setUiAccent}
            onStatusPaletteChange={setStatusPalette}
          />
        );
      case 'terminal':
        return (
          <TerminalSection
            terminal={terminal}
            shellCommand={shellCommand}
            customShells={customShells}
            previewPalette={previewTerminalTheme}
            basePalette={baseTerminalPalette}
            schemes={terminalColorSchemes}
            onTerminalChange={setTerminalValue}
            onSelectScheme={selectTerminalTheme}
            onOverridesChange={setTerminalOverrides}
            onResetScheme={resetTerminalScheme}
            onShellCommandChange={setShellCommand}
            onCustomShellsChange={setCustomShells}
          />
        );
      case 'diff':
        return (
          <DiffSection
            diffAppearance={diffAppearance}
            onChange={updateDiffAppearance}
            onReset={() => setDiffAppearance(DEFAULT_DIFF_APPEARANCE)}
          />
        );
      case 'harnesses':
        return (
          <HarnessesSection
            profiles={profiles ?? []}
            disabled={disabled}
            harnessArgs={harnessArgs}
            harnessEnv={harnessEnv}
            customCommand={customCommand}
            newSessionDefault={newSessionDefault}
            onToggle={toggle}
            onArgsChange={setArgs}
            onEnvChange={setEnv}
            onCustomCommandChange={setCustomCommand}
            onNewSessionDefaultChange={setNewSessionDefault}
          />
        );
      case 'workspace':
        return (
          <WorkspaceSection
            client={client}
            worktreeRoot={worktreeRoot}
            copyEnvFiles={copyEnvFiles}
            defaultWorktreesRoot={info?.defaultWorktreesRoot}
            onWorktreeRootChange={setWorktreeRoot}
            onCopyEnvFilesChange={setCopyEnvFiles}
            onError={setError}
          />
        );
      case 'extensions':
        return (
          <ExtensionsSection
            client={client}
            extensionList={extensionList}
            bundledExtensions={bundledExtensions}
            bundledBusyId={bundledBusyId}
            safeMode={safeMode}
            installBusy={installBusy}
            installStatus={installStatus}
            consentBusyId={consentBusyId}
            pluginSettingsId={pluginSettingsId}
            busy={busy}
            onInstall={() => void installExtension()}
            onInstallBundled={(bundled) => void installBundledExtension(bundled)}
            onToggleEnabled={(extension, enabled) => void setExtensionEnabled(extension, enabled)}
            onRemove={(extension) => void removeExtension(extension)}
            onGrantConsent={(extension) => void grantConsent(extension)}
            onTogglePluginSettings={(id) =>
              setPluginSettingsId((current) => (current === id ? null : id))
            }
            onError={setError}
          />
        );
      case 'updates':
        return (
          <UpdatesSection
            updateStatus={updateStatus}
            updatesEnabled={updatesEnabled}
            updateFeedUrl={updateFeedUrl}
            info={info}
            canCheck={canCheck}
            onCheckUpdates={() => void checkUpdates()}
            onInstallUpdate={() => void installUpdate()}
            onUpdatesEnabledChange={setUpdatesEnabled}
            onFeedUrlChange={setUpdateFeedUrl}
          />
        );
      case 'logs':
        return (
          <LoggingSection
            client={client}
            logging={logging}
            onChange={(patch) => setLogging((current) => ({ ...current, ...patch }))}
            onError={setError}
          />
        );
      default:
        return null;
    }
  };

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div
        className="modal settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="settings-modal-head">
          <div className="settings-modal-title">
            <h2>Settings</h2>
            <p>Every Nest setting, one category at a time.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <CloseIcon />
          </button>
        </header>

        {error ? (
          <div className="settings-error settings-error-bar">
            <span>{error}</span>
            {profiles === null ? (
              <button type="button" className="link-btn" onClick={() => void load()}>
                Try again
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="settings-shell">
          <nav className="settings-nav" aria-label="Settings navigation">
            <div className="settings-search">
              <input
                ref={searchRef}
                type="search"
                className="settings-search-input"
                value={query}
                placeholder="Filter settings…"
                aria-label="Filter settings"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
              />
              {searching ? (
                <button
                  type="button"
                  className="settings-search-clear"
                  aria-label="Clear settings filter"
                  onClick={() => {
                    setQuery('');
                    searchRef.current?.focus();
                  }}
                >
                  <CloseIcon />
                </button>
              ) : null}
            </div>

            <div
              className="settings-nav-list"
              role="tablist"
              aria-orientation="vertical"
              aria-label="Settings sections"
              onKeyDown={onTablistKeyDown}
            >
              {SETTINGS_CATEGORIES.map((category) => {
                const selected = !searching && category.id === activeCategory;
                const matched = matchingCategories.includes(category.id);
                return (
                  <button
                    key={category.id}
                    type="button"
                    role="tab"
                    id={`settings-tab-${category.id}`}
                    className={`settings-nav-item${searching && !matched ? ' inactive' : ''}`}
                    aria-selected={selected}
                    aria-controls="settings-panel"
                    tabIndex={category.id === activeCategory ? 0 : -1}
                    data-settings-tab={category.id}
                    ref={(element) => {
                      tabRefs.current.set(category.id, element);
                    }}
                    onClick={() => selectCategory(category.id)}
                  >
                    <span className="settings-nav-icon" aria-hidden="true">
                      <SettingsCategoryIcon id={category.id} />
                    </span>
                    <span className="settings-nav-label">{category.label}</span>
                    {category.id === 'extensions' && extensionList.length > 0 ? (
                      <span className="settings-nav-badge" aria-hidden="true">
                        {extensionList.length}
                      </span>
                    ) : null}
                    {category.id === 'updates' &&
                    (updateStatus?.state === 'available' ||
                      updateStatus?.state === 'downloaded') ? (
                      <span className="settings-nav-dot" aria-hidden="true" />
                    ) : null}
                  </button>
                );
              })}
            </div>

            <p className="settings-nav-hint">
              {searching
                ? `${matchingCategories.length} of ${SETTINGS_CATEGORIES.length} sections shown`
                : 'Unsaved edits preview live and revert on Cancel.'}
            </p>
          </nav>

          <div
            className="settings-content"
            role="tabpanel"
            id="settings-panel"
            aria-labelledby={`settings-tab-${activeCategory}`}
            ref={contentRef}
          >
            {profiles === null && !error ? (
              <SettingsListSkeleton />
            ) : profiles === null ? (
              <div className="settings-loading">Could not load settings.</div>
            ) : visibleCategories.length === 0 ? (
              <p className="settings-empty">No settings match “{query.trim()}”.</p>
            ) : (
              visibleCategories.map((id) => {
                const meta = settingsCategoryMeta(id);
                return (
                  <div className="settings-pane" key={id}>
                    <div className="settings-pane-head">
                      <h3>{meta.label}</h3>
                      <p>{meta.description}</p>
                    </div>
                    {renderSection(id)}
                  </div>
                );
              })
            )}
          </div>
        </div>

        <footer className="modal-foot settings-foot">
          <span className="settings-dirty" role="status">
            {dirty ? 'Unsaved changes' : ''}
          </span>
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
});
