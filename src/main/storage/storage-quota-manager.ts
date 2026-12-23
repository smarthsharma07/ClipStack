import type { ClipboardStore } from '../clipboard/clipboard-store';
import type { NewClipboardItem } from '../clipboard/clipboard-types';
import type { MonitoringLifecycle } from '../lifecycle';
import type { PersistentClipboardStore } from '../clipboard/persistent-clipboard-store';
import type { AppSettings } from '../app-settings';
import {
  EMERGENCY_BUFFER_CAPACITY_BYTES,
  MIN_NORMAL_QUOTA_BYTES,
  MAX_NORMAL_QUOTA_BYTES,
} from './storage-types';
import type {
  CleanupPreview,
  CleanupResult,
  QuotaUpdateResult,
  StorageState,
  StorageStatistics,
} from './storage-types';

const STORAGE_CHECK_INTERVAL_MS = 10_000;

interface StorageManagerStore
  extends
    ClipboardStore,
    Pick<
      PersistentClipboardStore,
      | 'getManagedStorageUsage'
      | 'previewTemporaryCleanup'
      | 'deleteTemporaryEntries'
    > {}

interface StorageManagerSettings extends Pick<
  AppSettings,
  'getNormalQuotaBytes' | 'setNormalQuotaBytes' | 'getRecoveryThresholdBytes'
> {}

interface StorageQuotaManagerOptions {
  store: StorageManagerStore;
  settings: StorageManagerSettings;
  monitoring: Pick<MonitoringLifecycle, 'setStoragePressure'>;
  notify?: (state: Exclude<StorageState, 'normal'>) => void;
  onStatistics?: (statistics: StorageStatistics) => void;
  onError?: (error: unknown) => void;
}

export class StorageQuotaManager {
  private readonly store: StorageManagerStore;
  private readonly settings: StorageManagerSettings;
  private readonly monitoring: Pick<MonitoringLifecycle, 'setStoragePressure'>;
  private readonly notify: (state: Exclude<StorageState, 'normal'>) => void;
  private readonly onStatistics: (statistics: StorageStatistics) => void;
  private readonly onError: (error: unknown) => void;
  private interval: ReturnType<typeof setInterval> | null = null;
  private currentState: StorageState | null = null;
  private storagePressure = false;
  private refreshQueue: Promise<void> = Promise.resolve();

  constructor(options: StorageQuotaManagerOptions) {
    this.store = options.store;
    this.settings = options.settings;
    this.monitoring = options.monitoring;
    this.notify = options.notify ?? (() => {});
    this.onStatistics = options.onStatistics ?? (() => {});
    this.onError =
      options.onError ??
      ((error) => console.error('Storage quota check failed', error));
  }

  async start(): Promise<void> {
    if (this.interval) {
      return;
    }
    await this.refresh();
    this.interval = setInterval(() => {
      void this.refresh().catch(this.onError);
    }, STORAGE_CHECK_INTERVAL_MS);
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  async getStatistics(): Promise<StorageStatistics> {
    return this.refresh();
  }

  async setNormalQuota(bytes: number): Promise<QuotaUpdateResult> {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < MIN_NORMAL_QUOTA_BYTES ||
      bytes > MAX_NORMAL_QUOTA_BYTES
    ) {
      throw new TypeError('Storage quota is outside the supported range');
    }

    const previousQuotaBytes = this.settings.getNormalQuotaBytes();
    await this.settings.setNormalQuotaBytes(bytes);
    const statistics = await this.refresh();
    const requiresCleanup = statistics.totalBytes > bytes;
    const result: QuotaUpdateResult = {
      previousQuotaBytes,
      proposedQuotaBytes: bytes,
      currentUsageBytes: statistics.totalBytes,
      requiresCleanup,
    };
    if (requiresCleanup) {
      result.cleanupPreview = await this.previewCleanup(bytes);
    }
    return result;
  }

