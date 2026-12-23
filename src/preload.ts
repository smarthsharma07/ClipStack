import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
  MonitoringStatus,
  StartupMode,
} from './main/clipboard/clipboard-types';
import { isStartupMode } from './main/clipboard/clipboard-types';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseClipboardHistoryEntry = (value: unknown): ClipboardHistoryEntry => {
  if (!isRecord(value)) {
    throw new TypeError('Invalid clipboard history response');
  }

  const { hash, type, content, lastCopiedAt, expiresAt, isPinned } = value;
  if (
    typeof hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    typeof lastCopiedAt !== 'string' ||
    (expiresAt !== null && typeof expiresAt !== 'string') ||
    typeof isPinned !== 'boolean'
  ) {
    throw new TypeError('Invalid clipboard history response');
  }

  if (type === 'text' && typeof content === 'string') {
    return {
      hash,
      type,
      content,
      lastCopiedAt,
      expiresAt,
      isPinned,
    };
  }

  if (type === 'image' && content === null) {
    return {
      hash,
      type,
      content,
      lastCopiedAt,
      expiresAt,
      isPinned,
    };
  }

  throw new TypeError('Invalid clipboard history response');
};

const parseMonitoringStatus = (value: unknown): MonitoringStatus => {
  if (!isRecord(value) || typeof value.isPaused !== 'boolean') {
    throw new TypeError('Invalid monitoring status response');
  }

  if (!value.isPaused && value.reason === null) {
    return { isPaused: false, reason: null };
  }

  if (
    value.isPaused &&
    (value.reason === 'user' ||
      value.reason === 'system-locked' ||
      value.reason === 'semi-auto')
  ) {
    return { isPaused: true, reason: value.reason };
  }

  throw new TypeError('Invalid monitoring status response');
};

const clipStackApi: Window['clipStack'] = {
  async getElectronVersion(): Promise<string> {
    const version: unknown = await ipcRenderer.invoke(
      'app:get-electron-version',
    );

    if (typeof version !== 'string' || version.length === 0) {
      throw new TypeError('Invalid Electron version response');
    }

    return version;
  },
  async getHistory(
    filters: ClipboardHistoryFilters,
  ): Promise<ClipboardHistoryEntry[]> {
    const result: unknown = await ipcRenderer.invoke(
      'clipboard:get-history',
      filters,
    );

    if (!Array.isArray(result)) {
      throw new TypeError('Invalid clipboard history response');
    }

    return result.map(parseClipboardHistoryEntry);
  },
  async setPinned(hash: string, isPinned: boolean): Promise<void> {
    await ipcRenderer.invoke('clipboard:set-pinned', hash, isPinned);
  },
  async deleteHistoryItem(hash: string): Promise<void> {
    await ipcRenderer.invoke('clipboard:delete-item', hash);
  },
  async restoreToClipboard(hash: string): Promise<void> {
    await ipcRenderer.invoke('clipboard:restore-item', hash);
  },
  async getStartupMode(): Promise<StartupMode> {
    const mode: unknown = await ipcRenderer.invoke('app:get-startup-mode');
    if (!isStartupMode(mode)) {
      throw new TypeError('Invalid startup preference response');
    }
    return mode;
  },
  async setStartupMode(mode: StartupMode): Promise<void> {
    const result: unknown = await ipcRenderer.invoke(
      'app:set-startup-mode',
      mode,
    );
    if (!isStartupMode(result)) {
      throw new TypeError('Invalid startup preference response');
    }
  },
  async getMonitoringStatus(): Promise<MonitoringStatus> {
    return parseMonitoringStatus(
      await ipcRenderer.invoke('monitoring:get-status'),
    );
  },
  async setMonitoringPaused(isPaused: boolean): Promise<MonitoringStatus> {
    if (typeof isPaused !== 'boolean') {
      throw new TypeError('Invalid monitoring pause state');
    }
    return parseMonitoringStatus(
      await ipcRenderer.invoke('monitoring:set-paused', isPaused),
    );
  },
  onMonitoringStatusChanged(
    listener: (status: MonitoringStatus) => void,
  ): () => void {
    const handler = (_event: IpcRendererEvent, value: unknown) => {
      listener(parseMonitoringStatus(value));
    };
    ipcRenderer.on('monitoring:status-changed', handler);
    return () =>
      ipcRenderer.removeListener('monitoring:status-changed', handler);
  },
  onPanelHighlight(listener: () => void): () => void {
    const handler = () => listener();
    ipcRenderer.on('panel:highlight', handler);
    return () => ipcRenderer.removeListener('panel:highlight', handler);
  },
  async closePanel(): Promise<void> {
    await ipcRenderer.invoke('panel:close');
  },
};

contextBridge.exposeInMainWorld('clipStack', clipStackApi);
