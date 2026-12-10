import { useEffect, useMemo, useState } from 'react';
import type { CommentBulkAction, CommentView, Session } from '@nest/shared';
import {
  countNotes,
  filterNotesByTab,
  groupNotesByFile,
  isStrayNote,
  noteRelevanceBadge,
  noteWorkflowBadge,
  sendNotesTargets,
  type NotesFileGroup,
  type NotesFilterTab,
} from '../commentPlacement';
import { CheckIcon, CloseIcon, SendIcon, TrashIcon } from './Icons';

/**
 * The right-hand review-notes drawer: every note of the task in one list, split
 * into the tabs the user thinks in (`Unsent`, `Sent`, `All open`, `Resolved`)
 * instead of the places the diff happens to draw them.
 *
 * It is presentational: state lives in the caller, and every action is a plain
 * callback. The filter, grouping and badge rules live in `commentPlacement`.
 */

export interface NotesDrawerProps {
  /** All placed notes of the task (not filtered to open-only). */
  comments: readonly CommentView[];
  /** Currently open single file in the diff, or null in all-files view. */
  currentTargetPath: string | null;
  /** Currently selected filter tab. */
  tab: NotesFilterTab;
  busy: boolean;
  activeSession: Session | null;
  onTabChange: (tab: NotesFilterTab) => void;
  onClose: () => void;
  onOpen: (comment: CommentView) => void;
  onSend: (comment: CommentView) => void;
  onSendBatch: (targets: CommentView[]) => void;
  onResolve: (comment: CommentView) => void;
  onSaveEdit: (comment: CommentView, body: string) => void;
  onDelete: (comment: CommentView) => void;
  onBulkAction: (action: CommentBulkAction) => void;
}

/** Last line of a multi-line note, or the single line, for the compact anchor. */
function formatRange(comment: { line: number; endLine: number }): string {
  return comment.endLine > comment.line ? `${comment.line}-${comment.endLine}` : `${comment.line}`;
}

const EMPTY_MESSAGE: Record<NotesFilterTab, string> = {
  unsent: 'No unsent notes.',
  sent: 'No notes sent to an agent yet.',
  open: 'No open review notes.',
  resolved: 'No resolved notes.',
};

export function NotesDrawer({
  comments,
  currentTargetPath,
  tab,
  busy,
  activeSession,
  onTabChange,
  onClose,
  onOpen,
  onSend,
  onSendBatch,
  onResolve,
  onSaveEdit,
  onDelete,
  onBulkAction,
}: NotesDrawerProps) {
  const counts = useMemo(() => countNotes(comments), [comments]);
  const sendBatch = useMemo(() => sendNotesTargets(comments), [comments]);
  const filtered = useMemo(() => filterNotesByTab(comments, tab), [comments, tab]);
  const groups = useMemo(
    () => groupNotesByFile(filtered, currentTargetPath),
    [filtered, currentTargetPath],
  );

  const [confirmClearAll, setConfirmClearAll] = useState(false);

  // A cleared list (or a reopened drawer) never keeps a pending confirmation.
  useEffect(() => {
    if (counts.total === 0) setConfirmClearAll(false);
  }, [counts.total]);

  const tabs: readonly { id: NotesFilterTab; label: string; count: number }[] = [
    { id: 'unsent', label: 'Unsent', count: counts.unsent },
    { id: 'sent', label: 'Sent', count: counts.sent },
    { id: 'open', label: 'All open', count: counts.open },
    { id: 'resolved', label: 'Resolved', count: counts.resolved },
  ];

  const closeDrawer = (): void => {
    setConfirmClearAll(false);
    onClose();
  };

  return (
    <aside className="notes-drawer" data-testid="notes-drawer" aria-label="Review notes">
      <div className="notes-drawer-head">
        <span className="section-label">Review notes</span>
        <span className="notes-drawer-count" title={activeSession?.title ?? undefined}>
          {counts.open} open
        </span>
        <button
          type="button"
          className="icon-btn tiny"
          data-testid="notes-drawer-close"
          aria-label="Close notes"
          title="Close notes"
          onClick={closeDrawer}
        >
          <CloseIcon size={12} />
        </button>
      </div>

      <div className="notes-drawer-tabs" role="tablist" aria-label="Filter notes">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={`notes-tab${tab === item.id ? ' active' : ''}`}
            data-testid={`notes-tab-${item.id}`}
            onClick={() => onTabChange(item.id)}
          >
            <span>{item.label}</span>
            <span className="notes-tab-count">{item.count}</span>
          </button>
        ))}
      </div>

      {counts.total > 0 ? (
        <div className="notes-drawer-bar">
          {sendBatch.targets.length > 0 ? (
            <button
              type="button"
              className="mini-btn primary"
              data-testid="notes-drawer-send-batch"
              disabled={busy}
              onClick={() => onSendBatch(sendBatch.targets)}
            >
              <SendIcon size={12} />
              {sendBatch.label}
            </button>
          ) : null}
          {counts.strayOpen > 0 ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="notes-resolve-stale"
              disabled={busy}
              title="Mark notes whose code changed or was committed as resolved"
              onClick={() => onBulkAction('resolve_stale')}
            >
              Resolve changed ({counts.strayOpen})
            </button>
          ) : null}
          {counts.resolved > 0 ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="notes-clear-resolved"
              disabled={busy}
              title="Delete all resolved notes for this task"
              onClick={() => onBulkAction('clear_resolved')}
            >
              Clear resolved ({counts.resolved})
            </button>
          ) : null}
          {counts.strayAll > 0 ? (
            <button
              type="button"
              className="mini-btn"
              data-testid="notes-clear-stale"
              disabled={busy}
              title="Delete notes whose code changed or was committed"
              onClick={() => onBulkAction('clear_stale')}
            >
              Delete stale ({counts.strayAll})
            </button>
          ) : null}
          {confirmClearAll ? (
            <>
              <button
                type="button"
                className="mini-btn danger"
                data-testid="notes-clear-all-confirm"
                disabled={busy}
                onClick={() => {
                  setConfirmClearAll(false);
                  onBulkAction('clear_all');
                }}
              >
                Confirm delete all ({counts.total})
              </button>
              <button
                type="button"
                className="mini-btn"
                disabled={busy}
                onClick={() => setConfirmClearAll(false)}
              >
                Cancel
              </button>
            </>
          ) : (
            <button
              type="button"
              className="mini-btn"
              data-testid="notes-clear-all"
              disabled={busy}
              title="Delete every note of this task"
              onClick={() => setConfirmClearAll(true)}
            >
              Clear all ({counts.total})
            </button>
          )}
        </div>
      ) : null}

      <div className="notes-drawer-body">
        {groups.length === 0 ? (
          <div className="notes-drawer-empty" data-testid="notes-drawer-empty">
            {EMPTY_MESSAGE[tab]}
          </div>
        ) : (
          groups.map((group) => (
            <NotesFileGroupView
              key={group.filePath}
              group={group}
              busy={busy}
              onOpen={onOpen}
              onSend={onSend}
              onResolve={onResolve}
              onSaveEdit={onSaveEdit}
              onDelete={onDelete}
            />
          ))
        )}
      </div>
    </aside>
  );
}

