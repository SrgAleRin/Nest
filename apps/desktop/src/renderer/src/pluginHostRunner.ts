/**
 * Sandboxed plugin host: the document a plugin bundle runs in.
 *
 * The page holds no UI and loads no resources. Its whole job is to receive one
 * `init` message from the main process, evaluate the bundle, and forward the
 * `nest` API calls the bundle makes back to the host, which validates every one
 * of them against the manifest before acting. Messages are the only channel:
 * there is no `window.nest`, no `ipcRenderer` and no Node here.
 */

import type {
  PluginSystemMetrics,
  PluginSystemProcesses,
  PluginWorkspaceSessions,
} from '@nest/shared';

type PluginCommandArgs = Record<string, string | number | boolean>;
type PluginSettingValues = Record<string, string | number | boolean>;
type PluginTone = 'neutral' | 'accent' | 'success' | 'warn' | 'danger';

interface PluginStatusBarItem {
  id: string;
  text: string;
  tooltip?: string;
  command?: string;
  /** Opens the named panel of the same extension; may sit next to `command`. */
  panel?: string;
  tone?: PluginTone;
}

interface PluginHttpsRequest {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
}

interface PluginHttpsResponse {
  status: number;
  text: string;
}

interface PluginApi {
  apiVersion: 1;
  extensionId: string;
  panels: {
    set(panelId: string, nodes: unknown[]): void;
    /**
     * Reports whether a panel is on screen. A plugin that polls the machine
     * should stop while its panel is hidden; the host sends the current state
     * once the plugin is ready and every change after that.
     */
    onVisibilityChange(handler: (panelId: string, visible: boolean) => void): void;
  };
  statusBar: { set(item: PluginStatusBarItem): void; clear(itemId: string): void };
  commands: {
    register(commandId: string, handler: (args?: PluginCommandArgs) => void | Promise<void>): void;
  };
  storage: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    delete(key: string): Promise<void>;
  };
  settings: { get(): Promise<PluginSettingValues> };
  onSettingsChange(handler: (settings: PluginSettingValues) => void): void;
  /**
   * Reports whether the app window is on screen. A plugin that samples the
   * machine should stop while Nest is minimized: the host sends
   * the current state once the plugin is ready and every change after that.
   */
  onWindowVisibilityChange(handler: (visible: boolean) => void): void;
  notifications: { show(title: string, body: string): void };
  net: { httpsRequest(options: PluginHttpsRequest): Promise<PluginHttpsResponse> };
  system: {
    getMetrics(): Promise<PluginSystemMetrics>;
    getProcesses(): Promise<PluginSystemProcesses>;
  };
  /** The live Nest sessions and the Nest processes outside them (`workspace:read`). */
  workspace: {
    getSessions(): Promise<PluginWorkspaceSessions>;
  };
}

interface PluginHostBridge {
  send(message: unknown): void;
  onMessage(handler: (message: unknown) => void): () => void;
}

declare global {
  interface Window {
    __nestPluginBridge?: PluginHostBridge;
  }
}

/** Message the host sends when it starts a command on the plugin. */
interface CommandRunMessage {
  type: 'command:run';
  callId: string;
  commandId: string;
  args?: PluginCommandArgs;
}

/** Reply to one `requestId` the plugin asked for. */
interface ResponseMessage {
  type: 'response';
  requestId: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

/** Call id the host uses when the startup itself fails. */
const INIT_CALL_ID = '__init__';

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const bridge = window.__nestPluginBridge;
const pendingRequests = new Map<string, PendingRequest>();
const commandHandlers = new Map<string, (args?: PluginCommandArgs) => void | Promise<void>>();
const settingsListeners: Array<(values: PluginSettingValues) => void> = [];
const windowVisibilityListeners: Array<(visible: boolean) => void> = [];
const visibilityListeners: Array<(panelId: string, visible: boolean) => void> = [];
let requestCounter = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : String(error);
}

function send(message: unknown): void {
  bridge?.send(message);
}

/** One host request: the reply arrives as a `response` message with the same id. */
function callHost(payload: Record<string, unknown>): Promise<unknown> {
  requestCounter += 1;
  const requestId = `r${requestCounter}`;
  return new Promise<unknown>((resolve, reject) => {
    pendingRequests.set(requestId, { resolve, reject });
    send({ ...payload, requestId });
  });
}

