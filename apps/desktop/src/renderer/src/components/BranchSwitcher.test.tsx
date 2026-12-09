import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GitBranch } from '@nest/shared';
import { BranchRow } from './BranchSwitcher';

/**
 * One row of the branch menu. The menu only exists while it is open, so the row
 * is rendered on its own: the copy control sits beside `Inspect`, never inside
 * the branch button, and it is absent when the panel has no clipboard.
 */

const noop = (): void => undefined;

function branch(patch: Partial<GitBranch> = {}): GitBranch {
  return {
    name: 'main',
    remote: false,
    current: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    gone: false,
    tip: 'aaaaaaa',
    subject: 'tip of main',
    committedAt: '2026-01-01T00:00:00Z',
    worktreePath: null,
    ...patch,
  };
}

function render(patch: { onCopy?: () => void; onInspect?: () => void } = {}): string {
  return renderToStaticMarkup(
    <BranchRow
      branch={branch()}
      busy={false}
      onSelect={noop}
      {...(patch.onInspect ? { onInspect: patch.onInspect } : {})}
      {...(patch.onCopy ? { onCopy: patch.onCopy } : {})}
    />,
  );
}

describe('branch row copy', () => {
  it('offers a copy of the branch name next to Inspect', () => {
    const html = render({ onCopy: noop, onInspect: noop });
    expect(html).toContain('data-testid="branch-copy"');
    expect(html).toContain('title="Copy main"');
    expect(html).toContain('aria-label="Copy branch name main"');
    // Two sibling buttons, never a button inside the branch item.
    expect(html).toContain('class="branch-item');
    expect(html.indexOf('branch-copy')).toBeGreaterThan(html.indexOf('branch-inspect'));
  });

  it('offers nothing to copy when the panel has no clipboard', () => {
    expect(render({ onInspect: noop })).not.toContain('data-testid="branch-copy"');
  });
});
