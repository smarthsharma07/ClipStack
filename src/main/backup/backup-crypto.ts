import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
} from 'node:crypto';
import { hashClipboardContent } from '../clipboard/content-processor';
import type { StoredClipboardItem } from '../clipboard/clipboard-types';
import { CURRENT_SCHEMA_VERSION } from '../clipboard/persistent-clipboard-store';
import {
  BACKUP_FORMAT_VERSION,
  type BackupImageRecord,
  type BackupItemRecord,
  type BackupPayloadV1,
  type BackupProtectionMode,
  type BackupTextRecord,
} from './backup-types';

const BACKUP_MAGIC = Buffer.from('CLPBCK01', 'ascii');
const MODE_LOCAL_KEY = 1;
const MODE_PASSWORD = 2;
const MODE_RECOVERY_KEY = 3;
const MODE_PORTABLE_DUAL = 4;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = BACKUP_MAGIC.length + 1 + 1 + SALT_BYTES + NONCE_BYTES;
// Dual-wrapped portable header: magic(8) + ver(1) + mode(1) + salt(16) +
// pwSlot(12+32+16=60) + rkSlot(12+32+16=60) + payloadNonce(12) = 158 bytes
const KEY_SLOT_BYTES = NONCE_BYTES + KEY_BYTES + TAG_BYTES;
const DUAL_HEADER_BYTES =
  BACKUP_MAGIC.length +
  1 +
  1 +
  SALT_BYTES +
  KEY_SLOT_BYTES +
  KEY_SLOT_BYTES +
  NONCE_BYTES;
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const LOCAL_BACKUP_CONTEXT = 'clipstack:local-backup-key:v1';
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const MAX_BACKUP_FILE_BYTES = 256 * 1024 * 1024;

export class BackupCryptoError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'BackupCryptoError';
  }
}

export type BackupCredential =
  | { mode: 'local-key'; localKey: Uint8Array }
  | { mode: 'password'; password: string }
  | { mode: 'recovery-key'; recoveryKey: string };

export const deriveLocalBackupKey = (localKey: Uint8Array): Buffer => {
  if (localKey.byteLength !== KEY_BYTES) {
    throw new TypeError('Local storage key must be 32 bytes');
  }
  return createHmac('sha256', localKey)
    .update(LOCAL_BACKUP_CONTEXT, 'utf8')
    .digest();
};

export const generateRecoveryKey = (): string => {
  const hex = randomBytes(KEY_BYTES).toString('hex').toUpperCase();
  return hex.match(/.{1,4}/g)!.join('-');
};

