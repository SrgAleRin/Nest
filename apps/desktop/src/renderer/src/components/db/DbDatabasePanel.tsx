import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from 'react';
import type { DbConnection, NestClient } from '@nest/shared';
import { EmptyState } from '@nest/ui';
import { PanelMenu } from '../PanelMenu';
import { dbQueryTabs } from '../../state/dbQueryTabs';
import { EMPTY_DB_TAB, dbTabs } from '../../state/dbTabsStore';
import { errorMessage } from '../../utils';
import { DbConfirmDialog } from './DbConfirmDialog';
import { DbConnectionDialog } from './DbConnectionDialog';
import { connectionSavedEverywhere, removeConnectionEverywhere } from './connectionAdmin';
import { CONNECTIONS_CHANGED_EVENT } from './connectionStorage';
import { kindBadge } from './SchemaSidebar';
import { queryTabDot, queryTabLabels } from './queryTabsView';
import './dbManage.css';

export interface DbDatabasePanelProps {
  client: NestClient;
  /** False when no workspace is selected: a query tab has no center surface to open in. */
  hasTask?: boolean;
  /** Opens a new empty query tab and shows it in the center Database surface. */
  onNewQuery: () => void;
  /** Shows one query tab in the center Database surface. */
  onOpenQuery: (tabId: string) => void;
  /** Closes one query tab and its server session. */
  onCloseQuery: (tabId: string) => void;
}

type DialogState =
  | { kind: 'connection'; connection: DbConnection | null; duplicateFrom?: DbConnection | null }
  | { kind: 'remove-connection'; connection: DbConnection }
  | null;

