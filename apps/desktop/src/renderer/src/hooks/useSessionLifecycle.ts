import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { isLiveSessionStatus } from '@nest/shared';
import type { HarnessConversation, NestClient, Session, SessionStatus, Task } from '@nest/shared';
import { unreadTotal } from '../notifications';
import { READY_ACK_DELAY_MS, shouldAcknowledgeReady } from '../readyAcknowledgement';
import { harnessHistoryCache } from '../state/harnessHistoryCache';
import { sessionSending } from '../state/sessionSending';
import type { CenterTabsStore } from '../state/centerTabs';
import {
  forgetSession,
  rememberSession,
  resolveSelectedSession,
  type SessionTabs,
} from '../state/sessionTabs';
import {
  removeSession,
  reorderTaskSessions,
  upsertSession,
  type SessionsState,
} from '../state/sessions';
import { errorMessage } from '../utils';
import type { Notify } from './useAppBootstrap';

export interface SessionLifecycleDeps {
  client: NestClient;
  notify: Notify;
  sessions: Session[];
  setSessionState: Dispatch<SetStateAction<SessionsState>>;
  selectedTaskId: string | null;
  terminalVisible: boolean;
  setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
  centerTabs: CenterTabsStore;
}

/** Session tabs, unread badges and the start/stop/resume actions. */
export interface SessionLifecycle {
  sessionTabs: SessionTabs;
  setSessionTabs: Dispatch<SetStateAction<SessionTabs>>;
  unread: Record<string, number>;
  setUnread: Dispatch<SetStateAction<Record<string, number>>>;
  busy: boolean;
  activateSessionId: string | null;
  setActivateSessionId: Dispatch<SetStateAction<string | null>>;
  selectedSessionId: string | null;
  viewingSessionIdRef: RefObject<string | null>;
  /** Previous status per session, for the end-of-session policy. */
  sessionStatusRef: RefObject<Map<string, SessionStatus>>;
  selectedSessions: Session[];
  selectedSession: Session | null;
  unreadCount: number;
  startSession: (harnessId: string, taskId?: string) => Promise<void>;
  openConversation: (
    taskId: string,
    conversation: HarnessConversation,
    targetHarnessId?: string,
  ) => Promise<void>;
  restartSession: (session: Session) => Promise<void>;
  resumeSession: (session: Session) => Promise<void>;
  stopSession: (sessionId: string) => Promise<void>;
  closeSession: (session: Session) => Promise<void>;
  /** Renames one tab; the title is the user's own from then on. */
  renameSession: (session: Session, title: string) => Promise<void>;
  /** Stores a dragged tab order; the strip only sends the ids of one task. */
  reorderSessions: (sessionIds: string[]) => Promise<void>;
  selectSession: (sessionId: string) => void;
  selectSessionTab: (sessionId: string) => void;
  focusTerminal: () => void;
  stopTaskSessions: (task: Task) => Promise<void>;
}

/**
 * The session slice: which tab each task shows, the unread badges, the busy
 * flag of a start/resume, and every action that moves a session between
 * starting, running, stopped and closed.
 */
