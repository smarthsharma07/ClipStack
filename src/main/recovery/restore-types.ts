// Shared restore types. This module must stay free of Node.js imports so the
// preload script can import the state list for response validation.

export const RESTORE_JOURNAL_VERSION = 1;
export const BUNDLE_MANIFEST_VERSION = 1;

export const RESTORE_STATES = [
  'prepared',
  'original_data_preserved',
  'candidate_db_installed',
  'candidate_image_dir_installed',
  'validation_successful',
  'committed',
  'rolling_back',
  'rolled_back',
  'recovery_required',
] as const;
export type RestoreState = (typeof RESTORE_STATES)[number];

export const FORWARD_STATES: readonly RestoreState[] = [
  'prepared',
  'original_data_preserved',
  'candidate_db_installed',
  'candidate_image_dir_installed',
];

export const TERMINAL_STATES: readonly RestoreState[] = [
  'committed',
  'rolled_back',
];

/**
 * Canonical step order. A journal may omit preserve-* steps for original
 * artifacts that did not exist when the restore was prepared, but it must keep
 * the remaining steps in exactly this order.
 */
export const RESTORE_STEP_IDS = [
  'preserve-db',
  'preserve-db-wal',
  'preserve-db-shm',
  'preserve-db-journal',
  'preserve-images',
  'install-db',
  'install-images',
] as const;
export type RestoreStepId = (typeof RESTORE_STEP_IDS)[number];

export const RESTORE_STEP_STATUSES = [
  'pending',
  'intent',
  'done',
  'revert-intent',
  'reverted',
] as const;
export type RestoreStepStatus = (typeof RESTORE_STEP_STATUSES)[number];

export interface FileFingerprint {
  kind: 'file';
  size: number;
  sha256: string;
}

export interface DirectoryFingerprint {
  kind: 'directory';
  entryCount: number;
  totalBytes: number;
  sha256: string;
}

export type Fingerprint = FileFingerprint | DirectoryFingerprint;

export interface RestoreStep {
  id: RestoreStepId;
  status: RestoreStepStatus;
  fingerprint: Fingerprint;
}

export const RESTORE_FAILURE_CODES = [
  'KEY_MISMATCH',
  'CANDIDATE_INVALID',
  'LAYOUT_ANOMALY',
  'JOURNAL_INCONSISTENT',
  'VALIDATION_FAILED',
  'FILESYSTEM_ERROR',
] as const;
export type RestoreFailureCode = (typeof RESTORE_FAILURE_CODES)[number];

export interface RestoreFailure {
  code: RestoreFailureCode;
  message: string;
}

export interface RestoreJournal {
  version: typeof RESTORE_JOURNAL_VERSION;
  operationId: string;
  state: RestoreState;
  createdAt: string;
  updatedAt: string;
  /** HMAC-SHA256 of a fixed context string under the storage key. */
  keyFingerprint: string;
  schemaVersion: number;
  steps: RestoreStep[];
  failure: RestoreFailure | null;
}

export interface BundleManifest {
  version: typeof BUNDLE_MANIFEST_VERSION;
  operationId: string;
  keyFingerprint: string;
  schemaVersion: number;
  database: FileFingerprint;
  images: DirectoryFingerprint;
}

export const isRestoreState = (value: unknown): value is RestoreState =>
  typeof value === 'string' &&
  (RESTORE_STATES as readonly string[]).includes(value);

export const stepFingerprintKind = (id: RestoreStepId): Fingerprint['kind'] =>
  id === 'preserve-images' || id === 'install-images' ? 'directory' : 'file';

export const isPreserveStep = (id: RestoreStepId): boolean =>
  id.startsWith('preserve-');
