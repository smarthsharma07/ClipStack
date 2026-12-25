import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { PersistentClipboardStore } from '../clipboard/persistent-clipboard-store';
import type { StoredClipboardItem } from '../clipboard/clipboard-types';
import {
  ensureDirectory,
  inspectEntry,
  writeFileAtomic,
} from '../recovery/restore-fs';
import {
  BackupCryptoError,
  createDualPortableBackupArchive,
  createEncryptedBackupArchive,
  decryptAndVerifyBackupArchive,
  generateRecoveryKey,
  inspectBackupProtectionMode,
  MAX_BACKUP_FILE_BYTES,
} from './backup-crypto';
import type { BackupCredential } from './backup-crypto';
import {
  BACKUP_INTERVAL_MS,
  MAX_RETAINED_BACKUPS,
  type BackupSummary,
  type BackupVerificationResult,
} from './backup-types';

export const BACKUPS_DIRECTORY_NAME = 'backups';
const BACKUP_FILENAME_PATTERN =
  /^backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.csbackup$/;
const STARTUP_CHECK_DELAY_MS = 15_000;

export interface BackupManagerOptions {
  userDataPath: string;
  getStore: () => PersistentClipboardStore | null;
  getLocalKey: () => Buffer | null;
  onBackupCompleted?: (summary: BackupSummary) => void;
  onError?: (error: unknown) => void;
  now?: () => Date;
  intervalMs?: number;
  retentionCount?: number;
}

const formatTimestampForFilename = (date: Date): string =>
  date.toISOString().replace(/[:.]/g, '-');

export class BackupManager {
  readonly backupsDirectory: string;
  private readonly getStore: () => PersistentClipboardStore | null;
  private readonly getLocalKey: () => Buffer | null;
  private readonly onBackupCompleted: (summary: BackupSummary) => void;
  private readonly onError: (error: unknown) => void;
  private readonly now: () => Date;
  private readonly intervalMs: number;
  private readonly retentionCount: number;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRun: Promise<BackupSummary> | null = null;

  constructor(options: BackupManagerOptions) {
    this.backupsDirectory = path.join(
      options.userDataPath,
      BACKUPS_DIRECTORY_NAME,
    );
    this.getStore = options.getStore;
    this.getLocalKey = options.getLocalKey;
    this.onBackupCompleted = options.onBackupCompleted ?? (() => {});
    this.onError =
      options.onError ??
      ((error) => console.error('ClipStack backup failed', error));
    this.now = options.now ?? (() => new Date());
    this.intervalMs = options.intervalMs ?? BACKUP_INTERVAL_MS;
    this.retentionCount = options.retentionCount ?? MAX_RETAINED_BACKUPS;
  }

