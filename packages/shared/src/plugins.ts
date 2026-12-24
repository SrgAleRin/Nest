import { z } from 'zod';

/**
 * Sandboxed code plugins (`pluginApi: 1`).
 *
 * A plugin runs in its own sandbox process and talks to the host only through
 * the small message surface declared here. Every contribution it can make is
 * declarative: panels hold a tree of known UI nodes, never HTML, and the host
 * renders them with its own components.
 */

/** Largest `main` bundle accepted, in bytes. */
export const EXTENSION_MAX_MAIN_BYTES = 512 * 1024;
/** Largest sandbox package (folder copied next to the plugin) accepted, in bytes. */
export const EXTENSION_MAX_SANDBOX_PACKAGE_BYTES = 4 * 1024 * 1024;
/** Largest sandbox-to-host message accepted, in bytes. */
export const PLUGIN_MAX_MESSAGE_BYTES = 256 * 1024;
/** Largest serialized panel UI tree accepted, in bytes. */
export const PLUGIN_MAX_UI_BYTES = 128 * 1024;
/** Deepest panel UI tree accepted, counting the top level as depth 1. */
export const PLUGIN_MAX_UI_DEPTH = 8;
/** Nodes one panel UI tree may hold in total. */
export const PLUGIN_MAX_UI_NODES = 200;
/** Bytes one plugin may store across all of its keys. */
export const PLUGIN_MAX_STORAGE_BYTES = 1024 * 1024;
/** Storage keys one plugin may use. */
export const PLUGIN_MAX_STORAGE_KEYS = 200;
/** Bytes a single stored value may take, serialized. */
export const PLUGIN_MAX_STORAGE_VALUE_BYTES = 256 * 1024;

/**
 * Plugin ids and other kebab-case ids: lowercase alphanumerics and hyphens,
 * 1..64 chars, no leading or trailing hyphen. Slashes and dots are rejected so
 * an id can never be read as a path. Extension ids use the same shape.
 */
export const KebabIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
export type KebabId = z.infer<typeof KebabIdSchema>;

const HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;
const PRIVATE_HOST_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home'] as const;

/**
 * A hostname a plugin may reach over HTTPS. Only lowercase public names pass:
 * IP addresses, `localhost` and private suffixes never do, so a plugin cannot
 * be pointed at the machine or the local network.
 */
export const PluginHostPatternSchema = z
  .string()
  .regex(HOST_PATTERN, 'Expected a lowercase hostname')
  .refine((value) => !IPV4_PATTERN.test(value), 'Expected a hostname, not an IP address')
  .refine(
    (value) => !PRIVATE_HOST_SUFFIXES.some((suffix) => value.endsWith(suffix)),
    'Expected a public hostname',
  )
  .refine((value) => value !== 'localhost', 'Expected a public hostname');
export type PluginHostPattern = z.infer<typeof PluginHostPatternSchema>;

/**
 * One permission a plugin declares in its manifest. The user grants exactly
 * this set; the canonical form below is hashed for consent and re-consent.
 */
export const PluginCapabilitySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('storage:own') }),
  z.strictObject({ kind: z.literal('settings:own') }),
  z.strictObject({ kind: z.literal('notifications:show') }),
  z.strictObject({
    kind: z.literal('net:https'),
    hosts: z.array(PluginHostPatternSchema).min(1).max(16),
  }),
  z.strictObject({ kind: z.literal('system:metrics') }),
  z.strictObject({ kind: z.literal('system:processes') }),
  z.strictObject({ kind: z.literal('workspace:read') }),
]);
export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Deterministic JSON for a capability list: capabilities sorted by kind and
 * `net:https` hosts sorted and deduplicated. Callers hash this string, so the
 * same permissions always produce the same text whatever order the manifest
 * listed them in.
 */
export function canonicalCapabilitiesJson(capabilities: readonly PluginCapability[]): string {
  const normalized = capabilities
    .map((capability) =>
      capability.kind === 'net:https'
        ? { kind: capability.kind, hosts: [...new Set(capability.hosts)].sort(compareStrings) }
        : { kind: capability.kind },
    )
    .sort((left, right) => compareStrings(left.kind, right.kind));
  return JSON.stringify(normalized);
}

