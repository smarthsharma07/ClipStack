import Database from 'better-sqlite3';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { hashClipboardContent } from './content-processor';
import { ImageFileStore } from './image-file-store';
import type { ClipboardStore } from './clipboard-store';
import type { NewClipboardItem, StoredClipboardItem } from './clipboard-types';

interface SchemaMigration {
  version: number;
  sql: string;
}

const DATABASE_FILENAME = 'clipstack.sqlite3';
const IMAGE_DIRECTORY_NAME = 'clipboard-images';
const CURRENT_SCHEMA_VERSION = 1;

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

export class PersistentClipboardStore implements ClipboardStore {
  readonly databasePath: string;
  readonly imageDirectory: string;

  private readonly database: Database.Database;
  private readonly imageFiles: ImageFileStore;
  private readonly findStatement: Database.Statement<[string], unknown>;
  private readonly insertTextStatement: Database.Statement<
    [string, string, string],
    unknown
  >;
  private readonly insertImageStatement: Database.Statement<
    [string, string, string],
    unknown
  >;
  private readonly updateLastCopiedAtStatement: Database.Statement<
    [string, string],
    unknown
  >;

  static async create(userDataPath: string): Promise<PersistentClipboardStore> {
    await mkdir(userDataPath, { recursive: true });
    const store = new PersistentClipboardStore(userDataPath);

    try {
      await store.imageFiles.initialize();
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  private constructor(userDataPath: string) {
    this.databasePath = path.join(userDataPath, DATABASE_FILENAME);
    this.imageDirectory = path.join(userDataPath, IMAGE_DIRECTORY_NAME);
    this.imageFiles = new ImageFileStore(this.imageDirectory);
    this.database = new Database(this.databasePath);

    try {
      this.migrate();
    } catch (error) {
      this.database.close();
      throw error;
    }

    this.findStatement = this.database.prepare<[string], unknown>(`
      SELECT hash, type, text_content, image_path, last_copied_at, expires_at
      FROM clipboard_items
      WHERE hash = ?
    `);
    this.insertTextStatement = this.database.prepare<
      [string, string, string],
      unknown
    >(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at)
      VALUES (?, 'text', ?, NULL, ?, NULL)
    `);
    this.insertImageStatement = this.database.prepare<
      [string, string, string],
      unknown
    >(`
      INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at)
      VALUES (?, 'image', NULL, ?, ?, NULL)
    `);
    this.updateLastCopiedAtStatement = this.database.prepare<
      [string, string],
      unknown
    >(`
      UPDATE clipboard_items
      SET last_copied_at = ?
      WHERE hash = ?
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
        );
      });
      return;
    }

    await this.imageFiles.initialize();
    const imagePath = await this.imageFiles.write(item.hash, item.content);

    try {
      this.runTransaction(() => {
        this.insertImageStatement.run(item.hash, imagePath, item.lastCopiedAt);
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

  close(): void {
    if (this.database.open) {
      this.database.close();
    }
  }

  private migrate(): void {
    const versionRow: unknown = this.database
      .prepare('PRAGMA user_version')
      .get();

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

      this.database
        .transaction(() => {
          this.database.exec(migration.sql);
          this.database
            .prepare(
              'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
            )
            .run(migration.version, new Date().toISOString());
          this.database.pragma(`user_version = ${migration.version}`);
        })
        .immediate();
    }
  }

  private runTransaction(operation: () => void): void {
    this.database.transaction(operation).immediate();
  }
}
