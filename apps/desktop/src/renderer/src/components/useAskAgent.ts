import { useCallback, useEffect, useMemo, useState } from 'react';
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
 * The state behind one `Ask Agent` dialog, shared by the graph and the
 * historical diff.
 *
 * Both places open the same composer over the same task, so the rules live
 * here once: which sessions may answer, what the preview is, what a refusal
 * keeps, and what `Open session` does. The panels only render `dialog` and
 * call `open` with the selection the user asked about.
 *
 * A send never moves the workspace: it reaches a session PTY through
 * `sessions.askAgent` and nothing else, so the caller can leave the diff or the
 * graph exactly where the user left it.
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

  /** The profile the "start a session" button launches; shell is never one. */
  const startProfile = useMemo(() => {
    const agents = harnesses.filter((harness) => harness.id !== 'shell');
    const available = agents.filter((harness) => harness.available);
    // The configured default while it names an available agent, else the first.
    const preferred = available.find((harness) => harness.id === newSessionDefault);
    return preferred ?? available[0] ?? agents[0] ?? null;
  }, [harnesses, newSessionDefault]);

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
  // prompt still leaves only when the user clicks Send.
  useEffect(() => {
    if (state === null || state.draft.sessionId !== null) return;
    const first = eligible[0];
    if (first === undefined) return;
    setState((current) =>
      current === null || current.draft.sessionId !== null
        ? current
        : askAgentDraftChanged(current, { sessionId: first.id }),
    );
  }, [state, eligible]);

  const open = useCallback(
    (target: AskAgentTarget): void => {
      if (taskId === null) return;
      setState(openAskAgent({ target, sessions, taskId, selectedSessionId }));
    },
    [selectedSessionId, sessions, taskId],
  );

  const close = useCallback((): void => setState(null), []);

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

  const dialog = useMemo<AskAgentDialogProps | null>(
    () =>
      state === null
        ? null
        : {
            state,
            sessions: eligible,
            prompt,
            startHarnessId: startProfile?.id ?? null,
            startHarnessLabel: startProfile?.label ?? null,
            onSelectSession: (sessionId) =>
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { sessionId }),
              ),
            onIntent: (intent: AskAgentIntent) =>
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { intent }),
              ),
            onInstruction: (instruction) =>
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { instruction }),
              ),
            onStartSession: () => {
              if (startProfile !== null) onStartSession(startProfile.id);
            },
            onSend: send,
            onCopyPrompt: copyPrompt,
            onOpenSession: openSession,
            onClose: close,
          },
    [close, copyPrompt, eligible, openSession, prompt, send, startProfile, state],
  );

  return { dialog, prompt, sessions: eligible, open, close };
}
