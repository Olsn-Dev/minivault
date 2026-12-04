import { contextBridge, ipcRenderer } from 'electron';
import { API_METHODS } from '../shared/api.ts';

const api = Object.fromEntries(API_METHODS.map((m) => [m, (...args: unknown[]) => ipcRenderer.invoke(`mv:${m}`, ...args)]));
contextBridge.exposeInMainWorld('minivault', api);