export const PluginPanelIconSchema = z.enum([
  'bar-chart-3',
  'gauge',
  'terminal',
  'sparkles',
  'info',
]);
export type PluginPanelIcon = z.infer<typeof PluginPanelIconSchema>;

export const PluginToneSchema = z.enum(['neutral', 'accent', 'success', 'warn', 'danger']);
export type PluginTone = z.infer<typeof PluginToneSchema>;

/**
 * Ids a plugin uses inside its own namespace: commands, status bar items and
 * panels. Dots are allowed for grouping, slashes and `..` are not.
 */
export const PluginScopedIdSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9.-]{0,78}[a-z0-9])?$/)
  .refine((value) => !value.includes('..'), 'Expected an id without path segments');
export type PluginScopedId = z.infer<typeof PluginScopedIdSchema>;

/** Arguments a button or an RPC call may pass to a plugin command. */
export const PluginCommandArgsSchema = z.record(
  z.string().max(40),
  z.union([z.string().max(200), z.number(), z.boolean()]),
);
export type PluginCommandArgs = z.infer<typeof PluginCommandArgsSchema>;

export const PluginCommandContributionSchema = z.strictObject({
  id: PluginScopedIdSchema,
  title: z.string().trim().min(1).max(120),
});
export type PluginCommandContribution = z.infer<typeof PluginCommandContributionSchema>;

export const PluginPanelContributionSchema = z.strictObject({
  id: KebabIdSchema,
  title: z.string().trim().min(1).max(80),
  icon: PluginPanelIconSchema.optional(),
});
export type PluginPanelContribution = z.infer<typeof PluginPanelContributionSchema>;

export const PluginStatusBarContributionSchema = z.strictObject({
  id: PluginScopedIdSchema,
  text: z.string().trim().min(1).max(80),
  tooltip: z.string().trim().max(240).optional(),
  command: PluginScopedIdSchema.optional(),
  /** A panel this item opens or focuses on click; the id matches a panel contribution. */
  panel: KebabIdSchema.optional(),
  tone: PluginToneSchema.optional(),
});
export type PluginStatusBarContribution = z.infer<typeof PluginStatusBarContributionSchema>;

/** Keys a plugin may use in its own settings namespace. */
export const PluginSettingKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);
export type PluginSettingKey = z.infer<typeof PluginSettingKeySchema>;

const SettingTitleSchema = z.string().trim().min(1).max(120);
const SettingDescriptionSchema = z.string().trim().max(400).optional();

/** One setting a plugin contributes; the host renders the form itself. */
export const PluginSettingDefinitionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    key: PluginSettingKeySchema,
    type: z.literal('string'),
    title: SettingTitleSchema,
    description: SettingDescriptionSchema,
    default: z.string().max(500),
    maxLength: z.number().int().min(1).max(2000).optional(),
  }),
  z.strictObject({
    key: PluginSettingKeySchema,
    type: z.literal('integer'),
    title: SettingTitleSchema,
    description: SettingDescriptionSchema,
    default: z.number().int(),
    minimum: z.number().int().optional(),
    maximum: z.number().int().optional(),
  }),
  z.strictObject({
    key: PluginSettingKeySchema,
    type: z.literal('number'),
    title: SettingTitleSchema,
    description: SettingDescriptionSchema,
    default: z.number(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
  }),
  z.strictObject({
    key: PluginSettingKeySchema,
    type: z.literal('boolean'),
    title: SettingTitleSchema,
    description: SettingDescriptionSchema,
    default: z.boolean(),
  }),
]);
export type PluginSettingDefinition = z.infer<typeof PluginSettingDefinitionSchema>;

/** Values a plugin's settings currently hold, keyed by setting key. */
export const PluginSettingValuesSchema = z.record(
  PluginSettingKeySchema,
  z.union([z.string().max(2000), z.number(), z.boolean()]),
);
export type PluginSettingValues = Record<string, string | number | boolean>;

/** Text values a `text` node may use. */
export type PluginUiTextTone = 'default' | 'muted' | 'accent' | 'success' | 'warn' | 'danger';
/** Typographic styles a `text` node may use. */
export type PluginUiTextVariant = 'title' | 'body' | 'caption' | 'mono';

export interface PluginUiTextNode {
  type: 'text';
  text: string;
  tone?: PluginUiTextTone;
  variant?: PluginUiTextVariant;
}

