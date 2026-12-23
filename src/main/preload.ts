import { contextBridge, ipcRenderer } from 'electron';
import type { AppState, Bridge } from '../shared/api.js';

const bridge: Bridge = {
  call: (command, input) => ipcRenderer.invoke('command', command, input),
  onState(listener) {
    const handler = (_e: unknown, state: AppState) => listener(state);
    ipcRenderer.on('state', handler);
    return () => ipcRenderer.removeListener('state', handler);
  },
};
contextBridge.exposeInMainWorld('alert2trade', bridge);
