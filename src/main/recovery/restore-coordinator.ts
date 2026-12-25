import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  DATABASE_FILENAME,
  IMAGE_DIRECTORY_NAME,
} from '../clipboard/persistent-clipboard-store';
import { IMAGE_FILENAME_PATTERN } from '../clipboard/image-file-store';
import {
  DestinationOccupiedError,
  directoryFingerprint,
  ensureDirectory,
  fileFingerprint,
  fingerprintsEqual,
  inspectEntry,
  moveWithoutReplacing,
  TransientFilesystemError,
  writeFileAtomic,
} from './restore-fs';
import type { FilesystemOptions } from './restore-fs';
import {
  createFailure,
  decodeBundleManifest,
  decodeJournal,
  forwardStateFor,
  isOperationId,
  MAX_JOURNAL_BYTES,
  MAX_MANIFEST_BYTES,
  serializeJournal,
  UntrustedDataError,
  validateStepStructure,
} from './restore-journal';
import {
  FORWARD_STATES,
  RESTORE_JOURNAL_VERSION,
  stepFingerprintKind,
  TERMINAL_STATES,
} from './restore-types';
import type {
  Fingerprint,
  RestoreFailure,
  RestoreJournal,
  RestoreState,
  RestoreStep,
  RestoreStepId,
} from './restore-types';
import {
  computeKeyFingerprint,
  StorageVerificationError,
  verifyEncryptedStorage,
} from './storage-verification';
import type { StorageVerifier } from './storage-verification';

export const RECOVERY_DIRECTORY_NAME = 'recovery';
const JOURNAL_FILENAME = 'restore-journal.json';
const STAGING_DIRECTORY_NAME = 'staging';
const ROLLBACK_DIRECTORY_NAME = 'rollback';
const ARCHIVE_DIRECTORY_NAME = 'journal-archive';
export const BUNDLE_MANIFEST_FILENAME = 'bundle-manifest.json';
const DATABASE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

type LocationId =
  | 'active-db'
  | 'active-db-wal'
  | 'active-db-shm'
  | 'active-db-journal'
  | 'active-images'
  | 'rollback-db'
  | 'rollback-db-wal'
  | 'rollback-db-shm'
  | 'rollback-db-journal'
  | 'rollback-images'
  | 'staging-db'
  | 'staging-images';

/** Step-to-location mapping lives in code; journals never contain paths. */
const STEP_LOCATIONS: Record<
  RestoreStepId,
  { from: LocationId; to: LocationId }
> = {
  'preserve-db': { from: 'active-db', to: 'rollback-db' },
  'preserve-db-wal': { from: 'active-db-wal', to: 'rollback-db-wal' },
  'preserve-db-shm': { from: 'active-db-shm', to: 'rollback-db-shm' },
  'preserve-db-journal': {
    from: 'active-db-journal',
    to: 'rollback-db-journal',
  },
  'preserve-images': { from: 'active-images', to: 'rollback-images' },
  'install-db': { from: 'staging-db', to: 'active-db' },
  'install-images': { from: 'staging-images', to: 'active-images' },
};

const ORIGINAL_ARTIFACTS: ReadonlyArray<{
  id: RestoreStepId;
  location: LocationId;
}> = [
  { id: 'preserve-db', location: 'active-db' },
  { id: 'preserve-db-wal', location: 'active-db-wal' },
  { id: 'preserve-db-shm', location: 'active-db-shm' },
  { id: 'preserve-db-journal', location: 'active-db-journal' },
  { id: 'preserve-images', location: 'active-images' },
];

const locationKind = (location: LocationId): Fingerprint['kind'] =>
  location.endsWith('-images') ? 'directory' : 'file';

export class RestorePaths {
  readonly recoveryRoot: string;
  readonly journalPath: string;
  readonly stagingRoot: string;
  readonly rollbackRoot: string;
  readonly archiveRoot: string;
  readonly activeDatabase: string;
  readonly activeImages: string;

  constructor(readonly userDataPath: string) {
    this.recoveryRoot = path.join(userDataPath, RECOVERY_DIRECTORY_NAME);
    this.journalPath = path.join(this.recoveryRoot, JOURNAL_FILENAME);
    this.stagingRoot = path.join(this.recoveryRoot, STAGING_DIRECTORY_NAME);
    this.rollbackRoot = path.join(this.recoveryRoot, ROLLBACK_DIRECTORY_NAME);
    this.archiveRoot = path.join(this.recoveryRoot, ARCHIVE_DIRECTORY_NAME);
    this.activeDatabase = path.join(userDataPath, DATABASE_FILENAME);
    this.activeImages = path.join(userDataPath, IMAGE_DIRECTORY_NAME);
  }

