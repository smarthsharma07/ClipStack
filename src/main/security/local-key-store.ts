import { randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';

const KEY_FILENAME = 'local-encryption-key.bin';
const KEY_MAGIC = Buffer.from('CLIPKEY01', 'ascii');
const KEY_BYTES = 32;
const ENCRYPTED_DATABASE_FILENAME = 'clipstack.encrypted.sqlite3';
const ENCRYPTED_IMAGE_DIRECTORY = 'clipboard-images-encrypted';
const ENCRYPTED_IMAGE_PATTERN = /^image-[a-f0-9-]{36}\.csi$/;

export interface KeyProtector {
  ensureAvailable(): Promise<void>;
  encrypt(plainText: string): Promise<Buffer>;
  decrypt(
    encrypted: Buffer,
  ): Promise<{ plainText: string; shouldReEncrypt: boolean }>;
}

export interface LocalKeyStoreOptions {
  protector: KeyProtector;
  hasEncryptedData: boolean;
}

export class EncryptionKeyUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EncryptionKeyUnavailableError';
  }
}

export class LocalKeyStore {
  private readonly filePath: string;
  private readonly protector: KeyProtector;
  private key: Buffer;

  private constructor(filePath: string, key: Buffer, protector: KeyProtector) {
    this.filePath = filePath;
    this.key = key;
    this.protector = protector;
  }

  static async create(
    userDataPath: string,
    options: LocalKeyStoreOptions,
  ): Promise<LocalKeyStore> {
    await options.protector.ensureAvailable();
    await mkdir(userDataPath, { recursive: true });
    const filePath = path.join(userDataPath, KEY_FILENAME);
    let wrappedKey: Buffer;

    try {
      wrappedKey = await readFile(filePath);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw new EncryptionKeyUnavailableError(
          'Unable to read the local encryption key',
          { cause: error },
        );
      }
      if (options.hasEncryptedData) {
        throw new EncryptionKeyUnavailableError(
          'The local encryption key is missing',
        );
      }

      const key = randomBytes(KEY_BYTES);
      const store = new LocalKeyStore(filePath, key, options.protector);
      try {
        await store.persistKey(key);
        return store;
      } catch (error) {
        store.close();
        throw new EncryptionKeyUnavailableError(
          'Unable to protect the local encryption key',
          { cause: error },
        );
      }
    }

    if (
      wrappedKey.length <= KEY_MAGIC.length ||
      !wrappedKey.subarray(0, KEY_MAGIC.length).equals(KEY_MAGIC)
    ) {
      throw new EncryptionKeyUnavailableError(
        'The local encryption key file is invalid',
      );
    }

    let decrypted: { plainText: string; shouldReEncrypt: boolean };
    try {
      decrypted = await options.protector.decrypt(
        wrappedKey.subarray(KEY_MAGIC.length),
      );
    } catch (error) {
      throw new EncryptionKeyUnavailableError(
        'The local encryption key cannot be accessed',
        { cause: error },
      );
    }

    const key = decodeKey(decrypted.plainText);
    const store = new LocalKeyStore(filePath, key, options.protector);
    if (decrypted.shouldReEncrypt) {
      try {
        await store.persistKey(key);
      } catch (error) {
        store.close();
        throw new EncryptionKeyUnavailableError(
          'Unable to update the protected local encryption key',
          { cause: error },
        );
      }
    }
    return store;
  }

  getKey(): Buffer {
    if (this.key.length !== KEY_BYTES) {
      throw new EncryptionKeyUnavailableError(
        'The local encryption key is no longer available',
      );
    }
    return Buffer.from(this.key);
  }

  close(): void {
    this.key.fill(0);
  }

  private async persistKey(key: Buffer): Promise<void> {
    const wrapped = await this.protector.encrypt(key.toString('base64'));
    const temporaryPath = `${this.filePath}.${randomBytes(16).toString('hex')}.tmp`;
    const file = await open(temporaryPath, 'wx');
    try {
      await file.writeFile(Buffer.concat([KEY_MAGIC, wrapped]));
      await file.sync();
    } catch (error) {
      await file.close();
      await rm(temporaryPath, { force: true });
      throw error;
    }
    await file.close();

    try {
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }
}

export const hasEncryptedStoreArtifacts = async (
  userDataPath: string,
): Promise<boolean> => {
  try {
    await lstat(path.join(userDataPath, ENCRYPTED_DATABASE_FILENAME));
    return true;
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }

  try {
    const images = await readdir(
      path.join(userDataPath, ENCRYPTED_IMAGE_DIRECTORY),
      { withFileTypes: true },
    );
    return images.some(
      (entry) => entry.isFile() && ENCRYPTED_IMAGE_PATTERN.test(entry.name),
    );
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw error;
  }
};

const decodeKey = (value: string): Buffer => {
  const key = Buffer.from(value, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== value) {
    key.fill(0);
    throw new EncryptionKeyUnavailableError(
      'The protected local encryption key has an invalid format',
    );
  }
  return key;
};

const isMissingFileError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';
