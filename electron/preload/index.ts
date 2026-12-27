import { contextBridge, ipcRenderer } from 'electron'
import { createPreloadApi, type PreloadIpc } from './api'

/** Electron's ipcRenderer, shaped as the preload API expects. */
const ipc: PreloadIpc = {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  send: (channel, ...args) => ipcRenderer.send(channel, ...args),
  on: (channel, listener) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload)
    ipcRenderer.on(channel, handler)
    return () => ipcRenderer.removeListener(channel, handler)
  },
}

contextBridge.exposeInMainWorld('roster', createPreloadApi(ipc))
