import { describe, expect, it } from 'vitest';
import {
  EXTENSION_MAX_MAIN_BYTES,
  EXTENSION_MAX_SANDBOX_PACKAGE_BYTES,
  PLUGIN_MAX_MESSAGE_BYTES,
  PLUGIN_MAX_STORAGE_BYTES,
  PLUGIN_MAX_STORAGE_KEYS,
  PLUGIN_MAX_STORAGE_VALUE_BYTES,
  PLUGIN_MAX_UI_BYTES,
  PLUGIN_MAX_UI_DEPTH,
  PLUGIN_MAX_UI_NODES,
  PluginHostPatternSchema,
  PluginHostToMainMessageSchema,
  PluginScopedIdSchema,
  PluginSettingDefinitionSchema,
  PluginSlotSnapshotSchema,
  PluginUiNodeSchema,
  PluginUiTreeSchema,
  canonicalCapabilitiesJson,
  validatePluginUiTree,
  type PluginCapability,
  type PluginUiNode,
} from './plugins.js';
import { ExtensionManifestSchema, ExtensionRecordSchema } from './extensions.js';

const helloPanelManifest = {
  manifestVersion: 2,
  id: 'hello-panel',
  name: 'Hello Panel',
  version: '0.1.0',
  execution: 'sandbox',
  pluginApi: 1,
  main: 'main.js',
  capabilities: [{ kind: 'storage:own' }],
  engines: { nest: '>=0.6.0' },
  contributes: {
    panels: [{ id: 'hello', title: 'Hello', icon: 'sparkles' }],
    commands: [{ id: 'hello.refresh', title: 'Refresh' }],
    statusBarItems: [{ id: 'hello.status', text: 'Hello', tone: 'accent' }],
    settings: [
      { key: 'greeting', type: 'string', title: 'Greeting', default: 'Hi' },
      { key: 'limit', type: 'integer', title: 'Limit', default: 10, minimum: 1, maximum: 100 },
      { key: 'ratio', type: 'number', title: 'Ratio', default: 0.5 },
      { key: 'enabled', type: 'boolean', title: 'Enabled', default: true },
    ],
  },
};

const modelPricesManifest = {
  manifestVersion: 2,
  id: 'model-prices',
  name: 'Model Prices',
  version: '1.0.0',
  description: 'Reference prices for model APIs.',
  publisher: 'Nest',
  license: 'MIT',
  execution: 'sandbox',
  pluginApi: 1,
  main: 'main.js',
  capabilities: [
    { kind: 'net:https', hosts: ['api.kodikrouter.ru', 'www.cbr-xml-daily.ru'] },
    { kind: 'storage:own' },
    { kind: 'notifications:show' },
    { kind: 'settings:own' },
  ],
  engines: { nest: '>=0.6.0' },
  contributes: {
    panels: [{ id: 'prices', title: 'Prices', icon: 'bar-chart-3' }],
  },
};

describe('plugin limits', () => {
  it('exposes the agreed budget', () => {
    expect(EXTENSION_MAX_MAIN_BYTES).toBe(512 * 1024);
    expect(EXTENSION_MAX_SANDBOX_PACKAGE_BYTES).toBe(4 * 1024 * 1024);
    expect(PLUGIN_MAX_MESSAGE_BYTES).toBe(256 * 1024);
    expect(PLUGIN_MAX_UI_BYTES).toBe(128 * 1024);
    expect(PLUGIN_MAX_UI_DEPTH).toBe(8);
    expect(PLUGIN_MAX_UI_NODES).toBe(200);
    expect(PLUGIN_MAX_STORAGE_BYTES).toBe(1024 * 1024);
    expect(PLUGIN_MAX_STORAGE_KEYS).toBe(200);
    expect(PLUGIN_MAX_STORAGE_VALUE_BYTES).toBe(256 * 1024);
  });
});

describe('plugin host patterns', () => {
  it('accepts public lowercase hostnames', () => {
    for (const host of ['api.kodikrouter.ru', 'www.cbr-xml-daily.ru', 'a.b.c.example.com']) {
      expect(PluginHostPatternSchema.safeParse(host).success).toBe(true);
    }
  });

  it('rejects ips, private suffixes, wildcards and uppercase', () => {
    for (const host of [
      'localhost',
      '127.0.0.1',
      '10.0.0.1',
      '*.example.com',
      'foo.local',
      'foo.localhost',
      'foo.internal',
      'foo.lan',
      'foo.home',
      'Example.com',
      'example',
      'http://example.com',
      'example.com/path',
      '',
    ]) {
      expect(PluginHostPatternSchema.safeParse(host).success).toBe(false);
    }
  });
});

