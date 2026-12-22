import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import { commentAnchorLabel, FILE_ENCODING_LABELS } from '@nest/shared';
import type {
  DiffDescriptor,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffMode,
  FileEncoding,
  ReviewComment,
  Session,
} from '@nest/shared';
import { Button } from '@nest/ui';
import {
  CheckIcon,
  ChevronIcon,
  CopyIcon,
  FileTextIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  SearchIcon,
  SendIcon,
  TrashIcon,
  WhitespaceIcon,
} from '../Icons';
import type { GitSelection } from '../../state/gitSnapshot';
import { splitWhitespaceSegments } from '../../diffWhitespace';
import { splitTextWithMatches, type HighlightSegment } from '../../inFileSearch';
import { targetLabel } from '../../diffTarget';
import { describeDiff, DIFF_MODE_OPTIONS, fileSideBadge, fileStageAction } from '../../diffMode';
import type { SideCounts } from '../../diffMode';
import type { NotesCounts } from '../../commentPlacement';
import { notesToolbarLabel } from '../../commentPlacement';
import { basename, diffStatusLetter, diffStatusTone } from '../../utils';
import { tokenStyle, type HunkHighlight } from '../../highlight';
import { DIFF_OVERVIEW_SLOTS } from '../../diffEditor/chunks';
import type { DiffOverviewMark } from '../../diffEditor/chunks';
import { commentSendActionLabel, commentSentBadgeLabel } from '../../diffEditor/commentLabels';
import type { DiffRowMatch } from './find';
import { isChangedLine, notesButtonLabel } from './rows';
import type { ComposerState, DiffRow } from './rows';

/** No search match inside a line, shared so plain lines allocate nothing new. */
const EMPTY_SEARCH_MATCHES: readonly DiffRowMatch[] = [];

