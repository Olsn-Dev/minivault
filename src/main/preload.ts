import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('minivault', {
  versions: () => ipcRenderer.invoke('versions'),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setLanguage: (lang: string) => ipcRenderer.invoke('settings:setLanguage', lang),
});
