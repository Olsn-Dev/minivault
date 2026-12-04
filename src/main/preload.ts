import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('minivault', {
  versions: () => ipcRenderer.invoke('versions'),
});