export function DiffHead({
  descriptor,
  count,
  mode,
  counts,
  target = null,
  loading,
  showWhitespace,
  onToggleWhitespace,
  wordWrap,
  onToggleWordWrap,
  onMode,
  onRefresh,
  onShowAll,
  undoAll,
  sendNotes,
  notesDrawer,
  find,
  onPrevious,
  onNext,
}: {
  descriptor: DiffDescriptor | null;
  count: number | null;
  mode: DiffMode;
  counts: SideCounts;
  target?: GitSelection | null;
  loading: boolean;
  showWhitespace: boolean;
  onToggleWhitespace: () => void;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
  onMode: (mode: DiffMode) => void;
  onRefresh: () => void;
  /** Drops the single-file filter; absent while the whole patch is shown. */
  onShowAll?: (() => void) | undefined;
  /**
   * Undo of every change of this comparison: the count it would drop, whether
   * the action may run and the confirmation it opens. Only the working panel
   * passes it; history and compare stay read-only.
   */
  undoAll?: { count: number; disabled: boolean; busy: boolean; onRun: () => void } | undefined;
  /**
   * The panel's `Send` action: what the batch covers (unsent only, or every
   * open note when all were sent already) and the wording that says which.
   */
  sendNotes?: { count: number; label: string; busy: boolean; run: () => void };
  /** Opening the drawer turns the wide code view into a split body. */
  notesDrawer?: {
    counts: NotesCounts;
    open: boolean;
    onToggle: () => void;
  };
  /**
   * The in-file find toggle: only the plain-row views search their own rows,
   * because an in-place `CodeMirrorDiffEditor` owns `Ctrl+F` itself.
   */
  find?: { open: boolean; onToggle: () => void } | undefined;
  onPrevious?: (() => void) | undefined;
  onNext?: (() => void) | undefined;
}) {
  const hint = DIFF_MODE_OPTIONS.find((option) => option.mode === mode)?.hint ?? '';
  const comparison = describeDiff(descriptor);
  return (
    <div className="diff-toolbar">
      <div className={`diff-toolbar-title${target ? ' diff-target-bar' : ''}`}>
        {target ? (
          <span className="diff-target-label" title={target.path}>
            {targetLabel(target)}
          </span>
        ) : (
          <span className="diff-target-label" title={hint}>
            {comparison}
            {count !== null ? ` · ${count} file${count === 1 ? '' : 's'}` : ''}
          </span>
        )}
        {onShowAll ? (
          <button
            type="button"
            className="mini-btn"
            data-testid="diff-show-all"
            onClick={onShowAll}
          >
            Show all files
          </button>
        ) : null}
      </div>

      {/* The switch is part of the panel: the compared side is explicit, never inferred. */}
      <div className="diff-modes" role="tablist" aria-label="Diff comparison">
        {DIFF_MODE_OPTIONS.map((option) => (
          <button
            key={option.mode}
            role="tab"
            aria-selected={mode === option.mode}
            className={`mini-btn diff-mode ${mode === option.mode ? 'selected' : ''}`}
            title={option.hint}
            onClick={() => onMode(option.mode)}
          >
            {option.label}
            {option.mode === 'staged' && counts.staged > 0 ? ` ${counts.staged}` : ''}
            {option.mode === 'unstaged' && counts.unstaged > 0 ? ` ${counts.unstaged}` : ''}
          </button>
        ))}
      </div>
      <div className="diff-head-actions">
        {notesDrawer ? (
          <button
            type="button"
            className={`mini-btn diff-notes-toggle${notesDrawer.open ? ' selected' : ''}${notesDrawer.counts.unsent > 0 ? ' has-unsent' : ''}`}
            data-testid="diff-notes-toggle"
            aria-pressed={notesDrawer.open}
            title={notesToolbarLabel(notesDrawer.counts)}
            onClick={notesDrawer.onToggle}
          >
            {notesButtonLabel(notesDrawer.counts)}
          </button>
        ) : null}
        {sendNotes ? (
          <button
            type="button"
            className="mini-btn"
            title="Send the review notes that still need an agent for this workspace"
            disabled={sendNotes.busy || sendNotes.count === 0}
            onClick={sendNotes.run}
          >
            <SendIcon /> {sendNotes.label}
          </button>
        ) : null}
        {undoAll ? (
          <button
            type="button"
            className="mini-btn diff-undo-all"
            data-testid="diff-undo-all"
            title="Undo every change of this comparison"
            disabled={undoAll.disabled || undoAll.busy || undoAll.count === 0}
            onClick={undoAll.onRun}
          >
            <RestoreIcon size={13} /> Undo all{undoAll.count > 0 ? ` (${undoAll.count})` : ''}
          </button>
        ) : null}
        <button
          type="button"
          className={`icon-btn tiny${showWhitespace ? ' active' : ''}`}
          data-testid="diff-whitespace-toggle"
          title={showWhitespace ? 'Hide whitespace' : 'Show whitespace'}
          aria-label="Show whitespace"
          aria-pressed={showWhitespace}
          onClick={onToggleWhitespace}
        >
          <WhitespaceIcon size={13} />
        </button>
        <button
          type="button"
          className={`mini-btn${wordWrap ? ' primary' : ''}`}
          data-testid="diff-wrap-toggle"
          aria-pressed={wordWrap}
          title={wordWrap ? 'Disable word wrap' : 'Enable word wrap'}
          onClick={onToggleWordWrap}
        >
          Wrap
        </button>
        {find ? (
          <button
            type="button"
            className={`icon-btn tiny${find.open ? ' active' : ''}`}
            data-testid="diff-find-toggle"
            aria-label="Find in diff"
            aria-pressed={find.open}
            title="Find in diff (Ctrl+F)"
            onClick={find.onToggle}
          >
            <SearchIcon size={13} />
          </button>
        ) : null}
        <button
          type="button"
          className="icon-btn tiny diff-previous-change"
          title="Previous change"
          aria-label="Previous change"
          disabled={!onPrevious}
          onClick={onPrevious}
        >
          <ChevronIcon />
        </button>
        <button
          type="button"
          className="icon-btn tiny diff-next-change"
          title="Next change"
          aria-label="Next change"
          disabled={!onNext}
          onClick={onNext}
        >
          <ChevronIcon />
        </button>
        <button
          type="button"
          className="icon-btn tiny"
          title={loading ? 'Refreshing diff' : 'Refresh'}
          aria-label="Refresh"
          onClick={onRefresh}
          disabled={loading}
        >
          <RefreshIcon />
        </button>
      </div>
    </div>
  );
}

