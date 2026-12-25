import Database from 'better-sqlite3-multiple-ciphers';
import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import { hashClipboardContent } from './content-processor';
import { ImageFileStore } from './image-file-store';
import type { ClipboardHistoryStore } from './clipboard-store';
import type { CleanupPreviewEntry } from '../storage/storage-types';
import {
  type ClipboardHistoryEntry,
  parseClipboardHistoryFilters,
  type ClipboardHistoryFilters,
  type NewClipboardItem,
  type StoredClipboardItem,
} from './clipboard-types';

interface SchemaMigration {
  version: number;
  sql: string;
}

interface PersistentClipboardStoreOptions {
  encryptionKey: Uint8Array;
  onCleanupError?: (error: Error) => void;
}

export const DATABASE_FILENAME = 'clipstack.encrypted.sqlite3';
export const IMAGE_DIRECTORY_NAME = 'clipboard-images-encrypted';
const LEGACY_DATABASE_FILENAME = 'clipstack.sqlite3';
const LEGACY_IMAGE_DIRECTORY_NAME = 'clipboard-images';
const LEGACY_IMAGE_FILENAME_PATTERN = /^[a-f0-9]{64}\.[a-f0-9-]{36}\.png$/;
const TEMPORARY_ENTRY_RETENTION_MS = 24 * 60 * 60 * 1000;
export const CURRENT_SCHEMA_VERSION = 3;
const SQLCIPHER_PROFILE = "cipher='sqlcipher'";
const SQLCIPHER_COMPATIBILITY = 'legacy=4';

const MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    sql: `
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
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE clipboard_items
        ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0
        CHECK (is_pinned IN (0, 1));

      UPDATE clipboard_items
      SET expires_at = strftime(
        '%Y-%m-%dT%H:%M:%fZ',
        last_copied_at,
        '+24 hours'
      )
      WHERE expires_at IS NULL;
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE app_preferences (
        setting_key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );

      INSERT INTO app_preferences (setting_key, value)
      VALUES ('startup_mode', 'manual');
    `,
  },
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readString = (record: Record<string, unknown>, key: string): string => {
  const value = record[key];

  if (typeof value !== 'string') {
    throw new Error(`Invalid clipboard database value for ${key}`);
  }

  return value;
};

const readNullableString = (
  record: Record<string, unknown>,
  key: string,
): string | null => {
  const value = record[key];

  if (value !== null && typeof value !== 'string') {
    throw new Error(`Invalid clipboard database value for ${key}`);
  }

  return value;
};

const readBoolean = (record: Record<string, unknown>, key: string): boolean => {
  const value = record[key];

  if (value !== 0 && value !== 1) {
    throw new Error(`Invalid clipboard database value for ${key}`);
  }

  return value === 1;
};

const isMissingFileError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

export const configureEncryptedDatabase = (
  database: Database.Database,
  key: Uint8Array,
): void => {
  database.pragma(SQLCIPHER_PROFILE);
  database.pragma(SQLCIPHER_COMPATIBILITY);
  database.key(Buffer.from(key));
};