  stagingDirectory(operationId: string): string {
    return path.join(this.stagingRoot, assertOperationId(operationId));
  }

  rollbackDirectory(operationId: string): string {
    return path.join(this.rollbackRoot, assertOperationId(operationId));
  }

  manifestPath(operationId: string): string {
    return path.join(
      this.stagingDirectory(operationId),
      BUNDLE_MANIFEST_FILENAME,
    );
  }

  location(id: LocationId, operationId: string): string {
    const staging = () => this.stagingDirectory(operationId);
    const rollback = () => this.rollbackDirectory(operationId);
    switch (id) {
      case 'active-db':
        return this.activeDatabase;
      case 'active-db-wal':
        return `${this.activeDatabase}-wal`;
      case 'active-db-shm':
        return `${this.activeDatabase}-shm`;
      case 'active-db-journal':
        return `${this.activeDatabase}-journal`;
      case 'active-images':
        return this.activeImages;
      case 'rollback-db':
        return path.join(rollback(), DATABASE_FILENAME);
      case 'rollback-db-wal':
        return path.join(rollback(), `${DATABASE_FILENAME}-wal`);
      case 'rollback-db-shm':
        return path.join(rollback(), `${DATABASE_FILENAME}-shm`);
      case 'rollback-db-journal':
        return path.join(rollback(), `${DATABASE_FILENAME}-journal`);
      case 'rollback-images':
        return path.join(rollback(), IMAGE_DIRECTORY_NAME);
      case 'staging-db':
        return path.join(staging(), DATABASE_FILENAME);
      case 'staging-images':
        return path.join(staging(), IMAGE_DIRECTORY_NAME);
    }
  }
}

const assertOperationId = (operationId: string): string => {
  if (!isOperationId(operationId)) {
    throw new TypeError('Invalid restore operation identifier');
  }
  return operationId;
};

export type RestorePreparationCode =
  | 'INVALID_OPERATION'
  | 'RESTORE_IN_PROGRESS'
  | 'JOURNAL_INVALID'
  | 'BUNDLE_INVALID'
  | 'KEY_MISMATCH'
  | 'CANDIDATE_INVALID'
  | 'ACTIVE_STORAGE_UNSAFE'
  | 'CROSS_VOLUME';

/** Thrown before any managed data has been touched. */
export class RestorePreparationError extends Error {
  constructor(
    readonly code: RestorePreparationCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RestorePreparationError';
  }
}

/** Raised when an injected checkpoint simulates a process crash. */
export class RestoreInterruptedError extends Error {
  constructor(
    readonly checkpoint: string,
    options?: ErrorOptions,
  ) {
    super(`Restore interrupted at ${checkpoint}`, options);
    this.name = 'RestoreInterruptedError';
  }
}

class LayoutAnomalyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LayoutAnomalyError';
  }
}

export type JournalInspection =
  | { kind: 'absent' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'valid'; journal: RestoreJournal };

export type RecoveryBlockReason =
  | 'JOURNAL_INVALID'
  | 'RESTORE_HALTED'
  | 'RESTORE_INCOMPLETE'
  | 'KEY_UNAVAILABLE';

export type RecoveryResult =
  | {
      status: 'ready';
      action: 'none' | 'completed' | 'rolled-back';
      operationId: string | null;
      journalState: RestoreState | null;
      failure: RestoreFailure | null;
    }
  | {
      status: 'blocked';
      reason: RecoveryBlockReason;
      message: string;
      operationId: string | null;
      journalState: RestoreState | null;
      failure: RestoreFailure | null;
    };

export interface RestoreCoordinatorOptions extends FilesystemOptions {
  /** Failure-injection hook; throwing simulates a crash at that point. */
  checkpoint?: (label: string) => void | Promise<void>;
  verifyStorage?: StorageVerifier;
  now?: () => Date;
}

type Observation =
  | { kind: 'absent' }
  | { kind: 'present'; fingerprint: Fingerprint }
  | { kind: 'foreign'; detail: string };

type Layout = Map<LocationId, Fingerprint | null>;

