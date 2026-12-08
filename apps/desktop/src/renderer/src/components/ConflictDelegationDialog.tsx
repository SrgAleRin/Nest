import type { Session } from '@nest/shared';
import type { ConflictDelegationMode } from '../state/conflictDelegation';
import { fallbackSessionOptionLabel } from '../sessionLabels';

/**
 * The composer of one delegation: which session answers, what the user adds,
 * and exactly what text leaves the app.
 *
 * It is presentational on purpose. Eligibility, the prompt and the send itself
 * live in the panel and in `state/conflictDelegation`, so the dialog can be
 * checked as markup and the send rules can be checked without a DOM.
 */
export interface ConflictDelegationDialogProps {
  mode: ConflictDelegationMode;
  path: string;
  /** Number of blocks the request covers, for the title. */
  blockCount: number;
  /** Agent sessions of the task that can answer, already filtered. */
  sessions: readonly Session[];
  selectedSessionId: string | null;
  /**
   * The prepared option text per session id: harness, tab label, status and
   * the active marker, exactly as the `Ask Agent` selector names it.
   */
  sessionLabels?: Readonly<Record<string, string>>;
  /** The session the workspace currently shows; it is marked `active`. */
  activeSessionId?: string | null;
  /** Harness the "start a session" button launches; null when none exists. */
  startHarnessId: string | null;
  startHarnessLabel: string | null;
  /** The exact text the session would receive. */
  prompt: string;
  instruction: string;
  sending: boolean;
  /** Why the last send did not leave, with the prompt kept for the clipboard. */
  refusal: string | null;
  onSelectSession: (sessionId: string) => void;
  onInstruction: (value: string) => void;
  onStartSession: () => void;
  onSend: () => void;
  onCopyPrompt: () => void;
  onClose: () => void;
}

export function ConflictDelegationDialog({
  mode,
  path,
  blockCount,
  sessions,
  selectedSessionId,
  sessionLabels,
  activeSessionId = null,
  startHarnessId,
  startHarnessLabel,
  prompt,
  instruction,
  sending,
  refusal,
  onSelectSession,
  onInstruction,
  onStartSession,
  onSend,
  onCopyPrompt,
  onClose,
}: ConflictDelegationDialogProps) {
  const chosen = sessions.find((session) => session.id === selectedSessionId) ?? null;
  const canSend = chosen !== null && !sending;

  return (
    <div className="conflict-dialog-backdrop">
      <div
        className="conflict-dialog"
        data-testid="conflict-delegate-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={
          mode === 'file' ? 'Ask an agent to resolve the file' : 'Ask an agent to resolve blocks'
        }
      >
        <div className="conflict-dialog-head">
          <span className="section-label">
            {mode === 'file'
              ? `Ask an agent to resolve ${path}`
              : `Ask an agent to resolve ${blockCount} selected block${
                  blockCount === 1 ? '' : 's'
                }`}
          </span>
          <button
            type="button"
            className="link-btn"
            data-testid="conflict-delegate-cancel"
            onClick={onClose}
          >
            Close
          </button>
        </div>

        {sessions.length === 0 ? (
          <div className="conflict-dialog-empty" data-testid="conflict-delegate-no-session">
            <p>
              No agent session of this task is running or idle, so there is nobody to ask. A plain
              shell cannot answer a proposal; start an agent session first.
            </p>
            <button
              type="button"
              className="mini-btn"
              data-testid="conflict-delegate-start-session"
              disabled={startHarnessId === null}
              title={
                startHarnessId === null
                  ? 'No agent profile is available on this machine'
                  : 'Start a session of this task and delegate afterwards'
              }
              onClick={onStartSession}
            >
              {startHarnessLabel === null ? 'Start an agent session' : `Start ${startHarnessLabel}`}
            </button>
          </div>
        ) : (
          <label className="conflict-dialog-field">
            <span className="section-label">Session</span>
            <select
              className="conflict-dialog-select"
              data-testid="conflict-delegate-session"
              value={chosen?.id ?? ''}
              onChange={(event) => onSelectSession(event.target.value)}
            >
              {sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {sessionLabels?.[session.id] ??
                    fallbackSessionOptionLabel(session, activeSessionId)}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="conflict-dialog-field">
          <span className="section-label">Instruction (optional)</span>
          <textarea
            className="conflict-dialog-textarea"
            data-testid="conflict-delegate-instruction"
            aria-label="Instruction for the agent"
            placeholder="Keep the retry logic of the incoming side, drop the old timeout."
            spellCheck={false}
            value={instruction}
            onChange={(event) => onInstruction(event.target.value)}
          />
        </label>

        <div className="conflict-dialog-field">
          <span className="section-label">What will be sent</span>
          <pre className="conflict-dialog-preview" data-testid="conflict-delegate-preview">
            {prompt}
          </pre>
        </div>

        {refusal !== null ? (
          <div className="conflict-note warn" data-testid="conflict-delegate-refusal" role="status">
            <span>{refusal}</span>
            <button
              type="button"
              className="mini-btn"
              data-testid="conflict-delegate-copy"
              title="Copy the prompt so it can be pasted into any session"
              onClick={onCopyPrompt}
            >
              Copy Prompt
            </button>
          </div>
        ) : null}

        <div className="conflict-dialog-foot">
          <span className="conflict-dialog-note">
            The agent returns a proposal; nothing is written to the file or staged until you accept
            it and save.
          </span>
          <button
            type="button"
            className="mini-btn primary"
            data-testid="conflict-delegate-send-btn"
            disabled={!canSend}
            title={
              chosen === null ? 'Pick an agent session first' : 'Send the request to this session'
            }
            onClick={onSend}
          >
            {sending ? 'Sending…' : 'Confirm & Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