describe('canonicalCapabilitiesJson', () => {
  const capabilities: PluginCapability[] = [
    { kind: 'storage:own' },
    { kind: 'net:https', hosts: ['b.example.com', 'a.example.com'] },
    { kind: 'notifications:show' },
  ];

  it('is stable across capability and host order', () => {
    const reordered: PluginCapability[] = [
      { kind: 'notifications:show' },
      { kind: 'net:https', hosts: ['a.example.com', 'b.example.com'] },
      { kind: 'storage:own' },
    ];
    const withDuplicateHost: PluginCapability[] = [
      { kind: 'net:https', hosts: ['b.example.com', 'a.example.com', 'b.example.com'] },
      { kind: 'storage:own' },
      { kind: 'notifications:show' },
    ];
    expect(canonicalCapabilitiesJson(reordered)).toBe(canonicalCapabilitiesJson(capabilities));
    expect(canonicalCapabilitiesJson(withDuplicateHost)).toBe(
      canonicalCapabilitiesJson(capabilities),
    );
  });

  it('changes when a host or a capability changes', () => {
    const otherHost = canonicalCapabilitiesJson([
      { kind: 'storage:own' },
      { kind: 'net:https', hosts: ['b.example.com', 'a.example.com'] },
      { kind: 'settings:own' },
    ]);
    const extraCapability = canonicalCapabilitiesJson([...capabilities, { kind: 'settings:own' }]);
    expect(otherHost).not.toBe(canonicalCapabilitiesJson(capabilities));
    expect(extraCapability).not.toBe(canonicalCapabilitiesJson(capabilities));
    expect(canonicalCapabilitiesJson([])).toBe('[]');
  });
});

describe('sandbox extension manifest', () => {
  it('accepts a hello-panel style manifest', () => {
    const parsed = ExtensionManifestSchema.parse(helloPanelManifest);
    expect(parsed.execution).toBe('sandbox');
    if (parsed.execution !== 'sandbox') throw new Error('expected a sandbox manifest');
    expect(parsed.pluginApi).toBe(1);
    expect(parsed.main).toBe('main.js');
    expect(parsed.contributes.settings).toHaveLength(4);
    expect(parsed.contributes.panels?.[0]?.icon).toBe('sparkles');
  });

  it('accepts a model-prices style manifest with network hosts', () => {
    const parsed = ExtensionManifestSchema.parse(modelPricesManifest);
    if (parsed.execution !== 'sandbox') throw new Error('expected a sandbox manifest');
    expect(parsed.capabilities[0]).toEqual({
      kind: 'net:https',
      hosts: ['api.kodikrouter.ru', 'www.cbr-xml-daily.ru'],
    });
  });

  it('requires pluginApi 1 and a main entry', () => {
    const { pluginApi: _pluginApi, ...withoutApi } = helloPanelManifest;
    expect(ExtensionManifestSchema.safeParse(withoutApi).success).toBe(false);
    expect(ExtensionManifestSchema.safeParse({ ...helloPanelManifest, pluginApi: 2 }).success).toBe(
      false,
    );
    const { main: _main, ...withoutMain } = helloPanelManifest;
    expect(ExtensionManifestSchema.safeParse(withoutMain).success).toBe(false);
    expect(ExtensionManifestSchema.safeParse({ ...helloPanelManifest, main: '' }).success).toBe(
      false,
    );
  });

  it('rejects unacceptable hosts and unknown fields', () => {
    for (const host of ['localhost', '127.0.0.1', '*.example.com', 'foo.local']) {
      expect(
        ExtensionManifestSchema.safeParse({
          ...helloPanelManifest,
          capabilities: [{ kind: 'net:https', hosts: [host] }],
        }).success,
      ).toBe(false);
    }
    expect(
      ExtensionManifestSchema.safeParse({ ...helloPanelManifest, capabilities: [] }).success,
    ).toBe(true);
    expect(ExtensionManifestSchema.safeParse({ ...helloPanelManifest, extra: true }).success).toBe(
      false,
    );
    expect(
      ExtensionManifestSchema.safeParse({
        ...helloPanelManifest,
        contributes: { panels: [{ id: 'hello', title: 'Hello', html: '<b>x</b>' }] },
      }).success,
    ).toBe(false);
  });
});