  start(): void {
    if (this.intervalTimer) {
      return;
    }
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.runAutomaticBackupIfDue().catch(this.onError);
    }, STARTUP_CHECK_DELAY_MS);
    this.intervalTimer = setInterval(() => {
      void this.runAutomaticBackupIfDue().catch(this.onError);
    }, this.intervalMs);
  }

  stop(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  async runAutomaticBackupIfDue(): Promise<BackupSummary | null> {
    const existing = await this.listBackups();
    const latestValid = existing.find((entry) => entry.verified);
    if (latestValid) {
      const elapsed = this.now().getTime() - Date.parse(latestValid.createdAt);
      if (Number.isFinite(elapsed) && elapsed < this.intervalMs) {
        return null;
      }
    }
    return this.createAutomaticBackup();
  }

  async createAutomaticBackup(): Promise<BackupSummary> {
    if (this.activeRun) {
      return this.activeRun;
    }
    const run = this.executeAutomaticBackup().finally(() => {
      this.activeRun = null;
    });
    this.activeRun = run;
    return run;
  }

  private async executeAutomaticBackup(): Promise<BackupSummary> {
    const store = this.getStore();
    if (!store) {
      throw new Error('Clipboard history is not initialized');
    }
    const localKey = this.getLocalKey();
    if (!localKey) {
      throw new Error('Local encryption key is unavailable');
    }

    try {
      await ensureDirectory(this.backupsDirectory);
      const pinnedItems = await this.collectPinnedItems(store);
      const backupId = randomUUID();
      const timestamp = this.now();
      const filename = `backup-${formatTimestampForFilename(timestamp)}-${backupId}.csbackup`;
      const targetPath = path.join(this.backupsDirectory, filename);

      const { archive, payload } = await createEncryptedBackupArchive(
        pinnedItems,
        { mode: 'local-key', localKey },
        { backupId, now: () => timestamp },
      );

      await writeFileAtomic(targetPath, archive);

      // Verify written backup on disk before counting it as successful or pruning
      try {
        const written = await readFile(targetPath);
        await decryptAndVerifyBackupArchive(written, {
          mode: 'local-key',
          localKey,
        });
      } catch (error) {
        await rm(targetPath, { force: true }).catch(() => undefined);
        throw error;
      }

      const info = await lstat(targetPath);
      const summary: BackupSummary = {
        backupId: payload.backupId,
        filename,
        createdAt: payload.createdAt,
        sizeBytes: info.size,
        itemCount: payload.itemCount,
        verified: true,
      };

      await this.pruneExcessBackups();
      this.onBackupCompleted(summary);
      return summary;
    } finally {
      localKey.fill(0);
    }
  }

  async listBackups(): Promise<BackupSummary[]> {
    const kind = await inspectEntry(this.backupsDirectory);
    if (kind === 'absent') {
      return [];
    }
    if (kind !== 'directory') {
      throw new Error(`Backups path is not a directory (${kind})`);
    }

    const entries = await readdir(this.backupsDirectory, {
      withFileTypes: true,
    });
    const localKey = this.getLocalKey();
    const summaries: BackupSummary[] = [];

    try {
      for (const entry of entries) {
        if (!entry.isFile()) {
          continue;
        }
        const match = BACKUP_FILENAME_PATTERN.exec(entry.name);
        if (!match) {
          continue;
        }
        const fullPath = path.join(this.backupsDirectory, entry.name);
        if ((await inspectEntry(fullPath)) !== 'file') {
          continue;
        }
        const info = await lstat(fullPath);
        let verified = false;
        let itemCount = 0;
        let createdAt = this.extractTimestampFromFilename(entry.name);
        let backupId = match[1];

        if (localKey && info.size > 0 && info.size <= MAX_BACKUP_FILE_BYTES) {
          try {
            const bytes = await readFile(fullPath);
            const decrypted = await decryptAndVerifyBackupArchive(bytes, {
              mode: 'local-key',
              localKey,
            });
            verified = true;
            itemCount = decrypted.payload.itemCount;
            createdAt = decrypted.payload.createdAt;
            backupId = decrypted.payload.backupId;
          } catch {
            verified = false;
          }
        }

        summaries.push({
          backupId,
          filename: entry.name,
          createdAt,
          sizeBytes: info.size,
          itemCount,
          verified,
        });
      }
    } finally {
      localKey?.fill(0);
    }

    summaries.sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.filename.localeCompare(left.filename),
    );
    return summaries;
  }

  async resolveAutomaticBackupPath(backupId: string): Promise<string> {
    const backups = await this.listBackups();
    const match = backups.find((entry) => entry.backupId === backupId);
    if (!match) {
      throw new Error(`Backup not found: ${backupId}`);
    }
    if (
      path.basename(match.filename) !== match.filename ||
      !BACKUP_FILENAME_PATTERN.test(match.filename)
    ) {
      throw new Error('Invalid backup filename');
    }
    return path.join(this.backupsDirectory, match.filename);
  }

  async verifyBackupFile(
    filePath: string,
    credential?: BackupCredential,
  ): Promise<BackupVerificationResult> {
    const kind = await inspectEntry(filePath);
    if (kind !== 'file') {
      throw new BackupCryptoError(
        `Backup target is not a regular file (${kind})`,
      );
    }
    const info = await lstat(filePath);
    if (info.size === 0 || info.size > MAX_BACKUP_FILE_BYTES) {
      throw new BackupCryptoError('Backup file size is outside allowed bounds');
    }
    const bytes = await readFile(filePath);
    const mode = inspectBackupProtectionMode(bytes);
    let resolvedCredential: BackupCredential;
    let transientLocalKey: Buffer | null = null;

    if (credential) {
      resolvedCredential = credential;
    } else if (mode === 'local-key') {
      transientLocalKey = this.getLocalKey();
      if (!transientLocalKey) {
        throw new Error('Local encryption key is unavailable');
      }
      resolvedCredential = { mode: 'local-key', localKey: transientLocalKey };
    } else {
      throw new Error(`A ${mode} credential is required to verify this backup`);
    }

    try {
      const decrypted = await decryptAndVerifyBackupArchive(
        bytes,
        resolvedCredential,
      );
      return {
        verified: true,
        backupId: decrypted.payload.backupId,
        createdAt: decrypted.payload.createdAt,
        protectionMode: decrypted.protectionMode,
        schemaVersion: decrypted.payload.schemaVersion,
        itemCount: decrypted.payload.itemCount,
        imageCount: decrypted.decodedItems.filter((i) => i.type === 'image')
          .length,
      };
    } finally {
      transientLocalKey?.fill(0);
    }
  }

  /**
   * Exports a single portable backup file that can be unlocked independently
   * with either the supplied password or the generated 256-bit recovery key.
   */
  async exportDualPortableBackup(
    targetPath: string,
    password: string,
  ): Promise<{ backupId: string; itemCount: number; recoveryKey: string }> {
    const store = this.getStore();
    if (!store) {
      throw new Error('Clipboard history is not initialized');
    }
    const pinnedItems = await this.collectPinnedItems(store);
    const { archive, payload, recoveryKey } =
      await createDualPortableBackupArchive(pinnedItems, password, {
        now: this.now,
      });
    await writeFileAtomic(targetPath, archive);
    try {
      const written = await readFile(targetPath);
      await decryptAndVerifyBackupArchive(written, {
        mode: 'password',
        password,
      });
      await decryptAndVerifyBackupArchive(written, {
        mode: 'recovery-key',
        recoveryKey,
      });
    } catch (error) {
      await rm(targetPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      backupId: payload.backupId,
      itemCount: payload.itemCount,
      recoveryKey,
    };
  }

  async exportPortableWithPassword(
    targetPath: string,
    password: string,
  ): Promise<{ backupId: string; itemCount: number }> {
    const store = this.getStore();
    if (!store) {
      throw new Error('Clipboard history is not initialized');
    }
    const pinnedItems = await this.collectPinnedItems(store);
    const { archive, payload } = await createEncryptedBackupArchive(
      pinnedItems,
      { mode: 'password', password },
      { now: this.now },
    );
    await writeFileAtomic(targetPath, archive);
    try {
      const written = await readFile(targetPath);
      await decryptAndVerifyBackupArchive(written, {
        mode: 'password',
        password,
      });
    } catch (error) {
      await rm(targetPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { backupId: payload.backupId, itemCount: payload.itemCount };
  }

  async exportPortableWithRecoveryKey(
    targetPath: string,
  ): Promise<{ backupId: string; itemCount: number; recoveryKey: string }> {
    const store = this.getStore();
    if (!store) {
      throw new Error('Clipboard history is not initialized');
    }
    const recoveryKey = generateRecoveryKey();
    const pinnedItems = await this.collectPinnedItems(store);
    const { archive, payload } = await createEncryptedBackupArchive(
      pinnedItems,
      { mode: 'recovery-key', recoveryKey },
      { now: this.now },
    );
    await writeFileAtomic(targetPath, archive);
    try {
      const written = await readFile(targetPath);
      await decryptAndVerifyBackupArchive(written, {
        mode: 'recovery-key',
        recoveryKey,
      });
    } catch (error) {
      await rm(targetPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return {
      backupId: payload.backupId,
      itemCount: payload.itemCount,
      recoveryKey,
    };
  }

  private async collectPinnedItems(
    store: PersistentClipboardStore,
  ): Promise<StoredClipboardItem[]> {
    const entries = await store.getHistory({
      query: '',
      type: 'all',
      fromDate: '',
      toDate: '',
      pinnedOnly: true,
    });
    const items: StoredClipboardItem[] = [];
    for (const entry of entries) {
      const item = await store.findByHash(entry.hash);
      if (item && item.isPinned) {
        items.push(item);
      }
    }
    return items;
  }

  private async pruneExcessBackups(): Promise<void> {
    const backups = await this.listBackups();
    const verified = backups.filter((entry) => entry.verified);
    if (verified.length <= this.retentionCount) {
      return;
    }
    const toRemove = verified.slice(this.retentionCount);
    for (const entry of toRemove) {
      await rm(path.join(this.backupsDirectory, entry.filename), {
        force: true,
      });
    }
  }

  private extractTimestampFromFilename(filename: string): string {
    const raw = filename.slice('backup-'.length, 'backup-'.length + 24);
    const iso = raw.replace(
      /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/,
      '$1T$2:$3:$4.$5Z',
    );
    return Number.isFinite(Date.parse(iso)) ? iso : new Date(0).toISOString();
  }
}
