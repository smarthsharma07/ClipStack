/// <reference types="@electron-forge/plugin-vite/forge-vite-env" />

import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
} from './main/clipboard/clipboard-types';

export {};

declare global {
  interface Window {
    clipStack: {
      getElectronVersion: () => Promise<string>;
      getHistory: (
        filters: ClipboardHistoryFilters,
      ) => Promise<ClipboardHistoryEntry[]>;
      setPinned: (hash: string, isPinned: boolean) => Promise<void>;
      deleteHistoryItem: (hash: string) => Promise<void>;
      restoreToClipboard: (hash: string) => Promise<void>;
    };
  }
}
