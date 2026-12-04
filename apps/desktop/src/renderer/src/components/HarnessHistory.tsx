import { useEffect, useState } from 'react';
import type { HarnessConversation, HarnessProfile, NestClient } from '@nest/shared';
import { RefreshIcon, TerminalIcon } from './Icons';
import { errorMessage, relativeTime } from '../utils';

interface HarnessHistoryProps {
  taskId: string;
  client: NestClient;
  harnesses: HarnessProfile[];
  busy: boolean;
  onOpen: (
    taskId: string,
    conversation: HarnessConversation,
    targetHarnessId?: string,
  ) => Promise<void>;
}

export interface HarnessHistoryViewProps {
  entries: HarnessConversation[];
  harnesses: HarnessProfile[];
  busy: boolean;
  error: string | null;
  loading: boolean;
  onRefresh: () => void;
  onOpen: (conversation: HarnessConversation, targetHarnessId?: string) => void;
}

/** One fetch of the saved conversations for a workspace; the refresh button re-runs it. */
export function loadHarnessHistory(
  client: NestClient,
  taskId: string,
): Promise<HarnessConversation[]> {
  return client.invoke('sessions.history', { taskId });
}

export function HarnessHistory({ taskId, client, harnesses, busy, onOpen }: HarnessHistoryProps) {
  const [revision, setRevision] = useState(0);
  const [entries, setEntries] = useState<HarnessConversation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let stale = false;
    void loadHarnessHistory(client, taskId).then(
      (found) => {
        if (stale) return;
        setEntries(found);
        setLoading(false);
      },
      (reason: unknown) => {
        if (stale) return;
        setError(errorMessage(reason));
        setLoading(false);
      },
    );
    return () => {
      stale = true;
    };
  }, [client, taskId, revision]);

  return (
    <HarnessHistoryView
      entries={entries}
      harnesses={harnesses}
      busy={busy}
      error={error}
      loading={loading}
      onRefresh={() => {
        setLoading(true);
        setError(null);
        setRevision((value) => value + 1);
      }}
      onOpen={(conversation, target) => void onOpen(taskId, conversation, target)}
    />
  );
}

/**
 * The saved-conversations list as markup: a quiet sub-header with the refresh
 * control, then the cards. The loader above owns the fetch; this only draws the
 * state it is handed, so its markup can be checked without a DOM.
 */
export function HarnessHistoryView({
  entries,
  harnesses,
  busy,
  error,
  loading,
  onRefresh,
  onOpen,
}: HarnessHistoryViewProps) {
  return (
    <>
      <div className="sessions-subhead">
        <span className="section-label">Saved conversations</span>
        <button
          type="button"
          className="icon-btn"
          aria-label="Refresh saved conversations"
          title="Refresh saved conversations"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshIcon size={13} />
        </button>
      </div>
      {loading ? (
        <div className="session-card-meta" role="status">
          Loading conversations…
        </div>
      ) : null}
      {error ? (
        <div className="session-card-meta" role="alert">
          {error}
        </div>
      ) : null}
      {!loading && !error && entries.length === 0 ? (
        <div className="panel-empty-state">
          <TerminalIcon size={18} />
          <strong>No saved conversations</strong>
          <span className="panel-empty-hint">
            Saved conversations for this workspace will appear here.
          </span>
        </div>
      ) : null}
      {entries.map((entry) => (
        <ConversationCard
          key={`${entry.harnessId}:${entry.id}`}
          entry={entry}
          harnesses={harnesses}
          busy={busy || loading}
          onOpen={(target) => onOpen(entry, target)}
        />
      ))}
    </>
  );
}

function ConversationCard({
  entry,
  harnesses,
  busy,
  onOpen,
}: {
  entry: HarnessConversation;
  harnesses: HarnessProfile[];
  busy: boolean;
  onOpen: (target?: string) => void;
}) {
  const [target, setTarget] = useState('');
  const destinations = harnesses.filter(
    ({ id, available }) => available && id !== entry.harnessId && id !== 'shell' && id !== 'custom',
  );
  return (
    <div className="session-card">
      <div className="session-card-head">
        <span className="session-card-title" title={entry.title}>
          {entry.title}
        </span>
      </div>
      <div className="session-card-meta">
        <span>{entry.harnessId}</span>
        {entry.updatedAt ? <span>updated {relativeTime(entry.updatedAt)}</span> : null}
      </div>
      <div className="session-card-actions">
        <button className="mini-btn primary" disabled={busy} onClick={() => onOpen()}>
          Open conversation
        </button>
        {entry.canCopyContext && destinations.length > 0 ? (
          <>
            <select
              className="mini-btn"
              aria-label="Continue in another harness"
              value={target}
              disabled={busy}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value="">Continue in…</option>
              {destinations.map(({ id, label }) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
            {destinations.some(({ id }) => id === target) ? (
              <button className="mini-btn" disabled={busy} onClick={() => onOpen(target)}>
                Copy context &amp; open
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
