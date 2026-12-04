import type { MiniVaultApi } from '../shared/api.ts';

declare global {
  interface Window {
    minivault: MiniVaultApi;
  }
}

export const mv: MiniVaultApi = window.minivault;
