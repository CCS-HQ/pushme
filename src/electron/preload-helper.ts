export const ELECTRON_PRELOAD_SNIPPET = `import { contextBridge, ipcRenderer } from 'electron';
if (process.env.PUSHME_CDP_PORT || process.env.NODE_ENV === 'test') {
  contextBridge.exposeInMainWorld('__PUSHME_ELECTRON_IPC__', {
    invoke: (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args),
  });
}`;

export function exposePushmeElectronIpc(
  contextBridge: { exposeInMainWorld: (apiKey: string, api: unknown) => void },
  ipcRenderer: { invoke: (channel: string, ...args: unknown[]) => Promise<unknown> }
): void {
  contextBridge.exposeInMainWorld('__PUSHME_ELECTRON_IPC__', {
    invoke: (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args),
  });
}
