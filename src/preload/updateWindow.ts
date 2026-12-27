import { contextBridge, ipcRenderer } from 'electron'
import {
  UPDATE_WINDOW_CHANNELS,
  type UpdateWindowBridge,
  type UpdateWindowEvent
} from '@shared/updatePrompt'

const bridge: UpdateWindowBridge = {
  getInfo: () => ipcRenderer.invoke(UPDATE_WINDOW_CHANNELS.getInfo),
  updateNow: () => ipcRenderer.invoke(UPDATE_WINDOW_CHANNELS.updateNow),
  remindLater: () => ipcRenderer.invoke(UPDATE_WINDOW_CHANNELS.remindLater),
  skipVersion: () => ipcRenderer.invoke(UPDATE_WINDOW_CHANNELS.skipVersion),
  onEvent: (listener) => {
    const handler = (_event: unknown, payload: UpdateWindowEvent) => listener(payload)
    ipcRenderer.on(UPDATE_WINDOW_CHANNELS.event, handler)
    return () => ipcRenderer.removeListener(UPDATE_WINDOW_CHANNELS.event, handler)
  }
}

try {
  contextBridge.exposeInMainWorld('updateWindow', bridge)
} catch (error) {
  console.error('[update-window preload] failed to expose bridge', error)
}