/**
 * Expected layout after 0..n completed steps. Because every step is a single
 * rename between fixed locations, each prefix of the step list determines the
 * exact presence and identity of every managed location.
 */
const simulateLayouts = (steps: readonly RestoreStep[]): Layout[] => {
  const initial: Layout = new Map();
  for (const step of steps) {
    const { from } = STEP_LOCATIONS[step.id];
    if (!initial.has(from)) {
      initial.set(from, step.fingerprint);
    }
  }
  for (const step of steps) {
    const { to } = STEP_LOCATIONS[step.id];
    if (!initial.has(to)) {
      initial.set(to, null);
    }
  }
  const layouts: Layout[] = [initial];
  for (const step of steps) {
    const { from, to } = STEP_LOCATIONS[step.id];
    const previous = layouts[layouts.length - 1];
    const source = previous.get(from);
    if (
      source === null ||
      source === undefined ||
      !fingerprintsEqual(source, step.fingerprint) ||
      previous.get(to) !== null
    ) {
      throw new UntrustedDataError('Restore steps are not self-consistent');
    }
    const next: Layout = new Map(previous);
    next.set(to, source);
    next.set(from, null);
    layouts.push(next);
  }
  return layouts;
};

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class RestoreCoordinator {
  readonly paths: RestorePaths;
  private readonly options: RestoreCoordinatorOptions;
  private readonly verifyStorage: StorageVerifier;
  private readonly now: () => Date;

  constructor(userDataPath: string, options: RestoreCoordinatorOptions = {}) {
    this.paths = new RestorePaths(userDataPath);
    this.options = options;
    this.verifyStorage = options.verifyStorage ?? verifyEncryptedStorage;
    this.now = options.now ?? (() => new Date());
  }

  async inspectJournal(): Promise<JournalInspection> {
    const rootKind = await inspectEntry(this.paths.recoveryRoot);
    if (rootKind === 'absent') {
      return { kind: 'absent' };
    }
    if (rootKind !== 'directory') {
      return {
        kind: 'invalid',
        reason: `The recovery directory is not a real directory (${rootKind})`,
      };
    }
    const kind = await inspectEntry(this.paths.journalPath);
    if (kind === 'absent') {
      return { kind: 'absent' };
    }
    if (kind !== 'file') {
      return {
        kind: 'invalid',
        reason: `The restore journal is not a regular file (${kind})`,
      };
    }
    try {
      const info = await stat(this.paths.journalPath);
      if (info.size > MAX_JOURNAL_BYTES) {
        return { kind: 'invalid', reason: 'The restore journal is too large' };
      }
      const journal = decodeJournal(await readFile(this.paths.journalPath));
      simulateLayouts(journal.steps);
      return { kind: 'valid', journal };
    } catch (error) {
      return { kind: 'invalid', reason: describeError(error) };
    }
  }

  /**
   * Startup reconciliation. Never deletes data. `key` is the current storage
   * key, or null when it could not be loaded; without a key no forward work is
   * attempted (the journal is left untouched) while key-independent rollback
   * of a failed restore may still proceed.
   */
  async recover(key: Uint8Array | null): Promise<RecoveryResult> {
    const inspection = await this.inspectJournal();
    if (inspection.kind === 'absent') {
      return ready('none', null);
    }
    if (inspection.kind === 'invalid') {
      return {
        status: 'blocked',
        reason: 'JOURNAL_INVALID',
        message: inspection.reason,
        operationId: null,
        journalState: null,
        failure: null,
      };
    }
    const journal = inspection.journal;
    if (TERMINAL_STATES.includes(journal.state)) {
      return ready('none', journal);
    }
    if (
      journal.state === 'rolling_back' ||
      journal.state === 'recovery_required'
    ) {
      return this.rollback(
        journal,
        journal.failure ?? createFailure('LAYOUT_ANOMALY', 'Unknown failure'),
      );
    }
    if (key === null) {
      return blocked(
        'KEY_UNAVAILABLE',
        'The storage key is unavailable, so the interrupted restore was left untouched',
        journal,
      );
    }
    if (computeKeyFingerprint(key) !== journal.keyFingerprint) {
      return this.rollback(
        journal,
        createFailure(
          'KEY_MISMATCH',
          'The current storage key differs from the key recorded for this restore',
        ),
      );
    }
    return this.forward(journal, key);
  }

  /**
   * Validates a staged bundle and writes a `prepared` journal. Throws a
   * RestorePreparationError, without touching active storage, on any problem.
   * Callers must ensure no PersistentClipboardStore is open.
   */
  async prepareRestore(
    operationId: string,
    key: Uint8Array,
  ): Promise<RestoreJournal> {
    if (!isOperationId(operationId)) {
      throw new RestorePreparationError(
        'INVALID_OPERATION',
        'The restore operation identifier is invalid',
      );
    }
    const paths = this.paths;
    try {
      await ensureDirectory(paths.recoveryRoot);
    } catch (error) {
      throw new RestorePreparationError(
        'ACTIVE_STORAGE_UNSAFE',
        describeError(error),
      );
    }

    const existing = await this.inspectJournal();
    if (existing.kind === 'invalid') {
      throw new RestorePreparationError('JOURNAL_INVALID', existing.reason);
    }
    if (existing.kind === 'valid') {
      if (!TERMINAL_STATES.includes(existing.journal.state)) {
        throw new RestorePreparationError(
          'RESTORE_IN_PROGRESS',
          'Another restore has not finished',
        );
      }
      await this.archiveJournal(existing.journal);
    }

    const keyFingerprint = computeKeyFingerprint(key);
    const stagingDirectory = paths.stagingDirectory(operationId);
    if (
      (await inspectEntry(paths.stagingRoot)) !== 'directory' ||
      (await inspectEntry(stagingDirectory)) !== 'directory'
    ) {
      throw new RestorePreparationError(
        'BUNDLE_INVALID',
        'The staged restore bundle is missing or is not a real directory',
      );
    }

    const manifestPath = paths.manifestPath(operationId);
    if ((await inspectEntry(manifestPath)) !== 'file') {
      throw new RestorePreparationError(
        'BUNDLE_INVALID',
        'The staged restore bundle has no manifest',
      );
    }
    let manifest;
    try {
      if ((await stat(manifestPath)).size > MAX_MANIFEST_BYTES) {
        throw new UntrustedDataError('Bundle manifest is too large');
      }
      manifest = decodeBundleManifest(await readFile(manifestPath));
    } catch (error) {
      throw new RestorePreparationError('BUNDLE_INVALID', describeError(error));
    }
    if (manifest.operationId !== operationId) {
      throw new RestorePreparationError(
        'BUNDLE_INVALID',
        'The bundle manifest belongs to a different operation',
      );
    }
    if (manifest.keyFingerprint !== keyFingerprint) {
      throw new RestorePreparationError(
        'KEY_MISMATCH',
        'The bundle was encrypted with a different storage key than this installation uses',
      );
    }

    const stagingDatabase = paths.location('staging-db', operationId);
    const stagingImages = paths.location('staging-images', operationId);
    for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
      if ((await inspectEntry(`${stagingDatabase}${suffix}`)) !== 'absent') {
        throw new RestorePreparationError(
          'CANDIDATE_INVALID',
          'The staged database has SQLite sidecar files',
        );
      }
    }
    let verified;
    try {
      verified = await this.verifyStorage(stagingDatabase, stagingImages, key);
    } catch (error) {
      throw new RestorePreparationError(
        error instanceof StorageVerificationError
          ? error.code
          : 'CANDIDATE_INVALID',
        describeError(error),
        { cause: error },
      );
    }
    if (
      verified.schemaVersion !== manifest.schemaVersion ||
      !fingerprintsEqual(verified.databaseFingerprint, manifest.database) ||
      !fingerprintsEqual(verified.imagesFingerprint, manifest.images)
    ) {
      throw new RestorePreparationError(
        'CANDIDATE_INVALID',
        'The staged files do not match the bundle manifest',
      );
    }

    const steps: RestoreStep[] = [];
    for (const artifact of ORIGINAL_ARTIFACTS) {
      const target = paths.location(artifact.location, operationId);
      const kind = await inspectEntry(target);
      if (kind === 'absent') {
        continue;
      }
      const expected = locationKind(artifact.location);
      if (kind !== expected) {
        throw new RestorePreparationError(
          'ACTIVE_STORAGE_UNSAFE',
          `Active storage at ${target} is a ${kind}, expected a ${expected}`,
        );
      }
      steps.push({
        id: artifact.id,
        status: 'pending',
        fingerprint:
          expected === 'file'
            ? await fileFingerprint(target)
            : await directoryFingerprint(target),
      });
    }
    if (
      steps.some(
        (step) =>
          step.id !== 'preserve-db' && step.id.startsWith('preserve-db'),
      ) &&
      !steps.some((step) => step.id === 'preserve-db')
    ) {
      throw new RestorePreparationError(
        'ACTIVE_STORAGE_UNSAFE',
        'Database sidecar files exist without the database',
      );
    }
    steps.push(
      {
        id: 'install-db',
        status: 'pending',
        fingerprint: verified.databaseFingerprint,
      },
      {
        id: 'install-images',
        status: 'pending',
        fingerprint: verified.imagesFingerprint,
      },
    );

    const userDataDevice = (await stat(paths.userDataPath)).dev;
    if (
      (await stat(paths.recoveryRoot)).dev !== userDataDevice ||
      (await stat(stagingDirectory)).dev !== userDataDevice
    ) {
      throw new RestorePreparationError(
        'CROSS_VOLUME',
        'The restore bundle is not on the same volume as the user data directory',
      );
    }

    const rollbackDirectory = paths.rollbackDirectory(operationId);
    try {
      await ensureDirectory(paths.rollbackRoot);
      if ((await inspectEntry(rollbackDirectory)) !== 'absent') {
        throw new Error(
          'A rollback directory already exists for this operation',
        );
      }
      await ensureDirectory(rollbackDirectory);
    } catch (error) {
      throw new RestorePreparationError(
        'ACTIVE_STORAGE_UNSAFE',
        describeError(error),
      );
    }

    validateStepStructure(steps);
    simulateLayouts(steps);
    const timestamp = this.now().toISOString();
    const journal: RestoreJournal = {
      version: RESTORE_JOURNAL_VERSION,
      operationId,
      state: 'prepared',
      createdAt: timestamp,
      updatedAt: timestamp,
      keyFingerprint,
      schemaVersion: verified.schemaVersion,
      steps,
      failure: null,
    };
    await this.persist(journal, 'prepared');
    return journal;
  }

  /** Prepares and installs a staged bundle. Active services must be stopped. */
  async executeRestore(
    operationId: string,
    key: Uint8Array,
  ): Promise<RecoveryResult> {
    const journal = await this.prepareRestore(operationId, key);
    return this.forward(journal, key);
  }

  private async forward(
    journal: RestoreJournal,
    key: Uint8Array,
  ): Promise<RecoveryResult> {
    try {
      const completed = await this.locate(journal, 'strict');
      if (!this.statusesAllowForward(journal, completed)) {
        return this.rollback(
          journal,
          createFailure(
            'JOURNAL_INCONSISTENT',
            'The journal step statuses contradict the filesystem',
          ),
        );
      }

      // Reconcile the journal with reality before doing anything new.
      let changed = false;
      for (let index = 0; index < completed; index += 1) {
        if (journal.steps[index].status !== 'done') {
          journal.steps[index].status = 'done';
          changed = true;
        }
      }
      if (
        completed < journal.steps.length ||
        FORWARD_STATES.includes(journal.state)
      ) {
        const state = forwardStateFor(journal.steps, completed);
        if (journal.state !== state) {
          journal.state = state;
          changed = true;
        }
      }
      if (changed) {
        await this.persist(journal, `reconciled:${journal.state}`);
      }

      for (let index = completed; index < journal.steps.length; index += 1) {
        await this.applyStep(journal, index);
      }

      try {
        await this.validateInstalled(journal, key);
      } catch (error) {
        if (error instanceof RestoreInterruptedError) {
          throw error;
        }
        return this.rollback(
          journal,
          createFailure('VALIDATION_FAILED', describeError(error)),
        );
      }
      if (journal.state !== 'validation_successful') {
        journal.state = 'validation_successful';
        await this.persist(journal, 'validation_successful');
      }
      journal.state = 'committed';
      await this.persist(journal, 'committed');
      return ready('completed', journal);
    } catch (error) {
      if (error instanceof RestoreInterruptedError) {
        throw error;
      }
      return this.rollback(
        journal,
        createFailure(
          error instanceof LayoutAnomalyError ||
            error instanceof DestinationOccupiedError
            ? 'LAYOUT_ANOMALY'
            : 'FILESYSTEM_ERROR',
          describeError(error),
        ),
      );
    }
  }

  private async rollback(
    journal: RestoreJournal,
    failure: RestoreFailure,
  ): Promise<RecoveryResult> {
    try {
      let completed: number;
      try {
        completed = await this.locate(journal, 'relaxed');
      } catch (error) {
        if (error instanceof LayoutAnomalyError) {
          return this.halt(
            journal,
            createFailure('LAYOUT_ANOMALY', describeError(error)),
          );
        }
        throw error;
      }

      if (journal.state !== 'rolling_back') {
        journal.state = 'rolling_back';
        journal.failure = failure;
        await this.persist(journal, 'rolling_back');
      }

      for (let index = completed - 1; index >= 0; index -= 1) {
        await this.revertStep(journal, index);
      }
      for (let index = completed; index < journal.steps.length; index += 1) {
        if (journal.steps[index].status !== 'pending') {
          journal.steps[index].status = 'reverted';
        }
      }
      journal.state = 'rolled_back';
      await this.persist(journal, 'rolled_back');
      return ready('rolled-back', journal);
    } catch (error) {
      if (error instanceof RestoreInterruptedError) {
        throw error;
      }
      if (
        error instanceof LayoutAnomalyError ||
        error instanceof DestinationOccupiedError
      ) {
        return this.halt(
          journal,
          createFailure('LAYOUT_ANOMALY', describeError(error)),
        );
      }
      // Transient or unexpected I/O failure: keep `rolling_back` so the next
      // start resumes the rollback. Nothing has been lost.
      return blocked(
        'RESTORE_INCOMPLETE',
        `Rollback could not finish yet: ${describeError(error)}`,
        journal,
        error instanceof TransientFilesystemError ? undefined : error,
      );
    }
  }

  private async halt(
    journal: RestoreJournal,
    failure: RestoreFailure,
  ): Promise<RecoveryResult> {
    const unchanged =
      journal.state === 'recovery_required' &&
      journal.failure?.code === failure.code &&
      journal.failure.message === failure.message;
    if (!unchanged) {
      journal.state = 'recovery_required';
      journal.failure = failure;
      try {
        await this.persist(journal, 'recovery_required');
      } catch (error) {
        if (error instanceof RestoreInterruptedError) {
          throw error;
        }
        // Even if the halt cannot be recorded, startup stays blocked.
      }
    }
    return blocked(
      'RESTORE_HALTED',
      `Automatic recovery stopped to protect your data: ${failure.message}`,
      journal,
    );
  }

  private async applyStep(journal: RestoreJournal, index: number) {
    const step = journal.steps[index];
    const { from, to } = this.stepPaths(journal, step.id);
    if ((await inspectEntry(to)) !== 'absent') {
      throw new LayoutAnomalyError(`Destination unexpectedly occupied: ${to}`);
    }
    step.status = 'intent';
    await this.persist(journal, `intent:${step.id}`);
    await moveWithoutReplacing(from, to, this.options);
    await this.checkpoint(`renamed:${step.id}`);
    await this.assertMoved(from, to, step);
    step.status = 'done';
    journal.state = forwardStateFor(journal.steps, index + 1);
    await this.persist(journal, `done:${step.id}`);
  }

  private async revertStep(journal: RestoreJournal, index: number) {
    const step = journal.steps[index];
    const { from, to } = this.stepPaths(journal, step.id);
    if ((await inspectEntry(from)) !== 'absent') {
      throw new LayoutAnomalyError(
        `Original location unexpectedly occupied: ${from}`,
      );
    }
    step.status = 'revert-intent';
    await this.persist(journal, `revert-intent:${step.id}`);
    await moveWithoutReplacing(to, from, this.options);
    await this.checkpoint(`reverted:${step.id}`);
    await this.assertMoved(to, from, step);
    step.status = 'reverted';
    await this.persist(journal, `reverted:${step.id}`);
  }

  private async assertMoved(source: string, target: string, step: RestoreStep) {
    if ((await inspectEntry(source)) !== 'absent') {
      throw new LayoutAnomalyError(`Move did not vacate ${source}`);
    }
    const observation = await this.observe(target, step.fingerprint.kind);
    if (
      observation.kind !== 'present' ||
      !fingerprintsEqual(observation.fingerprint, step.fingerprint)
    ) {
      throw new LayoutAnomalyError(
        `Moved data does not match its record: ${target}`,
      );
    }
  }

  private stepPaths(journal: RestoreJournal, id: RestoreStepId) {
    const locations = STEP_LOCATIONS[id];
    return {
      from: this.paths.location(locations.from, journal.operationId),
      to: this.paths.location(locations.to, journal.operationId),
    };
  }

  /**
   * Determines how many steps have really completed by matching the observed
   * filesystem against every expected layout. Exactly one layout must match.
   * In relaxed mode (rollback) a missing *source* of a not-yet-applied step is
   * tolerated, so a vanished candidate never prevents restoring the original.
   */
  private async locate(
    journal: RestoreJournal,
    mode: 'strict' | 'relaxed',
  ): Promise<number> {
    await this.assertManagedDirectories(journal.operationId);
    const layouts = simulateLayouts(journal.steps);
    const observed = new Map<LocationId, Observation>();
    for (const location of layouts[0].keys()) {
      observed.set(
        location,
        await this.observe(
          this.paths.location(location, journal.operationId),
          locationKind(location),
        ),
      );
    }

    const matches: number[] = [];
    layouts.forEach((layout, completed) => {
      const tolerated = new Set<LocationId>(
        mode === 'relaxed'
          ? journal.steps
              .slice(completed)
              .map((step) => STEP_LOCATIONS[step.id].from)
          : [],
      );
      const matchesLayout = [...layout].every(([location, expected]) => {
        const actual = observed.get(location);
        if (!actual || actual.kind === 'foreign') {
          return false;
        }
        if (expected === null) {
          return actual.kind === 'absent';
        }
        if (actual.kind === 'absent') {
          return tolerated.has(location);
        }
        return fingerprintsEqual(actual.fingerprint, expected);
      });
      if (matchesLayout) {
        matches.push(completed);
      }
    });

    if (matches.length === 1) {
      return matches[0];
    }
    const foreign = [...observed]
      .filter(([, observation]) => observation.kind === 'foreign')
      .map(([location, observation]) =>
        observation.kind === 'foreign'
          ? `${location}: ${observation.detail}`
          : location,
      );
    throw new LayoutAnomalyError(
      matches.length === 0
        ? `Storage does not match any recorded restore stage${foreign.length > 0 ? ` (${foreign.join('; ')})` : ''}`
        : 'Storage matches more than one restore stage',
    );
  }

  private async assertManagedDirectories(operationId: string) {
    for (const directory of [
      this.paths.recoveryRoot,
      this.paths.stagingRoot,
      this.paths.rollbackRoot,
      this.paths.stagingDirectory(operationId),
      this.paths.rollbackDirectory(operationId),
    ]) {
      const kind = await inspectEntry(directory);
      if (kind !== 'directory' && kind !== 'absent') {
        throw new LayoutAnomalyError(
          `Managed directory is not a real directory (${kind}): ${directory}`,
        );
      }
    }
  }

  private async observe(
    target: string,
    expected: Fingerprint['kind'],
  ): Promise<Observation> {
    const kind = await inspectEntry(target);
    if (kind === 'absent') {
      return { kind: 'absent' };
    }
    if (kind !== expected) {
      return { kind: 'foreign', detail: `found ${kind}, expected ${expected}` };
    }
    return {
      kind: 'present',
      fingerprint:
        expected === 'file'
          ? await fileFingerprint(target)
          : await directoryFingerprint(target),
    };
  }

  private statusesAllowForward(journal: RestoreJournal, completed: number) {
    return journal.steps.every((step, index) => {
      if (index < completed - 1) {
        return step.status === 'done';
      }
      if (index === completed - 1) {
        return step.status === 'done' || step.status === 'intent';
      }
      if (index === completed) {
        return step.status === 'pending' || step.status === 'intent';
      }
      return step.status === 'pending';
    });
  }

  private async validateInstalled(journal: RestoreJournal, key: Uint8Array) {
    if (computeKeyFingerprint(key) !== journal.keyFingerprint) {
      throw new Error('The storage key changed during the restore');
    }
    for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
      if (
        (await inspectEntry(`${this.paths.activeDatabase}${suffix}`)) !==
        'absent'
      ) {
        throw new Error(`Unexpected database sidecar after install: ${suffix}`);
      }
    }
    const verified = await this.verifyStorage(
      this.paths.activeDatabase,
      this.paths.activeImages,
      key,
    );
    const installDb = journal.steps.find((step) => step.id === 'install-db');
    const installImages = journal.steps.find(
      (step) => step.id === 'install-images',
    );
    if (
      !installDb ||
      !installImages ||
      verified.schemaVersion !== journal.schemaVersion ||
      !fingerprintsEqual(verified.databaseFingerprint, installDb.fingerprint) ||
      !fingerprintsEqual(verified.imagesFingerprint, installImages.fingerprint)
    ) {
      throw new Error(
        'Installed storage does not match the prepared candidate',
      );
    }
    await this.checkpoint('validated');
  }

  private async archiveJournal(journal: RestoreJournal) {
    await ensureDirectory(this.paths.archiveRoot);
    const target = path.join(
      this.paths.archiveRoot,
      `restore-journal-${journal.operationId}.json`,
    );
    await moveWithoutReplacing(this.paths.journalPath, target, this.options);
  }

  private async persist(journal: RestoreJournal, label: string) {
    journal.updatedAt = this.now().toISOString();
    if (Date.parse(journal.updatedAt) < Date.parse(journal.createdAt)) {
      journal.updatedAt = journal.createdAt;
    }
    await writeFileAtomic(
      this.paths.journalPath,
      serializeJournal(journal),
      this.options,
    );
    await this.checkpoint(`journal:${label}`);
  }

  private async checkpoint(label: string) {
    if (!this.options.checkpoint) {
      return;
    }
    try {
      await this.options.checkpoint(label);
    } catch (error) {
      throw new RestoreInterruptedError(label, { cause: error });
    }
  }
}

