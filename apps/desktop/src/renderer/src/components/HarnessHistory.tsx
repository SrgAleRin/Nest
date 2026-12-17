import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  isShellHarnessId,
  type HarnessConversation,
  type HarnessProfile,
  type NestClient,
} from '@nest/shared';
import { RefreshIcon, TerminalIcon } from './Icons';
import {
  harnessHistoryCache,
  type HarnessHistoryCache,
  type HarnessHistoryLoadOptions,
} from '../state/harnessHistoryCache';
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
  /** The first load of a task without a cached list; shows the loading line. */
  loading: boolean;
  /** A background or manual refresh is in flight over a list already on screen. */
  refreshing?: boolean;
  onRefresh: () => void;
  onOpen: (conversation: HarnessConversation, targetHarnessId?: string) => void;
}

/**
 * The saved conversations of a workspace, from the shared cache when it is
 * fresh and from `sessions.history` otherwise. The refresh button forces a
 * refetch; the 4th argument lets a test drive its own cache.
 */
export function loadHarnessHistory(
  client: NestClient,
  taskId: string,
  options?: HarnessHistoryLoadOptions,
  cache: HarnessHistoryCache = harnessHistoryCache,
): Promise<HarnessConversation[]> {
  return cache.load(client, taskId, options);
}

export function HarnessHistory({ taskId, client, harnesses, busy, onOpen }: HarnessHistoryProps) {
  // Reading the cache through a store keeps the list in step with a refresh
  // started elsewhere: the start screen of the same task writes the same entry.
  // The third argument is the server snapshot, which the tests that draw this
  // tree with `renderToStaticMarkup` require.
  const readCached = () => harnessHistoryCache.get(taskId);
  const cached = useSyncExternalStore(harnessHistoryCache.subscribe, readCached, readCached);
  const [revision, setRevision] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The task whose first load has settled, so a task switch keeps the spinner. */
  const [settledTask, setSettledTask] = useState<string | null>(null);
  /** Set by the refresh button: the next effect run must skip the cache. */
  const forceRef = useRef(false);

  useEffect(() => {
    let stale = false;
    const force = forceRef.current;
    forceRef.current = false;
    // A fresh entry is already on screen: asking again would be a duplicate
    // request for a list the user can read right now.
    if (!force && harnessHistoryCache.isFresh(taskId)) {
      setRefreshing(false);
      setSettledTask(taskId);
      return;
    }
    setRefreshing(true);
    if (force || harnessHistoryCache.get(taskId) === null) setError(null);
    void loadHarnessHistory(client, taskId, force ? { force: true } : undefined).then(
      () => {
        if (stale) return;
        setRefreshing(false);
        setSettledTask(taskId);
        setError(null);
      },
      (reason: unknown) => {
        if (stale) return;
        setRefreshing(false);
        setSettledTask(taskId);
        setError(errorMessage(reason));
      },
    );
    return () => {
      stale = true;
    };
  }, [client, taskId, cached?.stale, revision]);

  const entries = cached?.entries ?? [];
  // Without a cached list the panel has nothing to paint until the first fetch
  // settles, so it must not claim the workspace has no conversations.
  const loading = cached === null && (refreshing || settledTask !== taskId);

  return (
    <HarnessHistoryView
      entries={entries}
      harnesses={harnesses}
      busy={busy}
      error={error}
      loading={loading}
      refreshing={refreshing}
      onRefresh={() => {
        forceRef.current = true;
        setError(null);
        setRefreshing(true);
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
  refreshing = false,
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
          disabled={loading || refreshing}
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
  const sourceLabel = harnesses.find(({ id }) => id === entry.harnessId)?.label;
  const destinations = harnesses.filter(
    ({ id, available }) =>
      available && id !== entry.harnessId && !isShellHarnessId(id) && id !== 'custom',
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
          {sourceLabel ? `Open in ${sourceLabel}` : 'Open conversation'}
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
              <option value="">Continue in another…</option>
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
