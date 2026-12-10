import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type {
  AppInfo,
  AppSettings,
  ExtensionRecord,
  HarnessProfile,
  NestClient,
  PluginSlotSnapshot,
  Project,
  ProjectRoot,
  ResolvedExtensionTheme,
  Session,
  Task,
  UpdateStatus,
} from '@nest/shared';
import { computeAppearanceStylePlan } from '@nest/shared';
import {
  applySnapshot,
  emptySessions,
  listSessions,
  snapshotBaseline,
  type SessionsState,
} from '../state/sessions';
import { errorMessage } from '../utils';

/** The settings that repaint the window chrome. */
export type Appearance = Pick<
  AppSettings,
  'uiTheme' | 'uiThemeId' | 'uiDensity' | 'uiFontSize' | 'uiFontFamily' | 'uiAccent'
> &
  Partial<Pick<AppSettings, 'diffAppearance'>>;

/**
 * The themes an installed extension contributes, flattened out of the rows.
 * A disabled or broken extension contributes nothing, so its themes disappear
 * from the pickers and the window falls back to the base scheme.
 */
export function collectActiveExtensionThemes(
  extensions: readonly ExtensionRecord[],
): ResolvedExtensionTheme[] {
  return extensions
    .filter((extension) => extension.enabled && extension.status === 'active')
    .flatMap((extension) => extension.themes.map((theme) => ({ ...theme })));
}

/**
 * Writes an appearance onto <html>. `main/index.ts` injects the same rules
 * before the first paint, so a restored window never flashes the wrong theme;
 * `App.tsx` and `SettingsDialog` both call this so the live preview and the
 * saved window cannot drift apart.
 *
 * The plan comes from `@nest/shared`: base scheme first, then the selected
 * theme's tokens, then an explicit accent, and every token the theme does not
 * define is removed so a previous theme cannot leak through.
 */
export function applyAppearance(
  appearance: Appearance,
  activeThemes: readonly ResolvedExtensionTheme[] = [],
): void {
  const plan = computeAppearanceStylePlan(appearance, activeThemes);
  const root = document.documentElement;
  root.dataset.theme = plan.dataTheme;
  for (const [property, value] of Object.entries(plan.setProperties)) {
    root.style.setProperty(property, value);
  }
  for (const property of plan.removeProperties) {
    root.style.removeProperty(property);
  }
}

/** Level of a non-blocking message shown in the toast corner. */
export type NoticeLevel = 'info' | 'warn' | 'error';

/** The empty plugin slots: shown until the host answers, and after a failure. */
export const EMPTY_PLUGIN_SNAPSHOT: PluginSlotSnapshot = {
  safeMode: false,
  panels: [],
  statusBarItems: [],
  commands: [],
};

/** A button the toast offers, e.g. `Open` the session that received a prompt. */
export interface NoticeAction {
  label: string;
  onClick: () => void;
}

/**
 * Shows a non-blocking message; the shell owns the toast corner. The action is
 * optional, so a plain notice stays a plain notice.
 */
export type Notify = (level: NoticeLevel, message: string, action?: NoticeAction) => void;

/**
 * The task to fall back to: the one that was selected while it still exists and
 * is active, otherwise the main checkout — the place the user works by hand.
 */
function pickTaskId(tasks: Task[], current: string | null): string | null {
  const active = tasks.filter((task) => task.status === 'active');
  if (current && active.some((task) => task.id === current)) return current;
  return active.find((task) => task.kind === 'checkout')?.id ?? active[0]?.id ?? null;
}

