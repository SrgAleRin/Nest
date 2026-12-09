import type { HarnessProfile } from '@nest/shared';

/**
 * The agent picker plus the `Start <agent>` button.
 *
 * One control for every composer that can launch a session: `Ask Agent` and the
 * conflict delegation dialog. It is shown when no session can act yet, and
 * again next to the session selector so a brand new agent session is always one
 * click away, even while other sessions are open.
 *
 * `testIdPrefix` keeps the `data-testid`s of each host stable
 * (`ask-agent-harness-select`, `conflict-delegate-start-session`, and so on).
 */
export interface NewAgentSessionControlProps {
  /** Harness the "start a session" button launches; null when none exists. */
  startHarnessId: string | null;
  startHarnessLabel: string | null;
  /** Every agent profile a new session may launch. */
  agentHarnesses?: readonly HarnessProfile[];
  /** Picks the agent the next start launches. */
  onPickHarness?: (harnessId: string) => void;
  /** Starts a session of the given agent, or of the selected one when omitted. */
  onStartSession: (harnessId?: string) => void;
  /** Prefix of the `data-testid`s this control renders. */
  testIdPrefix?: string;
}

export function NewAgentSessionControl({
  startHarnessId,
  startHarnessLabel,
  agentHarnesses,
  onPickHarness,
  onStartSession,
  testIdPrefix = 'ask-agent',
}: NewAgentSessionControlProps) {
  // Only a real choice is worth a control of its own.
  const choices = agentHarnesses ?? [];
  return (
    <div className="ask-agent-new-session">
      {choices.length > 1 ? (
        <select
          className="conflict-dialog-select ask-agent-harness-select"
          data-testid={`${testIdPrefix}-harness-select`}
          aria-label="Agent profile for new session"
          value={startHarnessId ?? ''}
          onChange={(event) => onPickHarness?.(event.target.value)}
        >
          {choices.map((harness) => (
            <option key={harness.id} value={harness.id}>
              {harness.label}
            </option>
          ))}
        </select>
      ) : null}
      <button
        type="button"
        className="mini-btn"
        data-testid={`${testIdPrefix}-start-session`}
        disabled={startHarnessId === null}
        title={
          startHarnessId === null
            ? 'No agent profile is available on this machine'
            : 'Start a new session of this task; nothing is sent until you confirm'
        }
        onClick={() => onStartSession(startHarnessId ?? undefined)}
      >
        {startHarnessLabel === null ? 'Start new agent session' : `Start ${startHarnessLabel}`}
      </button>
    </div>
  );
}
