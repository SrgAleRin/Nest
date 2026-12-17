import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isShellHarnessId,
  type ConflictDelegateBlock,
  type ConflictDelegationMode,
  type ConflictOperation,
  type HarnessProfile,
  type NestClient,
  type Session,
} from '@nest/shared';
import {
  delegationFailureMessage,
  delegationPrompt,
  delegationSentNotice,
  eligibleDelegationSessions,
  pickDelegationSession,
} from '../state/conflictDelegation';
import { sessionLabels } from '../sessionLabels';
import { sessionSending } from '../state/sessionSending';
import type { CenterSurface } from '../state/centerTabs';
import type { NoticeAction, Notify } from '../hooks/useAppBootstrap';
import { errorMessage } from '../utils';
import type { ConflictDelegationDialogProps } from './ConflictDelegationDialog';
import { askAgentEscapeHandler, askAgentOpenAction } from './useAskAgent';

/**
 * The state behind one conflict delegation dialog, shared by the change list
 * (`mode: 'all'`) and the conflict editor (`mode: 'file' | 'blocks'`).
 *
 * The rules live here once, exactly as they do in `useAskAgent`: which sessions
 * may act, what the prompt previews, what a refusal keeps, which agent a new
 * session launches, and what a successful send leaves behind. The panels only
 * render `dialog` and call `open` with the target the user asked for.
 *
 * A send never moves the workspace: it writes one prompt into the PTY of the
 * task session, and the agent edits the files on disk itself. On success the
 * dialog closes and a toast offers `Open`, so the user keeps the tab they were
 * on until they ask for the terminal.
 */

/** What one delegation asks the agent to resolve. */
export interface ConflictDelegationTarget {
  mode: ConflictDelegationMode;
  /** All conflicted paths for `all`, exactly one for `file` and `blocks`. */
  paths: readonly string[];
  /** The git operation the worktree is in, when the panel knows it. */
  operation?: ConflictOperation;
  /** Only for `mode: 'blocks'`: the blocks the user ticked. */
  blocks?: readonly ConflictDelegateBlock[];
}

export interface UseConflictDelegationInput {
  client: NestClient;
  taskId: string | null;
  /** Every session of the task; the hook filters them itself. */
  sessions: readonly Session[];
  selectedSessionId: string | null;
  harnesses: readonly HarnessProfile[];
  /** The configured default profile, as the settings store it. */
  newSessionDefault: string;
  onSelectSession?: (sessionId: string) => void;
  onStartSession?: (harnessId: string) => void;
  onActivateSurface?: (surface: CenterSurface) => void;
  /** Shows the toast a successful send leaves behind; optional. */
  onNotify?: Notify;
}

export interface ConflictDelegationController {
  /** The props of the open dialog; `null` while nothing is being delegated. */
  dialog: ConflictDelegationDialogProps | null;
  /** The exact text the dialog previews and the session receives. */
  prompt: string;
  open: (target: ConflictDelegationTarget) => void;
  close: () => void;
}

/** The profiles a new session may launch; a plain shell never is one. */
export function agentHarnessChoices(harnesses: readonly HarnessProfile[]): HarnessProfile[] {
  const agents = harnesses.filter((harness) => !isShellHarnessId(harness.id));
  const available = agents.filter((harness) => harness.available);
  return available.length > 0 ? available : agents;
}

/** The profile the `Start <agent>` button launches: default, else the first. */
export function startHarnessFor(
  choices: readonly HarnessProfile[],
  newSessionDefault: string,
): HarnessProfile | null {
  const preferred = choices.find((harness) => harness.id === newSessionDefault);
  return preferred ?? choices[0] ?? null;
}

/**
 * What the session selector holds after the eligible list changed.
 *
 * A session started from the dialog joins it without sending anything: while
 * `pendingNewSession` is set, the newest session that just appeared wins, even
 * when the dialog already pointed at an older one. A draft without a session
 * takes the first eligible one, and a manual choice is never replaced.
 */
export function delegationSessionAfterSessionsChange(input: {
  eligible: readonly Session[];
  previousIds: ReadonlySet<string>;
  sessionId: string | null;
  pendingNewSession: boolean;
}): { sessionId: string | null; pendingNewSession: boolean } {
  if (input.pendingNewSession) {
    const appeared = input.eligible.filter((session) => !input.previousIds.has(session.id));
    const started = appeared[appeared.length - 1];
    if (started !== undefined) return { sessionId: started.id, pendingNewSession: false };
    return { sessionId: input.sessionId, pendingNewSession: true };
  }
  if (input.sessionId !== null) return { sessionId: input.sessionId, pendingNewSession: false };
  return { sessionId: input.eligible[0]?.id ?? null, pendingNewSession: false };
}

