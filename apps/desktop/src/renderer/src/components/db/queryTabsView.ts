import type { DbTabState } from '../../state/dbTabsStore';

/** Dot shown on the left of a query-tab row. */
export type QueryTabDot = 'running' | 'error' | 'unread' | 'idle';

export interface QueryTabLabelInput {
  id: string;
  /** Connection of the tab, or null when its pair is not picked yet. */
  connectionId: string | null;
  /** Name of that connection when the loaded list knows it, else null. */
  connectionName: string | null;
  database: string | null;
}

function baseLabel(tab: QueryTabLabelInput): string {
  if (tab.connectionId === null) return 'New query';
  if (tab.connectionName === null) return tab.database ?? 'Query';
  if (tab.database === null) return tab.connectionName;
  return `${tab.connectionName} · ${tab.database}`;
}

/** Visible labels of the query-tab list; duplicate bases get ` 2`, ` 3`, … in list order. */
export function queryTabLabels(tabs: readonly QueryTabLabelInput[]): Record<string, string> {
  const counts = new Map<string, number>();
  const labels: Record<string, string> = {};
  for (const tab of tabs) {
    const base = baseLabel(tab);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    labels[tab.id] = seen === 0 ? base : `${base} ${seen + 1}`;
  }
  return labels;
}

/** The state dot of one query tab: a run wins over a past failure, which wins over unread. */
export function queryTabDot(tab: DbTabState): QueryTabDot {
  if (tab.running) return 'running';
  if (tab.queryResult?.results.some((statement) => statement.status === 'error') === true) {
    return 'error';
  }
  if (tab.unread) return 'unread';
  return 'idle';
}