/** What the shell loads once from the database, plus the reload helpers. */
export interface AppBootstrap {
  info: AppInfo | null;
  projects: Project[];
  setProjects: Dispatch<SetStateAction<Project[]>>;
  /** Saved composite roots: sidebar folders, not projects of their own. */
  roots: ProjectRoot[];
  setRoots: Dispatch<SetStateAction<ProjectRoot[]>>;
  tasks: Task[];
  setTasks: Dispatch<SetStateAction<Task[]>>;
  /** The rows the status handler reads outside the render cycle. */
  tasksRef: RefObject<Task[]>;
  // Session rows live in a reducer: every update is applied to the latest
  // state, so a late RPC answer cannot overwrite newer events (A14).
  sessionState: SessionsState;
  setSessionState: Dispatch<SetStateAction<SessionsState>>;
  sessionStateRef: RefObject<SessionsState>;
  sessions: Session[];
  harnesses: HarnessProfile[];
  settings: AppSettings | null;
  setSettings: Dispatch<SetStateAction<AppSettings | null>>;
  /** Installed data packages, as the Extensions section lists them. */
  extensions: ExtensionRecord[];
  /** Themes contributed by the enabled, working extensions. */
  activeExtensionThemes: ResolvedExtensionTheme[];
  refreshExtensions: () => Promise<void>;
  /** Panels, status bar items and commands the plugin host currently offers. */
  pluginSnapshot: PluginSlotSnapshot;
  setPluginSnapshot: Dispatch<SetStateAction<PluginSlotSnapshot>>;
  refreshPlugins: () => Promise<void>;
  selectedTaskId: string | null;
  setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
  loading: boolean;
  loadError: string | null;
  updateStatus: UpdateStatus | null;
  setUpdateStatus: Dispatch<SetStateAction<UpdateStatus | null>>;
  // Full harness list drives resume support, while disabled profiles stay out
  // of the start pickers. Both come from the same cached registry.
  visibleHarnesses: HarnessProfile[];
  resumableHarnesses: Set<string>;
  allHarnessesDisabled: boolean;
  loadInitial: () => Promise<void>;
  refreshAll: () => Promise<void>;
  refreshHarnesses: () => Promise<void>;
}

/**
 * The application-level slice: what the app knows about itself, its projects,
 * tasks and sessions, the selected task, the harness registry and the update
 * state. Everything here is loaded once on mount and refreshed on demand.
 */