export interface PluginUiIndicatorNode {
  type: 'indicator';
  label: string;
  value: string;
  tone?: PluginTone;
}

export interface PluginUiButtonNode {
  type: 'button';
  label: string;
  command: PluginScopedId;
  args?: Record<string, string | number | boolean>;
  variant?: 'primary' | 'secondary' | 'ghost';
  disabled?: boolean;
}

export interface PluginUiTableColumn {
  key: string;
  label: string;
  align?: 'left' | 'right';
}

export interface PluginUiTableNode {
  type: 'table';
  columns: PluginUiTableColumn[];
  rows: Record<string, string | number>[];
  emptyText?: string;
}

export interface PluginUiDividerNode {
  type: 'divider';
}

export interface PluginUiMeterNode {
  type: 'meter';
  label: string;
  value?: string;
  percent: number;
  tone?: PluginTone;
}

export interface PluginUiSparklineNode {
  type: 'sparkline';
  label?: string;
  value?: string;
  values: number[];
  min?: number;
  max?: number;
  tone?: PluginTone;
}

export interface PluginUiStackNode {
  type: 'stack';
  direction?: 'vertical' | 'horizontal';
  gap?: 'sm' | 'md';
  children: PluginUiNode[];
}

/** A collapsible group of nodes with a header, optionally clickable. */
export interface PluginUiSectionNode {
  type: 'section';
  id: PluginScopedId;
  title: string;
  value?: string;
  tone?: PluginTone;
  open?: boolean;
  command?: PluginScopedId;
  args?: Record<string, string | number | boolean>;
  children: PluginUiNode[];
}

/** A node of the declarative panel UI. Unknown shapes never reach the renderer. */
export type PluginUiNode =
  | PluginUiTextNode
  | PluginUiIndicatorNode
  | PluginUiButtonNode
  | PluginUiTableNode
  | PluginUiDividerNode
  | PluginUiMeterNode
  | PluginUiSparklineNode
  | PluginUiStackNode
  | PluginUiSectionNode;

const PluginUiTextNodeSchema = z.strictObject({
  type: z.literal('text'),
  text: z.string().max(4000),
  tone: z.enum(['default', 'muted', 'accent', 'success', 'warn', 'danger']).optional(),
  variant: z.enum(['title', 'body', 'caption', 'mono']).optional(),
});

const PluginUiIndicatorNodeSchema = z.strictObject({
  type: z.literal('indicator'),
  label: z.string().max(120),
  value: z.string().max(160),
  tone: PluginToneSchema.optional(),
});

const PluginUiButtonNodeSchema = z.strictObject({
  type: z.literal('button'),
  label: z.string().min(1).max(80),
  command: PluginScopedIdSchema,
  args: PluginCommandArgsSchema.optional(),
  variant: z.enum(['primary', 'secondary', 'ghost']).optional(),
  disabled: z.boolean().optional(),
});

const PluginUiTableNodeSchema = z.strictObject({
  type: z.literal('table'),
  columns: z
    .array(
      z.strictObject({
        key: z.string().min(1).max(60),
        label: z.string().min(1).max(80),
        align: z.enum(['left', 'right']).optional(),
      }),
    )
    .min(1)
    .max(12),
  rows: z.array(z.record(z.string().max(60), z.union([z.string().max(300), z.number()]))).max(200),
  emptyText: z.string().max(200).optional(),
});

const PluginUiDividerNodeSchema = z.strictObject({ type: z.literal('divider') });

const PluginUiMeterNodeSchema = z.strictObject({
  type: z.literal('meter'),
  label: z.string().min(1).max(120),
  value: z.string().max(160).optional(),
  percent: z.number().finite().min(0).max(100),
  tone: PluginToneSchema.optional(),
});

const PluginUiSparklineNodeSchema = z
  .strictObject({
    type: z.literal('sparkline'),
    label: z.string().max(120).optional(),
    value: z.string().max(160).optional(),
    values: z.array(z.number().finite()).max(120),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    tone: PluginToneSchema.optional(),
  })
  .superRefine((node, ctx) => {
    if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
      ctx.addIssue({ code: 'custom', message: 'min must not be greater than max' });
    }
  });

const PluginUiStackNodeSchema = z.strictObject({
  type: z.literal('stack'),
  direction: z.enum(['vertical', 'horizontal']).optional(),
  gap: z.enum(['sm', 'md']).optional(),
  children: z.array(z.lazy(() => PluginUiNodeSchema)).max(100),
});

