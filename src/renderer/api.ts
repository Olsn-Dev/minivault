import type { MenuCommand, MiniVaultApi } from '../shared/api.ts';

declare global {
  interface Window {
    minivault: MiniVaultApi;
    minivaultMenu?: { on(cb: (command: MenuCommand) => void): () => void };
  }
}

export const mv: MiniVaultApi = window.minivault;

/** Listens to the menu bar (macOS only; elsewhere nothing happens). */
export function onMenu(cb: (command: MenuCommand) => void): () => void {
  return window.minivaultMenu?.on(cb) ?? (() => {});
}
