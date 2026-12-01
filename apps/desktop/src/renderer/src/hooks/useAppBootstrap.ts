import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import type {
  AppInfo,
  AppSettings,
  HarnessProfile,
  NestClient,
  Project,
  Session,
  Task,
  UpdateStatus,
} from '@nest/shared';
import { DEFAULT_UI_ACCENT } from '@nest/shared';
import {
  applySnapshot,
  emptySessions,
  listSessions,
  snapshotBaseline,
  type SessionsState,
} from '../state/sessions';
import { errorMessage } from '../utils';

/** The four settings that repaint the window chrome. */
export type Appearance = Pick<AppSettings, 'uiTheme' | 'uiDensity' | 'uiFontFamily' | 'uiAccent'>;

/**
 * Writes an appearance onto <html>. `main/index.ts` injects the same rules
 * before the first paint, so a restored window never flashes the wrong theme;
 * `SettingsDialog` mirrors them for its live preview.
 */
export function applyAppearance(appearance: Appearance): void {
  const root = document.documentElement;
  root.dataset.theme = appearance.uiTheme;
  root.style.setProperty('--density', String(appearance.uiDensity));
  if (appearance.uiFontFamily.trim()) {
    root.style.setProperty('--sans', appearance.uiFontFamily);
  } else {
    root.style.removeProperty('--sans');
  }
  // The light theme ships a darker accent than the dark default, so an untouched
  // blue keeps the theme's own --blue; a chosen swatch always wins.
  if (appearance.uiTheme === 'light' && appearance.uiAccent === DEFAULT_UI_ACCENT) {
    root.style.removeProperty('--blue');
  } else {
    root.style.setProperty('--blue', appearance.uiAccent);
  }
}

/** Level of a non-blocking message shown in the toast corner. */
export type NoticeLevel = 'info' | 'warn' | 'error';

/** Shows a non-blocking message; the shell owns the toast corner. */
export type Notify = (level: NoticeLevel, message: string) => void;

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
  const [tasks, setTasks] = useState<Task[]>([]);
  const [sessionState, setSessionState] = useState<SessionsState>(emptySessions);
  const sessions = useMemo(() => listSessions(sessionState), [sessionState]);
  const [harnesses, setHarnesses] = useState<HarnessProfile[]>([]);
  const [settings, setSettings] = useState<AppSettings | null>(null);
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
      const [nextProjects, nextTasks, nextSessions] = await Promise.all([
        client.invoke('projects.list', {}),
        client.invoke('tasks.list', {}),
        client.invoke('sessions.list', {}),
      ]);
      setProjects(nextProjects);
      setTasks(nextTasks);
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
      const [nextInfo, nextHarnesses, nextSettings] = await Promise.all([
        client.invoke('app.info', {}),
        client.invoke('harness.list', { includeDisabled: true }),
        client.invoke('settings.get', {}),
      ]);
      const baseline = snapshotBaseline(sessionStateRef.current);
      const [nextProjects, nextTasks, nextSessions] = await Promise.all([
        client.invoke('projects.list', {}),
        client.invoke('tasks.list', {}),
        client.invoke('sessions.list', {}),
      ]);
      setInfo(nextInfo);
      setHarnesses(nextHarnesses);
      setSettings(nextSettings);
      applyAppearance(nextSettings);
      setProjects(nextProjects);
      setTasks(nextTasks);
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
