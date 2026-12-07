import { contextBridge, ipcRenderer, webUtils } from 'electron';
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

// Links to files clicked outside the app (the link itself is fetched with takeLink).
contextBridge.exposeInMainWorld('minivaultLink', {
  on(cb: () => void) {
    const listener = () => cb();
    ipcRenderer.on('mv:link', listener);
    return () => ipcRenderer.removeListener('mv:link', listener);
  },
});

// Files dropped on the window: their full paths (Electron no longer puts them on File objects).
contextBridge.exposeInMainWorld('minivaultFiles', {
  pathFor(file: File) {
    return webUtils.getPathForFile(file);
  },
});
