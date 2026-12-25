/// <reference types="@electron-forge/plugin-vite/forge-vite-env" />

import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
  MonitoringStatus,
  StartupMode,
} from './main/clipboard/clipboard-types';
import type {
  CleanupPreview,
  CleanupResult,
  QuotaUpdateResult,
  StorageStatistics,
} from './main/storage/storage-types';
import type { RecoveryModeStatus } from './main/recovery/startup-recovery';
import type {
  BackupRestoreResult,
  BackupSummary,
  BackupVerificationResult,
  PortableExportResult,
} from './main/backup/backup-types';

export {};

declare global {
  interface Window {
    clipStack: {
      getElectronVersion: () => Promise<string>;
      getAppVersion: () => Promise<string>;
      getHistory: (
        filters: ClipboardHistoryFilters,
      ) => Promise<ClipboardHistoryEntry[]>;
      getImagePreview: (hash: string) => Promise<Uint8Array>;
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
      getStorageStatistics: () => Promise<StorageStatistics>;
      setStorageQuota: (bytes: number) => Promise<QuotaUpdateResult>;
      previewStorageCleanup: (
        targetUsageBytes?: number,
      ) => Promise<CleanupPreview>;
      confirmStorageCleanup: (hashes: string[]) => Promise<CleanupResult>;
      onStorageStatisticsChanged: (
        listener: (statistics: StorageStatistics) => void,
      ) => () => void;
      getRecoveryStatus: () => Promise<RecoveryModeStatus | null>;
      retryRecoveryStartup: () => Promise<RecoveryModeStatus | null>;
      listBackups: () => Promise<BackupSummary[]>;
      createBackupNow: () => Promise<BackupSummary>;
      verifyAutomaticBackup: (
        backupId: string,
      ) => Promise<BackupVerificationResult>;
      exportBackupWithPassword: (
        password: string,
      ) => Promise<PortableExportResult>;
      exportBackupWithRecoveryKey: () => Promise<PortableExportResult>;
      restoreAutomaticBackup: (
        backupId: string,
      ) => Promise<BackupRestoreResult>;
      restorePortableBackup: (
        mode: 'password' | 'recovery-key',
        secret: string,
      ) => Promise<BackupRestoreResult>;
    };
  }
}
