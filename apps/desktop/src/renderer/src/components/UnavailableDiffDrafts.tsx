import { useSyncExternalStore } from 'react';
import type { DiffEditMode, NestClient } from '@nest/shared';
import { diffDrafts, unavailableDiffDrafts } from '../state/diffDrafts';
import { errorMessage } from '../utils';

export function UnavailableDiffDrafts({
  client,
  taskId,
  mode,
  targetPath,
  editablePaths,
  onNotify,
}: {
  client: NestClient;
  taskId: string;
  mode: DiffEditMode;
  targetPath: string | null;
  editablePaths: ReadonlySet<string>;
  onNotify: (level: 'info' | 'error', message: string) => void;
}) {
  const state = useSyncExternalStore(diffDrafts.subscribe, diffDrafts.getSnapshot);
  const drafts = unavailableDiffDrafts(state, taskId, mode, targetPath, editablePaths);
  if (drafts.length === 0) return null;

  async function copy(path: string): Promise<void> {
    try {
      const { draftText } = diffDrafts.getEntry(taskId, path, mode);
      await client.invoke('clipboard.write', { text: draftText });
      onNotify('info', 'Draft copied');
    } catch (error) {
      onNotify('error', errorMessage(error));
    }
  }

  return (
    <section className="diff-unavailable-drafts" aria-label="Unsaved drafts">
      {drafts.map(({ path, text }) => (
        <details key={path}>
          <summary className="diff-missing-text">Unsaved draft: {path}</summary>
          <textarea value={text} readOnly aria-label={`Draft for ${path}`} />
          <button type="button" className="mini-btn" onClick={() => void copy(path)}>
            Copy draft
          </button>
        </details>
      ))}
    </section>
  );
}
