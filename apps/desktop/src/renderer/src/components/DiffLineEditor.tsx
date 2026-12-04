import { useEffect, useRef, useState } from 'react';
import { MAX_DIFF_EDIT_BYTES } from '@nest/shared';
import type { DiffEditMode, DiffEditSnapshot, DiffHunk, NestClient } from '@nest/shared';
import { Button } from '@nest/ui';
import { errorMessage } from '../utils';

export interface DiffEditTarget {
  taskId: string;
  path: string;
  mode: DiffEditMode;
}

export function DiffLineEditor({
  client,
  target,
  lineNumber,
  hunk,
  onClose,
  onSaved,
}: {
  client: NestClient;
  target: DiffEditTarget;
  lineNumber: number;
  hunk: DiffHunk;
  onClose: () => void;
  onSaved: () => void;
}) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const [snapshot, setSnapshot] = useState<DiffEditSnapshot | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [original, setOriginal] = useState('');
  const dirty = snapshot !== null && draft !== original;
  const { taskId, path, mode } = target;

  useEffect(() => {
    let active = true;
    void client.invoke('git.readDiffEdit', { taskId, path, mode }).then(
      (loaded) => {
        if (!active) return;
        const lines = loaded.text.split('\n');
        const line = lines[lineNumber - 1];
        if (
          line === undefined ||
          hunk.lines.some(({ newLine, text }) => {
            if (newLine === null) return false;
            const normalized = (newLine === 1 ? text.replace(/^\uFEFF/, '') : text).replace(
              /\r$/,
              '',
            );
            return lines[newLine - 1] !== normalized;
          })
        ) {
          setError('The file changed after this diff was loaded. Refresh the diff and try again.');
          return;
        }
        setSnapshot(loaded);
        setOriginal(line);
        setDraft(line);
      },
      (failure) => {
        if (active) setError(errorMessage(failure));
      },
    );
    return () => {
      active = false;
    };
  }, [client, taskId, path, mode, lineNumber, hunk]);

  useEffect(() => {
    if (discard) keepEditing.current?.focus();
    else if (snapshot) textarea.current?.focus();
  }, [snapshot, discard]);

  function cancel(): void {
    if (saving) return;
    if (dirty) setDiscard(true);
    else onClose();
  }

  async function save(): Promise<void> {
    if (!snapshot || !dirty || saving || discard) return;
    setSaving(true);
    setError(null);
    try {
      const lines = snapshot.text.split('\n');
      lines[lineNumber - 1] = draft;
      await client.invoke('git.saveDiffEdit', {
        ...target,
        expectedHash: snapshot.fileHash,
        text: lines.join('\n'),
      });
      onSaved();
    } catch (failure) {
      setError(errorMessage(failure));
      setSaving(false);
    }
  }

  return (
    <div
      className="diff-inline-editor"
      role="group"
      aria-label={`Editing line ${lineNumber}`}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          if (discard) setDiscard(false);
          else cancel();
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          void save();
        }
      }}
    >
      {error ? <p role="alert">{error}</p> : null}
      {snapshot ? (
        <textarea
          ref={textarea}
          aria-label={`Line ${lineNumber} contents`}
          spellCheck={false}
          rows={Math.min(8, draft.split('\n').length)}
          maxLength={MAX_DIFF_EDIT_BYTES}
          value={draft}
          readOnly={saving || discard}
          onChange={(event) => setDraft(event.target.value)}
        />
      ) : error === null ? (
        <p role="status">Loading line...</p>
      ) : null}
      <div className="diff-inline-editor-actions">
        {discard ? (
          <>
            <span role="status">Discard unsaved changes?</span>
            <button
              ref={keepEditing}
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setDiscard(false)}
            >
              Keep editing
            </button>
            <Button size="sm" variant="danger" onClick={onClose}>
              Discard draft
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="ghost" onClick={cancel} disabled={saving}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {saving ? 'Saving...' : 'Save change'}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
