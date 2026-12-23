import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isShellHarnessId, type HarnessProfile, type NestClient, type Session } from '@nest/shared';
import type { CenterSurface } from '../state/centerTabs';
import {
  askAgentBaseRules,
  askAgentDraftChanged,
  askAgentEffectivePrompt,
  askAgentFailureMessage,
  askAgentPrompt,
  askAgentRefused,
  askAgentSending,
  askAgentSessions,
  openAskAgent,
  type AskAgentIntent,
  type AskAgentState,
  type AskAgentTarget,
} from '../state/askAgent';
import { sessionLabels } from '../sessionLabels';
import { sessionSending } from '../state/sessionSending';
import type { AskAgentDialogProps } from './AskAgentDialog';
import type { NoticeAction, Notify } from '../hooks/useAppBootstrap';
import { errorMessage } from '../utils';

/**
 * A successful `sessions.askAgent` delivery: which note the prompt came from,
 * the session that received it and the label the toast uses for it. Callers
 * use it to persist the note's sent state after the prompt actually left.
 */
export interface AskAgentDeliveredEvent {
  target: AskAgentTarget;
  session: Session;
  displayName: string;
}

/**
 * The state behind one `Ask Agent` dialog, shared by the graph, the historical
 * diff and the file preview.
 *
 * All places open the same composer over the same task, so the rules live here
 * once: which sessions may answer, what the preview is, what a refusal keeps,
 * which agent a new session launches, and what a successful send leaves behind.
 * The panels only render `dialog` and call `open` with the selection the user
 * asked about.
 *
 * A send never moves the workspace: it reaches a session PTY through
 * `sessions.askAgent` and nothing else. On success the dialog closes and a
 * toast offers `Open`, so the user keeps reading the Diff, Graph or File tab
 * they were on until they ask for the terminal.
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
  /** Shows the toast a successful send leaves behind; optional. */
  onNotify?: Notify;
  /** Runs after a successful delivery, e.g. to persist the note as sent. */
  onDelivered?: (event: AskAgentDeliveredEvent) => void | Promise<void>;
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

/**
 * The action of the toast a successful send leaves: `Open` shows the terminal
 * tab of the session that received the prompt. Nothing switches on its own, so
 * the user keeps reading the Diff, Graph or File tab they were on.
 */
