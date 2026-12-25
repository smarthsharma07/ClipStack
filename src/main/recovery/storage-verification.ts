import Database from 'better-sqlite3-multiple-ciphers';
import { createHmac } from 'node:crypto';
import { open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { hashClipboardContent } from '../clipboard/content-processor';
import { IMAGE_FILENAME_PATTERN } from '../clipboard/image-file-store';
import {
  configureEncryptedDatabase,
  CURRENT_SCHEMA_VERSION,
} from '../clipboard/persistent-clipboard-store';
import { decryptImage } from '../security/encrypted-image';
import {
  directoryFingerprint,
  fileFingerprint,
  fingerprintsEqual,
  inspectEntry,
} from './restore-fs';
import type { DirectoryFingerprint, FileFingerprint } from './restore-types';

/**
 * Encryption-key compatibility is established in two independent layers:
 *
 * 1. Declared compatibility: bundles and journals carry a key fingerprint,
 *    HMAC-SHA256(key, KEY_CHECK_CONTEXT). It reveals nothing useful about the
 *    256-bit key but lets the coordinator reject a mismatched bundle with an
 *    explicit KEY_MISMATCH before opening anything.
 * 2. Proven compatibility: the database must actually decrypt and pass an
 *    integrity check under the current key, and every image file must pass
 *    AES-GCM authentication and match its recorded content hash.
 *
 * A bundle that passes (1) but fails (2) is reported as corrupt or tampered,
 * never silently accepted.
 */
const KEY_CHECK_CONTEXT = 'clipstack:storage-key-check:v1';
const SQLITE_PLAINTEXT_HEADER = Buffer.from('SQLite format 3\0', 'ascii');

export const computeKeyFingerprint = (key: Uint8Array): string => {
  if (key.byteLength !== 32) {
    throw new TypeError('Storage key must be 32 bytes');
  }
  return createHmac('sha256', key)
    .update(KEY_CHECK_CONTEXT, 'utf8')
    .digest('hex');
};

export class StorageVerificationError extends Error {
  constructor(
    readonly code: 'KEY_MISMATCH' | 'CANDIDATE_INVALID',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'StorageVerificationError';
  }
}

export interface VerifiedStorage {
  schemaVersion: number;
  databaseFingerprint: FileFingerprint;
  imagesFingerprint: DirectoryFingerprint;
  itemCount: number;
  imageCount: number;
}

export type StorageVerifier = (
  databasePath: string,
  imageDirectory: string,
  key: Uint8Array,
) => Promise<VerifiedStorage>;

const invalid = (message: string, cause?: unknown): never => {
  throw new StorageVerificationError(
    'CANDIDATE_INVALID',
    message,
    cause === undefined ? undefined : { cause },
  );
};

const readPrefix = async (filePath: string): Promise<Buffer> => {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(SQLITE_PLAINTEXT_HEADER.length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

/**
 * Fully verifies an encrypted database plus image directory pair under `key`.
 * The database is opened read-only and must be in rollback-journal mode so the
 * verification itself cannot create or consume WAL sidecars.
 */
export const verifyEncryptedStorage: StorageVerifier = async (
  databasePath,
  imageDirectory,
  key,
) => {
  if ((await inspectEntry(databasePath)) !== 'file') {
    invalid('The database is missing or is not a regular file');
  }
  if ((await inspectEntry(imageDirectory)) !== 'directory') {
    invalid('The image directory is missing or is not a real directory');
  }
  if ((await readPrefix(databasePath)).equals(SQLITE_PLAINTEXT_HEADER)) {
    invalid('The database is plaintext SQLite, not an encrypted database');
  }

  const fingerprintBefore = await fileFingerprint(databasePath);
  const imageHashes = new Map<string, string>();
  let schemaVersion = 0;
  let itemCount = 0;

  let database: Database.Database | null = null;
  try {
    try {
      database = new Database(databasePath, {
        readonly: true,
        fileMustExist: true,
      });
      configureEncryptedDatabase(database, key);
      database.prepare('SELECT count(*) AS n FROM sqlite_master').get();
    } catch (error) {
      invalid(
        'The database cannot be decrypted with the current storage key',
        error,
      );
    }
    const db = database as Database.Database;

    if (db.pragma('journal_mode', { simple: true }) === 'wal') {
      invalid('The database must not be in WAL mode');
    }
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') {
      invalid('The database failed its integrity check');
    }
    const version: unknown = db.pragma('user_version', { simple: true });
    if (
      typeof version !== 'number' ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      version > CURRENT_SCHEMA_VERSION
    ) {
      invalid('The database schema version is not supported');
    }
    schemaVersion = version as number;

    const table: unknown = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clipboard_items'",
      )
      .get();
    if (!isRecord(table)) {
      invalid('The database has no clipboard history table');
    }

    const rows = db
      .prepare(
        'SELECT hash, type, text_content, image_path FROM clipboard_items',
      )
      .iterate() as IterableIterator<unknown>;
    for (const row of rows) {
      itemCount += 1;
      if (!isRecord(row) || typeof row.hash !== 'string') {
        invalid('The database contains a malformed row');
      }
      const record = row as Record<string, unknown>;
      const hash = record.hash as string;
      if (record.type === 'text') {
        if (
          typeof record.text_content !== 'string' ||
          record.image_path !== null ||
          hashClipboardContent({
            type: 'text',
            content: record.text_content,
          }) !== hash
        ) {
          invalid('A text entry failed its integrity check');
        }
      } else if (record.type === 'image') {
        const imagePath = record.image_path;
        if (
          record.text_content !== null ||
          typeof imagePath !== 'string' ||
          path.basename(imagePath) !== imagePath ||
          !IMAGE_FILENAME_PATTERN.test(imagePath)
        ) {
          invalid('An image entry has an invalid file reference');
        }
        const existing = imageHashes.get(imagePath as string);
        if (existing !== undefined && existing !== hash) {
          invalid('An image file is referenced by conflicting entries');
        }
        imageHashes.set(imagePath as string, hash);
      } else {
        invalid('The database contains an unsupported entry type');
      }
    }
  } catch (error) {
    if (error instanceof StorageVerificationError) {
      throw error;
    }
    invalid('The database could not be verified', error);
  } finally {
    database?.close();
  }

  const fingerprintAfter = await fileFingerprint(databasePath);
  if (!fingerprintsEqual(fingerprintBefore, fingerprintAfter)) {
    invalid('The database changed while it was being verified');
  }

  const entries = await readdir(imageDirectory, { withFileTypes: true });
  const present = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile() || !IMAGE_FILENAME_PATTERN.test(entry.name)) {
      invalid(`Unexpected entry in the image directory: ${entry.name}`);
    }
    if (!imageHashes.has(entry.name)) {
      invalid(
        `The image directory contains an unreferenced file: ${entry.name}`,
      );
    }
    present.add(entry.name);
  }
  for (const [filename, hash] of imageHashes) {
    if (!present.has(filename)) {
      invalid(`A referenced image file is missing: ${filename}`);
    }
    let content: Buffer | null = null;
    try {
      content = decryptImage(
        await readFile(path.join(imageDirectory, filename)),
        key,
      );
    } catch (error) {
      invalid(
        `An image file cannot be decrypted with the current storage key: ${filename}`,
        error,
      );
    }
    if (
      content === null ||
      hashClipboardContent({ type: 'image', content }) !== hash
    ) {
      invalid(`An image file does not match its entry: ${filename}`);
    }
  }

  return {
    schemaVersion,
    databaseFingerprint: fingerprintAfter,
    imagesFingerprint: await directoryFingerprint(imageDirectory),
    itemCount,
    imageCount: imageHashes.size,
  };
};
