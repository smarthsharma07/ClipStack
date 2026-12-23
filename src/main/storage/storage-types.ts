export type StorageState = 'normal' | 'emergency' | 'critical';

export const MEGABYTE = 1_000_000;
export const DEFAULT_NORMAL_QUOTA_BYTES = 1_000 * MEGABYTE;
export const EMERGENCY_BUFFER_CAPACITY_BYTES = 200 * MEGABYTE;
export const DEFAULT_RECOVERY_THRESHOLD_BYTES = 900 * MEGABYTE;
export const MIN_NORMAL_QUOTA_BYTES = MEGABYTE;
export const MAX_NORMAL_QUOTA_BYTES = 1_000_000 * MEGABYTE;

export interface StorageStatistics {
  totalBytes: number;
  databaseBytes: number;
  imageBytes: number;
  normalQuotaBytes: number;
  emergencyBufferBytes: number;
  emergencyBufferCapacityBytes: number;
  recoveryThresholdBytes: number;
  criticalThresholdBytes: number;
  state: StorageState;
}

export interface CleanupPreviewEntry {
  hash: string;
  type: 'text' | 'image';
  lastCopiedAt: string;
  imageBytes: number;
}

export interface CleanupPreview {
  currentUsageBytes: number;
  targetUsageBytes: number;
  eligibleEntries: CleanupPreviewEntry[];
  selectedEntries: CleanupPreviewEntry[];
  estimatedImageBytesFreed: number;
  projectedUsageBytes: number;
}

export interface CleanupResult {
  deletedCount: number;
  statistics: StorageStatistics;
}

export interface QuotaUpdateResult {
  previousQuotaBytes: number;
  proposedQuotaBytes: number;
  currentUsageBytes: number;
  requiresCleanup: boolean;
  cleanupPreview?: CleanupPreview;
}
