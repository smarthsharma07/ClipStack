import { contextBridge, ipcRenderer } from 'electron';
import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
} from './main/clipboard/clipboard-types';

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
};

contextBridge.exposeInMainWorld('clipStack', clipStackApi);
