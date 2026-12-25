import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
} from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { generateRecoveryKey, parseRecoveryKey } from '../backup/backup-crypto';
import type { KeyProtector } from './local-key-store';

const PORTABLE_MAGIC = Buffer.from('CLPPRT01', 'ascii');
const PORTABLE_VERSION = 1;
const MODE_PASSWORD = 1;
const MODE_RECOVERY_KEY = 2;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = PORTABLE_MAGIC.length + 1 + 1 + SALT_BYTES + NONCE_BYTES;
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;

export class PortableCredentialError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PortableCredentialError';
  }
}

export type PortableCredentialSecret =
  | { mode: 'password'; password: string }
  | { mode: 'recovery-key'; recoveryKey: string };

const derivePasswordKey = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_BYTES, SCRYPT_OPTIONS, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });

const assertValidPassword = (password: string): void => {
  if (
    typeof password !== 'string' ||
    password.length < MIN_PASSWORD_LENGTH ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    throw new PortableCredentialError(
      `Credential password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
    );
  }
};

/**
 * Wraps a 32-byte storage key using a DPAPI-independent portable credential
 * (password via scrypt or a 256-bit recovery key) with AES-256-GCM.
 */
export const wrapStorageKeyPortable = async (
  storageKey: Uint8Array,
  secret: PortableCredentialSecret,
): Promise<Buffer> => {
  if (storageKey.byteLength !== KEY_BYTES) {
    throw new TypeError('Storage key must be 32 bytes');
  }

  let modeByte: number;
  let salt: Buffer;
  let wrappingKey: Buffer;
  if (secret.mode === 'password') {
    assertValidPassword(secret.password);
    modeByte = MODE_PASSWORD;
    salt = randomBytes(SALT_BYTES);
    wrappingKey = await derivePasswordKey(secret.password, salt);
  } else {
    modeByte = MODE_RECOVERY_KEY;
    salt = Buffer.alloc(SALT_BYTES, 0);
    wrappingKey = parseRecoveryKey(secret.recoveryKey);
  }

  try {
    const nonce = randomBytes(NONCE_BYTES);
    const header = Buffer.concat([
      PORTABLE_MAGIC,
      Buffer.from([PORTABLE_VERSION, modeByte]),
      salt,
      nonce,
    ]);
    const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([
      cipher.update(storageKey),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([header, ciphertext, tag]);
  } finally {
    wrappingKey.fill(0);
  }
};

/**
 * Unwraps a 32-byte storage key from a DPAPI-independent portable credential.
 */
export const unwrapStorageKeyPortable = async (
  wrapped: Uint8Array,
  secret: PortableCredentialSecret,
): Promise<Buffer> => {
  const data = Buffer.from(wrapped);
  if (
    data.length !== HEADER_BYTES + KEY_BYTES + TAG_BYTES ||
    !data.subarray(0, PORTABLE_MAGIC.length).equals(PORTABLE_MAGIC) ||
    data[PORTABLE_MAGIC.length] !== PORTABLE_VERSION
  ) {
    throw new PortableCredentialError(
      'Unrecognized or corrupt portable credential',
    );
  }

  const modeByte = data[PORTABLE_MAGIC.length + 1];
  const expectedMode =
    secret.mode === 'password' ? MODE_PASSWORD : MODE_RECOVERY_KEY;
  if (modeByte !== expectedMode) {
    throw new PortableCredentialError(
      `Portable credential requires a ${modeByte === MODE_PASSWORD ? 'password' : 'recovery-key'}`,
    );
  }

  const header = data.subarray(0, HEADER_BYTES);
  const salt = data.subarray(
    PORTABLE_MAGIC.length + 2,
    PORTABLE_MAGIC.length + 2 + SALT_BYTES,
  );
  const nonce = data.subarray(
    PORTABLE_MAGIC.length + 2 + SALT_BYTES,
    HEADER_BYTES,
  );
  const tag = data.subarray(data.length - TAG_BYTES);
  const ciphertext = data.subarray(HEADER_BYTES, data.length - TAG_BYTES);

  let wrappingKey: Buffer;
  if (secret.mode === 'password') {
    if (typeof secret.password !== 'string' || secret.password.length === 0) {
      throw new PortableCredentialError('Credential password is required');
    }
    wrappingKey = await derivePasswordKey(secret.password, salt);
  } else {
    wrappingKey = parseRecoveryKey(secret.recoveryKey);
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', wrappingKey, nonce);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (key.length !== KEY_BYTES) {
      key.fill(0);
      throw new PortableCredentialError(
        'Unwrapped storage key has invalid size',
      );
    }
    return key;
  } catch (error) {
    if (error instanceof PortableCredentialError) {
      throw error;
    }
    throw new PortableCredentialError(
      'Failed to unlock portable credential; check your password or recovery key',
      { cause: error },
    );
  } finally {
    wrappingKey.fill(0);
  }
};

export const exportPortableCredentialFile = async (
  targetPath: string,
  storageKey: Uint8Array,
  secret?: PortableCredentialSecret,
): Promise<{ recoveryKey?: string }> => {
  const generatedRecoveryKey = secret ? undefined : generateRecoveryKey();
  const resolvedSecret: PortableCredentialSecret = secret ?? {
    mode: 'recovery-key',
    recoveryKey: generatedRecoveryKey!,
  };
  const wrapped = await wrapStorageKeyPortable(storageKey, resolvedSecret);
  const tempPath = `${targetPath}.${randomBytes(8).toString('hex')}.tmp`;
  const handle = await open(tempPath, 'wx');
  try {
    await handle.writeFile(wrapped);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(tempPath, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  return generatedRecoveryKey ? { recoveryKey: generatedRecoveryKey } : {};
};

export const importPortableCredentialFile = async (
  filePath: string,
  secret: PortableCredentialSecret,
): Promise<Buffer> => {
  const bytes = await readFile(filePath);
  return unwrapStorageKeyPortable(bytes, secret);
};

/**
 * KeyProtector implementation backed by a portable password or recovery key,
 * completely independent of OS DPAPI / safeStorage.
 */
export class PortableKeyProtector implements KeyProtector {
  constructor(private readonly secret: PortableCredentialSecret) {}

  async ensureAvailable(): Promise<void> {
    if (this.secret.mode === 'password') {
      assertValidPassword(this.secret.password);
    } else {
      const key = parseRecoveryKey(this.secret.recoveryKey);
      key.fill(0);
    }
  }

  async encrypt(plainText: string): Promise<Buffer> {
    const raw = Buffer.from(plainText, 'base64');
    if (raw.length !== KEY_BYTES) {
      throw new PortableCredentialError(
        'PortableKeyProtector requires a 32-byte base64 key',
      );
    }
    try {
      return await wrapStorageKeyPortable(raw, this.secret);
    } finally {
      raw.fill(0);
    }
  }

  async decrypt(
    encrypted: Buffer,
  ): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
    const key = await unwrapStorageKeyPortable(encrypted, this.secret);
    try {
      return {
        plainText: key.toString('base64'),
        shouldReEncrypt: false,
      };
    } finally {
      key.fill(0);
    }
  }
}
