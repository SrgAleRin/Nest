import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HarnessProfile, NestClient, Session } from '@nest/shared';
import type { CenterSurface } from '../state/centerTabs';
import {
  askAgentDelivered,
  askAgentDraftChanged,
  askAgentFailureMessage,
  askAgentPrompt,
  askAgentRefused,
  askAgentSessions,
  openAskAgent,
  type AskAgentIntent,
  type AskAgentState,
  type AskAgentTarget,
} from '../state/askAgent';
import type { AskAgentDialogProps } from './AskAgentDialog';
import { errorMessage } from '../utils';

/**
 * The state behind one `Ask Agent` dialog, shared by the graph, the historical
 * diff and the file preview.
 *
 * All places open the same composer over the same task, so the rules live here
 * once: which sessions may answer, what the preview is, what a refusal keeps,
 * which agent a new session launches, and what `Open session` does. The panels
 * only render `dialog` and call `open` with the selection the user asked about.
 *
 * A send never moves the workspace: it reaches a session PTY through
 * `sessions.askAgent` and nothing else, so the caller can leave the diff, the
 * graph or the preview exactly where the user left it.
 */
export interface UseAskAgentInput {
  client: NestClient;
  taskId: string | null;
  /** Every session of the task; the hook filters them itself. */
  sessions: Session[];
  selectedSessionId: string | null;
  harnesses: HarnessProfile[];
  /** The configured default profile, as the settings store it. */
  newSessionDefault: string;
  onSelectSession: (sessionId: string) => void;
  onStartSession: (harnessId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
}

export interface AskAgentController {
  /** The props of the open dialog; `null` while nothing is being asked. */
  dialog: AskAgentDialogProps | null;
  /** The exact text the dialog previews and `sessions.askAgent` receives. */
  prompt: string;
  /** The eligible sessions the selector offers. */
  sessions: Session[];
  open: (target: AskAgentTarget) => void;
  close: () => void;
}

/**
 * The `Escape` handler of an open dialog. It runs in the capture phase on
 * purpose: the center pane closes the active Diff, File or Graph tab on the
 * same key in the bubble phase, so the composer must claim the event before
 * that shortcut sees it. Escape closes the dialog and nothing else.
 */
export function askAgentEscapeHandler(close: () => void): (event: KeyboardEvent) => void {
  return (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
}

export function useAskAgent(input: UseAskAgentInput): AskAgentController {
  const {
    client,
    taskId,
    sessions,
    selectedSessionId,
    harnesses,
    newSessionDefault,
    onSelectSession,
    onStartSession,
    onActivateSurface,
  } = input;
  const [state, setState] = useState<AskAgentState | null>(null);

  const eligible = useMemo(
    () => (taskId === null ? [] : askAgentSessions(sessions, taskId)),
    [sessions, taskId],
  );

  /**
   * Every agent profile a new session may launch; a plain shell is never one.
   * The dialog shows the list only when there is a choice to make.
   */
  const agentHarnesses = useMemo(() => {
    const agents = harnesses.filter((harness) => harness.id !== 'shell');
    const available = agents.filter((harness) => harness.available);
    return available.length > 0 ? available : agents;
  }, [harnesses]);

  /** The profile the "start a session" button launches. */
  const startProfile = useMemo(() => {
    // The configured default while it names an available agent, else the first.
    const preferred = agentHarnesses.find((harness) => harness.id === newSessionDefault);
    return preferred ?? agentHarnesses[0] ?? null;
  }, [agentHarnesses, newSessionDefault]);

  /** The harness the user picked in the dialog's harness selector. */
  const [pickedHarnessId, setPickedHarnessId] = useState<string | null>(null);
  const chosenHarness = useMemo(() => {
    const picked = agentHarnesses.find((harness) => harness.id === pickedHarnessId);
    return picked ?? startProfile;
  }, [agentHarnesses, pickedHarnessId, startProfile]);

  /**
   * The user asked for a new session while other sessions were already open,
   * so nothing would otherwise select it: as soon as the new one appears in
   * `eligible`, the draft switches to it.
   */
  const pendingNewSession = useRef<boolean>(false);
  const previousEligibleIds = useRef<ReadonlySet<string>>(new Set());

  /** The exact text the dialog shows and the send hands to the session. */
  const prompt = useMemo(
    () =>
      state === null
        ? ''
        : askAgentPrompt({
            target: state.draft.target,
            intent: state.draft.intent,
            instruction: state.draft.instruction,
          }),
    [state],
  );

  // A session started from the dialog joins the draft without sending it: the
  // prompt still leaves only when the user clicks Send. The first eligible
  // session fills an empty draft; after `Start new session` the newest one
  // wins, even when the draft already pointed at an older session.
  useEffect(() => {
    const current = new Set(eligible.map((session) => session.id));
    const appeared = eligible.filter((session) => !previousEligibleIds.current.has(session.id));
    previousEligibleIds.current = current;
    if (state === null) {
      pendingNewSession.current = false;
      return;
    }
    if (pendingNewSession.current) {
      const started = appeared[appeared.length - 1];
      if (started !== undefined) {
        pendingNewSession.current = false;
        setState((latest) =>
          latest === null ? latest : askAgentDraftChanged(latest, { sessionId: started.id }),
        );
      }
      return;
    }
    if (state.draft.sessionId !== null) return;
    const first = eligible[0];
    if (first === undefined) return;
    setState((latest) =>
      latest === null || latest.draft.sessionId !== null
        ? latest
        : askAgentDraftChanged(latest, { sessionId: first.id }),
    );
  }, [eligible, state]);

  const open = useCallback(
    (target: AskAgentTarget): void => {
      if (taskId === null) return;
      // Opening a new selection is not "start a new session": forget the wish.
      pendingNewSession.current = false;
      setState(openAskAgent({ target, sessions, taskId, selectedSessionId }));
    },
    [selectedSessionId, sessions, taskId],
  );

  const close = useCallback((): void => {
    pendingNewSession.current = false;
    setState(null);
  }, []);

  // `Escape` closes the composer, not the tab behind it. The listener is
  // captured, so it wins over the panel shortcut that also listens on document.
  useEffect(() => {
    if (state === null) return;
    const onKeyDown = askAgentEscapeHandler(close);
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [close, state]);

  const send = useCallback((): void => {
    if (state === null || taskId === null) return;
    // Re-checked here, not only when the dialog opened: sessions die and stop.
    const target = eligible.find((session) => session.id === state.draft.sessionId);
    if (target === undefined) {
      setState((current) =>
        current === null ? current : askAgentRefused(current, askAgentFailureMessage('no_session')),
      );
      return;
    }
    setState((current) =>
      current === null ? current : { ...current, sending: true, refusal: null },
    );
    void client
      .invoke('sessions.askAgent', { taskId, sessionId: target.id, prompt })
      .then(() => {
        setState((current) =>
          current === null
            ? current
            : askAgentDelivered(current, {
                sessionId: target.id,
                sessionTitle: target.title,
                prompt,
              }),
        );
      })
      .catch((error: unknown) => {
        // The instruction and the intent stay exactly as the user wrote them.
        setState((current) =>
          current === null ? current : askAgentRefused(current, errorMessage(error)),
        );
      });
  }, [client, eligible, prompt, state, taskId]);

  const copyPrompt = useCallback((): void => {
    void client.invoke('clipboard.write', { text: prompt }).catch(() => undefined);
  }, [client, prompt]);

  /** `Open session` is the only action that switches tabs, and only on click. */
  const openSession = useCallback((): void => {
    if (state?.delivery == null) return;
    onSelectSession(state.delivery.sessionId);
    onActivateSurface('terminal');
    setState(null);
  }, [onActivateSurface, onSelectSession, state]);

  /** Starts a session of the chosen agent; the prompt waits for `Send`. */
  const startSession = useCallback(
    (harnessId?: string): void => {
      const id = harnessId ?? chosenHarness?.id;
      if (id === undefined) return;
      // A session that already exists needs no promotion: only a new one does.
      pendingNewSession.current = eligible.length > 0;
      onStartSession(id);
    },
    [chosenHarness, eligible.length, onStartSession],
  );

  const dialog = useMemo<AskAgentDialogProps | null>(
    () =>
      state === null
        ? null
        : {
            state,
            sessions: eligible,
            prompt,
            startHarnessId: chosenHarness?.id ?? null,
            startHarnessLabel: chosenHarness?.label ?? null,
            agentHarnesses,
            onSelectSession: (sessionId) => {
              // A manual pick wins: a session that is still booting must not
              // replace the choice the user just made.
              pendingNewSession.current = false;
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { sessionId }),
              );
            },
            onPickHarness: (harnessId) => setPickedHarnessId(harnessId),
            onIntent: (intent: AskAgentIntent) =>
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { intent }),
              ),
            onInstruction: (instruction) =>
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { instruction }),
              ),
            onStartSession: startSession,
            onSend: send,
            onCopyPrompt: copyPrompt,
            onOpenSession: openSession,
            onClose: close,
          },
    [
      agentHarnesses,
      chosenHarness,
      close,
      copyPrompt,
      eligible,
      openSession,
      prompt,
      send,
      startSession,
      state,
    ],
  );

  return { dialog, prompt, sessions: eligible, open, close };
}