export function DiffLineContent({
  line,
  tokens,
  showWhitespace = false,
  onOpenLine,
  searchMatches,
  activeSearchMatchIndex = null,
}: {
  line: DiffLine;
  tokens: HunkHighlight['lines'][number];
  showWhitespace?: boolean;
  /** Opens the file at this line and reveals it in the Files tree. */
  onOpenLine?: ((lineNumber: number) => void) | undefined;
  /** In-file search matches inside `line.text`, sorted by column. */
  searchMatches?: ReadonlyArray<DiffRowMatch> | undefined;
  /** Global index of the active match, or null when it lives on another row. */
  activeSearchMatchIndex?: number | null | undefined;
}) {
  const displayNumber = line.newLine ?? line.oldLine;
  const jumpLine = line.newLine ?? line.oldLine;
  const matches =
    searchMatches !== undefined && searchMatches.length > 0 ? searchMatches : EMPTY_SEARCH_MATCHES;
  return (
    <>
      {onOpenLine && jumpLine !== null ? (
        <button
          type="button"
          className="diff-num diff-num-btn"
          data-testid="diff-line-open-file"
          data-line={jumpLine}
          title={
            line.oldLine !== null && line.newLine === null
              ? `Open file near line ${jumpLine} (removed line ${line.oldLine})`
              : `Open file at line ${jumpLine}`
          }
          aria-label={`Open file at line ${jumpLine}`}
          onClick={() => onOpenLine(jumpLine)}
        >
          {displayNumber}
        </button>
      ) : (
        <span
          className="diff-num"
          title={line.oldLine !== null ? `Old line ${line.oldLine}` : undefined}
        >
          {displayNumber ?? ''}
        </span>
      )}
      <span className="diff-sign">
        {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
      </span>
      <div className="diff-text">
        {matches.length === 0
          ? tokens?.length
            ? tokens.map((token, index) => (
                <span key={index} style={tokenStyle(token)}>
                  {showWhitespace ? renderVisibleWhitespace(token.content) : token.content}
                </span>
              ))
            : line.text
              ? showWhitespace
                ? renderVisibleWhitespace(line.text)
                : line.text
              : ' '
          : tokens?.length
            ? renderTokenMatches(tokens, matches, activeSearchMatchIndex, showWhitespace)
            : renderMatchSegments(
                splitTextWithMatches(line.text, matches),
                activeSearchMatchIndex,
                showWhitespace,
              )}
      </div>
    </>
  );
}

/**
 * One run of a line: bare text between matches, or a `<mark>` when a search
 * matched it. The active match gets the stronger mark so the current hit is
 * visible inside the highlighted run.
 */
function renderMatchSegment(
  segment: HighlightSegment,
  activeSearchMatchIndex: number | null,
  showWhitespace: boolean,
  key: number,
) {
  const text = showWhitespace ? renderVisibleWhitespace(segment.text) : segment.text;
  if (segment.matchIndex === null) return <Fragment key={key}>{text}</Fragment>;
  return (
    <mark
      key={key}
      className={
        segment.matchIndex === activeSearchMatchIndex
          ? 'in-file-match in-file-match-active'
          : 'in-file-match'
      }
    >
      {text}
    </mark>
  );
}

/** Plain-text rendering of a line cut around its search matches. */
function renderMatchSegments(
  segments: readonly HighlightSegment[],
  activeSearchMatchIndex: number | null,
  showWhitespace: boolean,
) {
  return segments.map((segment, index) =>
    renderMatchSegment(segment, activeSearchMatchIndex, showWhitespace, index),
  );
}

/**
 * Shiki-highlighted rendering of a line cut around its search matches: every
 * token keeps its span and colour, and a match that straddles token boundaries
 * marks the part of each token it covers.
 */
function renderTokenMatches(
  tokens: NonNullable<HunkHighlight['lines'][number]>,
  matches: readonly DiffRowMatch[],
  activeSearchMatchIndex: number | null,
  showWhitespace: boolean,
) {
  let offset = 0;
  return tokens.map((token, index) => {
    const tokenStart = offset;
    const tokenEnd = tokenStart + token.content.length;
    offset = tokenEnd;
    const localMatches = matches
      .filter((match) => match.end > tokenStart && match.start < tokenEnd)
      .map((match) => ({
        start: Math.max(0, match.start - tokenStart),
        end: Math.min(token.content.length, match.end - tokenStart),
        globalIndex: match.globalIndex,
      }));
    return (
      <span key={index} style={tokenStyle(token)}>
        {renderMatchSegments(
          splitTextWithMatches(token.content, localMatches),
          activeSearchMatchIndex,
          showWhitespace,
        )}
      </span>
    );
  });
}

function renderVisibleWhitespace(text: string) {
  return splitWhitespaceSegments(text).map((segment, index) => {
    if (segment.kind === 'space') {
      return (
        <span key={index} className="diff-ws-space">
          {segment.text}
        </span>
      );
    }
    if (segment.kind === 'tab') {
      return (
        <span key={index} className="diff-ws-tab">
          {segment.text}
        </span>
      );
    }
    if (segment.kind === 'cr') {
      return (
        <span key={index} className="diff-ws-cr">
          {segment.text}
        </span>
      );
    }
    return segment.text;
  });
}

/** First relevant 1-based line number of a diff file, or `null` if none. */
export function firstDiffLine(file: DiffFile): number | null {
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.type === 'add' || line.type === 'del') && (line.newLine ?? line.oldLine) !== null) {
        return line.newLine ?? line.oldLine;
      }
    }
  }
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if ((line.newLine ?? line.oldLine) !== null) return line.newLine ?? line.oldLine;
    }
  }
  return null;
}

