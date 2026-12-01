import type { Task } from '@nest/shared';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { KeyboardEvent } from 'react';
import { MaximizeIcon } from '../Icons';

export interface TaskNotesPopoverProps {
  task: Task;
  /** Trimmed notes, or null when the draft is empty and the notes are cleared. */
  onSave: (notes: string | null) => void;
  onCancel: () => void;
}

/**
 * Inline notes editor of a workspace card. `Clear` only empties the draft, so a
 * closed popover never writes on its own; `Save` or `Ctrl+Enter` commits.
 * `Expand` opens the same draft in a full dialog, where a long note is readable.
 */
export function TaskNotesPopover({ task, onSave, onCancel }: TaskNotesPopoverProps) {
  const [draft, setDraft] = useState(task.notes ?? '');
  const [expanded, setExpanded] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const modalRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, []);

  // The dialog takes the caret as soon as it opens, at the end of the draft.
  useEffect(() => {
    if (!expanded) return;
    const node = modalRef.current;
    if (!node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, [expanded]);

  const save = () => {
    const trimmed = draft.trim();
    onSave(trimmed.length > 0 ? trimmed : null);
  };

  /** Escape steps back out of whichever editor is open; Ctrl+Enter commits. */
  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>, onEscape: () => void) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      event.stopPropagation();
      save();
    }
  };

  return (
    <div
      className="ws-notes-popover"
      role="dialog"
      aria-label="Task notes"
      onClick={(event) => event.stopPropagation()}
    >
      <textarea
        ref={textareaRef}
        className="ws-notes-input"
        value={draft}
        placeholder="Notes for this task…"
        aria-label="Task notes"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => onEditorKeyDown(event, onCancel)}
      />
      <div className="ws-notes-actions">
        <button
          type="button"
          className="ws-notes-expand"
          title="Expand notes editor"
          aria-label="Expand notes editor"
          onClick={() => setExpanded(true)}
        >
          <MaximizeIcon size={12} />
        </button>
        <button type="button" className="ws-notes-save" title="Save (Ctrl+Enter)" onClick={save}>
          Save
        </button>
        <button type="button" className="ws-notes-clear" onClick={() => setDraft('')}>
          Clear
        </button>
        <button type="button" className="ws-notes-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>

      {expanded
        ? createPortal(
            <div
              className="modal-overlay"
              onClick={(event) => {
                event.stopPropagation();
                // A click on the backdrop only folds the dialog back into the card.
                if (event.target === event.currentTarget) setExpanded(false);
              }}
            >
              <div
                className="modal ws-notes-modal"
                role="dialog"
                aria-modal="true"
                aria-label="Task notes"
                onClick={(event) => event.stopPropagation()}
              >
                <div className="modal-head">
                  <div>
                    <h2>Task notes</h2>
                    <p>Ctrl+Enter saves, Escape returns to the card.</p>
                  </div>
                </div>
                <textarea
                  ref={modalRef}
                  className="ws-notes-modal-input"
                  value={draft}
                  placeholder="Notes for this task…"
                  aria-label="Task notes"
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => onEditorKeyDown(event, () => setExpanded(false))}
                />
                <div className="modal-foot">
                  <button type="button" className="ws-notes-clear" onClick={() => setDraft('')}>
                    Clear
                  </button>
                  <button type="button" className="ws-notes-cancel" onClick={onCancel}>
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="ws-notes-save"
                    title="Save (Ctrl+Enter)"
                    onClick={save}
                  >
                    Save
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