function createApi(extensionId: string): PluginApi {
  return {
    apiVersion: 1,
    extensionId,
    panels: {
      set(panelId: string, nodes: unknown[]): void {
        send({ type: 'panel:set', panelId, nodes });
      },
      onVisibilityChange(handler: (panelId: string, visible: boolean) => void): void {
        visibilityListeners.push(handler);
      },
    },
    statusBar: {
      set(item: PluginStatusBarItem): void {
        send({
          type: 'statusBar:set',
          itemId: item.id,
          text: item.text,
          ...(item.tooltip === undefined ? {} : { tooltip: item.tooltip }),
          ...(item.command === undefined ? {} : { command: item.command }),
          ...(item.panel === undefined ? {} : { panel: item.panel }),
          ...(item.tone === undefined ? {} : { tone: item.tone }),
        });
      },
      clear(itemId: string): void {
        send({ type: 'statusBar:clear', itemId });
      },
    },
    commands: {
      register(
        commandId: string,
        handler: (args?: PluginCommandArgs) => void | Promise<void>,
      ): void {
        commandHandlers.set(commandId, handler);
      },
    },
    storage: {
      get(key: string): Promise<unknown> {
        return callHost({ type: 'storage:get', key });
      },
      async set(key: string, value: unknown): Promise<void> {
        await callHost({ type: 'storage:set', key, value });
      },
      async delete(key: string): Promise<void> {
        await callHost({ type: 'storage:delete', key });
      },
    },
    settings: {
      async get(): Promise<PluginSettingValues> {
        const values = await callHost({ type: 'settings:get' });
        return isRecord(values) ? (values as PluginSettingValues) : {};
      },
    },
    onSettingsChange(handler: (settings: PluginSettingValues) => void): void {
      settingsListeners.push(handler);
    },
    onWindowVisibilityChange(handler: (visible: boolean) => void): void {
      windowVisibilityListeners.push(handler);
    },
    notifications: {
      show(title: string, body: string): void {
        send({ type: 'notifications:show', title, body });
      },
    },
    net: {
      async httpsRequest(options: PluginHttpsRequest): Promise<PluginHttpsResponse> {
        const result = await callHost({ type: 'net:https', ...options });
        if (!isRecord(result)) return { status: 0, text: '' };
        return {
          status: typeof result.status === 'number' ? result.status : 0,
          text: typeof result.text === 'string' ? result.text : '',
        };
      },
    },
    system: {
      async getMetrics(): Promise<PluginSystemMetrics> {
        return (await callHost({ type: 'system:metrics' })) as PluginSystemMetrics;
      },
      async getProcesses(): Promise<PluginSystemProcesses> {
        return (await callHost({ type: 'system:processes' })) as PluginSystemProcesses;
      },
    },
    workspace: {
      async getSessions(): Promise<PluginWorkspaceSessions> {
        return (await callHost({ type: 'workspace:sessions' })) as PluginWorkspaceSessions;
      },
    },
  };
}

/** Runs the bundle, awaits `activate`, then reports readiness to the host. */
async function activate(extensionId: string, code: string): Promise<void> {
  const api = createApi(extensionId);
  const pluginModule: { exports: { activate?: (nest: PluginApi) => unknown } } = { exports: {} };
  const factory = new Function('module', 'exports', 'nest', code) as (
    module: unknown,
    exports: unknown,
    nest: PluginApi,
  ) => void;
  factory(pluginModule, pluginModule.exports, api);

  const activateFn = pluginModule.exports.activate;
  if (typeof activateFn === 'function') await activateFn.call(pluginModule.exports, api);
  send({ type: 'ready' });
}

async function handleInit(message: Record<string, unknown>): Promise<void> {
  const extensionId = typeof message.extensionId === 'string' ? message.extensionId : '';
  const code = typeof message.code === 'string' ? message.code : '';
  try {
    await activate(extensionId, code);
  } catch (error) {
    // `PluginHostToMainMessageSchema` has no `init:error`, so a failed startup
    // reports itself as the completion of the reserved `__init__` call.
    send({ type: 'command:done', callId: INIT_CALL_ID, error: errorMessage(error) });
  }
}

function handleResponse(message: ResponseMessage): void {
  const pending = pendingRequests.get(message.requestId);
  if (!pending) return;
  pendingRequests.delete(message.requestId);
  if (message.ok) pending.resolve(message.data);
  else pending.reject(new Error(message.error ?? 'Plugin request failed'));
}

async function handleCommandRun(message: CommandRunMessage): Promise<void> {
  const handler = commandHandlers.get(message.commandId);
  if (!handler) {
    send({
      type: 'command:done',
      callId: message.callId,
      error: `Unknown command: ${message.commandId}`,
    });
    return;
  }
  try {
    await handler(message.args);
    send({ type: 'command:done', callId: message.callId });
  } catch (error) {
    send({ type: 'command:done', callId: message.callId, error: errorMessage(error) });
  }
}

function handleSettingsChanged(message: Record<string, unknown>): void {
  const values = isRecord(message.values) ? (message.values as PluginSettingValues) : {};
  for (const listener of settingsListeners) {
    try {
      listener(values);
    } catch {
      // One broken listener must not stop the others or the host loop.
    }
  }
}

function handleWindowVisibility(message: Record<string, unknown>): void {
  if (typeof message.visible !== 'boolean') return;
  for (const listener of windowVisibilityListeners) {
    try {
      listener(message.visible);
    } catch {
      // One broken listener must not stop the others or the host loop.
    }
  }
}

function handlePanelVisibility(message: Record<string, unknown>): void {
  if (typeof message.panelId !== 'string' || typeof message.visible !== 'boolean') return;
  for (const listener of visibilityListeners) {
    try {
      listener(message.panelId, message.visible);
    } catch {
      // One broken listener must not stop the others or the host loop.
    }
  }
}

if (!bridge) {
  console.error('Nest plugin host: the bridge is missing, the plugin cannot start.');
} else {
  bridge.onMessage((raw) => {
    if (!isRecord(raw) || typeof raw.type !== 'string') return;
    switch (raw.type) {
      case 'init':
        void handleInit(raw);
        return;
      case 'response':
        if (typeof raw.requestId === 'string') handleResponse(raw as unknown as ResponseMessage);
        return;
      case 'command:run':
        if (typeof raw.callId === 'string' && typeof raw.commandId === 'string') {
          void handleCommandRun(raw as unknown as CommandRunMessage);
        }
        return;
      case 'settings:changed':
        handleSettingsChanged(raw);
        return;
      case 'panel:visibility':
        handlePanelVisibility(raw);
        return;
      case 'host:visibility':
        handleWindowVisibility(raw);
        return;
      default:
        return;
    }
  });
}

export {};
