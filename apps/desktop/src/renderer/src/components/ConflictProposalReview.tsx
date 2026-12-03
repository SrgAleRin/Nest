import { useState } from 'react';
import type { ConflictBlock } from '@nest/shared';
import {
  currentProposalBlock,
  diffLines,
  diffSummary,
  proposalIsStale,
  proposalRemainingBlocks,
  type ConflictProposalState,
} from '../state/conflictDelegation';
import type { ConflictDraftEntry } from '../state/conflictDrafts';

/**
 * The `Review Proposal` area of the conflict editor: where the structured
 * answer of an agent is pasted, validated and compared with the draft.
 *
 * The component owns one piece of state only, the pasted text. Everything that
 * touches the conflict goes through the callbacks the panel passes in, so the
 * answer is validated and applied by the same store the block buttons use and
 * the review here never writes text into the draft by itself.
 */
export interface ConflictProposalReviewProps {
  entry: ConflictDraftEntry;
  /** Marker size of the conflict, from the read that allowed the delegation. */
  markerLength: number;
  /** Validates the answer; `true` means it is in the store for review. */
  onReview: (rawJson: string) => boolean;
  /** Writes every remaining block (or the whole file) into the draft. */
  onAcceptAll: () => void;
  /** Writes one block of the answer into the draft. */
  onAcceptBlock: (blockId: string) => void;
  /** Drops the pending answer and keeps the draft untouched. */
  onReject: () => void;
  /** The last refusal, shown next to the paste field. */
  error: string | null;
}

function blockLabel(block: ConflictBlock | null, blockId: string): string {
  if (block === null) return blockId;
  return `${blockId} · lines ${block.startLine}–${block.endLine}`;
}