export function emptyDiffLabel(file: DiffFile): string {
  if (file.binary) return 'Binary file';
  if (file.modeChanged) return 'File mode changed';
  return 'No textual hunks';
}

export function DiffFileHeader({
  file,
  mode,
  encoding,
  busy = false,
  sticky = false,
  onStage,
  onAskAgent,
  onOpenFile,
  onAddNote,
  onUndoFile,
  undoPermission,
  editToggle,
  onCopyName,
  onCopyPath,
}: {
  file: DiffFile;
  mode: DiffMode;
  /** Encoding of the current working-tree file; absent in the read-only views. */
  encoding?: FileEncoding | undefined;
  busy?: boolean;
  sticky?: boolean;
  onStage?: (action: 'stage' | 'unstage') => void;
  /** Read-only views hand the file to an agent session instead of staging it. */
  onAskAgent?: (() => void) | undefined;
  /** Opens this file and positions the Files tree on it. */
  onOpenFile?: (() => void) | undefined;
  /** Starts a draft note about the whole file rather than one of its lines. */
  onAddNote?: (() => void) | undefined;
  /** Undo of every change of this file; absent in the read-only views. */
  onUndoFile?: (() => void) | undefined;
  /** Whether the undo may run and the tooltip that says why not. */
  undoPermission?: { allowed: boolean; reason: string | null } | undefined;
  /**
   * A large editable file of the `All files` list: the header is the only place
   * that says whether its in-place editor or the plain diff is drawn.
   */
  editToggle?: { expanded: boolean; onToggle: () => void } | undefined;
  /** Copies the file name; absent in a header that has no clipboard. */
  onCopyName?: (() => void) | undefined;
  /** Copies the repo-relative path; absent in a header that has no clipboard. */
  onCopyPath?: (() => void) | undefined;
}) {
  // `both` mixes sides, so the row says which one it is; in the single-side
  // modes the mode switch above already does.
  const badge = fileSideBadge(file, mode);
  const action = onStage ? fileStageAction(file, mode) : null;
  const fileName = basename(file.path);
  return (
    <header className={`diff-file-head ${sticky ? 'diff-file-head-sticky' : ''}`}>
      <span className={`git-letter ${diffStatusTone(file.status)}`}>
        {diffStatusLetter(file.status)}
      </span>
      <span
        className="diff-path"
        title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
      >
        {file.path}
      </span>
      {encoding ? (
        <span className="diff-encoding" data-testid="diff-file-encoding" title="File encoding">
          {FILE_ENCODING_LABELS[encoding]}
        </span>
      ) : null}
      {onCopyName ? (
        <button
          type="button"
          className="icon-btn tiny"
          data-testid="diff-copy-name"
          data-path={file.path}
          title={`Copy file name (${fileName})`}
          aria-label={`Copy file name ${fileName}`}
          onClick={onCopyName}
        >
          <CopyIcon size={12} />
        </button>
      ) : null}
      {onCopyPath ? (
        <button
          type="button"
          className="icon-btn tiny"
          data-testid="diff-copy-path"
          data-path={file.path}
          title={`Copy file path (${file.path})`}
          aria-label={`Copy file path ${file.path}`}
          onClick={onCopyPath}
        >
          <CopyIcon size={12} />
        </button>
      ) : null}
      {file.oldPath && file.oldPath !== file.path ? (
        <span className="commit-old-path" title={file.oldPath}>
          ← {file.oldPath}
        </span>
      ) : null}
      {badge ? <span className={`diff-side ${badge}`}>{badge}</span> : null}
      <span className="diff-stat">
        <em>+{file.additions}</em> <del>-{file.deletions}</del>
      </span>
      {onOpenFile ? (
        <button
          type="button"
          className="mini-btn diff-open-file-btn"
          data-testid="diff-open-file"
          data-path={file.path}
          title={`Open ${file.path} and reveal in Files`}
          aria-label={`Open ${file.path} in Files`}
          onClick={onOpenFile}
        >
          <FileTextIcon size={11} /> Open file
        </button>
      ) : null}
      {onAddNote ? (
        <button
          type="button"
          className="mini-btn diff-file-note-btn"
          data-testid="diff-file-note"
          data-path={file.path}
          title={`Add a note on the whole file ${file.path}`}
          aria-label={`Add a note on ${file.path}`}
          disabled={busy}
          onClick={onAddNote}
        >
          <PlusIcon size={11} /> Note
        </button>
      ) : null}
      {action && onStage ? (
        <button
          className="mini-btn"
          disabled={busy}
          title={
            action === 'stage'
              ? 'Stage this file; the working tree copy stays as it is'
              : 'Unstage this file; the working tree copy stays as it is'
          }
          onClick={() => onStage(action)}
        >
          {action === 'stage' ? 'Stage' : 'Unstage'}
        </button>
      ) : null}
      {onAskAgent ? (
        <button
          type="button"
          className="diff-ask-btn"
          data-testid="history-file-ask"
          data-path={file.path}
          title={`Ask an agent about ${file.path} in this commit: its ref and summary, not the patch`}
          onClick={onAskAgent}
        >
          Ask Agent
        </button>
      ) : null}
      {onUndoFile ? (
        <button
          type="button"
          className="icon-btn tiny diff-file-undo-btn"
          data-testid="diff-file-undo"
          data-path={file.path}
          aria-label={`Undo changes in ${file.path}`}
          title={undoPermission?.reason ?? 'Undo every change of this file'}
          disabled={busy || undoPermission?.allowed === false}
          onClick={onUndoFile}
        >
          <RestoreIcon size={13} />
        </button>
      ) : null}
      {editToggle ? (
        <button
          type="button"
          className="mini-btn diff-edit-toggle"
          data-testid="diff-edit-toggle"
          data-path={file.path}
          title={
            editToggle.expanded
              ? 'Fold this file back to the virtualised plain diff'
              : 'Edit this file in place, with its changes as deleted chunks'
          }
          onClick={editToggle.onToggle}
        >
          {editToggle.expanded ? 'Plain diff' : 'Edit in place'}
        </button>
      ) : null}
    </header>
  );
}

