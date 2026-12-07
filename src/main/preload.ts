import { contextBridge, ipcRenderer } from 'electron';
import { API_METHODS } from '../shared/api.ts';

const api = Object.fromEntries(API_METHODS.map((m) => [m, (...args: unknown[]) => ipcRenderer.invoke(`mv:${m}`, ...args)]));
contextBridge.exposeInMainWorld('minivault', api);

// Commands from the menu bar (macOS). Returns a function that stops listening.
contextBridge.exposeInMainWorld('minivaultMenu', {
  on(cb: (command: string) => void) {
    const listener = (_e: unknown, command: string) => cb(command);
    ipcRenderer.on('mv:menu', listener);
    return () => ipcRenderer.removeListener('mv:menu', listener);
  },
});