export const parseRecoveryKey = (input: string): Buffer => {
  if (typeof input !== 'string') {
    throw new BackupCryptoError('Recovery key must be a string');
  }
  const normalized = input.replace(/[\s-]+/g, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new BackupCryptoError(
      'Recovery key must be 64 hexadecimal characters',
    );
  }
  return Buffer.from(normalized, 'hex');
};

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
    throw new BackupCryptoError(
      `Backup password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
    );
  }
};

const toBackupRecord = (item: StoredClipboardItem): BackupItemRecord => {
  if (!item.isPinned) {
    throw new BackupCryptoError('Automatic backups only include pinned items');
  }
  if (item.type === 'text') {
    const computed = hashClipboardContent({
      type: 'text',
      content: item.content,
    });
    if (computed !== item.hash) {
      throw new BackupCryptoError(
        `Pinned text item failed integrity check: ${item.hash}`,
      );
    }
    const record: BackupTextRecord = {
      hash: item.hash,
      type: 'text',
      content: item.content,
      lastCopiedAt: item.lastCopiedAt,
      expiresAt: null,
      isPinned: true,
    };
    return record;
  }

  const computed = hashClipboardContent({
    type: 'image',
    content: item.content,
  });
  if (computed !== item.hash) {
    throw new BackupCryptoError(
      `Pinned image item failed integrity check: ${item.hash}`,
    );
  }
  const record: BackupImageRecord = {
    hash: item.hash,
    type: 'image',
    contentBase64: Buffer.from(item.content).toString('base64'),
    lastCopiedAt: item.lastCopiedAt,
    expiresAt: null,
    isPinned: true,
  };
  return record;
};

const computeItemsDigest = (items: readonly BackupItemRecord[]): string =>
  createHash('sha256').update(JSON.stringify(items), 'utf8').digest('hex');

const buildBackupPayload = (
  items: readonly StoredClipboardItem[],
  options: { backupId?: string; now?: () => Date },
): BackupPayloadV1 => {
  const backupId = options.backupId ?? randomUUID();
  if (!UUID_V4_PATTERN.test(backupId)) {
    throw new TypeError('Invalid backup identifier');
  }
  const createdAt = (options.now ?? (() => new Date()))().toISOString();
  const records = items.map(toBackupRecord);
  records.sort(
    (left, right) =>
      right.lastCopiedAt.localeCompare(left.lastCopiedAt) ||
      right.hash.localeCompare(left.hash),
  );

  return {
    version: BACKUP_FORMAT_VERSION,
    backupId,
    createdAt,
    scope: 'pinned-only',
    schemaVersion: CURRENT_SCHEMA_VERSION,
    itemCount: records.length,
    payloadSha256: computeItemsDigest(records),
    items: records,
  };
};

const wrapKeySlot = (dataKey: Buffer, wrappingKey: Buffer): Buffer => {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
  const wrapped = Buffer.concat([cipher.update(dataKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, wrapped, tag]);
};

const unwrapKeySlot = (slot: Buffer, wrappingKey: Buffer): Buffer => {
  const nonce = slot.subarray(0, NONCE_BYTES);
  const wrapped = slot.subarray(NONCE_BYTES, NONCE_BYTES + KEY_BYTES);
  const tag = slot.subarray(NONCE_BYTES + KEY_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', wrappingKey, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(wrapped), decipher.final()]);
};

/**
 * Creates a single portable backup archive that can be unlocked independently
 * using EITHER the user's password OR the generated recovery key. Both slots
 * wrap the exact same 256-bit backup data-encryption key (BDEK).
 */
export const createDualPortableBackupArchive = async (
  items: readonly StoredClipboardItem[],
  password: string,
  options: { backupId?: string; now?: () => Date } = {},
): Promise<{
  archive: Buffer;
  payload: BackupPayloadV1;
  recoveryKey: string;
}> => {
  assertValidPassword(password);
  const payload = buildBackupPayload(items, options);
  const dataKey = randomBytes(KEY_BYTES);
  const recoveryKey = generateRecoveryKey();
  const salt = randomBytes(SALT_BYTES);
  const pwWrapKey = await derivePasswordKey(password, salt);
  const rkWrapKey = parseRecoveryKey(recoveryKey);

  try {
    const pwSlot = wrapKeySlot(dataKey, pwWrapKey);
    const rkSlot = wrapKeySlot(dataKey, rkWrapKey);
    const payloadNonce = randomBytes(NONCE_BYTES);
    const header = Buffer.concat([
      BACKUP_MAGIC,
      Buffer.from([BACKUP_FORMAT_VERSION, MODE_PORTABLE_DUAL]),
      salt,
      pwSlot,
      rkSlot,
      payloadNonce,
    ]);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const cipher = createCipheriv('aes-256-gcm', dataKey, payloadNonce);
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return {
      archive: Buffer.concat([header, ciphertext, tag]),
      payload,
      recoveryKey,
    };
  } finally {
    dataKey.fill(0);
    pwWrapKey.fill(0);
    rkWrapKey.fill(0);
  }
};

export const createEncryptedBackupArchive = async (
  items: readonly StoredClipboardItem[],
  credential: BackupCredential,
  options: { backupId?: string; now?: () => Date } = {},
): Promise<{ archive: Buffer; payload: BackupPayloadV1 }> => {
  const payload = buildBackupPayload(items, options);

  let modeByte: number;
  let salt: Buffer;
  let encryptionKey: Buffer;
  if (credential.mode === 'local-key') {
    modeByte = MODE_LOCAL_KEY;
    salt = Buffer.alloc(SALT_BYTES, 0);
    encryptionKey = deriveLocalBackupKey(credential.localKey);
  } else if (credential.mode === 'password') {
    assertValidPassword(credential.password);
    modeByte = MODE_PASSWORD;
    salt = randomBytes(SALT_BYTES);
    encryptionKey = await derivePasswordKey(credential.password, salt);
  } else {
    modeByte = MODE_RECOVERY_KEY;
    salt = Buffer.alloc(SALT_BYTES, 0);
    encryptionKey = parseRecoveryKey(credential.recoveryKey);
  }

  try {
    const nonce = randomBytes(NONCE_BYTES);
    const header = Buffer.concat([
      BACKUP_MAGIC,
      Buffer.from([BACKUP_FORMAT_VERSION, modeByte]),
      salt,
      nonce,
    ]);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce);
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return {
      archive: Buffer.concat([header, ciphertext, tag]),
      payload,
    };
  } finally {
    encryptionKey.fill(0);
  }
};

export interface DecryptedBackupArchive {
  protectionMode: BackupProtectionMode;
  payload: BackupPayloadV1;
  decodedItems: StoredClipboardItem[];
}

export const inspectBackupProtectionMode = (
  archive: Uint8Array,
): BackupProtectionMode => {
  const data = Buffer.from(archive);
  if (
    data.length < HEADER_BYTES + TAG_BYTES ||
    !data.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC) ||
    data[BACKUP_MAGIC.length] !== BACKUP_FORMAT_VERSION
  ) {
    throw new BackupCryptoError('Unrecognized or corrupt backup file');
  }
  const modeByte = data[BACKUP_MAGIC.length + 1];
  if (modeByte === MODE_LOCAL_KEY) {
    return 'local-key';
  }
  if (modeByte === MODE_PASSWORD) {
    return 'password';
  }
  if (modeByte === MODE_RECOVERY_KEY) {
    return 'recovery-key';
  }
  if (modeByte === MODE_PORTABLE_DUAL) {
    if (data.length < DUAL_HEADER_BYTES + TAG_BYTES) {
      throw new BackupCryptoError('Truncated or corrupt portable backup file');
    }
    return 'portable';
  }
  throw new BackupCryptoError('Unsupported backup protection mode');
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const validateAndDecodePayload = (
  raw: unknown,
): { payload: BackupPayloadV1; decodedItems: StoredClipboardItem[] } => {
  if (!isRecord(raw)) {
    throw new BackupCryptoError('Backup payload is malformed');
  }
  if (
    raw.version !== BACKUP_FORMAT_VERSION ||
    typeof raw.backupId !== 'string' ||
    !UUID_V4_PATTERN.test(raw.backupId) ||
    typeof raw.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(raw.createdAt)) ||
    raw.scope !== 'pinned-only' ||
    typeof raw.schemaVersion !== 'number' ||
    !Number.isSafeInteger(raw.schemaVersion) ||
    raw.schemaVersion < 1 ||
    raw.schemaVersion > CURRENT_SCHEMA_VERSION ||
    typeof raw.itemCount !== 'number' ||
    !Number.isSafeInteger(raw.itemCount) ||
    raw.itemCount < 0 ||
    typeof raw.payloadSha256 !== 'string' ||
    !SHA256_PATTERN.test(raw.payloadSha256) ||
    !Array.isArray(raw.items) ||
    raw.items.length !== raw.itemCount
  ) {
    throw new BackupCryptoError('Backup metadata failed validation');
  }

  const items: BackupItemRecord[] = [];
  const decodedItems: StoredClipboardItem[] = [];
  const seenHashes = new Set<string>();

  for (const entry of raw.items as unknown[]) {
    if (!isRecord(entry)) {
      throw new BackupCryptoError('Backup contains a malformed item');
    }
    const { hash, type, lastCopiedAt, expiresAt, isPinned } = entry;
    if (
      typeof hash !== 'string' ||
      !SHA256_PATTERN.test(hash) ||
      typeof lastCopiedAt !== 'string' ||
      !Number.isFinite(Date.parse(lastCopiedAt)) ||
      expiresAt !== null ||
      isPinned !== true ||
      seenHashes.has(hash)
    ) {
      throw new BackupCryptoError('Backup item metadata failed validation');
    }
    seenHashes.add(hash);

    if (type === 'text') {
      if (typeof entry.content !== 'string') {
        throw new BackupCryptoError('Backup text item is invalid');
      }
      if (
        hashClipboardContent({ type: 'text', content: entry.content }) !== hash
      ) {
        throw new BackupCryptoError(
          `Backup text item failed integrity check: ${hash}`,
        );
      }
      items.push({
        hash,
        type: 'text',
        content: entry.content,
        lastCopiedAt,
        expiresAt: null,
        isPinned: true,
      });
      decodedItems.push({
        hash,
        type: 'text',
        content: entry.content,
        lastCopiedAt,
        expiresAt: null,
        isPinned: true,
      });
    } else if (type === 'image') {
      if (typeof entry.contentBase64 !== 'string') {
        throw new BackupCryptoError('Backup image item is invalid');
      }
      const bytes = Buffer.from(entry.contentBase64, 'base64');
      if (bytes.toString('base64') !== entry.contentBase64) {
        throw new BackupCryptoError('Backup image encoding is invalid');
      }
      if (hashClipboardContent({ type: 'image', content: bytes }) !== hash) {
        throw new BackupCryptoError(
          `Backup image item failed integrity check: ${hash}`,
        );
      }
      items.push({
        hash,
        type: 'image',
        contentBase64: entry.contentBase64,
        lastCopiedAt,
        expiresAt: null,
        isPinned: true,
      });
      decodedItems.push({
        hash,
        type: 'image',
        content: new Uint8Array(bytes),
        lastCopiedAt,
        expiresAt: null,
        isPinned: true,
      });
    } else {
      throw new BackupCryptoError('Backup contains an unsupported item type');
    }
  }

  if (computeItemsDigest(items) !== raw.payloadSha256) {
    throw new BackupCryptoError('Backup payload digest mismatch');
  }

  return {
    payload: {
      version: BACKUP_FORMAT_VERSION,
      backupId: raw.backupId,
      createdAt: raw.createdAt,
      scope: 'pinned-only',
      schemaVersion: raw.schemaVersion,
      itemCount: raw.itemCount,
      payloadSha256: raw.payloadSha256,
      items,
    },
    decodedItems,
  };
};

export const decryptAndVerifyBackupArchive = async (
  archive: Uint8Array,
  credential: BackupCredential,
): Promise<DecryptedBackupArchive> => {
  const protectionMode = inspectBackupProtectionMode(archive);
  const data = Buffer.from(archive);

  let header: Buffer;
  let nonce: Buffer;
  let tag: Buffer;
  let ciphertext: Buffer;
  let decryptionKey: Buffer;

  if (protectionMode === 'portable') {
    if (credential.mode !== 'password' && credential.mode !== 'recovery-key') {
      throw new BackupCryptoError(
        'Portable backups require a password or recovery key',
      );
    }
    const saltStart = BACKUP_MAGIC.length + 2;
    const pwSlotStart = saltStart + SALT_BYTES;
    const rkSlotStart = pwSlotStart + KEY_SLOT_BYTES;
    const nonceStart = rkSlotStart + KEY_SLOT_BYTES;

    const salt = data.subarray(saltStart, pwSlotStart);
    const pwSlot = data.subarray(pwSlotStart, rkSlotStart);
    const rkSlot = data.subarray(rkSlotStart, nonceStart);
    header = data.subarray(0, DUAL_HEADER_BYTES);
    nonce = data.subarray(nonceStart, DUAL_HEADER_BYTES);
    tag = data.subarray(data.length - TAG_BYTES);
    ciphertext = data.subarray(DUAL_HEADER_BYTES, data.length - TAG_BYTES);

    let wrapKey: Buffer;
    if (credential.mode === 'password') {
      if (
        typeof credential.password !== 'string' ||
        credential.password.length === 0
      ) {
        throw new BackupCryptoError('Backup password is required');
      }
      wrapKey = await derivePasswordKey(credential.password, salt);
    } else {
      wrapKey = parseRecoveryKey(credential.recoveryKey);
    }

    try {
      decryptionKey = unwrapKeySlot(
        credential.mode === 'password' ? pwSlot : rkSlot,
        wrapKey,
      );
    } catch (error) {
      throw new BackupCryptoError(
        'Backup decryption failed; check your password or recovery key',
        { cause: error },
      );
    } finally {
      wrapKey.fill(0);
    }
  } else {
    if (protectionMode !== credential.mode) {
      throw new BackupCryptoError(
        `This backup requires a ${protectionMode} credential`,
      );
    }

    header = data.subarray(0, HEADER_BYTES);
    const salt = data.subarray(
      BACKUP_MAGIC.length + 2,
      BACKUP_MAGIC.length + 2 + SALT_BYTES,
    );
    nonce = data.subarray(BACKUP_MAGIC.length + 2 + SALT_BYTES, HEADER_BYTES);
    tag = data.subarray(data.length - TAG_BYTES);
    ciphertext = data.subarray(HEADER_BYTES, data.length - TAG_BYTES);

    if (credential.mode === 'local-key') {
      decryptionKey = deriveLocalBackupKey(credential.localKey);
    } else if (credential.mode === 'password') {
      if (
        typeof credential.password !== 'string' ||
        credential.password.length === 0
      ) {
        throw new BackupCryptoError('Backup password is required');
      }
      decryptionKey = await derivePasswordKey(credential.password, salt);
    } else {
      decryptionKey = parseRecoveryKey(credential.recoveryKey);
    }
  }

  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', decryptionKey, nonce);
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw new BackupCryptoError(
      'Backup decryption failed; check your password or recovery key',
      { cause: error },
    );
  } finally {
    decryptionKey.fill(0);
  }

  let parsedJson: unknown;
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: false,
    }).decode(plaintext);
    parsedJson = JSON.parse(text) as unknown;
  } catch (error) {
    throw new BackupCryptoError('Backup payload is not valid UTF-8 JSON', {
      cause: error,
    });
  }

  const { payload, decodedItems } = validateAndDecodePayload(parsedJson);
  return { protectionMode, payload, decodedItems };
};