function NotesFileGroupView({
  group,
  busy,
  onOpen,
  onSend,
  onResolve,
  onSaveEdit,
  onDelete,
}: {
  group: NotesFileGroup;
  busy: boolean;
  onOpen: (comment: CommentView) => void;
  onSend: (comment: CommentView) => void;
  onResolve: (comment: CommentView) => void;
  onSaveEdit: (comment: CommentView, body: string) => void;
  onDelete: (comment: CommentView) => void;
}) {
  const dir = group.filePath.slice(0, group.filePath.length - group.fileName.length);
  return (
    <div className="notes-file-group">
      <div className="notes-file-head" title={group.filePath}>
        <span className="notes-file-name">{group.fileName}</span>
        {group.filePath !== group.fileName ? (
          <span className="notes-file-dir">{dir.replace(/[\\/]$/, '')}</span>
        ) : null}
        {group.currentFile ? <span className="notes-current-pill">Current</span> : null}
        <span className="notes-file-count">{group.comments.length}</span>
      </div>
      {group.comments.map((comment) => (
        <DrawerNoteCard
          key={comment.id}
          comment={comment}
          busy={busy}
          onOpen={() => onOpen(comment)}
          onSend={() => onSend(comment)}
          onResolve={() => onResolve(comment)}
          onSaveEdit={(body) => onSaveEdit(comment, body)}
          onDelete={() => onDelete(comment)}
        />
      ))}
    </div>
  );
}

function DrawerNoteCard({
  comment,
  busy,
  onOpen,
  onSend,
  onResolve,
  onSaveEdit,
  onDelete,
}: {
  comment: CommentView;
  busy: boolean;
  onOpen: () => void;
  onSend: () => void;
  onResolve: () => void;
  onSaveEdit: (body: string) => void;
  onDelete: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(comment.body);

  const workflow = noteWorkflowBadge(comment);
  const relevance = noteRelevanceBadge(comment);
  const stray = isStrayNote(comment);
  const range = formatRange(comment);

  const modifiers = [
    comment.status === 'resolved' ? ' resolved' : '',
    workflow.tone === 'sent' ? ' sent' : '',
    stray ? ' stray' : '',
  ].join('');

  function save(): void {
    const body = editDraft.trim();
    if (!body || body === comment.body) {
      setEditing(false);
      return;
    }
    onSaveEdit(body);
    setEditing(false);
  }

  return (
    <div className={`notes-card${modifiers}`} data-testid="notes-card" data-comment-id={comment.id}>
      <div className="notes-card-head">
        <span className={`note-badge tone-${workflow.tone}`} title={workflow.title}>
          {workflow.label}
        </span>
        {relevance ? (
          <span className={`note-badge tone-${relevance.tone}`} title={relevance.title}>
            {relevance.label}
          </span>
        ) : null}
        <button
          type="button"
          className="notes-card-anchor"
          onClick={onOpen}
          title={`Jump to ${comment.filePath}:${range}`}
        >
          L{range}
          {comment.side === 'old' ? ' (old)' : ''}
        </button>
      </div>

      {comment.excerpt ? <pre className="notes-card-excerpt">{comment.excerpt}</pre> : null}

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
        <button className="comment-action primary" onClick={onSend} disabled={busy}>
          <SendIcon size={11} />
          {comment.sentAt !== null && comment.status === 'open' ? 'Resend' : 'Send'}
        </button>
        <button className="comment-action" onClick={onOpen} disabled={busy}>
          Open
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