/** The `Database` section of the right column: connections and open queries. */
export function DbDatabasePanel(props: DbDatabasePanelProps): ReactElement {
  const { client } = props;
  const [connections, setConnections] = useState<DbConnection[] | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const queryTabs = useSyncExternalStore(
    dbQueryTabs.subscribe,
    dbQueryTabs.getSnapshot,
    dbQueryTabs.getSnapshot,
  );
  const tabs = useSyncExternalStore(dbTabs.subscribe, dbTabs.getSnapshot, dbTabs.getSnapshot);
  const { order, activeId } = queryTabs;

  useEffect(() => {
    let alive = true;
    function load(): void {
      client
        .invoke('db.connections.list', {})
        .then((list) => {
          if (!alive) return;
          setConnections(list);
        })
        .catch((error: unknown) => {
          if (!alive) return;
          setConnections([]);
          setStatus(errorMessage(error));
        });
    }
    load();
    function onConnectionsChanged(): void {
      load();
    }
    window.addEventListener(CONNECTIONS_CHANGED_EVENT, onConnectionsChanged);
    return () => {
      alive = false;
      window.removeEventListener(CONNECTIONS_CHANGED_EVENT, onConnectionsChanged);
    };
  }, [client]);

  const connectionNameOf = useCallback(
    (connectionId: string | null): string | null => {
      if (connectionId === null || connections === null) return null;
      return connections.find((connection) => connection.id === connectionId)?.name ?? null;
    },
    [connections],
  );

  const labels = useMemo(
    () =>
      queryTabLabels(
        order.map((id) => {
          const tab = tabs[id] ?? EMPTY_DB_TAB;
          return {
            id,
            connectionId: tab.connectionId,
            connectionName: connectionNameOf(tab.connectionId),
            database: tab.database,
          };
        }),
      ),
    [order, tabs, connectionNameOf],
  );

  const queriesDisabled = props.hasTask === false;

  return (
    <div className="db-manage" data-testid="db-manage">
      <div className="db-manage-head">
        <span>Connections</span>
        <button
          type="button"
          className="mini-btn"
          data-testid="db-manage-add"
          onClick={() => setDialog({ kind: 'connection', connection: null })}
        >
          Add connection
        </button>
      </div>
      {connections === null ? null : connections.length === 0 ? (
        <div className="db-manage-empty">No connections yet</div>
      ) : (
        connections.map((connection) => (
          <div
            key={connection.id}
            className="db-manage-row db-manage-conn"
            data-testid="db-manage-connection"
          >
            <span className={`db-kind db-kind-${connection.kind}`}>
              {kindBadge(connection.kind)}
            </span>
            <span className="db-manage-name">{connection.name}</span>
            <span className="db-manage-sub">
              {connection.host}:{connection.port}
            </span>
            <PanelMenu
              label={`Actions for ${connection.name}`}
              title="Connection actions"
              items={[
                {
                  id: 'edit',
                  label: 'Edit…',
                  onSelect: () => setDialog({ kind: 'connection', connection }),
                },
                {
                  id: 'duplicate',
                  label: 'Duplicate…',
                  onSelect: () =>
                    setDialog({ kind: 'connection', connection: null, duplicateFrom: connection }),
                },
                {
                  id: 'remove',
                  label: 'Remove',
                  destructive: true,
                  onSelect: () => setDialog({ kind: 'remove-connection', connection }),
                },
              ]}
            />
          </div>
        ))
      )}

      <div className="db-manage-head">
        <span>Queries</span>
        <button
          type="button"
          className="mini-btn"
          data-testid="db-new-query"
          disabled={queriesDisabled}
          title={queriesDisabled ? 'Select a workspace to run queries' : 'Open a new query tab'}
          onClick={props.onNewQuery}
        >
          New query
        </button>
      </div>
      {order.length === 0 ? (
        <EmptyState title="No open queries">Press New query to open a SQL editor.</EmptyState>
      ) : (
        order.map((id) => {
          const tab = tabs[id] ?? EMPTY_DB_TAB;
          const label = labels[id] ?? 'New query';
          const dot = queryTabDot(tab);
          const active = id === activeId;
          return (
            <div
              key={id}
              className={`db-manage-row db-manage-query${active ? ' db-manage-query-active' : ''}`}
              data-testid="db-manage-query"
            >
              <button
                type="button"
                className="db-manage-query-main"
                aria-current={active ? 'true' : undefined}
                title={label}
                disabled={queriesDisabled}
                onClick={() => props.onOpenQuery(id)}
              >
                <span
                  className={`db-manage-dot db-manage-dot-${dot}`}
                  data-state={dot}
                  aria-hidden="true"
                />
                <span className="db-manage-name">{label}</span>
              </button>
              <button
                type="button"
                className="db-manage-close"
                aria-label={`Close ${label}`}
                title="Close query"
                onClick={() => props.onCloseQuery(id)}
              >
                ×
              </button>
            </div>
          );
        })
      )}

      {status !== null ? (
        <div className="db-manage-status" role="status">
          {status}
        </div>
      ) : null}

      {dialog?.kind === 'connection' ? (
        <DbConnectionDialog
          client={client}
          connection={dialog.connection}
          duplicateFrom={dialog.duplicateFrom ?? null}
          onSaved={(saved, secretChanged) => {
            try {
              const previous = connections?.find((entry) => entry.id === saved.id) ?? null;
              connectionSavedEverywhere(previous, saved, secretChanged === true);
              setDialog(null);
              setStatus(null);
            } catch (error) {
              setStatus(errorMessage(error));
            }
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}

      {dialog?.kind === 'remove-connection' ? (
        <DbConfirmDialog
          title="Remove connection"
          danger
          confirmLabel="Remove connection"
          message={
            <>
              This removes <b>{dialog.connection.name}</b> on <b>{dialog.connection.host}</b> and
              deletes its saved password.
            </>
          }
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            try {
              await removeConnectionEverywhere(client, dialog.connection);
              setDialog(null);
            } catch (error) {
              setStatus(errorMessage(error));
              throw error;
            }
          }}
        />
      ) : null}
    </div>
  );
}
