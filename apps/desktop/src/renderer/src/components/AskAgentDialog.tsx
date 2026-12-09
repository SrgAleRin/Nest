import type { HarnessProfile, Session } from '@nest/shared';
import {
  ASK_AGENT_INTENTS,
  askAgentTitle,
  type AskAgentIntent,
  type AskAgentState,
  type AskAgentTarget,
} from '../state/askAgent';
import { fallbackSessionOptionLabel } from '../sessionLabels';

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
  /**
   * Every agent profile a new session may launch. Optional: a host that cannot
   * list them only ever shows the single `Start <agent>` button.
   */
  agentHarnesses?: readonly HarnessProfile[];
  /**
   * The prepared option text per session id: harness, tab label, status and
   * the active marker. Optional, so a host without the full task list still
   * names every session in the same shape.
   */
  sessionLabels?: Readonly<Record<string, string>>;
  /** The session the workspace currently shows; it is marked `active`. */
  activeSessionId?: string | null;
  onSelectSession: (sessionId: string) => void;
  /** Picks the agent the next `Start new session` launches. */
  onPickHarness?: (harnessId: string) => void;
  onIntent: (intent: AskAgentIntent) => void;
  onInstruction: (value: string) => void;
  /**
   * Starts a session of the given agent, or of the selected one when the
   * caller omits it; the prompt still waits for `Send`.
   */
  onStartSession: (harnessId?: string) => void;
  onSend: () => void;
  onCopyPrompt: () => void;
  onClose: () => void;
}

/**
 * What the instruction box suggests. A file of the workspace is not a commit:
 * its example names the file itself, and only a historical selection mentions
 * the working tree a task would change.
 */
export function askAgentPlaceholder(target: AskAgentTarget, intent: AskAgentIntent): string {
  if (target.kind === 'review-comments') {
    return intent === 'question'
      ? 'Optional: focus on a specific concern or ask for an explanation.'
      : 'Optional: extra context or constraints for addressing the note(s).';
  }
  if (target.kind === 'workspace-file') {
    if (target.file.ref !== null) {
      return intent === 'question'
        ? 'What did this file do at this revision, and what changed since?'
        : 'Port this revision of the file to the current working tree.';
    }
    return intent === 'question'
      ? 'What does this file do, and where would the retry loop fit?'
      : 'Add the retry loop to this file.';
  }
  if (target.kind === 'terminal-selection') {
    return intent === 'question'
      ? 'What caused this output, and what does this error mean?'
      : 'Fix the issue shown in this terminal output.';
  }
  return intent === 'question'
    ? 'Which of these commits introduced the retry loop, and why?'
    : 'Apply the renamed helper from this commit to the current working tree.';
}

/**
 * What the footer promises about what the request may change. It follows the
 * selection: a file of the working tree may be edited, a file at a ref is
 * context only, and a commit selection is history the agent never restores.
 */
export function askAgentFooterNote(target: AskAgentTarget, intent: AskAgentIntent): string {
  if (target.kind === 'review-comments') {
    return intent === 'question'
      ? 'The agent answers in the chat. No file of the workspace is written by this request.'
      : 'The agent may edit the current working tree to address the review notes; this request makes no commit.';
  }
  if (target.kind === 'workspace-file') {
    const historical = target.file.ref !== null;
    if (intent === 'question') {
      return historical
        ? 'The agent answers in the chat. The file at this revision is read-only context; no file of the workspace is written by this request.'
        : 'The agent answers in the chat. No file of the workspace is written by this request.';
    }
    return historical
      ? 'The agent may edit the current working tree; the file at this revision stays read-only context.'
      : 'The agent may edit this file in the current working tree; this request makes no commit.';
  }
  if (target.kind === 'terminal-selection') {
    return intent === 'question'
      ? 'The agent answers in the chat. No file of the workspace is written by this request.'
      : 'The agent may edit the current working tree to address this terminal output; this request makes no commit.';
  }
  return intent === 'question'
    ? 'The agent answers in the chat. No file of the workspace is written by this request.'
    : 'The agent may edit the current working tree; the selected history stays read-only context.';
}

/**
 * The agent picker plus the `Start <agent>` button. It is shown when nobody can
 * answer yet, and again next to the session selector so a brand new agent
 * session is always one click away, even while other sessions are open.
 */
function NewSessionControl({
  startHarnessId,
  startHarnessLabel,
  agentHarnesses,
  onPickHarness,
  onStartSession,
}: Pick<
  AskAgentDialogProps,
  'startHarnessId' | 'startHarnessLabel' | 'agentHarnesses' | 'onPickHarness' | 'onStartSession'
>) {
  // Only a real choice is worth a control of its own.
  const choices = agentHarnesses ?? [];
  return (
    <div className="ask-agent-new-session">
      {choices.length > 1 ? (
        <select
          className="conflict-dialog-select ask-agent-harness-select"
          data-testid="ask-agent-harness-select"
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
        data-testid="ask-agent-start-session"
        disabled={startHarnessId === null}
        title={
          startHarnessId === null
            ? 'No agent profile is available on this machine'
            : 'Start a new session of this task; the prompt is only sent when you click Send'
        }
        onClick={() => onStartSession(startHarnessId ?? undefined)}
      >
        {startHarnessLabel === null ? 'Start new agent session' : `Start ${startHarnessLabel}`}
      </button>
    </div>
  );
}

export function AskAgentDialog({
  state,
  sessions,
  prompt,
  startHarnessId,
  startHarnessLabel,
  agentHarnesses,
  sessionLabels,
  activeSessionId = null,
  onSelectSession,
  onPickHarness,
  onIntent,
  onInstruction,
  onStartSession,
  onSend,
  onCopyPrompt,
  onClose,
}: AskAgentDialogProps) {
  const { draft, sending, refusal } = state;
  const chosen = sessions.find((session) => session.id === draft.sessionId) ?? null;
  const canSend = chosen !== null && !sending;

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
              <NewSessionControl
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
                data-testid="ask-agent-session"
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
              <NewSessionControl
                startHarnessId={startHarnessId}
                startHarnessLabel={startHarnessLabel}
                agentHarnesses={agentHarnesses}
                onPickHarness={onPickHarness}
                onStartSession={onStartSession}
              />
            </div>
          </div>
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
            placeholder={askAgentPlaceholder(draft.target, draft.intent)}
            spellCheck={false}
            value={draft.instruction}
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
          <pre className="conflict-dialog-preview" data-testid="ask-agent-preview">
            {prompt}
          </pre>
        </div>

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
          </div>
        ) : null}

        <div className="conflict-dialog-foot">
          <span className="conflict-dialog-note" data-testid="ask-agent-foot-note">
            {askAgentFooterNote(draft.target, draft.intent)}
          </span>
          <button
            type="button"
            className="mini-btn primary"
            data-testid="ask-agent-send-btn"
            disabled={!canSend}
            title={
              chosen === null ? 'Pick an agent session first' : 'Send the prompt to this session'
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
