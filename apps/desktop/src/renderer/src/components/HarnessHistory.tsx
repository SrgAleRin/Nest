import { useEffect, useState } from 'react';
import type { HarnessConversation, HarnessProfile, NestClient } from '@nest/shared';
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

export function HarnessHistory({ taskId, client, harnesses, busy, onOpen }: HarnessHistoryProps) {
  const [revision, setRevision] = useState(0);
  const [entries, setEntries] = useState<HarnessConversation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let stale = false;
    void client.invoke('sessions.history', { taskId }).then(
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
    <>
      <div className="session-card-head">
        <span className="session-card-title">Saved conversations</span>
        <button
          className="mini-btn"
          disabled={loading}
          onClick={() => {
            setLoading(true);
            setError(null);
            setRevision((value) => value + 1);
          }}
        >
          Refresh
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
        <div className="session-card-meta">No saved conversations found for this workspace.</div>
      ) : null}
      {entries.map((entry) => (
        <ConversationCard
          key={`${entry.harnessId}:${entry.id}`}
          entry={entry}
          harnesses={harnesses}
          busy={busy || loading}
          onOpen={(target) => void onOpen(taskId, entry, target)}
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