const applyMigrations = (database: Database.Database): void => {
  const versionRow: unknown = database.prepare('PRAGMA user_version').get();
  if (!isRecord(versionRow) || typeof versionRow.user_version !== 'number') {
    throw new Error('Could not read clipboard database schema version');
  }

  const currentVersion = versionRow.user_version;
  if (currentVersion > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Clipboard database version ${currentVersion} is newer than supported version ${CURRENT_SCHEMA_VERSION}`,
    );
  }

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) {
      continue;
    }

    database
      .transaction(() => {
        database.exec(migration.sql);
        database
          .prepare(
            'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
          )
          .run(migration.version, new Date().toISOString());
        database.pragma(`user_version = ${migration.version}`);
      })
      .immediate();
  }
};

const readFilePrefix = async (filePath: string): Promise<Buffer | null> => {
  let file: Awaited<ReturnType<typeof open>> | null = null;
  try {
    file = await open(filePath, 'r');
    const prefix = Buffer.alloc(16);
    const { bytesRead } = await file.read(prefix, 0, prefix.length, 0);
    return prefix.subarray(0, bytesRead);
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  } finally {
    await file?.close();
  }
};

const isPlainSQLiteFile = (prefix: Buffer | null): boolean =>
  prefix?.equals(Buffer.from('SQLite format 3\0', 'ascii')) ?? false;

const hasLegacyImageFiles = async (userDataPath: string): Promise<boolean> => {
  try {
    const entries = await readdir(
      path.join(userDataPath, LEGACY_IMAGE_DIRECTORY_NAME),
      { withFileTypes: true },
    );
    return entries.some(
      (entry) =>
        entry.isFile() && LEGACY_IMAGE_FILENAME_PATTERN.test(entry.name),
    );
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
};

const migrateLegacyDatabase = async (
  userDataPath: string,
  encryptionKey: Uint8Array,
  onCleanupError: (error: Error) => void,
): Promise<void> => {
  const legacyDatabasePath = path.join(userDataPath, LEGACY_DATABASE_FILENAME);
  const legacyImageDirectory = path.join(
    userDataPath,
    LEGACY_IMAGE_DIRECTORY_NAME,
  );
  const databasePath = path.join(userDataPath, DATABASE_FILENAME);
  const imageDirectory = path.join(userDataPath, IMAGE_DIRECTORY_NAME);
  const migrationId = randomUUID();
  const stagedDatabasePath = `${databasePath}.${migrationId}.migration.tmp`;
  const stagedImageDirectory = `${imageDirectory}.${migrationId}.migration`;
  const stagingImages = new ImageFileStore(stagedImageDirectory, encryptionKey);
  const publishedImages: string[] = [];
  let source: Database.Database | null = null;
  let target: Database.Database | null = null;

  try {
    source = new Database(legacyDatabasePath, {
      readonly: true,
      fileMustExist: true,
    });
    const sourceVersion: unknown = source.pragma('user_version', {
      simple: true,
    });
    if (
      typeof sourceVersion !== 'number' ||
      sourceVersion < 1 ||
      sourceVersion > CURRENT_SCHEMA_VERSION
    ) {
      throw new Error('Unsupported legacy clipboard database version');
    }

    const tableRows: unknown[] = source.pragma(
      'table_info(clipboard_items)',
    ) as unknown[];
    if (!tableRows.some((row) => isRecord(row) && row.name === 'hash')) {
      throw new Error('Legacy clipboard database is missing its history table');
    }
    const hasPinnedColumn = tableRows.some(
      (row) => isRecord(row) && row.name === 'is_pinned',
    );
    const preferenceTable: unknown = source
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_preferences'",
      )
      .get();

    await stagingImages.initialize();
    target = new Database(stagedDatabasePath);
    configureEncryptedDatabase(target, encryptionKey);
    applyMigrations(target);

    const insertText = target.prepare<
      [string, string, string, string | null, number],
      unknown
    >(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at, is_pinned)
      VALUES (?, 'text', ?, NULL, ?, ?, ?)
    `);
    const insertImage = target.prepare<
      [string, string, string, string | null, number],
      unknown
    >(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at, is_pinned)
      VALUES (?, 'image', NULL, ?, ?, ?, ?)
    `);
    const rows: IterableIterator<unknown> = source
      .prepare<[], unknown>(`
        SELECT hash, type, text_content, image_path, last_copied_at,
          expires_at, ${hasPinnedColumn ? 'is_pinned' : '0 AS is_pinned'}
        FROM clipboard_items
        ORDER BY hash
      `)
      .iterate();

    for (const value of rows) {
      if (!isRecord(value)) {
        throw new Error('Invalid legacy clipboard database row');
      }
      const hash = readString(value, 'hash');
      const type = readString(value, 'type');
      const lastCopiedAt = readString(value, 'last_copied_at');
      const isPinned = readBoolean(value, 'is_pinned');
      const storedExpiry = readNullableString(value, 'expires_at');
      const expiresAt =
        storedExpiry === null && !isPinned
          ? expiresAfterRetention(lastCopiedAt)
          : storedExpiry;

      if (type === 'text') {
        const content = readNullableString(value, 'text_content');
        if (
          content === null ||
          readNullableString(value, 'image_path') !== null ||
          hashClipboardContent({ type, content }) !== hash
        ) {
          throw new Error('Legacy clipboard text failed integrity validation');
        }
        insertText.run(
          hash,
          content,
          lastCopiedAt,
          expiresAt,
          isPinned ? 1 : 0,
        );
        continue;
      }

      const legacyImagePath = readNullableString(value, 'image_path');
      if (
        type !== 'image' ||
        readNullableString(value, 'text_content') !== null ||
        legacyImagePath === null ||
        path.basename(legacyImagePath) !== legacyImagePath ||
        !LEGACY_IMAGE_FILENAME_PATTERN.test(legacyImagePath)
      ) {
        throw new Error('Invalid legacy clipboard image reference');
      }

      const png = await readFile(
        path.join(legacyImageDirectory, legacyImagePath),
      );
      if (hashClipboardContent({ type: 'image', content: png }) !== hash) {
        throw new Error('Legacy clipboard image failed integrity validation');
      }
      const imagePath = await stagingImages.write(png);
      try {
        insertImage.run(
          hash,
          imagePath,
          lastCopiedAt,
          expiresAt,
          isPinned ? 1 : 0,
        );
      } catch (error) {
        await stagingImages.remove(imagePath);
        throw error;
      }
    }

    if (isRecord(preferenceTable)) {
      const preferences: unknown[] = source
        .prepare<[], unknown>(
          'SELECT setting_key, value FROM app_preferences ORDER BY setting_key',
        )
        .all();
      const insertPreference = target.prepare<[string, string], unknown>(`
        INSERT OR REPLACE INTO app_preferences (setting_key, value)
        VALUES (?, ?)
      `);
      const copyPreferences = target.transaction(() => {
        for (const row of preferences) {
          if (!isRecord(row)) {
            throw new Error('Invalid legacy clipboard preference');
          }
          insertPreference.run(
            readString(row, 'setting_key'),
            readString(row, 'value'),
          );
        }
      });
      copyPreferences.immediate();
    }

    if (target.pragma('integrity_check', { simple: true }) !== 'ok') {
      throw new Error('Encrypted clipboard migration failed integrity check');
    }
    const verifyRows: unknown[] = target
      .prepare<[], unknown>(
        'SELECT hash, type, text_content, image_path FROM clipboard_items ORDER BY hash',
      )
      .all();
    for (const value of verifyRows) {
      if (!isRecord(value)) {
        throw new Error('Invalid encrypted clipboard migration row');
      }
      const hash = readString(value, 'hash');
      const type = readString(value, 'type');
      if (type === 'text') {
        const content = readNullableString(value, 'text_content');
        if (
          content === null ||
          hashClipboardContent({ type, content }) !== hash
        ) {
          throw new Error(
            'Encrypted clipboard migration text verification failed',
          );
        }
      } else if (type === 'image') {
        const imagePath = readNullableString(value, 'image_path');
        if (imagePath === null) {
          throw new Error(
            'Encrypted clipboard migration image path is missing',
          );
        }
        const content = await stagingImages.read(imagePath);
        if (hashClipboardContent({ type, content }) !== hash) {
          throw new Error(
            'Encrypted clipboard migration image verification failed',
          );
        }
      } else {
        throw new Error('Unsupported encrypted clipboard migration content');
      }
    }

    target.pragma('journal_mode = DELETE');
    target.close();
    target = null;
    source.close();
    source = null;
    stagingImages.close();

    await mkdir(imageDirectory, { recursive: true });
    for (const filename of await stagingImages.listStoredImages()) {
      await rename(
        path.join(stagedImageDirectory, filename),
        path.join(imageDirectory, filename),
      );
      publishedImages.push(filename);
    }
    await rename(stagedDatabasePath, databasePath);
    await rm(stagedImageDirectory, { recursive: true, force: true });
  } catch (error) {
    source?.close();
    target?.close();
    stagingImages.close();
    for (const filename of publishedImages) {
      try {
        await rm(path.join(imageDirectory, filename), { force: true });
      } catch (cleanupError) {
        onCleanupError(
          new Error(
            'Unable to remove an incomplete encrypted migration image',
            {
              cause: cleanupError,
            },
          ),
        );
      }
    }
    await rm(stagedDatabasePath, { force: true }).catch(onCleanupError);
    await rm(`${stagedDatabasePath}-wal`, { force: true }).catch(
      onCleanupError,
    );
    await rm(`${stagedDatabasePath}-shm`, { force: true }).catch(
      onCleanupError,
    );
    await rm(`${stagedDatabasePath}-journal`, { force: true }).catch(
      onCleanupError,
    );
    await rm(stagedImageDirectory, { recursive: true, force: true }).catch(
      onCleanupError,
    );
    throw error;
  }
};

const expiresAfterRetention = (timestamp: string): string => {
  const time = Date.parse(timestamp);

  if (!Number.isFinite(time)) {
    throw new TypeError('Invalid clipboard capture timestamp');
  }

  return new Date(time + TEMPORARY_ENTRY_RETENTION_MS).toISOString();
};

const escapeLikeQuery = (query: string): string =>
  query.replace(/[\\%_]/g, '\\$&');

export class PersistentClipboardStore implements ClipboardHistoryStore {
  readonly databasePath: string;
  readonly imageDirectory: string;
  readonly legacyDatabasePath: string;
  readonly legacyImageDirectory: string;

  private readonly database: Database.Database;
  private readonly imageFiles: ImageFileStore;
  private readonly findStatement: Database.Statement<[string], unknown>;
  private readonly insertTextStatement: Database.Statement<
    [string, string, string, string],
    unknown
  >;
  private readonly insertImageStatement: Database.Statement<
    [string, string, string, string],
    unknown
  >;
  private readonly updateLastCopiedAtStatement: Database.Statement<
    [string, string],
    unknown
  >;
  private readonly imagePathByHashStatement: Database.Statement<
    [string],
    unknown
  >;
  private readonly deleteByHashStatement: Database.Statement<[string], unknown>;
  private readonly expiredItemsStatement: Database.Statement<[string], unknown>;
  private readonly deleteExpiredItemsStatement: Database.Statement<
    [string],
    unknown
  >;
  private readonly setPinnedStatement: Database.Statement<
    [number, string | null, string],
    unknown
  >;
  private readonly pinnedStateStatement: Database.Statement<[string], unknown>;
  private readonly imageReferenceStatement: Database.Statement<
    [string],
    unknown
  >;
  private readonly imageReferenceCountStatement: Database.Statement<
    [string],
    unknown
  >;
  private readonly cleanupCandidatesStatement: Database.Statement<[], unknown>;
  private readonly cleanupCandidateByHashStatement: Database.Statement<
    [string],
    unknown
  >;
  private readonly onCleanupError: (error: Error) => void;
  private readonly getStartupModeStatement: Database.Statement<[], unknown>;
  private readonly clearStartupModeStatement: Database.Statement<[], unknown>;

  static async create(
    userDataPath: string,
    options: PersistentClipboardStoreOptions,
  ): Promise<PersistentClipboardStore> {
    if (options.encryptionKey.byteLength !== 32) {
      throw new TypeError('Clipboard database key must be 32 bytes');
    }
    await mkdir(userDataPath, { recursive: true });
    const onCleanupError =
      options.onCleanupError ??
      ((error: Error) =>
        console.error('Clipboard image cleanup pending', error));
    const databasePath = path.join(userDataPath, DATABASE_FILENAME);
    const currentPrefix = await readFilePrefix(databasePath);
    if (isPlainSQLiteFile(currentPrefix)) {
      throw new Error(
        'Plaintext data was found at the encrypted database path; preserve it for recovery',
      );
    }
    if (currentPrefix === null) {
      const legacyDatabasePath = path.join(
        userDataPath,
        LEGACY_DATABASE_FILENAME,
      );
      const legacyPrefix = await readFilePrefix(legacyDatabasePath);
      if (legacyPrefix !== null && !isPlainSQLiteFile(legacyPrefix)) {
        throw new Error(
          'The legacy clipboard database is not a recognized SQLite file',
        );
      }
      if (isPlainSQLiteFile(legacyPrefix)) {
        await migrateLegacyDatabase(
          userDataPath,
          options.encryptionKey,
          onCleanupError,
        );
      } else if (await hasLegacyImageFiles(userDataPath)) {
        throw new Error(
          'Legacy clipboard images exist without their database; preserve them for recovery',
        );
      }
    }
    const store = new PersistentClipboardStore(
      userDataPath,
      options.encryptionKey,
      onCleanupError,
    );

    try {
      await store.imageFiles.initialize();
      await store.recoverOrphanedImages();
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  private constructor(
    userDataPath: string,
    encryptionKey: Uint8Array,
    onCleanupError: (error: Error) => void,
  ) {
    this.databasePath = path.join(userDataPath, DATABASE_FILENAME);
    this.imageDirectory = path.join(userDataPath, IMAGE_DIRECTORY_NAME);
    this.legacyDatabasePath = path.join(userDataPath, LEGACY_DATABASE_FILENAME);
    this.legacyImageDirectory = path.join(
      userDataPath,
      LEGACY_IMAGE_DIRECTORY_NAME,
    );
    this.imageFiles = new ImageFileStore(this.imageDirectory, encryptionKey);
    this.onCleanupError = onCleanupError;
    this.database = new Database(this.databasePath);

    try {
      configureEncryptedDatabase(this.database, encryptionKey);
      this.database.pragma('journal_mode = WAL');
      applyMigrations(this.database);
    } catch (error) {
      this.database.close();
      throw error;
    }

    this.findStatement = this.database.prepare<[string], unknown>(`
      SELECT hash, type, text_content, image_path, last_copied_at, expires_at,
        is_pinned
      FROM clipboard_items
      WHERE hash = ?
    `);
    this.insertTextStatement = this.database.prepare<
      [string, string, string, string],
      unknown
    >(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at)
      VALUES (?, 'text', ?, NULL, ?, ?)
    `);
    this.insertImageStatement = this.database.prepare<
      [string, string, string, string],
      unknown
    >(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at)
      VALUES (?, 'image', NULL, ?, ?, ?)
    `);
    this.updateLastCopiedAtStatement = this.database.prepare<
      [string, string],
      unknown
    >(`
      UPDATE clipboard_items
      SET last_copied_at = ?
      WHERE hash = ?
    `);
    this.imagePathByHashStatement = this.database.prepare<[string], unknown>(`
      SELECT image_path
      FROM clipboard_items
      WHERE hash = ?
    `);
    this.deleteByHashStatement = this.database.prepare<[string], unknown>(`
      DELETE FROM clipboard_items
      WHERE hash = ?
    `);
    this.expiredItemsStatement = this.database.prepare<[string], unknown>(`
      SELECT hash, image_path
      FROM clipboard_items
      WHERE is_pinned = 0 AND expires_at IS NOT NULL AND expires_at <= ?
    `);
    this.deleteExpiredItemsStatement = this.database.prepare<
      [string],
      unknown
    >(`
      DELETE FROM clipboard_items
      WHERE is_pinned = 0 AND expires_at IS NOT NULL AND expires_at <= ?
    `);
    this.setPinnedStatement = this.database.prepare<
      [number, string | null, string],
      unknown
    >(`
      UPDATE clipboard_items
      SET is_pinned = ?, expires_at = ?
      WHERE hash = ?
    `);
    this.pinnedStateStatement = this.database.prepare<[string], unknown>(`
      SELECT is_pinned
      FROM clipboard_items
      WHERE hash = ?
    `);
    this.imageReferenceStatement = this.database.prepare<[string], unknown>(`
      SELECT 1
      FROM clipboard_items
      WHERE type = 'image' AND image_path = ?
      LIMIT 1
    `);
    this.imageReferenceCountStatement = this.database.prepare<
      [string],
      unknown
    >(`
      SELECT COUNT(*) AS reference_count
      FROM clipboard_items
      WHERE type = 'image' AND image_path = ?
    `);
    this.cleanupCandidatesStatement = this.database.prepare<[], unknown>(`
      SELECT hash, type, image_path, last_copied_at
      FROM clipboard_items
      WHERE is_pinned = 0
      ORDER BY last_copied_at ASC, hash ASC
    `);
    this.cleanupCandidateByHashStatement = this.database.prepare<
      [string],
      unknown
    >(`
      SELECT image_path, is_pinned, last_copied_at
      FROM clipboard_items
      WHERE hash = ?
    `);
    this.getStartupModeStatement = this.database.prepare<[], unknown>(`
      SELECT value
      FROM app_preferences
      WHERE setting_key = 'startup_mode'
    `);
    this.clearStartupModeStatement = this.database.prepare<[], unknown>(`
      DELETE FROM app_preferences
      WHERE setting_key = 'startup_mode'
    `);
  }

  async findByHash(hash: string): Promise<StoredClipboardItem | null> {
    const row: unknown = this.findStatement.get(hash);

    if (row === undefined) {
      return null;
    }

    if (!isRecord(row)) {
      throw new Error('Invalid clipboard database row');
    }

    const storedHash = readString(row, 'hash');
    const lastCopiedAt = readString(row, 'last_copied_at');
    const expiresAt = readNullableString(row, 'expires_at');
    const isPinned = readBoolean(row, 'is_pinned');
    const type = readString(row, 'type');
    const textContent = readNullableString(row, 'text_content');
    const imagePath = readNullableString(row, 'image_path');

    if (type === 'text') {
      if (textContent === null || imagePath !== null) {
        throw new Error(`Invalid text clipboard record for hash ${storedHash}`);
      }

      const item: StoredClipboardItem = {
        hash: storedHash,
        type,
        content: textContent,
        lastCopiedAt,
        expiresAt,
        isPinned,
      };

      if (hashClipboardContent(item) !== storedHash) {
        throw new Error(`Clipboard text hash mismatch for ${storedHash}`);
      }

      return item;
    }

    if (type === 'image') {
      if (textContent !== null || imagePath === null) {
        throw new Error(
          `Invalid image clipboard record for hash ${storedHash}`,
        );
      }

      const content = await this.imageFiles.read(imagePath);
      const item: StoredClipboardItem = {
        hash: storedHash,
        type,
        content,
        lastCopiedAt,
        expiresAt,
        isPinned,
      };

      if (hashClipboardContent(item) !== storedHash) {
        throw new Error(`Clipboard image hash mismatch for ${storedHash}`);
      }

      return item;
    }

    throw new Error(`Unsupported clipboard record type: ${type}`);
  }

  async insert(item: NewClipboardItem): Promise<void> {
    if (hashClipboardContent(item) !== item.hash) {
      throw new TypeError('Clipboard item hash does not match its content');
    }

    if (item.type === 'text') {
      this.runTransaction(() => {
        this.insertTextStatement.run(
          item.hash,
          item.content,
          item.lastCopiedAt,
          expiresAfterRetention(item.lastCopiedAt),
        );
      });
      return;
    }

    await this.imageFiles.initialize();
    const imagePath = await this.imageFiles.write(item.content);

    try {
      this.runTransaction(() => {
        this.insertImageStatement.run(
          item.hash,
          imagePath,
          item.lastCopiedAt,
          expiresAfterRetention(item.lastCopiedAt),
        );
      });
    } catch (error) {
      try {
        await this.imageFiles.remove(imagePath);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Clipboard insert failed; identifiable image orphan remains at ${imagePath}`,
        );
      }

      throw error;
    }
  }

  async updateLastCopiedAt(hash: string, lastCopiedAt: string): Promise<void> {
    this.runTransaction(() => {
      const result = this.updateLastCopiedAtStatement.run(lastCopiedAt, hash);

      if (result.changes === 0) {
        throw new Error(`Clipboard item not found: ${hash}`);
      }
    });
  }

  async getHistory(
    inputFilters: ClipboardHistoryFilters,
  ): Promise<ClipboardHistoryEntry[]> {
    const filters = parseClipboardHistoryFilters(inputFilters);
    await this.expireEntries();

    const conditions: string[] = [];
    const parameters: string[] = [];

    if (filters.type !== 'all') {
      conditions.push('type = ?');
      parameters.push(filters.type);
    }

    if (filters.pinnedOnly) {
      conditions.push('is_pinned = 1');
    }

    if (filters.query !== '') {
      conditions.push(
        "type = 'text' AND text_content LIKE ? ESCAPE '\\' COLLATE NOCASE",
      );
      parameters.push(`%${escapeLikeQuery(filters.query)}%`);
    }

    if (filters.fromDate !== '') {
      const fromDate = new Date(`${filters.fromDate}T00:00:00`);
      conditions.push('last_copied_at >= ?');
      parameters.push(fromDate.toISOString());
    }

    if (filters.toDate !== '') {
      const toDate = new Date(`${filters.toDate}T00:00:00`);
      toDate.setDate(toDate.getDate() + 1);
      conditions.push('last_copied_at < ?');
      parameters.push(toDate.toISOString());
    }

    const query = `
      SELECT hash, type, text_content, last_copied_at, expires_at, is_pinned
      FROM clipboard_items
      ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY last_copied_at DESC, hash DESC
      ${filters.limit === undefined ? '' : 'LIMIT ?'}
    `;
    const queryParameters =
      filters.limit === undefined ? parameters : [...parameters, filters.limit];
    const rows: unknown[] = this.database
      .prepare(query)
      .all(...queryParameters);
    const items: ClipboardHistoryEntry[] = [];

    for (const row of rows) {
      if (!isRecord(row)) {
        throw new Error('Invalid clipboard history row');
      }

      const hash = readString(row, 'hash');
      const type = readString(row, 'type');
      const content = readNullableString(row, 'text_content');
      const lastCopiedAt = readString(row, 'last_copied_at');
      const expiresAt = readNullableString(row, 'expires_at');
      const isPinned = readBoolean(row, 'is_pinned');

      if (type === 'text' && content !== null) {
        const item: ClipboardHistoryEntry = {
          hash,
          type,
          content,
          lastCopiedAt,
          expiresAt,
          isPinned,
        };

        if (hashClipboardContent(item) !== hash) {
          throw new Error(`Clipboard text hash mismatch for ${hash}`);
        }
        items.push(item);
      } else if (type === 'image' && content === null) {
        items.push({
          hash,
          type,
          content: null,
          lastCopiedAt,
          expiresAt,
          isPinned,
        });
      } else {
        throw new Error(`Invalid clipboard history record for ${hash}`);
      }
    }

    return items;
  }

  async setPinned(hash: string, isPinned: boolean): Promise<void> {
    this.runTransaction(() => {
      const row: unknown = this.pinnedStateStatement.get(hash);
      if (!isRecord(row)) {
        throw new Error(`Clipboard item not found: ${hash}`);
      }
      if (readBoolean(row, 'is_pinned') === isPinned) {
        return;
      }

      const expiresAt = isPinned
        ? null
        : expiresAfterRetention(new Date().toISOString());
      const result = this.setPinnedStatement.run(
        isPinned ? 1 : 0,
        expiresAt,
        hash,
      );

      if (result.changes === 0) {
        throw new Error(`Clipboard item not found: ${hash}`);
      }
    });
  }

  async deleteByHash(hash: string): Promise<void> {
    let imagePath: string | null = null;
    this.runTransaction(() => {
      const row: unknown = this.imagePathByHashStatement.get(hash);
      if (!isRecord(row)) {
        throw new Error(`Clipboard item not found: ${hash}`);
      }

      imagePath = readNullableString(row, 'image_path');
      const result = this.deleteByHashStatement.run(hash);
      if (result.changes === 0) {
        throw new Error(`Clipboard item not found: ${hash}`);
      }
    });

    if (imagePath !== null) {
      await this.removeImageIfUnreferenced(imagePath);
    }
  }

  async expireEntries(now = new Date()): Promise<number> {
    if (!Number.isFinite(now.getTime())) {
      throw new TypeError('Invalid clipboard expiry time');
    }

    const timestamp = now.toISOString();
    const rows: unknown[] = this.database
      .transaction((): unknown[] => {
        const expiredRows: unknown[] =
          this.expiredItemsStatement.all(timestamp);
        this.deleteExpiredItemsStatement.run(timestamp);
        return expiredRows;
      })
      .immediate();
    const imagePaths: string[] = [];

    for (const row of rows) {
      if (!isRecord(row)) {
        throw new Error('Invalid expired clipboard database row');
      }

      const imagePath = readNullableString(row, 'image_path');
      if (imagePath !== null) {
        imagePaths.push(imagePath);
      }
    }

    await this.removeDeletedImages(imagePaths);
    return rows.length;
  }

  async getManagedStorageUsage(): Promise<{
    databaseBytes: number;
    imageBytes: number;
  }> {
    const databaseFiles = [
      this.databasePath,
      `${this.databasePath}-wal`,
      `${this.databasePath}-shm`,
      `${this.databasePath}-journal`,
    ];
    let databaseBytes = 0;
    for (const filePath of databaseFiles) {
      databaseBytes += await this.getFileSize(filePath);
    }

    const imageSizes = await this.getStoredImageSizes();
    let imageBytes = 0;
    for (const bytes of imageSizes.values()) {
      imageBytes += bytes;
    }

    return { databaseBytes, imageBytes };
  }

  async previewTemporaryCleanup(): Promise<CleanupPreviewEntry[]> {
    const rows: unknown[] = this.cleanupCandidatesStatement.all();
    const candidates: CleanupPreviewEntry[] = [];
    const imageSizes = await this.getStoredImageSizes();
    for (const row of rows) {
      if (!isRecord(row)) {
        throw new Error('Invalid clipboard cleanup candidate');
      }

      const type = readString(row, 'type');
      if (type !== 'text' && type !== 'image') {
        throw new Error('Invalid clipboard cleanup candidate type');
      }
      const hash = readString(row, 'hash');
      const imagePath = readNullableString(row, 'image_path');
      let referenceCount = 0;
      if (imagePath !== null) {
        const referenceRow: unknown =
          this.imageReferenceCountStatement.get(imagePath);
        if (
          !isRecord(referenceRow) ||
          typeof referenceRow.reference_count !== 'number'
        ) {
          throw new Error('Invalid clipboard image reference count');
        }
        referenceCount = referenceRow.reference_count;
      }
      const imageBytes =
        imagePath === null || referenceCount !== 1
          ? 0
          : (imageSizes.get(imagePath) ?? 0);
      candidates.push({
        hash,
        type,
        lastCopiedAt: readString(row, 'last_copied_at'),
        imageBytes,
      });
    }
    return candidates;
  }

  async deleteTemporaryEntries(hashes: readonly string[]): Promise<number> {
    if (hashes.length === 0) {
      return 0;
    }
    if (
      hashes.some((hash) => !/^[a-f0-9]{64}$/.test(hash)) ||
      new Set(hashes).size !== hashes.length
    ) {
      throw new TypeError('Invalid clipboard cleanup selection');
    }

    const imagePaths = this.database
      .transaction(() => {
        const selected: Array<{
          hash: string;
          imagePath: string | null;
          lastCopiedAt: string;
        }> = [];
        for (const hash of hashes) {
          const row: unknown = this.cleanupCandidateByHashStatement.get(hash);
          if (!isRecord(row) || readBoolean(row, 'is_pinned')) {
            throw new Error(
              `Clipboard item is not eligible for cleanup: ${hash}`,
            );
          }
          selected.push({
            hash,
            imagePath: readNullableString(row, 'image_path'),
            lastCopiedAt: readString(row, 'last_copied_at'),
          });
        }
        selected.sort(
          (left, right) =>
            left.lastCopiedAt.localeCompare(right.lastCopiedAt) ||
            left.hash.localeCompare(right.hash),
        );

        const paths: string[] = [];
        for (const { hash, imagePath } of selected) {
          if (imagePath !== null) {
            paths.push(imagePath);
          }
          const result = this.deleteByHashStatement.run(hash);
          if (result.changes !== 1) {
            throw new Error(`Clipboard item was not deleted: ${hash}`);
          }
        }
        return paths;
      })
      .immediate();

    await this.removeDeletedImages(imagePaths);
    return hashes.length;
  }

  getLegacyStartupMode(): string {
    const row: unknown = this.getStartupModeStatement.get();
    if (!isRecord(row) || typeof row.value !== 'string') {
      throw new Error('Invalid saved Windows startup preference');
    }

    return row.value;
  }

  clearLegacyStartupMode(): void {
    this.runTransaction(() => {
      this.clearStartupModeStatement.run();
    });
  }

  async hasLegacyPlaintextData(): Promise<boolean> {
    return (
      isPlainSQLiteFile(await readFilePrefix(this.legacyDatabasePath)) ||
      (await hasLegacyImageFiles(path.dirname(this.legacyDatabasePath)))
    );
  }

  async removeLegacyPlaintextData(): Promise<void> {
    const prefix = await readFilePrefix(this.legacyDatabasePath);
    if (isPlainSQLiteFile(prefix)) {
      await rm(this.legacyDatabasePath);
      for (const suffix of ['-wal', '-shm', '-journal']) {
        await rm(`${this.legacyDatabasePath}${suffix}`, { force: true });
      }
    }

    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(this.legacyImageDirectory, {
        withFileTypes: true,
      });
    } catch (error) {
      if (isMissingFileError(error)) {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      if (entry.isFile() && LEGACY_IMAGE_FILENAME_PATTERN.test(entry.name)) {
        await rm(path.join(this.legacyImageDirectory, entry.name));
      }
    }
  }

  close(): void {
    if (this.database.open) {
      this.database.close();
    }
    this.imageFiles.close();
  }

  private async removeDeletedImages(imagePaths: string[]): Promise<void> {
    for (const imagePath of imagePaths) {
      await this.removeImageIfUnreferenced(imagePath);
    }
  }

  private async recoverOrphanedImages(): Promise<void> {
    let imageFiles: string[];

    try {
      imageFiles = await this.imageFiles.listStoredImages();
    } catch (error) {
      this.reportCleanupFailure(this.imageDirectory, error);
      return;
    }

    for (const imagePath of imageFiles) {
      await this.removeImageIfUnreferenced(imagePath);
    }
  }

  private async removeImageIfUnreferenced(imagePath: string): Promise<void> {
    try {
      if (this.imageReferenceStatement.get(imagePath) !== undefined) {
        return;
      }
    } catch (error) {
      this.reportCleanupFailure(imagePath, error);
      return;
    }

    try {
      await this.imageFiles.remove(imagePath);
    } catch (error) {
      this.reportCleanupFailure(imagePath, error);
    }
  }

  private async getFileSize(filePath: string): Promise<number> {
    try {
      const file = await lstat(filePath);
      return file.isFile() ? file.size : 0;
    } catch (error) {
      if (isMissingFileError(error)) {
        return 0;
      }
      throw error;
    }
  }

  private async getStoredImageSizes(): Promise<Map<string, number>> {
    const filenames = await this.imageFiles.listStoredImages();
    const sizes = new Map<string, number>();
    for (const filename of filenames) {
      sizes.set(
        filename,
        await this.getFileSize(path.join(this.imageDirectory, filename)),
      );
    }
    return sizes;
  }

  private reportCleanupFailure(imagePath: string, error: unknown): void {
    const targetPath = path.isAbsolute(imagePath)
      ? imagePath
      : path.join(this.imageDirectory, imagePath);
    this.onCleanupError(
      new AggregateError(
        [error],
        `Clipboard image cleanup pending for ${targetPath}`,
      ),
    );
  }

  private runTransaction(operation: () => void): void {
    this.database.transaction(operation).immediate();
  }
}
