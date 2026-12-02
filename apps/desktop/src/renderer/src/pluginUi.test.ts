import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExtensionRecord, PluginPanelState, PluginSettingValues } from '@nest/shared';
import { PluginPanelView } from './components/PluginPanelView';
import { rightSectionOf } from './components/RightPanel';
import { createMockClient } from './rpc/mock';

/** A panel that uses every node type the contract allows. */
const demoPanel: PluginPanelState = {
  extensionId: 'acme-stats',
  panelId: 'overview',
  fullId: 'acme-stats/overview',
  title: 'Overview',
  icon: 'bar-chart-3',
  nodes: [
    { type: 'text', text: '<b>not markup</b>', variant: 'title', tone: 'accent' },
    { type: 'indicator', label: 'Rows', value: '3', tone: 'success' },
    {
      type: 'button',
      label: 'Refresh',
      command: 'refresh',
      args: { force: true },
      variant: 'primary',
    },
    { type: 'divider' },
    {
      type: 'table',
      columns: [
        { key: 'name', label: 'Name' },
        { key: 'value', label: 'Value', align: 'right' },
      ],
      rows: [{ name: 'a', value: 1 }],
    },
    {
      type: 'stack',
      direction: 'horizontal',
      gap: 'md',
      children: [{ type: 'text', text: 'nested' }],
    },
  ],
};

function render(panel: PluginPanelState): string {
  return renderToStaticMarkup(createElement(PluginPanelView, { panel, onRunCommand: () => {} }));
}

describe('rightSectionOf', () => {
  it('keeps the three built-in sections', () => {
    expect(rightSectionOf('files')).toBe('files');
    expect(rightSectionOf('source-control')).toBe('source-control');
    expect(rightSectionOf('sessions')).toBe('sessions');
  });

  it('maps the compare view onto Source Control', () => {
    expect(rightSectionOf('compare')).toBe('source-control');
  });

  it('returns a plugin tab unchanged, so its panel is its own section', () => {
    expect(rightSectionOf('plugin:hello-panel/hello')).toBe('plugin:hello-panel/hello');
    expect(rightSectionOf('plugin:acme-stats/overview')).toBe('plugin:acme-stats/overview');
  });
});

describe('PluginPanelView', () => {
  it('draws every node type with the plugin classes', () => {
    const html = render(demoPanel);

    expect(html).toContain('plugin-text variant-title tone-accent');
    expect(html).toContain('plugin-indicator-value');
    expect(html).toContain('btn-primary');
    expect(html).toContain('plugin-divider');
    expect(html).toContain('plugin-table');
    expect(html).toContain('align-right');
    expect(html).toContain('plugin-stack dir-horizontal gap-md');
  });

  it('renders text as a text node, never as markup', () => {
    expect(render(demoPanel)).toContain('&lt;b&gt;not markup&lt;/b&gt;');
  });

  it('falls back to the empty text, the empty state and the error banner', () => {
    expect(render({ ...demoPanel, nodes: [] })).toContain('Nothing to show');
    expect(render({ ...demoPanel, loading: true })).toContain('spinner');
    expect(render({ ...demoPanel, error: 'boom' })).toContain('plugin-error');
    expect(
      render({
        ...demoPanel,
        nodes: [{ type: 'table', columns: [{ key: 'a', label: 'A' }], rows: [] }],
      }),
    ).toContain('No rows');
  });
});

describe('createMockClient plugin slots', () => {
  it('serves a snapshot of the declarative slots', async () => {
    const client = createMockClient();

    const snapshot = await client.invoke('plugins.snapshot', {});

    expect(snapshot.safeMode).toBe(false);
    expect(snapshot.panels.length).toBeGreaterThan(0);
    expect(snapshot.statusBarItems.length).toBeGreaterThan(0);
    expect(snapshot.commands.length).toBeGreaterThan(0);
    const panel = snapshot.panels[0]!;
    expect(panel.fullId).toBe(`${panel.extensionId}/${panel.panelId}`);
    // A copy: mutating the answer must not change what the next call returns.
    snapshot.panels.length = 0;
    expect((await client.invoke('plugins.snapshot', {})).panels.length).toBeGreaterThan(0);
  });

  it('runs a contributed command and reports the new snapshot', async () => {
    const client = createMockClient();
    const events: string[] = [];
    const unsubscribe = client.on((event) => events.push(event.type));
    const before = await client.invoke('plugins.snapshot', {});
    const command = before.commands[0]!;

    await client.invoke('plugins.runCommand', {
      extensionId: command.extensionId,
      command: command.commandId,
    });

    expect(events).toEqual(['plugins:updated']);
    const after = await client.invoke('plugins.snapshot', {});
    expect(JSON.stringify(after.panels)).not.toBe(JSON.stringify(before.panels));
    unsubscribe();
  });

  it('keeps plugin settings per extension', async () => {
    const client = createMockClient();

    expect(await client.invoke('extensions.getPluginSettings', { id: 'acme-stats' })).toEqual({});

    const values: PluginSettingValues = { refreshSeconds: 30, showGraph: true, label: 'stats' };
    expect(
      await client.invoke('extensions.updatePluginSettings', { id: 'acme-stats', values }),
    ).toEqual(values);
    expect(await client.invoke('extensions.getPluginSettings', { id: 'acme-stats' })).toEqual(
      values,
    );
    // Another plugin reads its own namespace.
    expect(await client.invoke('extensions.getPluginSettings', { id: 'other' })).toEqual({});
  });

  it('refuses consent for an extension it does not have', async () => {
    const client = createMockClient();

    await expect(client.invoke('extensions.grantConsent', { id: 'acme-stats' })).rejects.toThrow(
      /not installed/,
    );
  });

  it('accepts everything the Extensions section calls', async () => {
    const client = createMockClient();
    const events: string[] = [];
    const unsubscribe = client.on((event) => events.push(event.type));

    // The browser preview installs nothing, so the extension list stays empty
    // and only the slot RPC answers; all of them must exist.
    expect(await client.invoke('extensions.list', {})).toEqual([] as ExtensionRecord[]);
    expect(await client.invoke('plugins.snapshot', {})).toHaveProperty('safeMode', false);
    await expect(
      client.invoke('extensions.grantConsent', { id: 'missing-plugin' }),
    ).rejects.toThrow(/not installed/);

    unsubscribe();
    expect(events).toEqual([]);
  });
});