export function askAgentOpenAction(input: {
  sessionId: string;
  onSelectSession: (sessionId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
}): NoticeAction {
  return {
    label: 'Open',
    onClick: () => {
      input.onSelectSession(input.sessionId);
      input.onActivateSurface('terminal');
    },
  };
}

export interface AskAgentDeliveryInput {
  client: NestClient;
  taskId: string;
  /** The session that receives the prompt. */
  session: Session;
  /** How the toast names the session, e.g. `Codex #2`. */
  displayName: string;
  prompt: string;
  /** Closes the composer on success only; a refusal keeps it open. */
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
  onNotify?: Notify;
  /** Best-effort follow-up after the prompt left; never turns a send into a failure. */
  onDelivered?: () => void | Promise<void>;
}

/**
 * Sends one prompt and reports what the composer does next.
 *
 * A success closes the dialog and leaves a toast whose `Open` action is the
 * only way to the terminal: the workspace stays on its current tab. A failure
 * returns the reason and changes nothing, so the draft and its refusal stay on
 * screen and the user can retry or copy the prompt.
 */
export async function deliverAskAgent(input: AskAgentDeliveryInput): Promise<string | null> {
  // Optimistically mark the target as sending until the IPC call resolves,
  // even before core's `session:sending` event reaches the renderer.
  const done = sessionSending.begin(input.session.id);
  try {
    await input.client.invoke('sessions.askAgent', {
      taskId: input.taskId,
      sessionId: input.session.id,
      prompt: input.prompt,
    });
  } catch (error) {
    return errorMessage(error);
  } finally {
    done();
  }
  // The prompt already reached the PTY: a failing side effect must not make the
  // caller think the delivery failed and re-open the composer over it.
  try {
    await input.onDelivered?.();
  } catch {
    /* delivery already succeeded */
  }
  input.onClose();
  input.onNotify?.(
    'info',
    `Sent to ${input.displayName}`,
    askAgentOpenAction({
      sessionId: input.session.id,
      onSelectSession: input.onSelectSession,
      onActivateSurface: input.onActivateSurface,
    }),
  );
  return null;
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
    onNotify,
    onDelivered,
  } = input;
  const [state, setState] = useState<AskAgentState | null>(null);

  const eligible = useMemo(
    () => (taskId === null ? [] : askAgentSessions(sessions, taskId)),
    [sessions, taskId],
  );

  /**
   * How the selector and the toast name a session: agent CLI, tab label and
   * status. Computed over every session of the task, not only the eligible
   * ones, so `#2` here is the same `#2` the tab strip prints even when a shell
   * or an exited session sits between two live agents.
   */
  const labels = useMemo(
    () => sessionLabels(sessions, harnesses, selectedSessionId),
    [harnesses, selectedSessionId, sessions],
  );

  /**
   * Every agent profile a new session may launch; a plain shell is never one.
   * The dialog shows the list only when there is a choice to make.
   */
  const agentHarnesses = useMemo(() => {
    const agents = harnesses.filter((harness) => !isShellHarnessId(harness.id));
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
    () => (state === null ? '' : askAgentEffectivePrompt(state.draft)),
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
      setState(
        openAskAgent({
          target,
          sessions,
          taskId,
          selectedSessionId,
          // The tab the text came from is the natural answerer, so it wins over
          // the first eligible agent when the selected one is elsewhere.
          sourceSessionId:
            target.kind === 'terminal-selection' ? target.selection.sourceSessionId : undefined,
        }),
      );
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
    if (prompt.trim().length === 0) {
      setState((current) =>
        current === null
          ? current
          : askAgentRefused(current, askAgentFailureMessage('empty_prompt')),
      );
      return;
    }
    // Re-checked here, not only when the dialog opened: sessions die and stop.
    const target = eligible.find((session) => session.id === state.draft.sessionId);
    if (target === undefined) {
      setState((current) =>
        current === null ? current : askAgentRefused(current, askAgentFailureMessage('no_session')),
      );
      return;
    }
    setState((current) => (current === null ? current : askAgentSending(current)));
    const displayName = labels.displayNames[target.id] ?? target.title;
    void deliverAskAgent({
      client,
      taskId,
      session: target,
      displayName,
      prompt,
      // Let the caller persist the note as sent; a throw there never reverts it.
      onDelivered: onDelivered
        ? () => onDelivered({ target: state.draft.target, session: target, displayName })
        : undefined,
      // The dialog closes at once; only the toast keeps the way to the session.
      onClose: close,
      onSelectSession,
      onActivateSurface,
      onNotify,
    }).then((refusal: string | null): void => {
      // The instruction and the intent stay exactly as the user wrote them.
      if (refusal === null) return;
      setState((current) => (current === null ? current : askAgentRefused(current, refusal)));
    });
  }, [
    client,
    close,
    eligible,
    labels,
    onActivateSurface,
    onDelivered,
    onNotify,
    onSelectSession,
    prompt,
    state,
    taskId,
  ]);

  const copyPrompt = useCallback((): void => {
    void client.invoke('clipboard.write', { text: prompt }).catch(() => undefined);
  }, [client, prompt]);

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
            sessionLabels: labels.options,
            activeSessionId: selectedSessionId,
            prompt,
            rules:
              state.draft.customRules ?? askAgentBaseRules(state.draft.target, state.draft.intent),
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
            onPromptChange: (value) =>
              setState((current) => {
                if (current === null) return current;
                const rules =
                  current.draft.customRules ??
                  askAgentBaseRules(current.draft.target, current.draft.intent);
                const generated = askAgentPrompt({
                  target: current.draft.target,
                  intent: current.draft.intent,
                  instruction: current.draft.instruction,
                  rules,
                });
                return askAgentDraftChanged(current, {
                  customPrompt: value === generated ? null : value,
                });
              }),
            onResetPrompt: () =>
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { customPrompt: null }),
              ),
            onRulesChange: (value) =>
              setState((current) => {
                if (current === null) return current;
                const defaults = askAgentBaseRules(current.draft.target, current.draft.intent);
                return askAgentDraftChanged(current, {
                  customRules: value.trim() === defaults ? null : value,
                });
              }),
            onResetRules: () =>
              setState((current) =>
                current === null ? current : askAgentDraftChanged(current, { customRules: null }),
              ),
            onStartSession: startSession,
            onSend: send,
            onCopyPrompt: copyPrompt,
            onClose: close,
          },
    [
      agentHarnesses,
      chosenHarness,
      close,
      copyPrompt,
      eligible,
      labels.options,
      prompt,
      selectedSessionId,
      send,
      startSession,
      state,
    ],
  );

  return { dialog, prompt, sessions: eligible, open, close };
}
