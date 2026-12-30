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

/** A panel holding only the nodes under test. */
function panelOf(nodes: PluginPanelState['nodes']): PluginPanelState {
  return { ...demoPanel, nodes };
}

describe('PluginPanelView meter', () => {
  it('draws a progressbar with the label, the percent and the tone', () => {
    const html = render(panelOf([{ type: 'meter', label: 'CPU', percent: 46.4, tone: 'warn' }]));

    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-label="CPU"');
    expect(html).toContain('aria-valuemin="0"');
    expect(html).toContain('aria-valuemax="100"');
    expect(html).toContain('aria-valuenow="46"');
    expect(html).toContain('plugin-meter-fill tone-warn');
    expect(html).toContain('width:46.4%');
    // Without a value the reading is the percent, rounded for the bar.
    expect(html).toContain('>46%<');
  });

  it('prefers the value the plugin supplied', () => {
    const html = render(
      panelOf([{ type: 'meter', label: 'Disk', percent: 44, value: '223 / 512 GB' }]),
    );

    expect(html).toContain('>223 / 512 GB</span>');
    expect(html).toContain('plugin-meter-fill tone-accent');
  });

  it('clamps a percent that leaves the 0–100 range', () => {
    expect(render(panelOf([{ type: 'meter', label: 'Over', percent: 140 }]))).toContain(
      'aria-valuenow="100"',
    );
    expect(render(panelOf([{ type: 'meter', label: 'Under', percent: -20 }]))).toContain(
      'aria-valuenow="0"',
    );
    expect(render(panelOf([{ type: 'meter', label: 'Broken', percent: Number.NaN }]))).toContain(
      'width:0%',
    );
  });
});

describe('PluginPanelView sparkline', () => {
  it('says so when there is nothing to plot', () => {
    const html = render(panelOf([{ type: 'sparkline', values: [], label: 'Quiet' }]));

    expect(html).toContain('plugin-sparkline-empty');
    expect(html).toContain('No data');
    expect(html).not.toContain('plugin-sparkline-svg');
    expect(html).toContain('plugin-sparkline-label');
  });

  it('draws a single value as a flat line across the box', () => {
    const html = render(panelOf([{ type: 'sparkline', values: [5] }]));

    expect(html).toContain('plugin-sparkline-svg');
    expect(html).toContain('points="0,14 120,14"');
    expect(html).toContain('fill-opacity="0.14"');
  });

  it('maps a series onto the padded box and keeps the tone', () => {
    const html = render(
      panelOf([
        {
          type: 'sparkline',
          label: 'Load',
          value: '3 samples',
          values: [0, 50, 100],
          min: 0,
          max: 100,
          tone: 'danger',
        },
      ]),
    );

    expect(html).toContain('plugin-sparkline-head');
    expect(html).toContain('>Load</span>');
    expect(html).toContain('>3 samples</span>');
    expect(html).toContain('viewBox="0 0 120 28"');
    expect(html).toContain('preserveAspectRatio="none"');
    expect(html).toContain('plugin-sparkline-svg tone-danger');
    expect(html).toContain('class="plugin-sparkline-stroke" points="0,26 60,14 120,2"');
    expect(html).toContain('points="0,26 60,14 120,2 120,26 0,26"');
  });

  it('flattens a series whose values never move', () => {
    const html = render(panelOf([{ type: 'sparkline', values: [7, 7, 7] }]));

    expect(html).toContain('points="0,14 60,14 120,14"');
  });

  it('reads min and max from the values when the node omits them', () => {
    const html = render(panelOf([{ type: 'sparkline', values: [2, 4] }]));

    expect(html).toContain('points="0,26 120,2"');
    expect(html).toContain('plugin-sparkline-svg tone-accent');
  });
});

describe('rightSectionOf', () => {
  it('keeps the four built-in sections', () => {
    expect(rightSectionOf('files')).toBe('files');
    expect(rightSectionOf('source-control')).toBe('source-control');
    expect(rightSectionOf('database')).toBe('database');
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

describe('PluginPanelView section', () => {
  const closedSection: PluginPanelState['nodes'][number] = {
    type: 'section',
    id: 'project.one',
    title: 'MyProject / fix-login',
    value: '2.1 GB',
    tone: 'accent',
    open: false,
    command: 'system-monitor.toggle-section',
    args: { section: 'project.one' },
    children: [{ type: 'text', text: 'hidden child' }],
  };

  it('draws the header, the value and no children while a section is closed', () => {
    const html = render(panelOf([closedSection]));

    expect(html).toContain('plugin-section tone-accent');
    expect(html).toContain('plugin-section-head');
    expect(html).toContain('plugin-section-title');
    expect(html).toContain('MyProject / fix-login');
    expect(html).toContain('plugin-section-value');
    expect(html).toContain('2.1 GB');
    expect(html).toContain('<button');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-testid="plugin-section-project.one"');
    expect(html).not.toContain('hidden child');
    expect(html).not.toContain('plugin-section-children');
  });

  it('draws the children of an open section', () => {
    const html = render(
      panelOf([
        { ...closedSection, open: true, children: [{ type: 'text', text: 'shown child' }] },
      ]),
    );

    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('plugin-section-children');
    expect(html).toContain('shown child');
  });

  it('always draws the children of a section without a command', () => {
    const html = render(
      panelOf([
        {
          type: 'section',
          id: 'nest.background',
          title: 'Nest background',
          value: '3 proc',
          open: false,
          children: [{ type: 'text', text: 'git and helpers' }],
        },
      ]),
    );

    // No command means nothing to click: the head is a plain row, not a button.
    expect(html).not.toContain('<button');
    expect(html).not.toContain('aria-expanded');
    expect(html).not.toContain('data-testid="plugin-section-nest.background"');
    expect(html).toContain('Nest background');
    expect(html).toContain('3 proc');
    expect(html).toContain('plugin-section-children');
    expect(html).toContain('git and helpers');
  });

  it('renders a section nested inside another section', () => {
    const html = render(
      panelOf([
        {
          type: 'section',
          id: 'project.one',
          title: 'MyProject / fix-login',
          open: true,
          command: 'system-monitor.toggle-section',
          children: [
            {
              type: 'section',
              id: 'project.one.tab',
              title: 'codex · Fix login',
              value: '700 MB',
              open: true,
              command: 'system-monitor.toggle-section',
              children: [{ type: 'text', text: 'cmd → node → codex' }],
            },
          ],
        },
      ]),
    );

    expect(html.match(/class="plugin-section /g)).toHaveLength(2);
    expect(html.match(/plugin-section-children/g)).toHaveLength(2);
    expect(html).toContain('codex · Fix login');
    expect(html).toContain('700 MB');
    expect(html).toContain('cmd → node → codex');
    expect(html).toContain('data-testid="plugin-section-project.one.tab"');
  });

  it('falls back to the neutral tone for a tone it does not know', () => {
    const unknownTone = {
      type: 'section',
      id: 'quiet',
      title: 'Quiet',
      tone: 'plasma',
      children: [],
    } as unknown as PluginPanelState['nodes'][number];

    const html = render(panelOf([unknownTone]));

    expect(html).toContain('plugin-section tone-neutral');
    expect(html).not.toContain('tone-plasma');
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
