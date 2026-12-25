import Database from 'better-sqlite3-multiple-ciphers';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { ImageFileStore } from '../clipboard/image-file-store';
import {
  configureEncryptedDatabase,
  CURRENT_SCHEMA_VERSION,
} from '../clipboard/persistent-clipboard-store';
import {
  directoryFingerprint,
  ensureDirectory,
  fileFingerprint,
  inspectEntry,
} from '../recovery/restore-fs';
import {
  RestoreCoordinator,
  RestorePaths,
  type RecoveryResult,
  type RestoreCoordinatorOptions,
} from '../recovery/restore-coordinator';
import {
  BUNDLE_MANIFEST_VERSION,
  type BundleManifest,
} from '../recovery/restore-types';
import { computeKeyFingerprint } from '../recovery/storage-verification';
import {
  BackupCryptoError,
  decryptAndVerifyBackupArchive,
  MAX_BACKUP_FILE_BYTES,
  type BackupCredential,
} from './backup-crypto';

const STAGED_RESTORE_MIGRATIONS = `
  CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  );

  CREATE TABLE clipboard_items (
    hash TEXT PRIMARY KEY NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('text', 'image')),
    text_content TEXT,
    image_path TEXT,
    last_copied_at TEXT NOT NULL,
    expires_at TEXT,
    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
    CHECK (
      (type = 'text' AND text_content IS NOT NULL AND image_path IS NULL)
      OR
      (type = 'image' AND text_content IS NULL AND image_path IS NOT NULL)
    )
  );

  CREATE INDEX idx_clipboard_items_last_copied_at
    ON clipboard_items(last_copied_at);
  CREATE INDEX idx_clipboard_items_expires_at
    ON clipboard_items(expires_at);

  CREATE TABLE app_preferences (
    setting_key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
`;

export interface RestoreFromBackupOptions {
  userDataPath: string;
  backupFilePath: string;
  credential: BackupCredential;
  localKey: Uint8Array;
  stopActiveServices: () => void;
  coordinatorOptions?: RestoreCoordinatorOptions;
}

export interface RestoreFromBackupOutcome {
  operationId: string;
  itemCount: number;
  recoveryResult: RecoveryResult;
}

/**
 * Verifies an encrypted backup archive, materializes a staging bundle under
 * `recovery/staging/<operationId>/` encrypted with `localKey`, stops active
 * storage services, and executes the journaled restore via RestoreCoordinator.
 */
export const restoreFromEncryptedBackup = async (
  options: RestoreFromBackupOptions,
): Promise<RestoreFromBackupOutcome> => {
  const {
    userDataPath,
    backupFilePath,
    credential,
    localKey,
    stopActiveServices,
    coordinatorOptions,
  } = options;

  // 1. Validate regular file, size bounds, and decrypt/verify backup integrity.
  const entryKind = await inspectEntry(backupFilePath);
  if (entryKind !== 'file') {
    throw new BackupCryptoError(
      `Backup file is not a regular file (${entryKind})`,
    );
  }
  const info = await lstat(backupFilePath);
  if (info.size === 0 || info.size > MAX_BACKUP_FILE_BYTES) {
    throw new BackupCryptoError('Backup file size is outside allowed bounds');
  }
  const archiveBytes = await readFile(backupFilePath);
  const decrypted = await decryptAndVerifyBackupArchive(
    archiveBytes,
    credential,
  );

  const operationId = randomUUID();
  const paths = new RestorePaths(userDataPath);
  const stagingDir = paths.stagingDirectory(operationId);
  const stagingDbPath = paths.location('staging-db', operationId);
  const stagingImagesDir = paths.location('staging-images', operationId);

  await ensureDirectory(paths.recoveryRoot);
  await ensureDirectory(paths.stagingRoot);
  await ensureDirectory(stagingDir);

  const imageStore = new ImageFileStore(stagingImagesDir, localKey);
  let db: Database.Database | null = null;

  try {
    await imageStore.initialize();
    db = new Database(stagingDbPath);
    configureEncryptedDatabase(db, localKey);
    db.exec(STAGED_RESTORE_MIGRATIONS);

    const insertMigration = db.prepare<[number, string], unknown>(
      'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
    );
    const nowIso = new Date().toISOString();
    for (let v = 1; v <= CURRENT_SCHEMA_VERSION; v += 1) {
      insertMigration.run(v, nowIso);
    }
    db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);

    const insertText = db.prepare<[string, string, string], unknown>(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at, is_pinned)
      VALUES (?, 'text', ?, NULL, ?, NULL, 1)
    `);
    const insertImage = db.prepare<[string, string, string], unknown>(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at, is_pinned)
      VALUES (?, 'image', NULL, ?, ?, NULL, 1)
    `);

    for (const item of decrypted.decodedItems) {
      if (item.type === 'text') {
        insertText.run(item.hash, item.content, item.lastCopiedAt);
      } else {
        const filename = await imageStore.write(item.content);
        insertImage.run(item.hash, filename, item.lastCopiedAt);
      }
    }

    db.pragma('journal_mode = DELETE');
    db.close();
    db = null;
    imageStore.close();

    const manifest: BundleManifest = {
      version: BUNDLE_MANIFEST_VERSION,
      operationId,
      keyFingerprint: computeKeyFingerprint(localKey),
      schemaVersion: CURRENT_SCHEMA_VERSION,
      database: await fileFingerprint(stagingDbPath),
      images: await directoryFingerprint(stagingImagesDir),
    };
    await writeFile(
      paths.manifestPath(operationId),
      JSON.stringify(manifest, null, 2),
      'utf8',
    );
  } catch (error) {
    db?.close();
    imageStore.close();
    await rm(stagingDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
    throw error;
  }

  // 2. Stop active services and execute the journaled restore.
  stopActiveServices();
  const coordinator = new RestoreCoordinator(userDataPath, coordinatorOptions);
  const recoveryResult = await coordinator.executeRestore(
    operationId,
    localKey,
  );

  return {
    operationId,
    itemCount: decrypted.payload.itemCount,
    recoveryResult,
  };
};