export function useAppBootstrap(client: NestClient, notify: Notify): AppBootstrap {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [roots, setRoots] = useState<ProjectRoot[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [sessionState, setSessionState] = useState<SessionsState>(emptySessions);
  const sessions = useMemo(() => listSessions(sessionState), [sessionState]);
  const [harnesses, setHarnesses] = useState<HarnessProfile[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [extensions, setExtensions] = useState<ExtensionRecord[]>([]);
  const [pluginSnapshot, setPluginSnapshot] = useState<PluginSlotSnapshot>(EMPTY_PLUGIN_SNAPSHOT);
  const activeExtensionThemes = useMemo(
    () => collectActiveExtensionThemes(extensions),
    [extensions],
  );
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);

  const tasksRef = useRef<Task[]>([]);
  const sessionStateRef = useRef<SessionsState>(emptySessions);
  tasksRef.current = tasks;
  sessionStateRef.current = sessionState;

  const refreshAll = useCallback(async () => {
    // The revision is read before the request: on arrival, rows touched after
    // it keep their newer value and rows closed meanwhile stay closed.
    const baseline = snapshotBaseline(sessionStateRef.current);
    try {
      const [nextProjects, nextTasks, nextSessions, nextRoots] = await Promise.all([
        client.invoke('projects.list', {}),
        client.invoke('tasks.list', {}),
        client.invoke('sessions.list', {}),
        // An older preload may not answer: no saved root is not an error.
        client.invoke('projects.listRoots', {}).catch(() => [] as ProjectRoot[]),
      ]);
      setProjects(nextProjects);
      setTasks(nextTasks);
      setRoots(nextRoots);
      setSessionState((prev) => applySnapshot(prev, nextSessions, baseline));
      setSelectedTaskId((current) => pickTaskId(nextTasks, current));
    } catch (error) {
      notify('error', errorMessage(error));
    }
  }, [client, notify]);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      // One round trip, not two: the four rows and the five startup answers do
      // not depend on each other, and the baseline is read before both.
      const baseline = snapshotBaseline(sessionStateRef.current);
      const [
        nextInfo,
        nextHarnesses,
        nextSettings,
        nextExtensions,
        nextPlugins,
        nextProjects,
        nextTasks,
        nextSessions,
        nextRoots,
      ] = await Promise.all([
        client.invoke('app.info', {}),
        client.invoke('harness.list', { includeDisabled: true }),
        client.invoke('settings.get', {}),
        // Older preloads and the browser mock may not answer: no extension is
        // not an error, the built-in themes keep working.
        client.invoke('extensions.list', {}).catch(() => [] as ExtensionRecord[]),
        // The plugin host may be absent (Safe Mode, an older preload): no
        // plugin UI is not an error either.
        client.invoke('plugins.snapshot', {}).catch(() => EMPTY_PLUGIN_SNAPSHOT),
        client.invoke('projects.list', {}),
        client.invoke('tasks.list', {}),
        client.invoke('sessions.list', {}),
        // An older preload may not answer: no saved root is not an error.
        client.invoke('projects.listRoots', {}).catch(() => [] as ProjectRoot[]),
      ]);
      setInfo(nextInfo);
      setHarnesses(nextHarnesses);
      setSettings(nextSettings);
      setExtensions(nextExtensions);
      setPluginSnapshot(nextPlugins);
      applyAppearance(nextSettings, collectActiveExtensionThemes(nextExtensions));
      setProjects(nextProjects);
      setTasks(nextTasks);
      setRoots(nextRoots);
      setSessionState((prev) => applySnapshot(prev, nextSessions, baseline));
      setSelectedTaskId((current) => pickTaskId(nextTasks, current));
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    void client
      .invoke('updates.status', {})
      .then(setUpdateStatus)
      .catch(() => {});
  }, [client]);

  const refreshHarnesses = useCallback(async () => {
    try {
      setHarnesses(await client.invoke('harness.list', { includeDisabled: true }));
    } catch (error) {
      notify('error', errorMessage(error));
    }
  }, [client, notify]);

  const refreshExtensions = useCallback(async () => {
    try {
      setExtensions(await client.invoke('extensions.list', {}));
    } catch (error) {
      notify('error', errorMessage(error));
    }
  }, [client, notify]);

  const refreshPlugins = useCallback(async () => {
    try {
      setPluginSnapshot(await client.invoke('plugins.snapshot', {}));
    } catch (error) {
      notify('error', errorMessage(error));
    }
  }, [client, notify]);

  // A theme can arrive or go away while the window is open: installing,
  // disabling or removing an extension repaints with the same plan the first
  // load used, so a removed theme falls straight back to the base scheme.
  useEffect(() => {
    if (!settings) return;
    applyAppearance(settings, activeExtensionThemes);
  }, [settings, activeExtensionThemes]);

  // Full harness list drives resume support, while disabled profiles stay out
  // of the start pickers. Both come from the same cached registry.
  const visibleHarnesses = useMemo(
    () =>
      settings
        ? harnesses.filter((harness) => !settings.disabledHarnesses.includes(harness.id))
        : harnesses,
    [harnesses, settings],
  );
  const resumableHarnesses = useMemo(
    () =>
      new Set(
        harnesses.filter((harness) => harness.resumeArgs.length > 0).map((harness) => harness.id),
      ),
    [harnesses],
  );
  const allHarnessesDisabled = harnesses.length > 0 && visibleHarnesses.length === 0;

  return {
    info,
    projects,
    setProjects,
    roots,
    setRoots,
    tasks,
    setTasks,
    tasksRef,
    sessionState,
    setSessionState,
    sessionStateRef,
    sessions,
    harnesses,
    settings,
    setSettings,
    extensions,
    activeExtensionThemes,
    refreshExtensions,
    pluginSnapshot,
    setPluginSnapshot,
    refreshPlugins,
    selectedTaskId,
    setSelectedTaskId,
    loading,
    loadError,
    updateStatus,
    setUpdateStatus,
    visibleHarnesses,
    resumableHarnesses,
    allHarnessesDisabled,
    loadInitial,
    refreshAll,
    refreshHarnesses,
  };
}
