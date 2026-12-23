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
  PluginCapabilitySchema,
  PluginHostPatternSchema,
  PluginHostToMainMessageSchema,
  PluginScopedIdSchema,
  PluginSettingDefinitionSchema,
  PluginSlotSnapshotSchema,
  PluginStatusBarContributionSchema,
  PluginStatusBarItemStateSchema,
  PluginSystemMetricsSchema,
  PluginSystemProcessesSchema,
  PluginUiNodeSchema,
  PluginUiTreeSchema,
  PluginWorkspaceSessionsSchema,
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

describe('workspace:read capability', () => {
  it('accepts the capability and rejects extra fields', () => {
    expect(PluginCapabilitySchema.safeParse({ kind: 'workspace:read' }).success).toBe(true);
    expect(PluginCapabilitySchema.safeParse({ kind: 'workspace:read', hosts: [] }).success).toBe(
      false,
    );
    expect(PluginCapabilitySchema.safeParse({ kind: 'workspace:all' }).success).toBe(false);
  });

  it('shows up in canonicalCapabilitiesJson as its own capability', () => {
    const capabilities: PluginCapability[] = [{ kind: 'workspace:read' }, { kind: 'storage:own' }];
    const reordered: PluginCapability[] = [{ kind: 'storage:own' }, { kind: 'workspace:read' }];
    expect(canonicalCapabilitiesJson(capabilities)).toBe(canonicalCapabilitiesJson(reordered));
    expect(canonicalCapabilitiesJson(capabilities)).toBe(
      '[{"kind":"storage:own"},{"kind":"workspace:read"}]',
    );
    expect(canonicalCapabilitiesJson(capabilities)).not.toBe(
      canonicalCapabilitiesJson([{ kind: 'storage:own' }, { kind: 'system:processes' }]),
    );
  });
});

describe('workspace:sessions host message', () => {
  it('accepts a request with an id and rejects a missing or oversized one', () => {
    expect(
      PluginHostToMainMessageSchema.safeParse({ type: 'workspace:sessions', requestId: 'r1' })
        .success,
    ).toBe(true);
    expect(PluginHostToMainMessageSchema.safeParse({ type: 'workspace:sessions' }).success).toBe(
      false,
    );
    expect(
      PluginHostToMainMessageSchema.safeParse({ type: 'workspace:sessions', requestId: '' })
        .success,
    ).toBe(false);
    expect(
      PluginHostToMainMessageSchema.safeParse({
        type: 'workspace:sessions',
        requestId: 'r'.repeat(101),
      }).success,
    ).toBe(false);
    expect(
      PluginHostToMainMessageSchema.safeParse({
        type: 'workspace:sessions',
        requestId: 'r1',
        extra: 1,
      }).success,
    ).toBe(false);
  });
});