const PluginUiSectionNodeSchema = z.strictObject({
  type: z.literal('section'),
  id: PluginScopedIdSchema,
  title: z.string().min(1).max(120),
  value: z.string().max(160).optional(),
  tone: PluginToneSchema.optional(),
  open: z.boolean().optional(),
  command: PluginScopedIdSchema.optional(),
  args: PluginCommandArgsSchema.optional(),
  children: z.array(z.lazy(() => PluginUiNodeSchema)).max(100),
});

export const PluginUiNodeSchema: z.ZodType<PluginUiNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    PluginUiTextNodeSchema,
    PluginUiIndicatorNodeSchema,
    PluginUiButtonNodeSchema,
    PluginUiTableNodeSchema,
    PluginUiDividerNodeSchema,
    PluginUiMeterNodeSchema,
    PluginUiSparklineNodeSchema,
    PluginUiStackNodeSchema,
    PluginUiSectionNodeSchema,
  ]),
);

/**
 * Checks the size limits a single node cannot express: total nodes, nesting
 * depth and serialized bytes. Returns a message for the first broken limit, or
 * null when the tree is acceptable.
 */
export function validatePluginUiTree(nodes: readonly PluginUiNode[]): string | null {
  let nodeCount = 0;
  let maxDepth = 0;

  const walk = (items: readonly PluginUiNode[], depth: number): void => {
    for (const node of items) {
      nodeCount += 1;
      if (depth > maxDepth) maxDepth = depth;
      if (node.type === 'stack' || node.type === 'section') walk(node.children, depth + 1);
    }
  };
  walk(nodes, 1);

  if (nodeCount > PLUGIN_MAX_UI_NODES) {
    return `Panel UI has ${nodeCount} nodes, at most ${PLUGIN_MAX_UI_NODES} allowed`;
  }
  if (maxDepth > PLUGIN_MAX_UI_DEPTH) {
    return `Panel UI is nested ${maxDepth} levels deep, at most ${PLUGIN_MAX_UI_DEPTH} allowed`;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(nodes);
  } catch {
    return 'Panel UI is not serializable';
  }
  const bytes = new TextEncoder().encode(serialized).length;
  if (bytes > PLUGIN_MAX_UI_BYTES) {
    return `Panel UI takes ${bytes} bytes, at most ${PLUGIN_MAX_UI_BYTES} allowed`;
  }
  return null;
}

/** A panel's node list with the size limits enforced. */
export const PluginUiTreeSchema = z.array(PluginUiNodeSchema).superRefine((nodes, ctx) => {
  const message = validatePluginUiTree(nodes);
  if (message) ctx.addIssue({ code: 'custom', message });
});
export type PluginUiTree = z.infer<typeof PluginUiTreeSchema>;

export const PluginPanelStateSchema = z.object({
  extensionId: z.string().min(1),
  panelId: PluginScopedIdSchema,
  /** `extensionId/panelId`; unique across every installed plugin. */
  fullId: z.string().min(1),
  title: z.string().min(1),
  icon: PluginPanelIconSchema.optional(),
  nodes: z.array(PluginUiNodeSchema),
  loading: z.boolean().optional(),
  error: z.string().nullable().optional(),
});
export type PluginPanelState = z.infer<typeof PluginPanelStateSchema>;

export const PluginStatusBarItemStateSchema = z.object({
  extensionId: z.string().min(1),
  itemId: PluginScopedIdSchema,
  fullId: z.string().min(1),
  text: z.string().min(1).max(120),
  tooltip: z.string().max(240).optional(),
  command: PluginScopedIdSchema.optional(),
  panel: KebabIdSchema.optional(),
  tone: PluginToneSchema.optional(),
});
export type PluginStatusBarItemState = z.infer<typeof PluginStatusBarItemStateSchema>;

export const PluginCommandStateSchema = z.object({
  extensionId: z.string().min(1),
  commandId: PluginScopedIdSchema,
  title: z.string().min(1).max(120),
});
export type PluginCommandState = z.infer<typeof PluginCommandStateSchema>;