/**
 * One saved note drawn under the line it was written on. The sent badge, the
 * stale wording and the send label follow the in-place editor's widget
 * (`diffEditor/commentsExtension`), so both surfaces read the same.
 */
export function CommentThread({
  comment,
  activeSession,
  busy,
  onSend,
  onResolve,
  onSaveEdit,
  onDelete,
}: {
  comment: ReviewComment;
  activeSession: Session | null;
  busy: boolean;
  onSend: () => void;
  onResolve: () => void;
  onSaveEdit: (body: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(comment.body);

  function save(): void {
    const body = editDraft.trim();
    if (!body || body === comment.body) {
      setEditing(false);
      return;
    }
    onSaveEdit(body);
    setEditing(false);
  }

  const sent = commentSentBadgeLabel(comment);
  const sendLabel = commentSendActionLabel(comment);

  return (
    <div className={`comment-thread ${comment.status === 'resolved' ? 'resolved' : ''}`}>
      <div className="comment-head">
        <span className={`comment-status ${comment.status}`}>{comment.status}</span>
        <span className="comment-anchor">{commentAnchorLabel(comment)}</span>
        {sent !== null ? (
          <span className="comment-sent-badge" title={`Sent at ${comment.sentAt}`}>
            {sent}
          </span>
        ) : null}
      </div>
      {comment.stale ? (
        <div className="comment-stale">
          {comment.sentAt !== null && comment.status === 'open'
            ? 'Code changed since this note was sent — it may already be addressed.'
            : 'The anchored line was removed or changed; this note may no longer apply.'}
        </div>
      ) : null}
      {editing ? (
        <div className="comment-edit">
          <textarea
            autoFocus
            rows={3}
            value={editDraft}
            onChange={(event) => setEditDraft(event.target.value)}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                event.preventDefault();
                save();
              }
              if (event.key === 'Escape') setEditing(false);
            }}
          />
          <div className="comment-actions">
            <button className="comment-action primary" onClick={save} disabled={busy}>
              Save
            </button>
            <button className="comment-action" onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="comment-body">{comment.body}</div>
      )}
      <div className="comment-actions">
        <button
          className="comment-action primary"
          onClick={onSend}
          disabled={busy}
          title={
            activeSession
              ? `Send to an agent (default: ${activeSession.title})`
              : 'Send to an agent or copy to the clipboard'
          }
        >
          <SendIcon size={11} />
          {sendLabel}
        </button>
        <button
          className="comment-action"
          onClick={() => {
            setEditDraft(comment.body);
            setEditing(true);
          }}
          disabled={busy}
        >
          Edit
        </button>
        <button className="comment-action" onClick={onResolve} disabled={busy}>
          <CheckIcon size={11} />
          {comment.status === 'resolved' ? 'Reopen' : 'Resolve'}
        </button>
        <button className="comment-action danger" onClick={onDelete} disabled={busy}>
          <TrashIcon size={11} />
          Delete
        </button>
      </div>
    </div>
  );
}