describe('plugin workspace sessions payload', () => {
  const session = {
    sessionId: 'session-1',
    taskId: 'task-1',
    projectId: 'project-1',
    projectName: 'MyProject',
    taskTitle: 'Fix login',
    title: 'codex',
    harnessId: 'codex',
    harnessLabel: 'Codex',
    status: 'running',
    rootPid: 4242,
  };
  const payload = {
    sessions: [session],
    backgroundPids: [4240, 4241],
  };

  it('parses a complete payload and an empty one', () => {
    const parsed = PluginWorkspaceSessionsSchema.parse(payload);
    expect(parsed.sessions[0]?.projectName).toBe('MyProject');
    expect(parsed.backgroundPids).toEqual([4240, 4241]);
    expect(
      PluginWorkspaceSessionsSchema.safeParse({ sessions: [], backgroundPids: [] }).success,
    ).toBe(true);
  });

  it('rejects unknown keys, negative pids and over-long arrays', () => {
    for (const value of [
      { ...payload, extra: true },
      { ...payload, sessions: [{ ...session, commandLine: 'codex --full-auto' }] },
      { ...payload, sessions: [{ ...session, rootPid: -1 }] },
      { ...payload, sessions: [{ ...session, title: '' }] },
      { ...payload, backgroundPids: [-1] },
      { ...payload, backgroundPids: [1.5] },
      {
        ...payload,
        sessions: Array.from({ length: 501 }, (_unused, index) => ({
          ...session,
          sessionId: `session-${index}`,
        })),
      },
      {
        ...payload,
        backgroundPids: Array.from({ length: 5001 }, (_unused, index) => index),
      },
    ]) {
      expect(PluginWorkspaceSessionsSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('plugin ui section node', () => {
  it('accepts a section with and without optional fields', () => {
    const nodes: PluginUiNode[] = [
      {
        type: 'section',
        id: 'project.one',
        title: 'MyProject / fix-login',
        value: '2.1 GB · 58 proc',
        tone: 'neutral',
        open: true,
        command: 'system-monitor.toggle-section',
        args: { section: 'project.one' },
        children: [
          { type: 'text', text: 'codex · Fix login' },
          {
            type: 'section',
            id: 'project.one.tab',
            title: 'codex',
            open: false,
            children: [{ type: 'divider' }],
          },
        ],
      },
      { type: 'section', id: 'nest.background', title: 'Nest background', children: [] },
    ];
    for (const node of nodes) {
      expect(PluginUiNodeSchema.safeParse(node).success).toBe(true);
    }
    expect(validatePluginUiTree(nodes)).toBeNull();
    expect(PluginUiTreeSchema.safeParse(nodes).success).toBe(true);
  });

  it('rejects unknown keys and malformed sections', () => {
    const base = {
      type: 'section',
      id: 'project.one',
      title: 'MyProject',
      children: [{ type: 'divider' }],
    };
    for (const value of [
      { ...base, html: '<b>x</b>' },
      { ...base, id: 'a/b' },
      { ...base, title: '' },
      { ...base, title: 'x'.repeat(121) },
      { ...base, value: 'x'.repeat(161) },
      { ...base, tone: 'primary' },
      { ...base, open: 'yes' },
      { ...base, command: 'a/b' },
      { ...base, args: { section: { nested: true } } },
      { ...base, children: undefined },
      { type: 'section', id: 'project.one', title: 'MyProject' },
    ]) {
      expect(PluginUiNodeSchema.safeParse(value).success).toBe(false);
    }
  });

  it('counts section children towards the node limit', () => {
    const children: PluginUiNode[] = Array.from({ length: PLUGIN_MAX_UI_NODES - 1 }, () => ({
      type: 'divider',
    }));
    const full: PluginUiNode[] = [
      { type: 'section', id: 'nest.background', title: 'Nest background', children },
    ];
    expect(validatePluginUiTree(full)).toBeNull();
    expect(
      validatePluginUiTree([
        {
          type: 'section',
          id: 'nest.background',
          title: 'Nest background',
          children: [...children, { type: 'divider' }],
        },
      ]),
    ).toContain('nodes');
  });

  it('counts a nested section as one more level of depth', () => {
    const nest = (depth: number): PluginUiNode =>
      depth <= 1
        ? { type: 'text', text: 'leaf' }
        : {
            type: 'section',
            id: 'nest.background',
            title: 'Nest background',
            children: [nest(depth - 1)],
          };

    expect(validatePluginUiTree([nest(PLUGIN_MAX_UI_DEPTH)])).toBeNull();
    expect(validatePluginUiTree([nest(PLUGIN_MAX_UI_DEPTH + 1)])).toContain('levels deep');
    expect(PluginUiTreeSchema.safeParse([nest(PLUGIN_MAX_UI_DEPTH + 1)]).success).toBe(false);
    // A section inside a stack, and a stack inside a section, both nest.
    expect(
      validatePluginUiTree([
        {
          type: 'stack',
          children: [
            {
              type: 'section',
              id: 'nest.background',
              title: 'Nest background',
              children: [nest(PLUGIN_MAX_UI_DEPTH - 2)],
            },
          ],
        },
      ]),
    ).toBeNull();
  });

  it('rejects a section holding more than 100 direct children', () => {
    const children: PluginUiNode[] = Array.from({ length: 101 }, () => ({ type: 'divider' }));
    expect(
      PluginUiNodeSchema.safeParse({
        type: 'section',
        id: 'nest.background',
        title: 'Nest background',
        children,
      }).success,
    ).toBe(false);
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

describe('system:metrics capability', () => {
  it('accepts the capability and rejects extra fields', () => {
    expect(PluginCapabilitySchema.safeParse({ kind: 'system:metrics' }).success).toBe(true);
    expect(PluginCapabilitySchema.safeParse({ kind: 'system:metrics', hosts: [] }).success).toBe(
      false,
    );
    expect(PluginCapabilitySchema.safeParse({ kind: 'system:all' }).success).toBe(false);
  });

  it('keeps canonicalCapabilitiesJson stable and distinct', () => {
    const capabilities: PluginCapability[] = [
      { kind: 'system:metrics' },
      { kind: 'storage:own' },
      { kind: 'net:https', hosts: ['b.example.com', 'a.example.com'] },
    ];
    const reordered: PluginCapability[] = [
      { kind: 'net:https', hosts: ['a.example.com', 'b.example.com'] },
      { kind: 'system:metrics' },
      { kind: 'storage:own' },
    ];
    const withoutMetrics: PluginCapability[] = [
      { kind: 'storage:own' },
      { kind: 'net:https', hosts: ['b.example.com', 'a.example.com'] },
    ];
    expect(canonicalCapabilitiesJson(capabilities)).toBe(canonicalCapabilitiesJson(reordered));
    expect(canonicalCapabilitiesJson(capabilities)).not.toBe(
      canonicalCapabilitiesJson(withoutMetrics),
    );
    expect(canonicalCapabilitiesJson([{ kind: 'system:metrics' }])).toBe(
      '[{"kind":"system:metrics"}]',
    );
  });
});

describe('plugin ui meter and sparkline nodes', () => {
  it('accepts valid meter and sparkline nodes', () => {
    const nodes: PluginUiNode[] = [
      { type: 'meter', label: 'CPU', value: '42%', percent: 42, tone: 'accent' },
      { type: 'meter', label: 'Memory', percent: 0 },
      { type: 'meter', label: 'Disk', percent: 100 },
      {
        type: 'sparkline',
        label: 'Load',
        value: '1.2',
        values: [1, 2, 3],
        min: 0,
        max: 10,
        tone: 'success',
      },
      { type: 'sparkline', values: [] },
      { type: 'sparkline', values: [1], min: 5, max: 5 },
      {
        type: 'stack',
        children: [
          { type: 'meter', label: 'Nested', percent: 50 },
          { type: 'sparkline', values: [0.5, 0.75] },
        ],
      },
    ];
    for (const node of nodes) {
      expect(PluginUiNodeSchema.safeParse(node).success).toBe(true);
    }
    expect(validatePluginUiTree(nodes)).toBeNull();
    expect(PluginUiTreeSchema.safeParse(nodes).success).toBe(true);
  });

  it('rejects out-of-range, non-finite and malformed meter nodes', () => {
    for (const value of [
      { type: 'meter', label: 'CPU', percent: -1 },
      { type: 'meter', label: 'CPU', percent: 101 },
      { type: 'meter', label: 'CPU', percent: Number.NaN },
      { type: 'meter', label: 'CPU', percent: Number.POSITIVE_INFINITY },
      { type: 'meter', label: 'CPU', percent: '42' },
      { type: 'meter', label: '', percent: 10 },
      { type: 'meter', percent: 10 },
      { type: 'meter', label: 'CPU', percent: 10, tone: 'primary' },
      { type: 'meter', label: 'CPU', percent: 10, html: '<b>x</b>' },
      { type: 'meter', label: 'CPU', percent: 10, value: 'x'.repeat(161) },
    ]) {
      expect(PluginUiNodeSchema.safeParse(value).success).toBe(false);
    }
  });

  it('rejects malformed sparkline nodes', () => {
    for (const value of [
      { type: 'sparkline', values: [1, Number.NaN] },
      { type: 'sparkline', values: [1, Number.POSITIVE_INFINITY] },
      { type: 'sparkline', values: Array.from({ length: 121 }, (_unused, index) => index) },
      { type: 'sparkline', values: [1], min: 10, max: 1 },
      { type: 'sparkline', values: [1], min: '0' },
      { type: 'sparkline' },
      { type: 'sparkline', values: ['1'] },
      { type: 'sparkline', values: [1], label: 'x'.repeat(121) },
      { type: 'sparkline', values: [1], value: 'x'.repeat(161) },
      { type: 'sparkline', values: [1], extra: true },
    ]) {
      expect(PluginUiNodeSchema.safeParse(value).success).toBe(false);
    }
    expect(
      PluginUiNodeSchema.safeParse({
        type: 'sparkline',
        values: Array.from({ length: 120 }, (_unused, index) => index),
      }).success,
    ).toBe(true);
  });

  it('counts meter and sparkline nodes as leaves of a tree', () => {
    const nodes: PluginUiNode[] = Array.from({ length: PLUGIN_MAX_UI_NODES }, (_unused, index) =>
      index % 2 === 0
        ? { type: 'meter', label: 'CPU', percent: 10 }
        : { type: 'sparkline', values: [1, 2] },
    );
    expect(validatePluginUiTree(nodes)).toBeNull();
    expect(
      validatePluginUiTree([...nodes, { type: 'sparkline', values: [1] } as PluginUiNode]),
    ).toContain('nodes');
    expect(
      validatePluginUiTree([
        {
          type: 'stack',
          children: [{ type: 'stack', children: [{ type: 'meter', label: 'x', percent: 1 }] }],
        },
      ]),
    ).toBeNull();
  });
});

describe('plugin status bar panel links', () => {
  it('accepts a panel id on a contribution and on an item state', () => {
    expect(
      PluginStatusBarContributionSchema.safeParse({
        id: 'cpu.status',
        text: 'CPU 42%',
        panel: 'cpu-meter',
      }).success,
    ).toBe(true);
    expect(
      PluginStatusBarContributionSchema.safeParse({
        id: 'cpu.status',
        text: 'CPU 42%',
        command: 'cpu.refresh',
        panel: 'cpu-meter',
      }).success,
    ).toBe(true);
    expect(
      PluginStatusBarItemStateSchema.safeParse({
        extensionId: 'system-monitor',
        itemId: 'cpu.status',
        fullId: 'system-monitor/cpu.status',
        text: 'CPU 42%',
        panel: 'cpu-meter',
      }).success,
    ).toBe(true);
  });

  it('rejects path-like and non-kebab panel ids', () => {
    for (const panel of ['../bad', 'Bad', 'cpu/meter', 'cpu.meter', '', 'cpu_meter']) {
      expect(
        PluginStatusBarContributionSchema.safeParse({
          id: 'cpu.status',
          text: 'CPU',
          panel,
        }).success,
      ).toBe(false);
      expect(
        PluginStatusBarItemStateSchema.safeParse({
          extensionId: 'system-monitor',
          itemId: 'cpu.status',
          fullId: 'system-monitor/cpu.status',
          text: 'CPU',
          panel,
        }).success,
      ).toBe(false);
    }
  });

  it('accepts and rejects a panel id on statusBar:set', () => {
    expect(
      PluginHostToMainMessageSchema.safeParse({
        type: 'statusBar:set',
        itemId: 'cpu.status',
        text: 'CPU 42%',
        panel: 'cpu-meter',
      }).success,
    ).toBe(true);
    for (const panel of ['../bad', 'Cpu-Meter', 'cpu_meter']) {
      expect(
        PluginHostToMainMessageSchema.safeParse({
          type: 'statusBar:set',
          itemId: 'cpu.status',
          text: 'CPU 42%',
          panel,
        }).success,
      ).toBe(false);
    }
  });
});

describe('system:metrics host message', () => {
  it('accepts a request with an id and rejects a missing or oversized one', () => {
    expect(
      PluginHostToMainMessageSchema.safeParse({ type: 'system:metrics', requestId: 'r1' }).success,
    ).toBe(true);
    expect(PluginHostToMainMessageSchema.safeParse({ type: 'system:metrics' }).success).toBe(false);
    expect(
      PluginHostToMainMessageSchema.safeParse({ type: 'system:metrics', requestId: '' }).success,
    ).toBe(false);
    expect(
      PluginHostToMainMessageSchema.safeParse({
        type: 'system:metrics',
        requestId: 'r'.repeat(101),
      }).success,
    ).toBe(false);
    expect(
      PluginHostToMainMessageSchema.safeParse({ type: 'system:metrics', requestId: 'r1', extra: 1 })
        .success,
    ).toBe(false);
  });
});

describe('plugin system metrics payload', () => {
  const metrics = {
    sampledAt: '2026-01-01T00:00:00.000Z',
    uptimeSeconds: 3600,
    cpu: {
      model: 'AMD Ryzen 9',
      logicalCores: 2,
      usagePercent: 42.5,
      cores: [
        { core: 0, usagePercent: 40 },
        { core: 1, usagePercent: 45 },
      ],
    },
    memory: {
      totalBytes: 16 * 1024 ** 3,
      freeBytes: 8 * 1024 ** 3,
      usedBytes: 8 * 1024 ** 3,
      usedPercent: 50,
    },
    disk: {
      mount: 'C:',
      totalBytes: 512 * 1024 ** 3,
      freeBytes: 256 * 1024 ** 3,
      usedBytes: 256 * 1024 ** 3,
      usedPercent: 50,
    },
    app: {
      processCount: 1,
      totalCpuPercent: 12.5,
      totalWorkingSetBytes: 1024 ** 3,
      processes: [
        {
          pid: 4242,
          type: 'Browser',
          name: 'Nest',
          cpuPercent: 12.5,
          workingSetBytes: 1024 ** 3,
          privateBytes: 512 * 1024 ** 2,
        },
      ],
    },
  };

  it('parses a complete snapshot, with and without a disk', () => {
    const parsed = PluginSystemMetricsSchema.parse(metrics);
    expect(parsed.cpu.cores).toHaveLength(2);
    expect(parsed.disk?.mount).toBe('C:');
    expect(PluginSystemMetricsSchema.safeParse({ ...metrics, disk: null }).success).toBe(true);
    expect(
      PluginSystemMetricsSchema.safeParse({
        ...metrics,
        app: { processCount: 0, totalCpuPercent: 0, totalWorkingSetBytes: 0, processes: [] },
      }).success,
    ).toBe(true);
  });

  it('rejects out-of-range percentages and negative byte counts', () => {
    const process = metrics.app.processes[0] as Record<string, unknown>;
    for (const value of [
      { ...metrics, cpu: { ...metrics.cpu, usagePercent: 101 } },
      { ...metrics, cpu: { ...metrics.cpu, logicalCores: 0 } },
      { ...metrics, memory: { ...metrics.memory, usedPercent: -1 } },
      { ...metrics, memory: { ...metrics.memory, totalBytes: -1 } },
      { ...metrics, disk: { ...metrics.disk, usedPercent: 101 } },
      { ...metrics, disk: { ...metrics.disk, freeBytes: -1 } },
      { ...metrics, uptimeSeconds: -1 },
      { ...metrics, sampledAt: '' },
      { ...metrics, app: { ...metrics.app, processes: [{ ...process, pid: -1 }] } },
      { ...metrics, app: { ...metrics.app, processes: [{ ...process, cpuPercent: -0.5 }] } },
      {
        ...metrics,
        cpu: { ...metrics.cpu, cores: [{ core: 0, usagePercent: Number.NaN }] },
      },
    ]) {
      expect(PluginSystemMetricsSchema.safeParse(value).success).toBe(false);
    }
  });
});

describe('system:processes capability', () => {
  it('accepts the capability and rejects extra fields', () => {
    expect(PluginCapabilitySchema.safeParse({ kind: 'system:processes' }).success).toBe(true);
    expect(PluginCapabilitySchema.safeParse({ kind: 'system:processes', hosts: [] }).success).toBe(
      false,
    );
  });

  it('changes the consent hash, so an old approval does not cover it', () => {
    expect(canonicalCapabilitiesJson([{ kind: 'system:metrics' }])).not.toBe(
      canonicalCapabilitiesJson([{ kind: 'system:metrics' }, { kind: 'system:processes' }]),
    );
  });
});

describe('system:processes host message', () => {
  it('accepts a request with an id and rejects a missing or oversized one', () => {
    expect(
      PluginHostToMainMessageSchema.safeParse({ type: 'system:processes', requestId: 'r1' })
        .success,
    ).toBe(true);
    expect(PluginHostToMainMessageSchema.safeParse({ type: 'system:processes' }).success).toBe(
      false,
    );
    expect(
      PluginHostToMainMessageSchema.safeParse({
        type: 'system:processes',
        requestId: 'r'.repeat(101),
      }).success,
    ).toBe(false);
    expect(
      PluginHostToMainMessageSchema.safeParse({
        type: 'system:processes',
        requestId: 'r1',
        extra: 1,
      }).success,
    ).toBe(false);
  });
});

describe('plugin system processes payload', () => {
  const processes = {
    sampledAt: '2026-01-01T00:00:00.000Z',
    supported: true,
    disk: { readBytesPerSec: 2_000_000, writeBytesPerSec: 500_000 },
    processes: [
      {
        pid: 900,
        parentPid: 4242,
        name: 'node.exe',
        cpuPercent: 12.5,
        workingSetBytes: 512 * 1024 * 1024,
        diskReadBytesPerSec: 2_000_000,
        diskWriteBytesPerSec: 500_000,
      },
    ],
  };

  it('parses a supported snapshot and an unsupported one', () => {
    expect(PluginSystemProcessesSchema.parse(processes).processes).toHaveLength(1);
    expect(
      PluginSystemProcessesSchema.safeParse({
        sampledAt: '2026-01-01T00:00:00.000Z',
        supported: false,
        disk: null,
        processes: [],
      }).success,
    ).toBe(true);
  });

  it('rejects out-of-range values', () => {
    const process = processes.processes[0] as Record<string, unknown>;
    for (const value of [
      { ...processes, sampledAt: '' },
      { ...processes, processes: [{ ...process, cpuPercent: 101 }] },
      { ...processes, processes: [{ ...process, workingSetBytes: -1 }] },
      { ...processes, processes: [{ ...process, diskReadBytesPerSec: -1 }] },
      { ...processes, processes: [{ ...process, parentPid: -1 }] },
      { ...processes, processes: [{ ...process, name: '' }] },
      { ...processes, disk: { readBytesPerSec: -1, writeBytesPerSec: 0 } },
    ]) {
      expect(PluginSystemProcessesSchema.safeParse(value).success).toBe(false);
    }
  });
});
