import type { HarnessProfile, Session } from '@nest/shared';
import { sessionTabLabels } from './components/TerminalTabs';

/**
 * How the `Ask Agent` and the conflict delegation selectors name a session.
 *
 * A selector is not a list of titles: it has to say which agent CLI answers,
 * which tab of the strip that is, and whether it is the tab the workspace
 * currently shows. The numbering comes from `sessionTabLabels` over the full
 * session list of the task, so `#2` and `#3` here are the same `#2` and `#3`
 * the tab strip prints, even when a shell or an exited session sits between
 * two live agents.
 */

/** The word a selector prints for each session status. */
export const SESSION_STATUS_LABEL: Record<Session['status'], string> = {
  starting: 'starting',
  running: 'running',
  idle: 'idle',
  needs_input: 'needs input',
  ready: 'ready',
  exited: 'exited',
  failed: 'failed',
};

/** Suffix of the session the workspace shows in its terminal tab strip. */
export const ACTIVE_SESSION_SUFFIX = 'active';

export interface SessionLabelInput {
  session: Session;
  /** The tab label `sessionTabLabels` gives this session in the strip. */
  tabLabel: string;
  /** The label of the session's harness profile, `null` when it is unknown. */
  harnessLabel: string | null;
}

/**
 * Whether a title is the harness label itself, or the label followed by a
 * separator and the topic (`Codex #2`, `pi · auth`). A title that merely
 * happens to start with the same letters is a topic of its own: `pipeline fix`
 * under `pi` still needs the prefix.
 */
function startsWithHarness(title: string, harness: string): boolean {
  if (title === harness) return true;
  if (!title.startsWith(harness)) return false;
  const next = title.charAt(harness.length);
  return /^[\s—–\-·:]$/.test(next);
}

/**
 * The short name of a session: the agent CLI plus the tab topic, e.g.
 * `Codex — Fix retry loop`. When the title is only the harness label the tab
 * label already says everything, so it is kept as it is (`Codex #2`).
 */
export function sessionDisplayName(input: SessionLabelInput): string {
  const { session, tabLabel, harnessLabel } = input;
  if (harnessLabel === null || harnessLabel === '') return tabLabel;
  const title = session.title.trim().toLowerCase();
  const harness = harnessLabel.toLowerCase();
  // A custom or auto-discovered title names the topic; a default one is the
  // harness label itself, possibly with the `#2` suffix of a duplicate.
  if (startsWithHarness(title, harness)) return tabLabel;
  return `${harnessLabel} — ${tabLabel}`;
}

/** One option text: the display name, the status and the active marker. */
export function formatSessionOptionLabel(input: SessionLabelInput & { active: boolean }): string {
  const name = sessionDisplayName(input);
  const status = SESSION_STATUS_LABEL[input.session.status];
  return input.active ? `${name} · ${status} · ${ACTIVE_SESSION_SUFFIX}` : `${name} · ${status}`;
}

/** The option text of one session when only the session itself is known. */
export function fallbackSessionOptionLabel(
  session: Session,
  activeSessionId: string | null,
): string {
  return formatSessionOptionLabel({
    session,
    tabLabel: session.title,
    harnessLabel: null,
    active: session.id === activeSessionId,
  });
}

export interface SessionLabels {
  /** Option text per session id, for the `<select>` of a dialog. */
  options: Readonly<Record<string, string>>;
  /** Short name per session id, for a toast or a heading. */
  displayNames: Readonly<Record<string, string>>;
}

/** The labels of every session of one task, in one pass over the list. */
export function sessionLabels(
  sessions: readonly Session[],
  harnesses: readonly HarnessProfile[],
  activeSessionId: string | null,
): SessionLabels {
  const tabs = sessionTabLabels(sessions);
  const harnessLabels = new Map(harnesses.map((harness) => [harness.id, harness.label]));
  const options: Record<string, string> = {};
  const displayNames: Record<string, string> = {};
  sessions.forEach((session, index) => {
    const input: SessionLabelInput = {
      session,
      tabLabel: tabs[index] ?? session.title,
      harnessLabel: harnessLabels.get(session.harnessId) ?? session.harnessId,
    };
    options[session.id] = formatSessionOptionLabel({
      ...input,
      active: session.id === activeSessionId,
    });
    displayNames[session.id] = sessionDisplayName(input);
  });
  return { options, displayNames };
}
