import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const IMAGE_MAGIC = Buffer.from('CLPIMG01', 'ascii');
const IMAGE_VERSION = 1;
const IMAGE_HEADER_BYTES = IMAGE_MAGIC.length + 1 + 12;
const IMAGE_TAG_BYTES = 16;
const ENCRYPTION_KEY_BYTES = 32;

export const encryptImage = (image: Uint8Array, key: Uint8Array): Buffer => {
  assertKey(key);
  const nonce = randomBytes(12);
  const header = Buffer.concat([
    IMAGE_MAGIC,
    Buffer.from([IMAGE_VERSION]),
    nonce,
  ]);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(header);
  const encrypted = Buffer.concat([
    cipher.update(image),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return Buffer.concat([header, encrypted]);
};

export const decryptImage = (
  encrypted: Uint8Array,
  key: Uint8Array,
): Buffer => {
  assertKey(key);
  const data = Buffer.from(encrypted);
  if (
    data.length < IMAGE_HEADER_BYTES + IMAGE_TAG_BYTES ||
    !data.subarray(0, IMAGE_MAGIC.length).equals(IMAGE_MAGIC) ||
    data[IMAGE_MAGIC.length] !== IMAGE_VERSION
  ) {
    throw new Error('Unsupported or invalid encrypted clipboard image');
  }

  const header = data.subarray(0, IMAGE_HEADER_BYTES);
  const nonce = data.subarray(IMAGE_MAGIC.length + 1, IMAGE_HEADER_BYTES);
  const tag = data.subarray(data.length - IMAGE_TAG_BYTES);
  const ciphertext = data.subarray(IMAGE_HEADER_BYTES, -IMAGE_TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch (error) {
    throw new Error('Encrypted clipboard image authentication failed', {
      cause: error,
    });
  }
};

export const isEncryptedImage = (data: Uint8Array): boolean => {
  const bytes = Buffer.from(data);
  return (
    bytes.length >= IMAGE_MAGIC.length &&
    bytes.subarray(0, IMAGE_MAGIC.length).equals(IMAGE_MAGIC)
  );
};

const assertKey = (key: Uint8Array): void => {
  if (key.byteLength !== ENCRYPTION_KEY_BYTES) {
    throw new TypeError('Clipboard image key must be 32 bytes');
  }
};
