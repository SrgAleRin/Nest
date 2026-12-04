import type { KeyboardEvent } from 'react';
import { Button } from '@nest/ui';
import { PanelMenu, type PanelMenuItem } from './PanelMenu';
import type { SyncKind, SyncPlan } from '../gitSync';

interface CommitBoxProps {
  taskId: string | null;
  stagedCount: number;
  /** `false` when the branch has no commits yet, `null` while unknown. */
  hasHead: boolean | null;
  draft: string;
  amend: boolean;
  busy: boolean;
  plan: SyncPlan;
  onDraft: (value: string) => void;
  onAmend: (value: boolean) => void;
  onCommit: () => void;
  onSync: (kind: SyncKind) => void;
}

/** Everything the commit button depends on, without the render. */
export interface CommitState {
  taskId: string | null;
  stagedCount: number;
  draft: string;
  amend: boolean;
  busy: boolean;
}

/**
 * Why the commit button is off, or `null` when the draft can be committed. A
 * normal commit records the index only: a message alone is not enough, unless
 * `Amend` reuses the message of the last commit.
 */
export function commitDisabledReason({
  taskId,
  stagedCount,
  draft,
  amend,
}: Omit<CommitState, 'busy'>): string | null {
  if (!taskId) return 'Select a task first';
  if (draft.trim().length === 0) return 'Write a commit message';
  if (!amend && stagedCount === 0) return 'Nothing staged';
  return null;
}

export function canSubmitCommit(state: CommitState): boolean {
  return !state.busy && commitDisabledReason(state) === null;
}

/** The part of a keydown the commit shortcut reads. */
export interface CommitShortcutEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  preventDefault: () => void;
}

/**
 * `Ctrl+Enter` / `Cmd+Enter` commits, the gesture the terminal and the diff
 * composer use. A plain Enter keeps its textarea meaning: a new line. Returns
 * `true` when the shortcut was taken, so the rule is testable without a DOM.
 */
export function commitShortcut(
  event: CommitShortcutEvent,
  canCommit: boolean,
  commit: () => void,
): boolean {
  if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return false;
  event.preventDefault();
  if (canCommit) commit();
  return true;
}

/**
 * The pinned commit block: the message, one quiet line of state and the two
 * actions. `stageAll` is never sent from here, so unstaged and untracked work
 * cannot slip into a commit. The draft and `Amend` live in the store's per-task
 * memory, so a task switch, a failed commit or a remount do not lose them.
 */
export function CommitBox({
  taskId,
  stagedCount,
  hasHead,
  draft,
  amend,
  busy,
  plan,
  onDraft,
  onAmend,
  onCommit,
  onSync,
}: CommitBoxProps) {
  const disabledReason = commitDisabledReason({ taskId, stagedCount, draft, amend });
  const canCommit = canSubmitCommit({ taskId, stagedCount, draft, amend, busy });

  const amendDisabled = hasHead !== true;

  const onMessageKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    commitShortcut(event, canCommit, onCommit);
  };
  const items: PanelMenuItem[] = [
    {
      id: 'amend',
      label: 'Amend last commit',
      detail: amendDisabled
        ? hasHead === null
          ? 'The commit state is still loading'
          : 'This branch has no commits yet'
        : 'Replace the previous commit with the staged changes',
      checked: amend,
      disabled: amendDisabled,
      onSelect: () => onAmend(!amend),
    },
  ];
  // The header already carries the primary remote action, so the commit menu
  // only adds Push when that is not what the header shows. `Publish branch`
  // lives in the header alone: it is never offered for a branch with upstream.
  if (plan.kind !== 'push' && plan.kind !== 'publish') {
    const behind = plan.kind === 'pull';
    items.push({
      id: 'push',
      label: 'Push',
      detail:
        plan.disabledReason ?? (behind ? 'The branch is behind upstream: pull first' : undefined),
      disabled: plan.disabledReason !== null || plan.kind === null || behind,
      onSelect: () => onSync('push'),
    });
  }

  return (
    <div className="commit-box" data-testid="commit-box">
      <textarea
        className="commit-message"
        rows={2}
        value={draft}
        placeholder="Commit message (Ctrl+Enter)"
        aria-label="Commit message"
        disabled={taskId === null || busy}
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={onMessageKeyDown}
      />

      {/* One quiet line: what is staged on the left, why the button is off on
          the right. The exact texts are the contract the e2e specs match; the
          `duplicate` modifier lets CSS hide the scope while the reason already
          says `Nothing staged`. */}
      <div className="commit-meta">
        <span
          className={`commit-scope ${stagedCount > 0 ? '' : 'muted'} ${
            disabledReason === 'Nothing staged' && !busy ? 'duplicate' : ''
          }`.trim()}
          data-testid="commit-scope"
        >
          {stagedCount > 0 ? `${stagedCount} staged` : 'Nothing staged'}
        </span>
        {amend ? <span className="commit-amend-flag">Amend</span> : null}
        {disabledReason && !busy ? (
          <span className="commit-reason" data-testid="commit-reason">
            {disabledReason}
          </span>
        ) : null}
      </div>

      <div className="commit-actions">
        <Button
          variant="primary"
          size="sm"
          className="commit-submit"
          disabled={!canCommit}
          title={disabledReason ?? (amend ? 'Amend the last commit' : 'Commit the staged changes')}
          onClick={onCommit}
        >
          {busy ? 'Working…' : amend ? 'Amend commit' : 'Commit'}
        </Button>
        <PanelMenu
          label="More commit actions"
          title="More commit actions"
          items={items}
          align="right"
          placement="up"
        />
      </div>
    </div>
  );
}
