import { PersistentClipboardStore } from '../src/main/clipboard/persistent-clipboard-store';
import Database from 'better-sqlite3-multiple-ciphers';

const TEST_ENCRYPTION_KEY = Buffer.alloc(32, 0x31);

export const createTestStore = (
  userDataPath: string,
  options: { onCleanupError?: (error: Error) => void } = {},
): Promise<PersistentClipboardStore> =>
  PersistentClipboardStore.create(userDataPath, {
    ...options,
    encryptionKey: TEST_ENCRYPTION_KEY,
  });

export const openTestEncryptedDatabase = (
  databasePath: string,
  options: { readonly?: boolean; fileMustExist?: boolean } = {},
): Database.Database => {
  const database = new Database(databasePath, options);
  database.pragma("cipher='sqlcipher'");
  database.pragma('legacy=4');
  database.key(Buffer.from(TEST_ENCRYPTION_KEY));
  return database;
};