/**
 * The draft-note box of a patch row and of the file block above the in-place
 * editor. One component, so a line note and a note about the whole file read,
 * key and behave the same on both surfaces.
 */
export function DiffNoteComposer({
  composer,
  draft,
  busy,
  onDraft,
  onSubmit,
  onCancel,
}: {
  composer: ComposerState;
  draft: string;
  busy: boolean;
  onDraft: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const fileScope = composer.scope === 'file';
  return (
    <div className="comment-composer" data-testid={fileScope ? 'diff-file-composer' : undefined}>
      <div className="comment-composer-head">
        {fileScope ? (
          commentAnchorLabel(composer)
        ) : (
          <>
            {commentAnchorLabel(composer)} <span className="muted">({composer.side} line)</span>
          </>
        )}
      </div>
      <textarea
        autoFocus
        rows={3}
        value={draft}
        placeholder="Leave a review note…"
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
            event.preventDefault();
            onSubmit();
          }
          if (event.key === 'Escape') onCancel();
        }}
      />
      <div className="comment-composer-hint">
        {fileScope ? 'Esc cancels.' : 'Shift+click another + to extend the range; Esc cancels.'}
      </div>
      <div className="comment-composer-actions">
        <Button size="sm" variant="primary" disabled={busy || !draft.trim()} onClick={onSubmit}>
          Add comment
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function useInitialDiffScroll(
  request: object | null,
  rows: DiffRow[],
  firstChange: number | undefined,
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  onJump?: (key: string | null) => void,
  onResetScroll?: () => void,
): void {
  const positioned = useRef<object | null>(null);
  const visible = virtualizer.range !== null;
  useLayoutEffect(() => {
    if (request === null) {
      positioned.current = null;
      return;
    }
    if (positioned.current === request || !visible) return;
    positioned.current = request;
    // Reset any stale scroll offset left over from a taller list before
    // jumping to the first change: when a new diff is shorter than the old
    // scrollTop, TanStack Virtual can otherwise compute its initial range from
    // the stale offset before clamping.
    onResetScroll?.();
    virtualizer.scrollToOffset(0);
    virtualizer.scrollToIndex(firstChange ?? 0, { align: 'start' });
    onJump?.(firstChange === undefined ? null : (rows[firstChange]?.key ?? null));
  }, [firstChange, onJump, onResetScroll, request, rows, virtualizer, visible]);
}