/** Everything the panels and the status bar need to draw plugin UI. */
export const PluginSlotSnapshotSchema = z.object({
  /** True after a plugin fault: only built-in UI is shown until a restart. */
  safeMode: z.boolean(),
  panels: z.array(PluginPanelStateSchema),
  statusBarItems: z.array(PluginStatusBarItemStateSchema),
  commands: z.array(PluginCommandStateSchema),
});
export type PluginSlotSnapshot = z.infer<typeof PluginSlotSnapshotSchema>;

/** An HTTPS request a sandbox asks the host to perform on its behalf. */
export const PluginHttpsRequestSchema = z.strictObject({
  requestId: z.string().min(1).max(100),
  url: z.string().min(1).max(2048),
  method: z.enum(['GET', 'POST']).default('GET'),
  headers: z.record(z.string().max(64), z.string().max(512)).optional(),
  body: z
    .string()
    .max(64 * 1024)
    .optional(),
});
export type PluginHttpsRequest = z.infer<typeof PluginHttpsRequestSchema>;

export const PluginSystemCpuCoreSchema = z.object({
  core: z.number().int().min(0),
  usagePercent: z.number().finite().min(0).max(100),
});
export type PluginSystemCpuCore = z.infer<typeof PluginSystemCpuCoreSchema>;

export const PluginSystemProcessMetricSchema = z.object({
  pid: z.number().int().nonnegative(),
  type: z.string().min(1).max(64),
  name: z.string().max(120).optional(),
  cpuPercent: z.number().finite().min(0),
  workingSetBytes: z.number().finite().nonnegative(),
  privateBytes: z.number().finite().nonnegative().optional(),
});
export type PluginSystemProcessMetric = z.infer<typeof PluginSystemProcessMetricSchema>;

export const PluginSystemDiskSchema = z.object({
  mount: z.string().min(1).max(120),
  totalBytes: z.number().finite().nonnegative(),
  freeBytes: z.number().finite().nonnegative(),
  usedBytes: z.number().finite().nonnegative(),
  usedPercent: z.number().finite().min(0).max(100),
});
export type PluginSystemDisk = z.infer<typeof PluginSystemDiskSchema>;

/** A host-gathered snapshot of machine and app resource usage for `system:metrics`. */
export const PluginSystemMetricsSchema = z.object({
  sampledAt: z.string().min(1),
  uptimeSeconds: z.number().finite().nonnegative(),
  cpu: z.object({
    model: z.string().max(200),
    logicalCores: z.number().int().min(1),
    usagePercent: z.number().finite().min(0).max(100),
    cores: z.array(PluginSystemCpuCoreSchema),
  }),
  memory: z.object({
    totalBytes: z.number().finite().nonnegative(),
    freeBytes: z.number().finite().nonnegative(),
    usedBytes: z.number().finite().nonnegative(),
    usedPercent: z.number().finite().min(0).max(100),
  }),
  disk: PluginSystemDiskSchema.nullable(),
  app: z.object({
    processCount: z.number().int().nonnegative(),
    totalCpuPercent: z.number().finite().min(0),
    totalWorkingSetBytes: z.number().finite().nonnegative(),
    processes: z.array(PluginSystemProcessMetricSchema),
  }),
});
export type PluginSystemMetrics = z.infer<typeof PluginSystemMetricsSchema>;

/** One process of the machine, with rates per second as of the sample. */
export const PluginSystemProcessSchema = z.object({
  pid: z.number().int().nonnegative(),
  /** Pid of the parent process, or `0` when unknown; lets callers build trees. */
  parentPid: z.number().int().nonnegative(),
  name: z.string().min(1).max(120),
  cpuPercent: z.number().finite().min(0).max(100),
  workingSetBytes: z.number().finite().nonnegative(),
  /**
   * The process' Windows I/O counters in bytes per second; reads served from the
   * file cache are included, so this can exceed the physical disk throughput.
   */
  diskReadBytesPerSec: z.number().finite().nonnegative(),
  /** The process' Windows write I/O counter in bytes per second, cache included. */
  diskWriteBytesPerSec: z.number().finite().nonnegative(),
});
export type PluginSystemProcess = z.infer<typeof PluginSystemProcessSchema>;

/**
 * A host-gathered snapshot of every process for `system:processes`. `supported`
 * is false on a platform without a sampler; the lists are then empty.
 */
