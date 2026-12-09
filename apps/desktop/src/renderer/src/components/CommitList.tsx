import type { GitCommit } from '@nest/shared';
import { CopyIcon, FileTextIcon } from './Icons';
import { relativeTime, shortHash } from '../utils';

interface CommitRowProps {
  commit: GitCommit;
  onSelect: () => void;
  compact?: boolean;
  /** Copies the full message; omitted when the panel has no clipboard. */
  onCopyMessage?: (commit: GitCommit) => void;
  /** Copies the full hash; omitted when the panel has no clipboard. */
  onCopyHash?: (commit: GitCommit) => void;
}

export function CommitRow({
  commit,
  onSelect,
  compact = false,
  onCopyMessage,
  onCopyHash,
}: CommitRowProps) {
  const refs = commit.refs.slice(0, compact ? 2 : 3);
  const hidden = commit.refs.length - refs.length;

  const row = (
    <button
      type="button"
      className={`commit-row ${compact ? 'compact' : ''}`}
      onClick={onSelect}
      title={`${shortHash(commit.hash)} ${commit.subject}`}
    >
      <span className="commit-subject">{commit.subject || '(no message)'}</span>
      <span className="commit-bottom">
        <span className="commit-hash">{shortHash(commit.hash)}</span>
        <span className="commit-meta">
          {commit.authorName} · {relativeTime(commit.committedAt)}
        </span>
        {refs.map((ref) => (
          <span
            key={ref}
            className={`commit-ref ${ref.startsWith('tag: ') ? 'tag' : ''}`}
            title={ref}
          >
            {ref.replace(/^tag: /, '')}
          </span>
        ))}
        {hidden > 0 ? <span className="commit-ref more">+{hidden}</span> : null}
      </span>
    </button>
  );

  if (!onCopyMessage && !onCopyHash) return row;

  // The copy controls are siblings of the row button, never buttons inside it:
  // a nested button is invalid markup and swallows the click of the row.
  return (
    <div className="commit-row-wrap">
      {row}
      <span className="commit-row-actions">
        {/* Two different glyphs, not the same copy icon twice: a document for
            the message and the clipboard for the hash. */}
        {onCopyMessage ? (
          <button
            type="button"
            className="icon-btn tiny commit-row-copy"
            data-testid="commit-row-copy-message"
            title="Copy commit message"
            aria-label={`Copy commit message of ${shortHash(commit.hash)}`}
            onClick={() => onCopyMessage(commit)}
          >
            <FileTextIcon size={11} />
          </button>
        ) : null}
        {onCopyHash ? (
          <button
            type="button"
            className="icon-btn tiny commit-row-copy"
            data-testid="commit-row-copy-hash"
            title="Copy commit hash"
            aria-label={`Copy commit hash ${commit.hash}`}
            onClick={() => onCopyHash(commit)}
          >
            <CopyIcon size={11} />
          </button>
        ) : null}
      </span>
    </div>
  );
}
