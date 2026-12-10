import type { ConflictDelegationMode, HarnessProfile, Session } from '@nest/shared';
import { fallbackSessionOptionLabel } from '../sessionLabels';
import { NewAgentSessionControl } from './NewAgentSessionControl';

/**
 * The composer of one delegation: which session acts, what the user adds, and
 * exactly what text leaves the app.
 *
 * It is presentational on purpose. Eligibility, the prompt and the send itself
 * live in `useConflictDelegation` and in `state/conflictDelegation`, so the
 * dialog can be checked as markup and the send rules can be checked without a
 * DOM.
 *
 * Three targets share this dialog: every conflicted file (`all`), one whole file
 * (`file`) and the blocks the user ticked (`blocks`). A new agent session is
 * always one click away, even while other sessions are open.
 */
export interface ConflictDelegationDialogProps {
  mode: ConflictDelegationMode;
  /** The conflicted paths the agent is asked about. */
  paths: readonly string[];
  /** Number of blocks the request covers, for the title of `mode: 'blocks'`. */
  blockCount: number;
  /** Agent sessions of the task that can act, already filtered. */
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
  /** Every agent profile a new session may launch. */
  agentHarnesses?: readonly HarnessProfile[];
  /** The exact text the session would receive. */
  prompt: string;
  instruction: string;
  sending: boolean;
  /** Why the last send did not leave, with the prompt kept for the clipboard. */
  refusal: string | null;
  onSelectSession: (sessionId: string) => void;
  /** Picks the agent the next `Start new session` launches. */
  onPickHarness?: (harnessId: string) => void;
  onInstruction: (value: string) => void;
  onStartSession: (harnessId?: string) => void;
  onSend: () => void;
  onCopyPrompt: () => void;
  onClose: () => void;
}

/** The head of the dialog, which names the exact target of the request. */
export function conflictDelegationTitle(
  mode: ConflictDelegationMode,
  paths: readonly string[],
  blockCount: number,
): string {
  switch (mode) {
    case 'all':
      return `Resolve ${paths.length} conflicted file${paths.length === 1 ? '' : 's'} with Agent`;
    case 'file':
      return `Ask an agent to resolve ${paths[0] ?? 'file'}`;
    case 'blocks':
      return `Ask an agent to resolve ${blockCount} selected block${blockCount === 1 ? '' : 's'}`;
  }
}

/** The footer promise: the agent writes the files, the user keeps the index. */
export const CONFLICT_DELEGATION_FOOTER =
  'The agent edits the file(s) directly on disk and leaves them unstaged for your review.';

export function ConflictDelegationDialog({
  mode,
  paths,
  blockCount,
  sessions,
  selectedSessionId,
  sessionLabels,
  activeSessionId = null,
  startHarnessId,
  startHarnessLabel,
  agentHarnesses,
  prompt,
  instruction,
  sending,
  refusal,
  onSelectSession,
  onPickHarness,
  onInstruction,
  onStartSession,
  onSend,
  onCopyPrompt,
  onClose,
}: ConflictDelegationDialogProps) {
  const chosen = sessions.find((session) => session.id === selectedSessionId) ?? null;
  const canSend = chosen !== null && !sending;
  const title = conflictDelegationTitle(mode, paths, blockCount);

  return (
    <div className="conflict-dialog-backdrop">
      <div
        className="conflict-dialog"
        data-testid="conflict-delegate-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="conflict-dialog-head">
          <span className="section-label">{title}</span>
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
              No agent session of this task is starting, running, waiting for input or idle, so there is nobody to ask.
              A plain shell cannot resolve conflicts; start an agent session first.
            </p>
            <div className="ask-agent-empty-actions">
              <button
                type="button"
                className="mini-btn"
                data-testid="conflict-delegate-copy-prompt"
                title="Copy the prompt so it can be pasted into any session"
                onClick={onCopyPrompt}
              >
                Copy Prompt
              </button>
              <NewAgentSessionControl
                testIdPrefix="conflict-delegate"
                startHarnessId={startHarnessId}
                startHarnessLabel={startHarnessLabel}
                agentHarnesses={agentHarnesses}
                onPickHarness={onPickHarness}
                onStartSession={onStartSession}
              />
            </div>
          </div>
        ) : (
          <div className="conflict-dialog-field">
            <span className="section-label">Session</span>
            <div className="ask-agent-session-row">
              <select
                className="conflict-dialog-select"
                data-testid="conflict-delegate-session"
                aria-label="Agent session"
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
              <NewAgentSessionControl
                testIdPrefix="conflict-delegate"
                startHarnessId={startHarnessId}
                startHarnessLabel={startHarnessLabel}
                agentHarnesses={agentHarnesses}
                onPickHarness={onPickHarness}
                onStartSession={onStartSession}
              />
            </div>
          </div>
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
            onKeyDown={(event) => {
              // Ctrl+Enter (Cmd+Enter on macOS) sends from the keyboard.
              if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
              event.preventDefault();
              if (canSend) onSend();
            }}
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
          <span className="conflict-dialog-note" data-testid="conflict-delegate-foot-note">
            {CONFLICT_DELEGATION_FOOTER}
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