  async previewCleanup(targetUsageBytes?: number): Promise<CleanupPreview> {
    const statistics = await this.refresh();
    const target = targetUsageBytes ?? statistics.recoveryThresholdBytes;
    if (!Number.isSafeInteger(target) || target < 0) {
      throw new TypeError('Invalid storage cleanup target');
    }

    const eligibleEntries = await this.store.previewTemporaryCleanup();
    const selectedEntries = [];
    let estimatedImageBytesFreed = 0;
    let projectedUsageBytes = statistics.totalBytes;

    for (const entry of eligibleEntries) {
      if (projectedUsageBytes <= target) {
        break;
      }
      selectedEntries.push(entry);
      estimatedImageBytesFreed += entry.imageBytes;
      projectedUsageBytes = Math.max(
        0,
        statistics.totalBytes - estimatedImageBytesFreed,
      );
    }

    return {
      currentUsageBytes: statistics.totalBytes,
      targetUsageBytes: target,
      eligibleEntries,
      selectedEntries,
      estimatedImageBytesFreed,
      projectedUsageBytes,
    };
  }

  async confirmCleanup(hashes: readonly string[]): Promise<CleanupResult> {
    if (
      !Array.isArray(hashes) ||
      hashes.length > 100_000 ||
      hashes.some((hash) => typeof hash !== 'string') ||
      new Set(hashes).size !== hashes.length
    ) {
      throw new TypeError('Invalid storage cleanup selection');
    }

    const deletedCount = await this.store.deleteTemporaryEntries(hashes);
    const statistics = await this.refresh();
    return { deletedCount, statistics };
  }

  createMonitorStore(): ClipboardStore {
    return {
      findByHash: (hash) => this.store.findByHash(hash),
      updateLastCopiedAt: (hash, timestamp) =>
        this.store.updateLastCopiedAt(hash, timestamp),
      insert: async (item: NewClipboardItem) => {
        const beforeInsert = await this.refresh();
        if (beforeInsert.state === 'critical') {
          throw new Error('Clipboard capture paused due to storage pressure');
        }
        await this.store.insert(item);
        await this.refresh();
      },
    };
  }

  private async refresh(): Promise<StorageStatistics> {
    const operation = this.refreshQueue.then(() => this.calculateStatistics());
    this.refreshQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private async calculateStatistics(): Promise<StorageStatistics> {
    const usage = await this.store.getManagedStorageUsage();
    const normalQuotaBytes = this.settings.getNormalQuotaBytes();
    const criticalThresholdBytes =
      normalQuotaBytes + EMERGENCY_BUFFER_CAPACITY_BYTES;
    const recoveryThresholdBytes = Math.min(
      this.settings.getRecoveryThresholdBytes(),
      criticalThresholdBytes - 1,
    );
    const totalBytes = usage.databaseBytes + usage.imageBytes;
    const state: StorageState =
      totalBytes >= criticalThresholdBytes
        ? 'critical'
        : totalBytes >= normalQuotaBytes
          ? 'emergency'
          : 'normal';

    if (this.storagePressure) {
      if (totalBytes < recoveryThresholdBytes) {
        this.storagePressure = false;
      }
    } else if (totalBytes >= criticalThresholdBytes) {
      this.storagePressure = true;
    }
    this.monitoring.setStoragePressure(this.storagePressure);

    const statistics: StorageStatistics = {
      totalBytes,
      databaseBytes: usage.databaseBytes,
      imageBytes: usage.imageBytes,
      normalQuotaBytes,
      emergencyBufferBytes: Math.max(0, totalBytes - normalQuotaBytes),
      emergencyBufferCapacityBytes: EMERGENCY_BUFFER_CAPACITY_BYTES,
      recoveryThresholdBytes,
      criticalThresholdBytes,
      state,
    };

    if (state !== this.currentState) {
      if (
        state === 'critical' ||
        (state === 'emergency' &&
          (this.currentState === null || this.currentState === 'normal'))
      ) {
        this.notify(state);
      }
      this.currentState = state;
    }
    this.onStatistics(statistics);
    return statistics;
  }
}