export function useSessionLifecycle({
  client,
  notify,
  sessions,
  setSessionState,
  selectedTaskId,
  terminalVisible,
  setSelectedTaskId,
  centerTabs,
}: SessionLifecycleDeps): SessionLifecycle {
  const [sessionTabs, setSessionTabs] = useState<SessionTabs>({});
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [activateSessionId, setActivateSessionId] = useState<string | null>(null);

  // The selected tab is the one remembered for this task. A global id would
  // forget task A as soon as task B opens.
  const selectedSessionId = useMemo(
    () => resolveSelectedSession(sessionTabs, sessions, selectedTaskId),
    [sessionTabs, sessions, selectedTaskId],
  );

  // The status event handler runs outside the render cycle, so it reads the
  // selected session from a ref.
  const viewingSessionId = terminalVisible ? selectedSessionId : null;
  const viewingSessionIdRef = useRef<string | null>(null);
  const sessionStatusRef = useRef<Map<string, SessionStatus>>(new Map());
  const lazyResumedRef = useRef<Set<string>>(new Set());
  viewingSessionIdRef.current = viewingSessionId;

  const viewedSession =
    viewingSessionId === null
      ? null
      : (sessions.find((session) => session.id === viewingSessionId) ?? null);
  const viewedSessionStatus = viewedSession?.status ?? null;
  const viewedSessionStatusRef = useRef<SessionStatus | null>(null);
  viewedSessionStatusRef.current = viewedSessionStatus;

  const selectedSessions = useMemo(
    () => sessions.filter((session) => session.taskId === selectedTaskId),
    [sessions, selectedTaskId],
  );
  const selectedSession =
    selectedSessions.find((session) => session.id === selectedSessionId) ?? null;
  const unreadCount = useMemo(() => Math.min(999, unreadTotal(unread)), [unread]);

  // Lazy startup resume: previously live sessions stay paused on disk until
  // their tab is actually selected, then resume automatically once.
  useEffect(() => {
    if (!selectedSession) return;
    if (selectedSession.status !== 'exited' || !selectedSession.resumeOnStart) return;
    if (lazyResumedRef.current.has(selectedSession.id)) return;
    lazyResumedRef.current.add(selectedSession.id);
    void client
      .invoke('sessions.resume', { sessionId: selectedSession.id, auto: true })
      .then((resumed) => {
        setSessionState((prev) => upsertSession(prev, resumed));
      })
      .catch(() => {
        // Leave the tab exited so the user can resume or restart it manually.
      });
  }, [client, selectedSession, setSessionState]);

  // Keep the transition map in sync with sessions loaded from the database, so
  // a session that was already running when the window opened still reports its
  // exit once.
  useEffect(() => {
    const statuses = sessionStatusRef.current;
    const known = new Set<string>();
    for (const session of sessions) {
      statuses.set(session.id, session.status);
      known.add(session.id);
    }
    for (const id of statuses.keys()) {
      if (!known.has(id)) statuses.delete(id);
    }
  }, [sessions]);

  useEffect(() => {
    const clearSelected = () => {
      const sessionId = viewingSessionIdRef.current;
      if (!sessionId || !document.hasFocus() || document.hidden) return;
      setUnread((prev) => {
        if (!prev[sessionId]) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
    };
    clearSelected();
    window.addEventListener('focus', clearSelected);
    document.addEventListener('visibilitychange', clearSelected);
    return () => {
      window.removeEventListener('focus', clearSelected);
      document.removeEventListener('visibilitychange', clearSelected);
    };
  }, [viewingSessionId]);

  // A completed turn settles back to idle once the user has actually viewed
  // it: the tab is selected, the terminal is visible, the window is focused
  // and the document is not hidden for the whole delay. The status event from
  // core is the source of truth, so a failed call is ignored.
  useEffect(() => {
    const sessionId = viewingSessionId;
    if (!sessionId) return;
    let timer: number | null = null;
    const cancel = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const allowed = () =>
      shouldAcknowledgeReady({
        sessionId,
        status: viewedSessionStatusRef.current ?? 'exited',
        viewingSessionId: viewingSessionIdRef.current,
        focused: document.hasFocus(),
        visible: !document.hidden,
      });
    const arm = () => {
      cancel();
      if (!allowed()) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (!allowed()) return;
        void client.invoke('sessions.acknowledgeReady', { sessionId }).catch(() => {});
      }, READY_ACK_DELAY_MS);
    };
    arm();
    window.addEventListener('focus', arm);
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', arm);
    return () => {
      cancel();
      window.removeEventListener('focus', arm);
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', arm);
    };
  }, [client, viewedSessionStatus, viewingSessionId]);

  // A clicked notification brings the window forward and opens its session.
  useEffect(() => {
    if (!activateSessionId) return;
    const session = sessions.find((candidate) => candidate.id === activateSessionId);
    if (!session) return;
    setSelectedTaskId(session.taskId);
    setSessionTabs((prev) => rememberSession(prev, session.taskId, session.id));
    setActivateSessionId(null);
  }, [activateSessionId, sessions, setSelectedTaskId]);

  useEffect(() => {
    void client.invoke('notifications.badge', { count: unreadCount }).catch(() => {});
  }, [client, unreadCount]);

  const startSession = useCallback(
    async (harnessId: string, taskId?: string) => {
      const targetTaskId = taskId ?? selectedTaskId;
      if (!targetTaskId) return;
      setBusy(true);
      try {
        const session = await client.invoke('sessions.start', {
          taskId: targetTaskId,
          harnessId,
          cols: 120,
          rows: 30,
        });
        setSessionState((prev) => upsertSession(prev, session));
        setSelectedTaskId(targetTaskId);
        setSessionTabs((prev) => rememberSession(prev, targetTaskId, session.id));
        // The new session becomes a saved conversation, so the cached list of
        // the task is stale until the next load picks it up.
        harnessHistoryCache.invalidate(targetTaskId);
      } catch (error) {
        notify('error', errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [client, notify, selectedTaskId, setSelectedTaskId, setSessionState],
  );

  const openConversation = useCallback(
    async (taskId: string, conversation: HarnessConversation, targetHarnessId?: string) => {
      const key = { taskId, harnessId: conversation.harnessId, conversationId: conversation.id };
      setBusy(true);
      try {
        let session: Session;
        if (targetHarnessId) {
          const { text } = await client.invoke('sessions.conversationContext', key);
          await client.invoke('clipboard.write', {
            text: `Context from a previous ${conversation.harnessId} conversation (recent text, may be incomplete):\n\n${text}`,
          });
          session = await client.invoke('sessions.start', { taskId, harnessId: targetHarnessId });
          notify(
            'info',
            'Context copied. Paste it into the new session, review it, and add your next request.',
          );
        } else {
          session = await client.invoke('sessions.openConversation', key);
        }
        setSessionState((prev) => upsertSession(prev, session));
        setSelectedTaskId(taskId);
        setSessionTabs((prev) => rememberSession(prev, taskId, session.id));
        centerTabs.activateCenterSurface(taskId, 'terminal');
        // Continuing a conversation updates its timestamp and may create one.
        harnessHistoryCache.invalidate(taskId);
      } catch (error) {
        notify('error', errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [centerTabs, client, notify, setSelectedTaskId, setSessionState],
  );

  /**
   * Starts a fresh session in the tab of an ended one: same tab, no
   * conversation continued, previous output dropped.
   */
  const restartSession = useCallback(
    async (session: Session) => {
      setBusy(true);
      try {
        const restarted = await client.invoke('sessions.restart', {
          sessionId: session.id,
          clearScrollback: true,
        });
        setSessionState((prev) => upsertSession(prev, restarted));
        setSelectedTaskId(session.taskId);
        setSessionTabs((prev) => rememberSession(prev, session.taskId, session.id));
        centerTabs.activateCenterSurface(session.taskId, 'terminal');
        harnessHistoryCache.invalidate(session.taskId);
      } catch (error) {
        notify('error', errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [centerTabs, client, notify, setSelectedTaskId, setSessionState],
  );

  const resumeSession = useCallback(
    async (session: Session) => {
      setBusy(true);
      try {
        const resumed = await client.invoke('sessions.resume', { sessionId: session.id });
        setSessionState((prev) => upsertSession(prev, resumed));
        setSelectedTaskId(session.taskId);
        setSessionTabs((prev) => rememberSession(prev, session.taskId, session.id));
      } catch (error) {
        notify('error', errorMessage(error));
      } finally {
        setBusy(false);
      }
    },
    [client, notify, setSelectedTaskId, setSessionState],
  );

  const stopSession = useCallback(
    async (sessionId: string) => {
      try {
        await client.invoke('sessions.stop', { sessionId });
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify],
  );

  const closeSession = useCallback(
    async (session: Session) => {
      try {
        await client.invoke('sessions.close', { sessionId: session.id });
        lazyResumedRef.current.delete(session.id);
        // A closed session cannot be receiving a prompt: never leave it stuck.
        sessionSending.clear(session.id);
        // Functional updates: the row and the tab go away exactly once, no
        // matter what the render cycle saw before the await returned.
        setSessionState((prev) => removeSession(prev, session.id));
        setSessionTabs((prev) => forgetSession(prev, session.taskId, session.id));
        setUnread((prev) => {
          if (!(session.id in prev)) return prev;
          const next = { ...prev };
          delete next[session.id];
          return next;
        });
        // Closing a session drops or finalizes its saved conversation.
        harnessHistoryCache.invalidate(session.taskId);
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setSessionState],
  );

  /**
   * Renames one tab. The title is collapsed to one line and trimmed before it
   * leaves, so an empty field or a no-op rename never reaches the database.
   */
  const renameSession = useCallback(
    async (session: Session, title: string) => {
      const normalized = title.replace(/\s+/g, ' ').trim();
      if (normalized.length === 0 || normalized === session.title) return;
      try {
        const renamed = await client.invoke('sessions.rename', {
          sessionId: session.id,
          title: normalized,
        });
        setSessionState((prev) => upsertSession(prev, renamed));
      } catch (error) {
        notify('error', errorMessage(error));
      }
    },
    [client, notify, setSessionState],
  );

  /**
   * Stores a dragged tab order. The strip updates optimistically, so a failed
   * call puts the previous order back instead of leaving a lie on screen.
   */
  const reorderSessions = useCallback(
    async (sessionIds: string[]) => {
      if (!selectedTaskId) return;
      const taskId = selectedTaskId;
      const previousIds = sessions
        .filter((session) => session.taskId === taskId)
        .map((session) => session.id);
      setSessionState((prev) => reorderTaskSessions(prev, taskId, sessionIds));
      try {
        await client.invoke('sessions.reorder', { taskId, sessionIds });
      } catch (error) {
        notify('error', errorMessage(error));
        setSessionState((prev) => reorderTaskSessions(prev, taskId, previousIds));
      }
    },
    [client, notify, selectedTaskId, sessions, setSessionState],
  );

  const selectSession = useCallback(
    (sessionId: string) => {
      const session = sessions.find((candidate) => candidate.id === sessionId);
      if (!session) return;
      setSelectedTaskId(session.taskId);
      setSessionTabs((prev) => rememberSession(prev, session.taskId, session.id));
      centerTabs.activateCenterSurface(session.taskId, 'terminal');
    },
    [centerTabs, sessions, setSelectedTaskId],
  );

  // A click inside the terminal pane stays in the current task, so the tab is
  // remembered under the task the pane belongs to.
  const selectSessionTab = useCallback(
    (sessionId: string) => {
      if (!selectedTaskId) return;
      setSessionTabs((prev) => rememberSession(prev, selectedTaskId, sessionId));
    },
    [selectedTaskId],
  );

  /**
   * Puts the caret back into the selected terminal (Ctrl + backtick). The terminal
   * layer may be behind a tool tab, so the surface switches first and the focus
   * lands after the layer is on screen again.
   */
  const focusTerminal = useCallback(() => {
    if (selectedTaskId) centerTabs.activateCenterSurface(selectedTaskId, 'terminal');
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('.terminal-view.active .xterm-helper-textarea')?.focus();
    });
  }, [centerTabs, selectedTaskId]);

  const stopTaskSessions = useCallback(
    async (task: Task) => {
      const live = sessions.filter(
        (session) => session.taskId === task.id && isLiveSessionStatus(session.status),
      );
      for (const session of live) {
        try {
          await client.invoke('sessions.stop', { sessionId: session.id });
        } catch (error) {
          notify('error', errorMessage(error));
        }
        sessionSending.clear(session.id);
      }
    },
    [client, notify, sessions],
  );

  return {
    sessionTabs,
    setSessionTabs,
    unread,
    setUnread,
    busy,
    activateSessionId,
    setActivateSessionId,
    selectedSessionId,
    viewingSessionIdRef,
    sessionStatusRef,
    selectedSessions,
    selectedSession,
    unreadCount,
    startSession,
    openConversation,
    restartSession,
    resumeSession,
    stopSession,
    closeSession,
    renameSession,
    reorderSessions,
    selectSession,
    selectSessionTab,
    focusTerminal,
    stopTaskSessions,
  };
}