describe('plugin scoped ids', () => {
  it('accepts dotted ids and rejects path-like ones', () => {
    for (const value of ['hello', 'hello.refresh', 'a1.b2-c3']) {
      expect(PluginScopedIdSchema.safeParse(value).success).toBe(true);
    }
    for (const value of ['a..b', '../evil', 'a/b', '.a', 'a-', '-a', 'A', '']) {
      expect(PluginScopedIdSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('plugin settings definitions', () => {
  it('accepts every supported type', () => {
    expect(
      PluginSettingDefinitionSchema.safeParse({
        key: 'greeting',
        type: 'string',
        title: 'Greeting',
        default: 'Hi',
        maxLength: 40,
      }).success,
    ).toBe(true);
    expect(
      PluginSettingDefinitionSchema.safeParse({
        key: 'limit',
        type: 'integer',
        title: 'Limit',
        default: 5,
        minimum: 0,
        maximum: 50,
      }).success,
    ).toBe(true);
    expect(
      PluginSettingDefinitionSchema.safeParse({
        key: 'enabled',
        type: 'boolean',
        title: 'Enabled',
        default: false,
      }).success,
    ).toBe(true);
  });

  it('rejects unknown types, bad keys and extra fields', () => {
    for (const value of [
      { key: 'x', type: 'select', title: 'X', default: 'a' },
      { key: '1bad', type: 'string', title: 'X', default: 'a' },
      { key: 'x', type: 'boolean', title: 'X', default: 'no' },
      { key: 'x', type: 'string', title: 'X', default: 'a', options: [] },
    ]) {
      expect(PluginSettingDefinitionSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('plugin ui nodes', () => {
  it('accepts every node kind', () => {
    const nodes: PluginUiNode[] = [
      { type: 'text', text: 'Hello', variant: 'title', tone: 'accent' },
      { type: 'indicator', label: 'Total', value: '42', tone: 'success' },
      {
        type: 'button',
        label: 'Refresh',
        command: 'hello.refresh',
        args: { id: 'x', limit: 3, force: true },
        variant: 'primary',
      },
      {
        type: 'table',
        columns: [
          { key: 'model', label: 'Model' },
          { key: 'price', label: 'Price', align: 'right' },
        ],
        rows: [{ model: 'gpt', price: 1.5 }],
        emptyText: 'No prices',
      },
      { type: 'divider' },
      {
        type: 'stack',
        direction: 'vertical',
        gap: 'sm',
        children: [
          { type: 'text', text: 'Nested', tone: 'muted' },
          { type: 'stack', children: [{ type: 'divider' }] },
        ],
      },
    ];
    for (const node of nodes) {
      expect(PluginUiNodeSchema.safeParse(node).success).toBe(true);
    }
    expect(validatePluginUiTree(nodes)).toBeNull();
    expect(PluginUiTreeSchema.safeParse(nodes).success).toBe(true);
  });

  it('rejects html, unknown types and unknown fields', () => {
    for (const value of [
      { type: 'html', html: '<b>hi</b>' },
      { type: 'text', text: 'x', html: '<b>x</b>' },
      { type: 'button', label: 'Go', command: 'a/b' },
      { type: 'table', columns: [], rows: [] },
      { type: 'indicator', label: 'x' },
      { type: 'script', code: 'alert(1)' },
      'text',
      null,
    ]) {
      expect(PluginUiNodeSchema.safeParse(value).success).toBe(false);
    }
  });

  it('rejects trees deeper than the limit', () => {
    const nest = (depth: number): PluginUiNode =>
      depth <= 1 ? { type: 'text', text: 'leaf' } : { type: 'stack', children: [nest(depth - 1)] };

    expect(validatePluginUiTree([nest(PLUGIN_MAX_UI_DEPTH)])).toBeNull();
    expect(validatePluginUiTree([nest(PLUGIN_MAX_UI_DEPTH + 1)])).toContain('levels deep');
    expect(PluginUiTreeSchema.safeParse([nest(PLUGIN_MAX_UI_DEPTH + 1)]).success).toBe(false);
  });

  it('rejects trees with too many nodes', () => {
    const nodes: PluginUiNode[] = Array.from({ length: PLUGIN_MAX_UI_NODES }, () => ({
      type: 'divider',
    }));
    expect(validatePluginUiTree(nodes)).toBeNull();
    expect(
      PluginUiTreeSchema.safeParse([...nodes, { type: 'divider' } as PluginUiNode]).success,
    ).toBe(false);
  });

  it('rejects trees with too many bytes', () => {
    const nodes: PluginUiNode[] = Array.from({ length: 40 }, () => ({
      type: 'text',
      text: 'x'.repeat(4000),
    }));
    expect(validatePluginUiTree(nodes)).toContain('bytes');
  });
});

describe('plugin slot snapshot', () => {
  it('accepts a complete snapshot and a safe-mode one', () => {
    const snapshot = {
      safeMode: false,
      panels: [
        {
          extensionId: 'hello-panel',
          panelId: 'hello',
          fullId: 'hello-panel/hello',
          title: 'Hello',
          icon: 'gauge',
          nodes: [{ type: 'text', text: 'Hi' }],
          loading: false,
          error: null,
        },
      ],
      statusBarItems: [
        {
          extensionId: 'hello-panel',
          itemId: 'hello.status',
          fullId: 'hello-panel/hello.status',
          text: 'Hello',
          tone: 'neutral',
        },
      ],
      commands: [{ extensionId: 'hello-panel', commandId: 'hello.refresh', title: 'Refresh' }],
    };
    expect(PluginSlotSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(
      PluginSlotSnapshotSchema.safeParse({
        safeMode: true,
        panels: [],
        statusBarItems: [],
        commands: [],
      }).success,
    ).toBe(true);
  });

  it('rejects a snapshot with an unknown tone', () => {
    expect(
      PluginSlotSnapshotSchema.safeParse({
        safeMode: false,
        panels: [],
        statusBarItems: [
          {
            extensionId: 'hello-panel',
            itemId: 'hello.status',
            fullId: 'hello-panel/hello.status',
            text: 'Hello',
            tone: 'primary',
          },
        ],
        commands: [],
      }).success,
    ).toBe(false);
  });
});

describe('plugin host messages', () => {
  it('accepts every message type', () => {
    const messages = [
      { type: 'ready' },
      { type: 'panel:set', panelId: 'hello', nodes: [{ type: 'text', text: 'Hi' }] },
      { type: 'statusBar:set', itemId: 'hello.status', text: 'Hi', tone: 'warn' },
      { type: 'statusBar:clear', itemId: 'hello.status' },
      { type: 'storage:get', requestId: 'r1', key: 'token' },
      { type: 'storage:set', requestId: 'r2', key: 'token', value: { nested: [1, 2] } },
      { type: 'storage:delete', requestId: 'r3', key: 'token' },
      { type: 'settings:get', requestId: 'r4' },
      { type: 'notifications:show', title: 'Done', body: 'All done' },
      {
        type: 'net:https',
        requestId: 'r5',
        url: 'https://api.kodikrouter.ru/v1/prices',
        method: 'POST',
        headers: { accept: 'application/json' },
        body: '{}',
      },
      { type: 'command:done', callId: 'c1' },
    ];
    for (const message of messages) {
      expect(PluginHostToMainMessageSchema.safeParse(message).success).toBe(true);
    }
  });

  it('rejects unknown types, extra fields and oversized payloads', () => {
    for (const message of [
      { type: 'shell:exec', command: 'rm -rf /' },
      { type: 'ready', extra: true },
      { type: 'panel:set', panelId: 'hello', nodes: [{ type: 'html', html: '<b>x</b>' }] },
      { type: 'statusBar:set', itemId: '../x', text: 'Hi' },
      { type: 'storage:get', requestId: 'r1' },
      { type: 'net:https', requestId: 'r6', url: 'https://example.com', method: 'DELETE' },
      { type: 'command:done', callId: 'c1', error: 'x'.repeat(401) },
    ]) {
      expect(PluginHostToMainMessageSchema.safeParse(message).success).toBe(false);
    }
  });
});

describe('extension records carry plugin state', () => {
  it('fills plugin fields with defaults for an old data row', () => {
    const record = {
      id: 'acme-themes',
      name: 'Acme Themes',
      version: '1.2.3',
      description: null,
      publisher: null,
      license: null,
      execution: 'data',
      engineRange: '*',
      enabled: true,
      status: 'active',
      error: null,
      sourcePath: null,
      installedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      themes: [],
    };
    const parsed = ExtensionRecordSchema.parse(record);
    expect(parsed.pluginApi).toBeNull();
    expect(parsed.capabilities).toEqual([]);
    expect(parsed.consentGranted).toBe(true);
    expect(parsed.panels).toEqual([]);
    expect(parsed.commands).toEqual([]);
    expect(parsed.statusBarItems).toEqual([]);
    expect(parsed.settingsSchema).toEqual([]);
    expect(parsed.runtimeError).toBeNull();
  });

  it('accepts the new statuses', () => {
    for (const status of ['awaiting_consent', 'faulted']) {
      expect(
        ExtensionRecordSchema.safeParse({
          id: 'hello-panel',
          name: 'Hello Panel',
          version: '0.1.0',
          description: null,
          publisher: null,
          license: null,
          execution: 'sandbox',
          engineRange: '*',
          enabled: true,
          status,
          error: null,
          sourcePath: null,
          installedAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          themes: [],
        }).success,
      ).toBe(true);
    }
  });
});
