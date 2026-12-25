export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_INTERVAL_MS = 12 * 60 * 60 * 1000;
export const MAX_RETAINED_BACKUPS = 5;

export type BackupProtectionMode =
  | 'local-key'
  | 'portable'
  | 'password'
  | 'recovery-key';

export interface BackupTextRecord {
  hash: string;
  type: 'text';
  content: string;
  lastCopiedAt: string;
  expiresAt: null;
  isPinned: true;
}

export interface BackupImageRecord {
  hash: string;
  type: 'image';
  contentBase64: string;
  lastCopiedAt: string;
  expiresAt: null;
  isPinned: true;
}

export type BackupItemRecord = BackupTextRecord | BackupImageRecord;

export interface BackupPayloadV1 {
  version: typeof BACKUP_FORMAT_VERSION;
  backupId: string;
  createdAt: string;
  scope: 'pinned-only';
  schemaVersion: number;
  itemCount: number;
  payloadSha256: string;
  items: BackupItemRecord[];
}

export interface BackupSummary {
  backupId: string;
  filename: string;
  createdAt: string;
  sizeBytes: number;
  itemCount: number;
  verified: boolean;
}

export interface BackupVerificationResult {
  verified: boolean;
  backupId: string;
  createdAt: string;
  protectionMode: BackupProtectionMode;
  schemaVersion: number;
  itemCount: number;
  imageCount: number;
}

export interface PortableExportResult {
  canceled: boolean;
  filename: string | null;
  backupId: string | null;
  itemCount: number;
  recoveryKey?: string;
}

export interface BackupRestoreResult {
  canceled: boolean;
  restored: boolean;
  enteredRecoveryMode: boolean;
  operationId: string | null;
  itemCount: number;
  error?: string;
}
