import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CommitBox, canSubmitCommit, commitShortcut, type CommitState } from './CommitBox';
import type { SyncPlan } from '../gitSync';

/**
 * The commit block as markup, plus the two rules that decide a commit: when the
 * button is off and what `Ctrl+Enter` does. The e2e specs match `.commit-message`,
 * `.commit-submit`, `[data-testid="commit-scope"]`, `[data-testid="commit-reason"]`
 * and the `More commit actions` trigger, so those exact texts are pinned here.
 */

const noop = (): void => undefined;

const plan: SyncPlan = {
  kind: 'push',
  label: 'Push',
  disabledReason: null,
  detail: 'Ahead 1',
  ahead: 1,
  behind: 0,
  diverged: false,
};

const committable: CommitState = {
  taskId: 'task-a',
  stagedCount: 1,
  draft: 'record the index',
  amend: false,
  busy: false,
};

function render(patch: Partial<CommitState> = {}): string {
  const state = { ...committable, ...patch };
  return renderToStaticMarkup(
    <CommitBox
      taskId={state.taskId}
      stagedCount={state.stagedCount}
      hasHead
      draft={state.draft}
      amend={state.amend}
      busy={state.busy}
      plan={plan}
      onDraft={noop}
      onAmend={noop}
      onCommit={noop}
      onSync={noop}
    />,
  );
}

/** A keydown that records whether the shortcut took it. */
function key(
  patch: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean }>,
): { event: Parameters<typeof commitShortcut>[0]; prevented: () => boolean } {
  let prevented = false;
  return {
    event: {
      key: 'Enter',
      ctrlKey: false,
      metaKey: false,
      ...patch,
      preventDefault: () => {
        prevented = true;
      },
    },
    prevented: () => prevented,
  };
}

describe('commit box markup', () => {
  it('keeps the message field, the scope, the reason and the menu in the box', () => {
    const html = render({ draft: '' });
    expect(html).toContain('data-testid="commit-box"');
    expect(html).toContain('class="commit-message"');
    expect(html).toContain('aria-label="Commit message"');
    expect(html).toContain('Commit message (Ctrl+Enter)');
    expect(html).toContain('data-testid="commit-scope"');
    expect(html).toContain('>1 staged<');
    expect(html).toContain('data-testid="commit-reason"');
    expect(html).toContain('>Write a commit message<');
    expect(html).toMatch(/class="[^"]*\bcommit-submit\b/);
    // The menu sits with the button, not in a header of its own.
    expect(html).toContain('class="icon-btn panel-menu-trigger"');
    expect(html).toContain('aria-label="More commit actions"');
    expect(html).not.toContain('commit-box-head');
    expect(html).not.toContain('section-label');
  });

  it('counts what is staged, and says `Nothing staged` when the index is empty', () => {
    expect(render()).toContain('>1 staged<');
    expect(render({ stagedCount: 2 })).toContain('>2 staged<');
    expect(render({ stagedCount: 0 })).toContain('>Nothing staged<');
  });

  it('marks the scope as a duplicate while the reason repeats `Nothing staged`', () => {
    // Both texts are identical and on one line, so CSS can hide the scope;
    // the testid and its text stay for the e2e contract.
    const duplicate = render({ stagedCount: 0, draft: 'ready' });
    expect(duplicate).toContain('data-testid="commit-scope"');
    expect(duplicate).toContain('>Nothing staged<');
    expect(duplicate).toMatch(/class="commit-scope[^"]*\bduplicate\b/);
    expect(duplicate).toContain('data-testid="commit-reason"');

    // With something staged the scope is unique again, so no modifier is added.
    expect(render({ stagedCount: 1 })).not.toContain('duplicate');
    // A different reason keeps the two labels distinct.
    expect(render({ stagedCount: 1, draft: '' })).not.toContain('duplicate');
  });

  it('flags an amend and offers it from the menu', () => {
    const html = render({ amend: true, stagedCount: 0, draft: 'reuse the message' });
    expect(html).toContain('class="commit-amend-flag"');
    expect(html).toContain('>Amend commit<');
    expect(html).not.toContain('data-testid="commit-reason"');
  });
});

describe('commit rules', () => {
  it('commits only what can be committed, and names why when it cannot', () => {
    expect(canSubmitCommit(committable)).toBe(true);
    expect(canSubmitCommit({ ...committable, taskId: null })).toBe(false);
    expect(canSubmitCommit({ ...committable, draft: '   ' })).toBe(false);
    expect(canSubmitCommit({ ...committable, stagedCount: 0 })).toBe(false);
    // An amend reuses the message of the last commit, so an empty index is fine.
    expect(canSubmitCommit({ ...committable, stagedCount: 0, amend: true })).toBe(true);
    expect(canSubmitCommit({ ...committable, busy: true })).toBe(false);
  });

  it('takes Ctrl+Enter as the commit gesture and leaves a plain Enter alone', () => {
    const ctrl = key({ ctrlKey: true });
    let commits = 0;
    expect(commitShortcut(ctrl.event, true, () => (commits += 1))).toBe(true);
    expect(ctrl.prevented()).toBe(true);
    expect(commits).toBe(1);

    const meta = key({ metaKey: true });
    expect(commitShortcut(meta.event, true, () => (commits += 1))).toBe(true);
    expect(commits).toBe(2);

    // A new line stays a new line, and nothing commits while the button is off.
    const plain = key({});
    expect(commitShortcut(plain.event, true, () => (commits += 1))).toBe(false);
    expect(plain.prevented()).toBe(false);
    const blocked = key({ ctrlKey: true });
    expect(commitShortcut(blocked.event, false, () => (commits += 1))).toBe(true);
    expect(commits).toBe(2);
  });
});