/** The exact params of `git.conflict.delegate`; one shape for all three modes. */
export function conflictDelegationParams(input: {
  taskId: string;
  sessionId: string;
  mode: ConflictDelegationMode;
  paths: readonly string[];
  operation?: ConflictOperation;
  instruction: string;
  blocks?: readonly ConflictDelegateBlock[];
}): {
  taskId: string;
  sessionId: string;
  mode: ConflictDelegationMode;
  operation?: ConflictOperation;
  paths: string[];
  instruction?: string;
  blocks?: ConflictDelegateBlock[];
} {
  const instruction = input.instruction.trim();
  return {
    taskId: input.taskId,
    sessionId: input.sessionId,
    mode: input.mode,
    paths: [...input.paths],
    ...(input.operation === undefined ? {} : { operation: input.operation }),
    ...(instruction.length === 0 ? {} : { instruction }),
    ...(input.mode === 'blocks' && input.blocks !== undefined ? { blocks: [...input.blocks] } : {}),
  };
}

/** The open dialog's own state, before it is turned into props. */
interface DelegationState {
  target: ConflictDelegationTarget;
  sessionId: string | null;
  instruction: string;
  sending: boolean;
  refusal: string | null;
}

export interface ConflictDelegationDeliveryInput {
  client: NestClient;
  /** The params of `git.conflict.delegate`, already built. */
  params: ReturnType<typeof conflictDelegationParams>;
  /** How the toast names the session, e.g. `Codex #2`. */
  displayName: string;
  sessionId: string;
  onClose: () => void;
  onSelectSession: (sessionId: string) => void;
  onActivateSurface: (surface: CenterSurface) => void;
  onNotify?: Notify;
}

/**
 * Sends one delegation and reports what the dialog does next.
 *
 * A success closes the dialog and leaves a toast whose `Open` action is the
 * only way to the terminal: the workspace stays on its current tab. A refusal
 * or an error returns the reason and changes nothing, so the prompt stays on
 * screen with a `Copy Prompt` button.
 */
export async function deliverConflictDelegation(
  input: ConflictDelegationDeliveryInput,
): Promise<string | null> {
  // Optimistically mark the target as sending until the IPC call resolves,
  // even before core's `session:sending` event reaches the renderer.
  const done = sessionSending.begin(input.sessionId);
  try {
    const result = await input.client.invoke('git.conflict.delegate', input.params);
    if (!result.sent) return delegationFailureMessage(result.reason);
  } catch (error) {
    return errorMessage(error);
  } finally {
    done();
  }
  input.onClose();
  const action: NoticeAction = askAgentOpenAction({
    sessionId: input.sessionId,
    onSelectSession: input.onSelectSession,
    onActivateSurface: input.onActivateSurface,
  });
  input.onNotify?.('info', delegationSentNotice(input.displayName), action);
  return null;
}