export const PluginSystemProcessesSchema = z.object({
  sampledAt: z.string().min(1),
  supported: z.boolean(),
  /**
   * The machine's physical disk throughput in bytes per second (cache-served
   * I/O excluded), or null when the platform reports no disk counters.
   */
  disk: z
    .object({
      readBytesPerSec: z.number().finite().nonnegative(),
      writeBytesPerSec: z.number().finite().nonnegative(),
    })
    .nullable(),
  processes: z.array(PluginSystemProcessSchema).max(1000),
});
export type PluginSystemProcesses = z.infer<typeof PluginSystemProcessesSchema>;

/** One live Nest session, as `workspace:sessions` reports it. */
export const PluginWorkspaceSessionSchema = z.strictObject({
  sessionId: z.string().min(1).max(100),
  taskId: z.string().min(1).max(100),
  projectId: z.string().min(1).max(100),
  projectName: z.string().min(1).max(200),
  taskTitle: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  harnessId: z.string().min(1).max(100),
  harnessLabel: z.string().min(1).max(200),
  status: z.string().min(1).max(40),
  rootPid: z.number().int().nonnegative(),
});
export type PluginWorkspaceSession = z.infer<typeof PluginWorkspaceSessionSchema>;

/**
 * A host-gathered snapshot of the live sessions for `workspace:sessions`,
 * together with the Nest descendants that belong to no session.
 */
export const PluginWorkspaceSessionsSchema = z.strictObject({
  sessions: z.array(PluginWorkspaceSessionSchema).max(500),
  backgroundPids: z.array(z.number().int().nonnegative()).max(5000),
});
export type PluginWorkspaceSessions = z.infer<typeof PluginWorkspaceSessionsSchema>;

/** Keys a plugin may use in its own storage namespace. */
export const PluginStorageKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,62}[A-Za-z0-9])?$/);
export type PluginStorageKey = z.infer<typeof PluginStorageKeySchema>;

/**
 * Messages a sandbox sends to the host. The host validates every one of them
 * with this schema before acting, so a sandbox cannot ask for anything the
 * manifest did not declare.
 */
export const PluginHostToMainMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({
    type: z.literal('panel:set'),
    panelId: PluginScopedIdSchema,
    nodes: PluginUiTreeSchema,
  }),
  z.strictObject({
    type: z.literal('statusBar:set'),
    itemId: PluginScopedIdSchema,
    text: z.string().min(1).max(120),
    tooltip: z.string().max(240).optional(),
    command: PluginScopedIdSchema.optional(),
    panel: KebabIdSchema.optional(),
    tone: PluginToneSchema.optional(),
  }),
  z.strictObject({
    type: z.literal('system:metrics'),
    requestId: z.string().min(1).max(100),
  }),
  z.strictObject({
    type: z.literal('system:processes'),
    requestId: z.string().min(1).max(100),
  }),
  z.strictObject({
    type: z.literal('workspace:sessions'),
    requestId: z.string().min(1).max(100),
  }),
  z.strictObject({ type: z.literal('statusBar:clear'), itemId: PluginScopedIdSchema }),
  z.strictObject({
    type: z.literal('storage:get'),
    requestId: z.string().min(1).max(100),
    key: PluginStorageKeySchema,
  }),
  z.strictObject({
    type: z.literal('storage:set'),
    requestId: z.string().min(1).max(100),
    key: PluginStorageKeySchema,
    value: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('storage:delete'),
    requestId: z.string().min(1).max(100),
    key: PluginStorageKeySchema,
  }),
  z.strictObject({
    type: z.literal('settings:get'),
    requestId: z.string().min(1).max(100),
  }),
  z.strictObject({
    type: z.literal('notifications:show'),
    title: z.string().min(1).max(200),
    body: z.string().max(500),
  }),
  z.strictObject({
    type: z.literal('net:https'),
    requestId: z.string().min(1).max(100),
    url: z.string().min(1).max(2048),
    method: z.enum(['GET', 'POST']).optional(),
    headers: z.record(z.string().max(64), z.string().max(512)).optional(),
    body: z
      .string()
      .max(64 * 1024)
      .optional(),
  }),
  z.strictObject({
    type: z.literal('command:done'),
    callId: z.string().min(1).max(100),
    error: z.string().max(400).optional(),
  }),
]);
export type PluginHostToMainMessage = z.infer<typeof PluginHostToMainMessageSchema>;
