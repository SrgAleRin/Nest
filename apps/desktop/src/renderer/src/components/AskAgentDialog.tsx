import type { Session } from '@nest/shared';
import {
  ASK_AGENT_INTENTS,
  askAgentDeliveryNotice,
  askAgentTitle,
  type AskAgentIntent,
  type AskAgentState,
} from '../state/askAgent';

/**
 * The composer of one `Ask Agent` request from the Git Graph: which session
 * answers, whether the agent only answers or also edits the working tree, what
 * the user adds, and exactly what text leaves the app.
 *
 * It is presentational on purpose. Eligibility, the prompt and the send live in
 * `state/askAgent` and in the graph panel, so the dialog can be checked as
 * markup and the send rules can be checked without a DOM.
 */
export interface AskAgentDialogProps {
  state: AskAgentState;
  /** Agent sessions of the task that can answer, already filtered. */
  sessions: readonly Session[];
  /** The exact text `sessions.askAgent` would receive. */
  prompt: string;
  /** Harness the "start a session" button launches; null when none exists. */
  startHarnessId: string | null;
  startHarnessLabel: string | null;
  onSelectSession: (sessionId: string) => void;
  onIntent: (intent: AskAgentIntent) => void;
  onInstruction: (value: string) => void;
  onStartSession: () => void;
  onSend: () => void;
  onCopyPrompt: () => void;
  /** Closes the dialog and shows the terminal tab of the session that got it. */
  onOpenSession: () => void;
  onClose: () => void;
}

const STATUS_LABEL: Record<Session['status'], string> = {
  starting: 'starting',
  running: 'running',
  idle: 'idle',
  exited: 'exited',
  failed: 'failed',
};

/** One `Start <agent>` button, shown when a refusal means nobody can answer. */
function StartSessionButton({
  startHarnessId,
  startHarnessLabel,
  onStartSession,
}: Pick<AskAgentDialogProps, 'startHarnessId' | 'startHarnessLabel' | 'onStartSession'>) {
  return (
    <button
      type="button"
      className="mini-btn"
      data-testid="ask-agent-start-session"
      disabled={startHarnessId === null}
      title={
        startHarnessId === null
          ? 'No agent profile is available on this machine'
          : 'Start a session of this task; the prompt is only sent when you click Send'
      }
      onClick={onStartSession}
    >
      {startHarnessLabel === null ? 'Start new agent session' : `Start ${startHarnessLabel}`}
    </button>
  );
}

export function AskAgentDialog({
  state,
  sessions,
  prompt,
  startHarnessId,
  startHarnessLabel,
  onSelectSession,
  onIntent,
  onInstruction,
  onStartSession,
  onSend,
  onCopyPrompt,
  onOpenSession,
  onClose,
}: AskAgentDialogProps) {
  const { draft, sending, refusal, delivery } = state;
  const chosen = sessions.find((session) => session.id === draft.sessionId) ?? null;
  const canSend = chosen !== null && !sending && delivery === null;

  return (
    <div className="conflict-dialog-backdrop ask-agent-backdrop">
      <div
        className="conflict-dialog"
        data-testid="ask-agent-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={askAgentTitle(draft.target)}
      >
        <div className="conflict-dialog-head">
          <span className="section-label">{askAgentTitle(draft.target)}</span>
          <button
            type="button"
            className="link-btn"
            data-testid="ask-agent-cancel"
            onClick={onClose}
          >
            Close
          </button>
        </div>

        {sessions.length === 0 ? (
          <div className="conflict-dialog-empty" data-testid="ask-agent-no-session">
            <p>
              No agent session of this task is starting, running or idle, so there is nobody to ask.
              A plain shell cannot answer; start an agent session first.
            </p>
            <div className="ask-agent-empty-actions">
              <button
                type="button"
                className="mini-btn"
                data-testid="ask-agent-copy-prompt"
                title="Copy the prompt so it can be pasted into any session"
                onClick={onCopyPrompt}
              >
                Copy Prompt
              </button>
              <StartSessionButton
                startHarnessId={startHarnessId}
                startHarnessLabel={startHarnessLabel}
                onStartSession={onStartSession}
              />
            </div>
          </div>
        ) : (
          <label className="conflict-dialog-field">
            <span className="section-label">Session</span>
            <select
              className="conflict-dialog-select"
              data-testid="ask-agent-session"
              value={chosen?.id ?? ''}
              onChange={(event) => onSelectSession(event.target.value)}
            >
              {sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.title} ({STATUS_LABEL[session.status]})
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="conflict-dialog-field">
          <span className="section-label">Intent</span>
          <div
            className="ask-agent-intents"
            role="radiogroup"
            aria-label="How the agent should treat this selection"
          >
            {ASK_AGENT_INTENTS.map((option) => (
              <button
                key={option.intent}
                type="button"
                role="radio"
                aria-checked={draft.intent === option.intent}
                className={`mini-btn ask-agent-intent ${
                  draft.intent === option.intent ? 'selected' : ''
                }`}
                data-testid={`ask-agent-intent-${option.intent}`}
                title={option.hint}
                onClick={() => onIntent(option.intent)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <label className="conflict-dialog-field">
          <span className="section-label">
            {draft.intent === 'question' ? 'Question (optional)' : 'Task (optional)'}
          </span>
          <textarea
            className="conflict-dialog-textarea"
            data-testid="ask-agent-instruction"
            aria-label={
              draft.intent === 'question' ? 'Question for the agent' : 'Task for the agent'
            }
            placeholder={
              draft.intent === 'question'
                ? 'Which of these commits introduced the retry loop, and why?'
                : 'Apply the renamed helper from this commit to the current working tree.'
            }
            spellCheck={false}
            value={draft.instruction}
            onChange={(event) => onInstruction(event.target.value)}
          />
        </label>

        <div className="conflict-dialog-field">
          <span className="section-label">What will be sent</span>
          <pre className="conflict-dialog-preview" data-testid="ask-agent-preview">
            {prompt}
          </pre>
        </div>

        {delivery !== null ? (
          <div className="conflict-note info" data-testid="ask-agent-sent" role="status">
            <span>{askAgentDeliveryNotice(delivery)}</span>
            <button
              type="button"
              className="mini-btn"
              data-testid="ask-agent-open-session"
              title="Show the terminal tab of the session that received the prompt"
              onClick={onOpenSession}
            >
              Open session
            </button>
          </div>
        ) : null}

        {refusal !== null ? (
          <div className="conflict-note warn" data-testid="ask-agent-refusal" role="status">
            <span>{refusal}</span>
            <button
              type="button"
              className="mini-btn"
              data-testid="ask-agent-copy"
              title="Copy the prompt so it can be pasted into any session"
              onClick={onCopyPrompt}
            >
              Copy Prompt
            </button>
            <StartSessionButton
              startHarnessId={startHarnessId}
              startHarnessLabel={startHarnessLabel}
              onStartSession={onStartSession}
            />
          </div>
        ) : null}

        <div className="conflict-dialog-foot">
          <span className="conflict-dialog-note">
            {draft.intent === 'question'
              ? 'The agent answers in the chat. No file of the workspace is written by this request.'
              : 'The agent may edit the current working tree; the selected history stays read-only context.'}
          </span>
          <button
            type="button"
            className="mini-btn primary"
            data-testid="ask-agent-send-btn"
            disabled={!canSend}
            title={
              chosen === null
                ? 'Pick an agent session first'
                : delivery !== null
                  ? 'The prompt already reached this session'
                  : 'Send the prompt to this session'
            }
            onClick={onSend}
          >
            {sending ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  );
}