export function useConflictDelegation(
  input: UseConflictDelegationInput,
): ConflictDelegationController {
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
  } = input;
  const [state, setState] = useState<DelegationState | null>(null);

  const eligible = useMemo(
    () => (taskId === null ? [] : eligibleDelegationSessions(sessions, taskId)),
    [sessions, taskId],
  );

  /**
   * How the selector and the toast name a session: agent CLI, tab label and
   * status, over every session of the task so `#2` matches the tab strip.
   */
  const labels = useMemo(
    () => sessionLabels([...sessions], [...harnesses], selectedSessionId),
    [harnesses, selectedSessionId, sessions],
  );

  /** Every agent profile a new session may launch. */
  const agentHarnesses = useMemo(() => agentHarnessChoices(harnesses), [harnesses]);

  /** The profile the "start a session" button launches. */
  const startProfile = useMemo(
    () => startHarnessFor(agentHarnesses, newSessionDefault),
    [agentHarnesses, newSessionDefault],
  );

  /** The harness the user picked in the dialog's harness selector. */
  const [pickedHarnessId, setPickedHarnessId] = useState<string | null>(null);
  const chosenHarness = useMemo(() => {
    const picked = agentHarnesses.find((harness) => harness.id === pickedHarnessId);
    return picked ?? startProfile;
  }, [agentHarnesses, pickedHarnessId, startProfile]);

  /**
   * The user asked for a new session while other sessions were already open, so
   * nothing would otherwise select it: as soon as the new one appears in
   * `eligible`, the dialog switches to it.
   */
  const pendingNewSession = useRef<boolean>(false);
  const previousEligibleIds = useRef<ReadonlySet<string>>(new Set());

  /** The exact text the dialog shows and the send hands to the session. */
  const prompt = useMemo(
    () =>
      state === null
        ? ''
        : delegationPrompt({
            mode: state.target.mode,
            paths: state.target.paths,
            instruction: state.instruction,
            ...(state.target.operation === undefined ? {} : { operation: state.target.operation }),
            ...(state.target.blocks === undefined ? {} : { blocks: state.target.blocks }),
          }),
    [state],
  );

  // A session started from the dialog joins it without sending the prompt: it
  // still leaves only on `Confirm & Send`. A manual pick wins over a session
  // that is still booting.
  useEffect(() => {
    const current = new Set(eligible.map((session) => session.id));
    const previous = previousEligibleIds.current;
    previousEligibleIds.current = current;
    if (state === null) {
      pendingNewSession.current = false;
      return;
    }
    const next = delegationSessionAfterSessionsChange({
      eligible,
      previousIds: previous,
      sessionId: state.sessionId,
      pendingNewSession: pendingNewSession.current,
    });
    pendingNewSession.current = next.pendingNewSession;
    if (next.sessionId === state.sessionId) return;
    setState((latest) =>
      latest === null ? latest : { ...latest, sessionId: next.sessionId, refusal: null },
    );
  }, [eligible, state]);

  const open = useCallback(
    (target: ConflictDelegationTarget): void => {
      if (taskId === null) return;
      // Opening a new target is not "start a new session": forget the wish.
      pendingNewSession.current = false;
      setState({
        target,
        sessionId: pickDelegationSession(sessions, taskId, selectedSessionId)?.id ?? null,
        instruction: '',
        sending: false,
        refusal: null,
      });
    },
    [selectedSessionId, sessions, taskId],
  );

  const close = useCallback((): void => {
    pendingNewSession.current = false;
    setState(null);
  }, []);

  // `Escape` closes the dialog, not the tab behind it. The listener is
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
    const target = eligible.find((session) => session.id === state.sessionId);
    if (target === undefined) {
      setState((current) =>
        current === null
          ? current
          : { ...current, sending: false, refusal: delegationFailureMessage('no_active_session') },
      );
      return;
    }
    const params = conflictDelegationParams({
      taskId,
      sessionId: target.id,
      mode: state.target.mode,
      paths: state.target.paths,
      instruction: state.instruction,
      ...(state.target.operation === undefined ? {} : { operation: state.target.operation }),
      ...(state.target.blocks === undefined ? {} : { blocks: state.target.blocks }),
    });
    setState((current) =>
      current === null ? current : { ...current, sending: true, refusal: null },
    );
    void deliverConflictDelegation({
      client,
      params,
      displayName: labels.displayNames[target.id] ?? target.title,
      sessionId: target.id,
      onClose: close,
      onSelectSession: onSelectSession ?? (() => undefined),
      onActivateSurface: onActivateSurface ?? (() => undefined),
      ...(onNotify === undefined ? {} : { onNotify }),
    }).then((refusal: string | null): void => {
      // The instruction and the target stay exactly as the user chose them.
      if (refusal === null) return;
      setState((current) => (current === null ? current : { ...current, sending: false, refusal }));
    });
  }, [
    client,
    close,
    eligible,
    labels,
    onActivateSurface,
    onNotify,
    onSelectSession,
    state,
    taskId,
  ]);

  const copyPrompt = useCallback((): void => {
    void client.invoke('clipboard.write', { text: prompt }).catch(() => undefined);
  }, [client, prompt]);

  /** Starts a session of the chosen agent; the prompt waits for the confirm. */
  const startSession = useCallback(
    (harnessId?: string): void => {
      const id = harnessId ?? chosenHarness?.id;
      if (id === undefined) return;
      // A session that already exists needs no promotion: only a new one does.
      pendingNewSession.current = eligible.length > 0;
      onStartSession?.(id);
    },
    [chosenHarness, eligible.length, onStartSession],
  );

  const dialog = useMemo<ConflictDelegationDialogProps | null>(
    () =>
      state === null
        ? null
        : {
            mode: state.target.mode,
            paths: state.target.paths,
            blockCount: state.target.blocks?.length ?? 0,
            sessions: eligible,
            selectedSessionId: state.sessionId,
            sessionLabels: labels.options,
            activeSessionId: selectedSessionId,
            startHarnessId: chosenHarness?.id ?? null,
            startHarnessLabel: chosenHarness?.label ?? null,
            agentHarnesses,
            prompt,
            instruction: state.instruction,
            sending: state.sending,
            refusal: state.refusal,
            onSelectSession: (sessionId) => {
              // A manual pick wins: a session that is still booting must not
              // replace the choice the user just made.
              pendingNewSession.current = false;
              setState((current) =>
                current === null ? current : { ...current, sessionId, refusal: null },
              );
            },
            onPickHarness: (harnessId) => setPickedHarnessId(harnessId),
            onInstruction: (instruction) =>
              setState((current) => (current === null ? current : { ...current, instruction })),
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

  return { dialog, prompt, open, close };
}
