import type { MenuCommand, MiniVaultApi } from '../shared/api.ts';

declare global {
  interface Window {
    minivault: MiniVaultApi;
    minivaultMenu?: { on(cb: (command: MenuCommand) => void): () => void };
    minivaultLink?: { on(cb: () => void): () => void };
    minivaultFiles?: { pathFor(file: File): string };
    /** v2: a URL the window can load a vault PDF from directly (no base64 through the API). */
    minivaultPdf?: { url(path: string): string };
  }
}

export const mv: MiniVaultApi = window.minivault;

/** Listens to the menu bar (macOS only; elsewhere nothing happens). */
export function onMenu(cb: (command: MenuCommand) => void): () => void {
  return window.minivaultMenu?.on(cb) ?? (() => {});
}

/** Called when a link to a file was clicked outside the app (fetch it with mv.takeLink). */
export function onLink(cb: () => void): () => void {
  return window.minivaultLink?.on(cb) ?? (() => {});
}

/** Full paths of files dropped on the window. */
export function droppedPaths(list: FileList): string[] {
  const out: string[] = [];
  for (const f of Array.from(list)) {
    const p = window.minivaultFiles?.pathFor(f);
    if (p) out.push(p);
  }
  return out;
}