const ready = (
  action: 'none' | 'completed' | 'rolled-back',
  journal: RestoreJournal | null,
): RecoveryResult => ({
  status: 'ready',
  action,
  operationId: journal?.operationId ?? null,
  journalState: journal?.state ?? null,
  failure: journal?.failure ?? null,
});

const blocked = (
  reason: RecoveryBlockReason,
  message: string,
  journal: RestoreJournal,
  cause?: unknown,
): RecoveryResult => ({
  status: 'blocked',
  reason,
  message:
    cause === undefined ? message : `${message} (${describeError(cause)})`,
  operationId: journal.operationId,
  journalState: journal.state,
  failure: journal.failure,
});

/**
 * True when any restore artifact exists. Used so a missing key file is never
 * regenerated while original or candidate data is parked in recovery/.
 */
export const hasRestoreArtifacts = async (
  userDataPath: string,
): Promise<boolean> => {
  const paths = new RestorePaths(userDataPath);
  if ((await inspectEntry(paths.recoveryRoot)) === 'absent') {
    return false;
  }
  if ((await inspectEntry(paths.journalPath)) !== 'absent') {
    return true;
  }
  for (const root of [paths.stagingRoot, paths.rollbackRoot]) {
    const kind = await inspectEntry(root);
    if (kind === 'absent') {
      continue;
    }
    if (kind !== 'directory' || (await readdir(root)).length > 0) {
      return true;
    }
  }
  return false;
};