export function ConflictProposalReview({
  entry,
  markerLength,
  onReview,
  onAcceptAll,
  onAcceptBlock,
  onReject,
  error,
}: ConflictProposalReviewProps) {
  const [raw, setRaw] = useState('');
  const proposal = entry.proposal;
  const stale = proposal !== null && proposalIsStale(proposal, entry.revision);
  const canReview = raw.trim().length > 0 && entry.delegation !== null;

  return (
    <div className="conflict-proposal" data-testid="conflict-proposal-area">
      <div className="conflict-proposal-head">
        <span className="section-label">Review Proposal</span>
        {entry.delegation !== null ? (
          <span className="conflict-proposal-request" title={entry.delegation.requestId}>
            {entry.delegation.mode === 'file' ? 'whole file' : 'selected blocks'} ·{' '}
            {entry.delegation.requestId}
          </span>
        ) : null}
        {proposal !== null ? (
          <button
            type="button"
            className="link-btn"
            data-testid="conflict-proposal-reject"
            title="Drop this answer; the draft and the request stay as they are"
            onClick={onReject}
          >
            Reject
          </button>
        ) : null}
      </div>

      <p className="conflict-proposal-hint">
        {entry.delegation === null
          ? 'Ask the agent for a proposal first; the answer has to name the request it answers.'
          : 'Paste the JSON object the agent answered with. Nest validates it against this request before anything moves.'}
      </p>

      <textarea
        className="conflict-proposal-input"
        data-testid="conflict-proposal-input"
        aria-label="Answer of the agent"
        placeholder={'{ "requestId": "req-…", "blocks": [ … ] }'}
        spellCheck={false}
        value={raw}
        onChange={(event) => setRaw(event.target.value)}
      />
      <div className="conflict-proposal-actions">
        <button
          type="button"
          className="mini-btn primary"
          data-testid="conflict-review-proposal-btn"
          disabled={!canReview}
          title={
            entry.delegation === null
              ? 'Send a delegation request first'
              : 'Validate the pasted answer against the request'
          }
          onClick={() => {
            if (onReview(raw)) setRaw('');
          }}
        >
          Review Proposal
        </button>
        {error !== null ? (
          <span className="conflict-proposal-error" data-testid="conflict-proposal-error">
            {error}
          </span>
        ) : null}
      </div>

      {proposal !== null ? (
        <div className="conflict-proposal-review" data-testid="conflict-proposal-review">
          {stale ? (
            <div className="conflict-note warn" data-testid="conflict-proposal-stale" role="status">
              The draft changed after this answer was reviewed, so it cannot be applied. Ask the
              agent again.
            </div>
          ) : null}
          {proposal.value.mode === 'file' ? (
            <FileProposalComparison
              draftText={entry.draftText}
              proposal={proposal}
              disabled={stale}
            />
          ) : (
            <BlockProposalComparison
              entry={entry}
              markerLength={markerLength}
              proposal={proposal}
              disabled={stale}
              onAcceptBlock={onAcceptBlock}
            />
          )}
          <div className="conflict-proposal-actions">
            <button
              type="button"
              className="mini-btn primary"
              data-testid="conflict-proposal-accept-all"
              disabled={stale}
              title="Write the proposal into the draft; undo and Save Result stay yours"
              onClick={onAcceptAll}
            >
              {proposal.value.mode === 'file' ? 'Accept Proposal' : 'Accept All'}
            </button>
            <span className="conflict-proposal-note">
              Only the draft changes: the file is written by Save Result.
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

interface BlockProposalComparisonProps {
  entry: ConflictDraftEntry;
  markerLength: number;
  proposal: ConflictProposalState;
  disabled: boolean;
  onAcceptBlock: (blockId: string) => void;
}

function BlockProposalComparison({
  entry,
  markerLength,
  proposal,
  disabled,
  onAcceptBlock,
}: BlockProposalComparisonProps) {
  const items = proposalRemainingBlocks(proposal);
  if (items.length === 0) {
    return <p className="conflict-proposal-note">Every block of this answer is in the draft.</p>;
  }
  return (
    <div className="conflict-proposal-blocks">
      {items.map((item, index) => {
        const block = currentProposalBlock(entry.draftText, item.blockId, markerLength);
        return (
          <div
            key={item.blockId}
            className="conflict-proposal-block"
            data-testid={`conflict-proposal-block-${index}`}
          >
            <div className="conflict-proposal-block-head">
              <span className="conflict-block-range">{blockLabel(block, item.blockId)}</span>
              <button
                type="button"
                className="mini-btn"
                data-testid={`conflict-proposal-accept-block-${index}`}
                disabled={disabled || block === null}
                title={
                  block === null
                    ? 'The block is no longer in the draft'
                    : 'Write only this block of the proposal into the draft'
                }
                onClick={() => onAcceptBlock(item.blockId)}
              >
                Accept
              </button>
            </div>
            <div className="conflict-proposal-sides">
              <div className="conflict-side current">
                <span className="conflict-side-label">Current</span>
                <pre>{block === null ? '(gone)' : block.currentText || '(empty)'}</pre>
              </div>
              <div className="conflict-side incoming">
                <span className="conflict-side-label">Incoming</span>
                <pre>{block === null ? '(gone)' : block.incomingText || '(empty)'}</pre>
              </div>
              <div className="conflict-side proposal">
                <span className="conflict-side-label">Proposed</span>
                <pre>{item.replacement === '' ? '(the block disappears)' : item.replacement}</pre>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface FileProposalComparisonProps {
  draftText: string;
  proposal: ConflictProposalState;
  disabled: boolean;
}

function FileProposalComparison({ draftText, proposal, disabled }: FileProposalComparisonProps) {
  if (proposal.value.mode !== 'file') return null;
  const rows = diffLines(draftText, proposal.value.replacementText);
  return (
    <div className="conflict-proposal-file" data-testid="conflict-proposal-file-diff">
      <div className="conflict-proposal-file-head">
        <span className="section-label">Whole file</span>
        <span className="conflict-proposal-note" data-testid="conflict-proposal-diff-summary">
          {diffSummary(rows)}
          {disabled ? ' · stale' : ''}
        </span>
      </div>
      <div className="conflict-proposal-diff">
        {rows.map((row, index) => (
          <div
            key={`${row.kind}-${index}`}
            className={`conflict-diff-row ${row.kind}`}
            data-testid={`conflict-proposal-diff-row-${index}`}
          >
            <span className="conflict-diff-gutter">{row.currentLine ?? ''}</span>
            <span className="conflict-diff-gutter">{row.proposalLine ?? ''}</span>
            <span className="conflict-diff-sign">
              {row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ' '}
            </span>
            <code>{row.text}</code>
          </div>
        ))}
      </div>
    </div>
  );
}
