import type { AppSettings } from '../app-settings';
import { PersistentClipboardStore } from '../clipboard/persistent-clipboard-store';
import {
  hasEncryptedStoreArtifacts,
  LocalKeyStore,
} from '../security/local-key-store';
import type { KeyProtector } from '../security/local-key-store';
import {
  assessActiveStorage,
  hasRestoreArtifacts,
  RestoreCoordinator,
} from './restore-coordinator';
import type {
  RecoveryResult,
  RestoreCoordinatorOptions,
} from './restore-coordinator';
import type { RestoreFailure, RestoreState } from './restore-types';

export interface RecoveryModeStatus {
  isRecoveryMode: boolean;
  reason: string;
  detail: string;
  operationId: string | null;
  journalState: RestoreState | null;
  failure: RestoreFailure | null;
  hasPreservedRollback: boolean;
  rollbackPath: string | null;
}

export interface StartupRecoveryDependencies {
  userDataPath: string;
  protector: KeyProtector;
  appSettings: AppSettings;
  coordinatorOptions?: RestoreCoordinatorOptions;
  onCleanupError?: (error: Error) => void;
}

export type StartupRecoveryOutcome =
  | {
      mode: 'normal';
      localKeyStore: LocalKeyStore;
      store: PersistentClipboardStore;
      recoveryResult: RecoveryResult;
    }
  | {
      mode: 'recovery';
      status: RecoveryModeStatus;
      localKeyStore: LocalKeyStore | null;
    };

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Coordinates startup recovery before normal database, monitoring, and quota
 * services are initialized. Never destroys original data and never starts
 * normal services against partially installed or unverified storage.
 */
export const runStartupRecovery = async (
  deps: StartupRecoveryDependencies,
): Promise<StartupRecoveryOutcome> => {
  const { userDataPath, protector, appSettings, coordinatorOptions } = deps;
  const coordinator = new RestoreCoordinator(userDataPath, coordinatorOptions);

  let localKeyStore: LocalKeyStore | null = null;
  let keyLoadError: unknown = null;
  try {
    const hasProtectedData =
      (await hasEncryptedStoreArtifacts(userDataPath)) ||
      (await hasRestoreArtifacts(userDataPath));
    localKeyStore = await LocalKeyStore.create(userDataPath, {
      protector,
      hasEncryptedData: hasProtectedData,
    });
  } catch (error) {
    keyLoadError = error;
  }

  let keyBuffer: Buffer | null = null;
  let recoveryResult: RecoveryResult;
  try {
    keyBuffer = localKeyStore ? localKeyStore.getKey() : null;
    recoveryResult = await coordinator.recover(keyBuffer);
  } catch (error) {
    localKeyStore?.close();
    return {
      mode: 'recovery',
      localKeyStore: null,
      status: {
        isRecoveryMode: true,
        reason: 'RECOVERY_COORDINATOR_ERROR',
        detail: describeError(error),
        operationId: null,
        journalState: null,
        failure: null,
        hasPreservedRollback: await hasRestoreArtifacts(userDataPath),
        rollbackPath: null,
      },
    };
  } finally {
    keyBuffer?.fill(0);
  }

  if (recoveryResult.status === 'blocked') {
    localKeyStore?.close();
    const rollbackPath = recoveryResult.operationId
      ? coordinator.paths.rollbackDirectory(recoveryResult.operationId)
      : null;
    return {
      mode: 'recovery',
      localKeyStore: null,
      status: {
        isRecoveryMode: true,
        reason: recoveryResult.reason,
        detail: recoveryResult.message,
        operationId: recoveryResult.operationId,
        journalState: recoveryResult.journalState,
        failure: recoveryResult.failure,
        hasPreservedRollback: await hasRestoreArtifacts(userDataPath),
        rollbackPath,
      },
    };
  }

  if (!localKeyStore) {
    return {
      mode: 'recovery',
      localKeyStore: null,
      status: {
        isRecoveryMode: true,
        reason: 'KEY_UNAVAILABLE',
        detail: describeError(
          keyLoadError ?? new Error('The local encryption key is unavailable'),
        ),
        operationId: recoveryResult.operationId,
        journalState: recoveryResult.journalState,
        failure: recoveryResult.failure,
        hasPreservedRollback: await hasRestoreArtifacts(userDataPath),
        rollbackPath: recoveryResult.operationId
          ? coordinator.paths.rollbackDirectory(recoveryResult.operationId)
          : null,
      },
    };
  }

  const assessment = await assessActiveStorage(userDataPath);
  if (!assessment.ok) {
    localKeyStore.close();
    return {
      mode: 'recovery',
      localKeyStore: null,
      status: {
        isRecoveryMode: true,
        reason: 'ACTIVE_STORAGE_INVALID',
        detail: assessment.message,
        operationId: recoveryResult.operationId,
        journalState: recoveryResult.journalState,
        failure: recoveryResult.failure,
        hasPreservedRollback: await hasRestoreArtifacts(userDataPath),
        rollbackPath: recoveryResult.operationId
          ? coordinator.paths.rollbackDirectory(recoveryResult.operationId)
          : null,
      },
    };
  }

  const encryptionKey = localKeyStore.getKey();
  let store: PersistentClipboardStore;
  try {
    store = await PersistentClipboardStore.create(userDataPath, {
      encryptionKey,
      onCleanupError: deps.onCleanupError,
    });
  } catch (error) {
    localKeyStore.close();
    return {
      mode: 'recovery',
      localKeyStore: null,
      status: {
        isRecoveryMode: true,
        reason: 'DATABASE_INIT_FAILED',
        detail: describeError(error),
        operationId: recoveryResult.operationId,
        journalState: recoveryResult.journalState,
        failure: recoveryResult.failure,
        hasPreservedRollback: await hasRestoreArtifacts(userDataPath),
        rollbackPath: recoveryResult.operationId
          ? coordinator.paths.rollbackDirectory(recoveryResult.operationId)
          : null,
      },
    };
  } finally {
    encryptionKey.fill(0);
  }

  await appSettings.completeDeferredLegacyMigration(
    () => store.getLegacyStartupMode(),
    () => store.clearLegacyStartupMode(),
  );

  return {
    mode: 'normal',
    localKeyStore,
    store,
    recoveryResult,
  };
};