export type ActiveStorageAssessment =
  | { ok: true }
  | { ok: false; message: string };

/**
 * Structural checks run before PersistentClipboardStore is opened. They catch
 * situations where opening the store would destroy data, e.g. a missing
 * database next to existing images (the store would create an empty database
 * and then delete every image as an orphan).
 */
export const assessActiveStorage = async (
  userDataPath: string,
): Promise<ActiveStorageAssessment> => {
  const paths = new RestorePaths(userDataPath);
  const database = await inspectEntry(paths.activeDatabase);
  if (database !== 'absent' && database !== 'file') {
    return {
      ok: false,
      message: `The clipboard database path is a ${database}`,
    };
  }
  for (const suffix of DATABASE_SIDECAR_SUFFIXES) {
    const kind = await inspectEntry(`${paths.activeDatabase}${suffix}`);
    if (kind !== 'absent' && kind !== 'file') {
      return {
        ok: false,
        message: `A database sidecar (${suffix}) is a ${kind}`,
      };
    }
  }
  const images = await inspectEntry(paths.activeImages);
  if (images !== 'absent' && images !== 'directory') {
    return {
      ok: false,
      message: `The clipboard image directory is a ${images}`,
    };
  }
  if (database === 'absent' && images === 'directory') {
    const entries = await readdir(paths.activeImages);
    if (entries.some((name) => IMAGE_FILENAME_PATTERN.test(name))) {
      return {
        ok: false,
        message:
          'Encrypted clipboard images exist without their database; they were preserved',
      };
    }
  }
  return { ok: true };
};

export { stepFingerprintKind };