const OVERVIEW_SLOTS = 120;

export function DiffOverview({
  rows,
  onJump,
}: {
  rows: DiffRow[];
  onJump: (index: number) => void;
}) {
  const marks = useMemo(() => {
    const file = rows[0]?.kind === 'file' ? rows[0].file : null;
    const lineCount = file?.worktreeLineCount;
    const useFileLines =
      lineCount !== undefined && !rows.slice(1).some((row) => row.kind === 'file');
    const slots = new Map<
      number,
      { index: number; add: boolean; del: boolean; line: number | null }
    >();
    let hunk: DiffHunk | null = null;
    let lineNumber = 1;
    let blockStart = 0;
    let inChange = false;
    rows.forEach((row, index) => {
      if (row.kind === 'comment' || row.kind === 'composer') return;
      // An in-place file is one row holding every change of it: the mark jumps
      // to the editor, which then decides which line to show.
      if (row.kind === 'file-editor') {
        inChange = false;
        hunk = null;
        const add = row.file.additions > 0 || row.file.status === 'added';
        const del = row.file.deletions > 0;
        if (!add && !del) return;
        const fraction = index / Math.max(1, rows.length);
        const slot = Math.min(OVERVIEW_SLOTS - 1, Math.floor(fraction * OVERVIEW_SLOTS));
        slots.set(slot, { index, add, del, line: null });
        return;
      }
      if (row.kind === 'line' && row.line.type === 'meta') return;
      if (row.kind !== 'line') {
        inChange = false;
        return;
      }
      if (hunk !== row.hunk) {
        hunk = row.hunk;
        lineNumber = hunk.lines.find((line) => line.newLine !== null)?.newLine ?? 1;
        inChange = false;
      }
      const position = row.line.newLine ?? lineNumber;
      if (row.line.newLine !== null) lineNumber = row.line.newLine + 1;
      if (!isChangedLine(row.line)) {
        inChange = false;
        return;
      }
      if (!inChange) blockStart = index;
      inChange = true;
      const fraction = useFileLines ? (position - 1) / Math.max(1, lineCount) : index / rows.length;
      const slot = Math.min(OVERVIEW_SLOTS - 1, Math.floor(fraction * OVERVIEW_SLOTS));
      const mark = slots.get(slot) ?? {
        index: blockStart,
        add: false,
        del: false,
        line: useFileLines ? position : null,
      };
      mark.add ||= row.line.type === 'add';
      mark.del ||= row.line.type === 'del';
      slots.set(slot, mark);
    });
    return Array.from(slots);
  }, [rows]);

  if (marks.length === 0) return null;
  return (
    <div className="diff-overview" role="group" aria-label="Change map">
      {marks.map(([slot, mark]) => {
        const label =
          mark.line === null ? 'Jump to change' : `Jump to change near line ${mark.line}`;
        return (
          <button
            key={slot}
            type="button"
            className="diff-overview-mark"
            data-added={mark.add || undefined}
            data-deleted={mark.del || undefined}
            style={{ top: `${(slot / OVERVIEW_SLOTS) * 100}%` }}
            title={label}
            aria-label={label}
            onClick={() => onJump(mark.index)}
          />
        );
      })}
    </div>
  );
}

/**
 * The change map of the in-place editor: one mark per changed slot of the
 * CodeMirror document, and a click puts that line at the top of the view.
 *
 * The marks come from the editor itself (`buildChunkOverviewMarks`), so the
 * strip draws the chunks the merge view found and not a second reading of the
 * patch.
 */
export function CodeMirrorOverview({
  marks,
  onJump,
}: {
  marks: DiffOverviewMark[];
  onJump: (line: number) => void;
}) {
  if (marks.length === 0) return null;
  return (
    <div className="diff-overview" role="group" aria-label="Change map">
      {marks.map((mark) => {
        const label = `Jump to change near line ${mark.line}`;
        return (
          <button
            key={mark.slot}
            type="button"
            className="diff-overview-mark"
            data-added={mark.add || undefined}
            data-deleted={mark.del || undefined}
            style={{ top: `${(mark.slot / DIFF_OVERVIEW_SLOTS) * 100}%` }}
            title={label}
            aria-label={label}
            onClick={() => onJump(mark.line)}
          />
        );
      })}
    </div>
  );
}
