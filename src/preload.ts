import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
  MonitoringStatus,
  StartupMode,
} from './main/clipboard/clipboard-types';
import { isStartupMode } from './main/clipboard/clipboard-types';
import type {
  CleanupPreview,
  CleanupPreviewEntry,
  CleanupResult,
  QuotaUpdateResult,
  StorageStatistics,
} from './main/storage/storage-types';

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
      value.reason === 'semi-auto' ||
      value.reason === 'storage-pressure')
  ) {
    return { isPaused: true, reason: value.reason };
  }

  throw new TypeError('Invalid monitoring status response');
};

const readNonNegativeInteger = (value: unknown, label: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`Invalid ${label} response`);
  }
  return value;
};

const parseStorageStatistics = (value: unknown): StorageStatistics => {
  if (!isRecord(value)) {
    throw new TypeError('Invalid storage statistics response');
  }
  const state = value.state;
  if (state !== 'normal' && state !== 'emergency' && state !== 'critical') {
    throw new TypeError('Invalid storage statistics response');
  }
  return {
    totalBytes: readNonNegativeInteger(value.totalBytes, 'storage usage'),
    databaseBytes: readNonNegativeInteger(
      value.databaseBytes,
      'database usage',
    ),
    imageBytes: readNonNegativeInteger(value.imageBytes, 'image usage'),
    normalQuotaBytes: readNonNegativeInteger(
      value.normalQuotaBytes,
      'storage quota',
    ),
    emergencyBufferBytes: readNonNegativeInteger(
      value.emergencyBufferBytes,
      'emergency buffer usage',
    ),
    emergencyBufferCapacityBytes: readNonNegativeInteger(
      value.emergencyBufferCapacityBytes,
      'emergency buffer capacity',
    ),
    recoveryThresholdBytes: readNonNegativeInteger(
      value.recoveryThresholdBytes,
      'storage recovery threshold',
    ),
    criticalThresholdBytes: readNonNegativeInteger(
      value.criticalThresholdBytes,
      'storage critical threshold',
    ),
    state,
  };
};

const parseCleanupPreviewEntry = (value: unknown): CleanupPreviewEntry => {
  if (!isRecord(value) || (value.type !== 'text' && value.type !== 'image')) {
    throw new TypeError('Invalid storage cleanup preview response');
  }
  const { hash, lastCopiedAt } = value;
  if (
    typeof hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    typeof lastCopiedAt !== 'string'
  ) {
    throw new TypeError('Invalid storage cleanup preview response');
  }
  return {
    hash,
    type: value.type,
    lastCopiedAt,
    imageBytes: readNonNegativeInteger(value.imageBytes, 'cleanup image size'),
  };
};

const parseCleanupPreview = (value: unknown): CleanupPreview => {
  if (
    !isRecord(value) ||
    !Array.isArray(value.eligibleEntries) ||
    !Array.isArray(value.selectedEntries)
  ) {
    throw new TypeError('Invalid storage cleanup preview response');
  }
  return {
    currentUsageBytes: readNonNegativeInteger(
      value.currentUsageBytes,
      'storage usage',
    ),
    targetUsageBytes: readNonNegativeInteger(
      value.targetUsageBytes,
      'storage cleanup target',
    ),
    eligibleEntries: value.eligibleEntries.map(parseCleanupPreviewEntry),
    selectedEntries: value.selectedEntries.map(parseCleanupPreviewEntry),
    estimatedImageBytesFreed: readNonNegativeInteger(
      value.estimatedImageBytesFreed,
      'estimated cleanup size',
    ),
    projectedUsageBytes: readNonNegativeInteger(
      value.projectedUsageBytes,
      'projected storage usage',
    ),
  };
};

const parseQuotaUpdateResult = (value: unknown): QuotaUpdateResult => {
  if (!isRecord(value) || typeof value.requiresCleanup !== 'boolean') {
    throw new TypeError('Invalid storage quota update response');
  }
  const result: QuotaUpdateResult = {
    previousQuotaBytes: readNonNegativeInteger(
      value.previousQuotaBytes,
      'previous storage quota',
    ),
    proposedQuotaBytes: readNonNegativeInteger(
      value.proposedQuotaBytes,
      'proposed storage quota',
    ),
    currentUsageBytes: readNonNegativeInteger(
      value.currentUsageBytes,
      'storage usage',
    ),
    requiresCleanup: value.requiresCleanup,
  };
  if (value.cleanupPreview !== undefined) {
    result.cleanupPreview = parseCleanupPreview(value.cleanupPreview);
  }
  return result;
};

const parseCleanupResult = (value: unknown): CleanupResult => {
  if (!isRecord(value)) {
    throw new TypeError('Invalid storage cleanup response');
  }
  return {
    deletedCount: readNonNegativeInteger(value.deletedCount, 'deleted count'),
    statistics: parseStorageStatistics(value.statistics),
  };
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
  async getAppVersion(): Promise<string> {
    const version: unknown = await ipcRenderer.invoke('app:get-version');

    if (typeof version !== 'string' || version.length === 0) {
      throw new TypeError('Invalid application version response');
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
  async getImagePreview(hash: string): Promise<Uint8Array> {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new TypeError('Invalid clipboard image hash');
    }
    const result: unknown = await ipcRenderer.invoke(
      'clipboard:get-image-preview',
      hash,
    );
    if (!(result instanceof Uint8Array) || result.byteLength === 0) {
      throw new TypeError('Invalid clipboard image preview response');
    }
    return new Uint8Array(result);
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
  async getStorageStatistics(): Promise<StorageStatistics> {
    return parseStorageStatistics(
      await ipcRenderer.invoke('storage:get-statistics'),
    );
  },
  async setStorageQuota(bytes: number): Promise<QuotaUpdateResult> {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new TypeError('Invalid storage quota');
    }
    return parseQuotaUpdateResult(
      await ipcRenderer.invoke('storage:set-quota', bytes),
    );
  },
  async previewStorageCleanup(
    targetUsageBytes?: number,
  ): Promise<CleanupPreview> {
    if (
      targetUsageBytes !== undefined &&
      (!Number.isSafeInteger(targetUsageBytes) || targetUsageBytes < 0)
    ) {
      throw new TypeError('Invalid storage cleanup target');
    }
    return parseCleanupPreview(
      targetUsageBytes === undefined
        ? await ipcRenderer.invoke('storage:preview-cleanup')
        : await ipcRenderer.invoke('storage:preview-cleanup', targetUsageBytes),
    );
  },
  async confirmStorageCleanup(hashes: string[]): Promise<CleanupResult> {
    if (
      !Array.isArray(hashes) ||
      hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash))
    ) {
      throw new TypeError('Invalid storage cleanup selection');
    }
    return parseCleanupResult(
      await ipcRenderer.invoke('storage:confirm-cleanup', hashes),
    );
  },
  onStorageStatisticsChanged(
    listener: (statistics: StorageStatistics) => void,
  ): () => void {
    const handler = (_event: IpcRendererEvent, value: unknown) => {
      listener(parseStorageStatistics(value));
    };
    ipcRenderer.on('storage:statistics-changed', handler);
    return () =>
      ipcRenderer.removeListener('storage:statistics-changed', handler);
  },
};

contextBridge.exposeInMainWorld('clipStack', clipStackApi);
