import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseConflictBlocks, type ConflictSnapshot } from '@nest/shared';
import { ConflictProposalReview } from './ConflictProposalReview';
import {
  delegationBlocksForSelection,
  type ConflictDelegationRequest,
  type ConflictProposalState,
} from '../state/conflictDelegation';
import {
  loadedConflictDraft,
  requestedConflictDelegation,
  reviewedConflictProposal,
  type ConflictDraftEntry,
} from '../state/conflictDrafts';
import type { ConflictReadResult } from '@nest/shared';

const TWO_BLOCKS = [
  'start',
  '<<<<<<< HEAD',
  'mine 1',
  '=======',
  'theirs 1',
  '>>>>>>> origin/main',
  'middle',
  '<<<<<<< HEAD',
  'mine 2',
  '=======',
  'theirs 2',
  '>>>>>>> origin/main',
  'end',
  '',
].join('\n');

const snapshot: ConflictSnapshot = {
  taskId: 'task-a',
  path: 'src/server.ts',
  exists: true,
  fileHash: 'hash-1',
  eol: 'lf',
  hasBom: false,
  indexEntries: [
    { stage: 2, mode: '100644', oid: 'current-oid' },
    { stage: 3, mode: '100644', oid: 'incoming-oid' },
  ],
  unmerged: true,
  operation: 'merge',
  currentRoleLabel: 'HEAD',
  incomingRoleLabel: 'origin/main',
};

const read: ConflictReadResult = {
  supported: true,
  snapshot,
  text: TWO_BLOCKS,
  blocks: parseConflictBlocks(TWO_BLOCKS).blocks,
  currentFileText: null,
  incomingFileText: null,
  baseFileText: null,
  markerLength: 7,
};

function entry(): ConflictDraftEntry {
  return loadedConflictDraft(read);
}

function request(patch: Partial<ConflictDelegationRequest> = {}): ConflictDelegationRequest {
  const selectedBlockIds = patch.selectedBlockIds ?? ['block-0'];
  return {
    requestId: 'req-1',
    mode: 'blocks',
    selectedBlockIds,
    instruction: '',
    snapshotRef: { fileHash: snapshot.fileHash, indexEntries: snapshot.indexEntries },
    draftRevision: 0,
    blocks: delegationBlocksForSelection(TWO_BLOCKS, selectedBlockIds),
    fileText: null,
    ...patch,
  };
}

function blocksProposal(): ConflictProposalState {
  return {
    request: request(),
    value: {
      mode: 'blocks',
      blocks: [{ blockId: 'block-0', replacement: 'resolved 0\n' }],
    },
    appliedBlockIds: [],
    draftRevision: 0,
  };
}

function fileProposal(replacementText: string): ConflictProposalState {
  return {
    request: request({ mode: 'file', selectedBlockIds: [], fileText: TWO_BLOCKS }),
    value: { mode: 'file', replacementText },
    appliedBlockIds: [],
    draftRevision: 0,
  };
}

function render(
  current: ConflictDraftEntry,
  patch: { error?: string | null; proposal?: ConflictProposalState | null } = {},
): string {
  const withProposal =
    patch.proposal === undefined ? current : { ...current, proposal: patch.proposal };
  return renderToStaticMarkup(
    <ConflictProposalReview
      entry={withProposal}
      markerLength={7}
      onReview={() => true}
      onAcceptAll={() => undefined}
      onAcceptBlock={() => undefined}
      onReject={() => undefined}
      error={patch.error ?? null}
    />,
  );
}

describe('conflict proposal review markup', () => {
  it('always offers the paste field and disables the review without a request', () => {
    const html = render(entry());
    expect(html).toContain('data-testid="conflict-proposal-input"');
    expect(html).toContain('data-testid="conflict-review-proposal-btn"');
    // No delegation was sent, so a pasted answer could not be checked.
    expect(html).toMatch(/data-testid="conflict-review-proposal-btn"[^>]*disabled/);
    expect(html).not.toContain('data-testid="conflict-proposal-review"');
  });

  it('shows the waiting request and keeps the review disabled until text is pasted', () => {
    const html = render(requestedConflictDelegation(entry(), request()));
    expect(html).toContain('req-1');
    expect(html).toContain('selected blocks');
    expect(html).toContain('Nest validates it against this request');
    // The field is empty in static markup, so the button is disabled.
    expect(html).toMatch(/data-testid="conflict-review-proposal-btn"[^>]*disabled/);
  });

  it('shows a refusal next to the paste field', () => {
    const html = render(requestedConflictDelegation(entry(), request()), {
      error: 'proposal requestId does not match this request',
    });
    expect(html).toContain('data-testid="conflict-proposal-error"');
    expect(html).toContain('requestId does not match');
  });

  it('compares a block answer with the current block', () => {
    const html = render(
      reviewedConflictProposal(requestedConflictDelegation(entry(), request()), blocksProposal()),
    );
    expect(html).toContain('data-testid="conflict-proposal-review"');
    expect(html).toContain('data-testid="conflict-proposal-block-0"');
    expect(html).toContain('data-testid="conflict-proposal-accept-block-0"');
    expect(html).toContain('data-testid="conflict-proposal-accept-all"');
    expect(html).toContain('data-testid="conflict-proposal-reject"');
    // Both sides of the current block and its proposal are on screen.
    expect(html).toContain('mine 1');
    expect(html).toContain('resolved 0');
    // Only the requested block is compared, not the neighbour.
    expect(html).not.toContain('conflict-proposal-block-1');
  });

  it('compares a whole-file answer line by line', () => {
    const html = render(
      reviewedConflictProposal(
        requestedConflictDelegation(entry(), request({ mode: 'file', selectedBlockIds: [] })),
        fileProposal('start\nresolved 0\nend\n'),
      ),
    );
    expect(html).toContain('data-testid="conflict-proposal-file-diff"');
    expect(html).toContain('data-testid="conflict-proposal-accept-all"');
    expect(html).toContain('Accept Proposal');
    // The removed marker lines and the added resolution are both visible.
    expect(html).toContain('conflict-diff-row remove');
    expect(html).toContain('conflict-diff-row add');
    expect(html).toContain('&lt;&lt;&lt;&lt;&lt;&lt;&lt; HEAD');
    expect(html).toContain('resolved 0');
    expect(html).toContain('removed');
  });

  it('disables the accepts when the draft moved after the review', () => {
    const moved = { ...entry(), revision: 2 };
    const html = render(reviewedConflictProposal(moved, blocksProposal()));
    expect(html).toContain('data-testid="conflict-proposal-stale"');
    expect(html).toMatch(/data-testid="conflict-proposal-accept-all"[^>]*disabled/);
    expect(html).toMatch(/data-testid="conflict-proposal-accept-block-0"[^>]*disabled/);
  });
});
