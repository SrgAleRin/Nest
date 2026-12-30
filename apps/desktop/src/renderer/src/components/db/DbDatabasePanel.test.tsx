import { afterEach, describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { NestClient } from '@nest/shared';
import { dbQueryTabs } from '../../state/dbQueryTabs';
import { dbTabs, failureResult, type DbTabState } from '../../state/dbTabsStore';
import { DbDatabasePanel, type DbDatabasePanelProps } from './DbDatabasePanel';

const noopClient = {
  invoke: () => new Promise<void>(() => undefined),
  on: () => () => undefined,
} as unknown as NestClient;

const handlers = {
  onNewQuery: () => undefined,
  onOpenQuery: () => undefined,
  onCloseQuery: () => undefined,
};

const opened: string[] = [];

function cleanup(): void {
  for (const id of opened.splice(0)) {
    dbQueryTabs.close(id);
    dbTabs.closeTab(id);
  }
}

afterEach(cleanup);

function renderPanel(props: Partial<DbDatabasePanelProps> = {}): string {
  return renderToStaticMarkup(<DbDatabasePanel client={noopClient} {...handlers} {...props} />);
}

function openTab(): string {
  const id = dbQueryTabs.open();
  opened.push(id);
  return id;
}

/** Renders the panel with exactly one query tab in the given state. */
function renderOneTab(
  patch: Partial<DbTabState>,
  props: Partial<DbDatabasePanelProps> = {},
): string {
  cleanup();
  const id = openTab();
  dbTabs.patch(id, patch);
  return renderPanel(props);
}

function buttonTag(html: string, marker: string): string {
  return html.match(new RegExp(`<button[^>]*${marker}[^>]*>`))?.[0] ?? '';
}

describe('DbDatabasePanel markup', () => {
  it('shows the No open queries empty state and no query row without tabs', () => {
    const html = renderPanel();
    expect(html).toContain('No open queries');
    expect(html).not.toContain('db-manage-query');
  });

  it('labels two tabs on the same unknown pair shop and shop 2 with their close buttons', () => {
    const first = openTab();
    const second = openTab();
    // The connections list stays null here: the effect that loads it never runs.
    dbTabs.patch(first, { connectionId: 'c1', database: 'shop' });
    dbTabs.patch(second, { connectionId: 'c1', database: 'shop' });

    const html = renderPanel();

    expect(html.match(/data-testid="db-manage-query"/g) ?? []).toHaveLength(2);
    expect(html).toContain('class="db-manage-name">shop<');
    expect(html).toContain('class="db-manage-name">shop 2<');
    expect(html).toContain('aria-label="Close shop"');
    expect(html).toContain('aria-label="Close shop 2"');
  });

  it('labels an unpaired tab New query', () => {
    const id = openTab();
    dbTabs.patch(id, { connectionId: null, database: null });

    const html = renderPanel();

    expect(html).toContain('class="db-manage-name">New query<');
    expect(html).toContain('aria-label="Close New query"');
  });

  it('marks the state dot for running, error, unread and idle tabs', () => {
    expect(renderOneTab({ connectionId: 'c1', database: 'shop', running: true })).toContain(
      'data-state="running"',
    );
    const failed = renderOneTab({
      connectionId: 'c1',
      database: 'shop',
      queryResult: failureResult('q1', 'select 1', new Error('boom')),
    });
    expect(failed).toContain('data-state="error"');
    expect(renderOneTab({ connectionId: 'c1', database: 'shop', unread: true })).toContain(
      'data-state="unread"',
    );
    expect(renderOneTab({ connectionId: 'c1', database: 'shop' })).toContain('data-state="idle"');
  });

  it('does not disable New query or a query row when a workspace is selected', () => {
    const html = renderOneTab({ connectionId: 'c1', database: 'shop' });
    expect(buttonTag(html, 'data-testid="db-new-query"')).not.toContain('disabled');
    expect(buttonTag(html, 'class="db-manage-query-main"')).not.toContain('disabled');
  });

  it('disables New query and the query row when no workspace is selected', () => {
    const html = renderOneTab({ connectionId: 'c1', database: 'shop' }, { hasTask: false });
    expect(buttonTag(html, 'data-testid="db-new-query"')).toContain('disabled');
    expect(buttonTag(html, 'class="db-manage-query-main"')).toContain('disabled');
  });
});
