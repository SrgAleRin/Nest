import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { errorMessage } from '../../utils';

export interface DbConfirmDialogProps {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** Exact text the user has to type before the confirm button unlocks. */
  requireText?: string;
  /** Label of the one text input; presence of it or `requireText` shows the input. */
  inputLabel?: string;
  onConfirm: (value: string) => void | Promise<void>;
  onClose: () => void;
}

/** Whether the confirm button may fire for the text typed so far. */
export function confirmDialogReady(
  value: string,
  requireText: string | undefined,
  hasInput: boolean,
): boolean {
  if (requireText !== undefined) return value === requireText;
  if (hasInput) return value.trim() !== '';
  return true;
}

/**
 * Small modal for `Create database` (one name input) and `Drop database` (the
 * exact database name has to be typed before the red button unlocks).
 */
export function DbConfirmDialog({
  title,
  message,
  confirmLabel,
  danger = false,
  requireText,
  inputLabel,
  onConfirm,
  onClose,
}: DbConfirmDialogProps): ReactElement {
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasInput = requireText !== undefined || inputLabel !== undefined;
  const canConfirm = confirmDialogReady(value, requireText, hasInput);
  const label = inputLabel ?? `Type ${requireText ?? ''} to confirm`;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || busy) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [onClose, busy]);

  async function submit(): Promise<void> {
    if (busy || !canConfirm) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(requireText !== undefined ? value : value.trim());
    } catch (caught) {
      // The dialog stays open for a retry and shows why the action failed.
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (!busy && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal db-dialog db-dialog-sm"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="db-confirm-dialog"
      >
        <div className="db-dialog-head">
          <h2 className="db-dialog-title" id={titleId}>
            {title}
          </h2>
          <button
            type="button"
            className="db-dialog-close"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="db-dialog-body">
          {danger ? (
            <div className="db-warn-line">
              <span className="db-warn-mark" aria-hidden="true">
                !
              </span>
              <div className="db-warn-text">{message}</div>
            </div>
          ) : (
            <p className="db-dialog-message">{message}</p>
          )}
          {hasInput ? (
            <label className="db-field">
              <span className="db-field-label">{label}</span>
              <input
                ref={inputRef}
                className="db-input db-input-mono"
                aria-label={label}
                value={value}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setValue(event.target.value);
                  if (error !== null) setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  void submit();
                }}
              />
            </label>
          ) : null}
          {error !== null ? (
            <div className="db-dialog-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>
        <div className="db-dialog-foot">
          <span className="db-dialog-spacer" />
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn btn-sm ${danger ? 'btn-danger' : 'btn-primary'}`}
            data-testid="db-confirm-accept"
            disabled={busy || !canConfirm}
            onClick={() => void submit()}
          >
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
