import { contextBridge, ipcRenderer } from 'electron';

/**
 * Preload of the sandboxed plugin host window.
 *
 * The window loads one minimal document and runs one plugin bundle in it, so
 * this surface is deliberately smaller than the app preload: a single channel,
 * no `invoke`, no `process`, no `window.nest`. Everything the plugin may do
 * travels as a message the main process validates against the manifest.
 */

const PLUGIN_HOST_CHANNEL = 'nest:plugin-host';

export interface PluginHostBridge {
  send(message: unknown): void;
  onMessage(handler: (message: unknown) => void): () => void;
}

const bridge: PluginHostBridge = {
  send(message: unknown): void {
    ipcRenderer.send(PLUGIN_HOST_CHANNEL, message);
  },
  onMessage(handler: (message: unknown) => void): () => void {
    const listener = (_event: unknown, message: unknown): void => handler(message);
    ipcRenderer.on(PLUGIN_HOST_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(PLUGIN_HOST_CHANNEL, listener);
    };
  },
};

contextBridge.exposeInMainWorld('__nestPluginBridge', bridge);
