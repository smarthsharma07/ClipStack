/// <reference types="@electron-forge/plugin-vite/forge-vite-env" />

import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
  MonitoringStatus,
  StartupMode,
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
      getStartupMode: () => Promise<StartupMode>;
      setStartupMode: (mode: StartupMode) => Promise<void>;
      getMonitoringStatus: () => Promise<MonitoringStatus>;
      setMonitoringPaused: (isPaused: boolean) => Promise<MonitoringStatus>;
      onMonitoringStatusChanged: (
        listener: (status: MonitoringStatus) => void,
      ) => () => void;
      onPanelHighlight: (listener: () => void) => () => void;
      closePanel: () => Promise<void>;
    };
  }
}
