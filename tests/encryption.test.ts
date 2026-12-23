import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ImageFileStore } from '../src/main/clipboard/image-file-store';
import {
  EncryptionKeyUnavailableError,
  LocalKeyStore,
} from '../src/main/security/local-key-store';
import type { KeyProtector } from '../src/main/security/local-key-store';
import {
  decryptImage,
  encryptImage,
} from '../src/main/security/encrypted-image';

class TestKeyProtector implements KeyProtector {
  private readonly values = new Map<string, string>();

  async ensureAvailable(): Promise<void> {}

  async encrypt(plainText: string): Promise<Buffer> {
    const id = randomUUID();
    this.values.set(id, plainText);
    return Buffer.from(id);
  }

  async decrypt(
    encrypted: Buffer,
  ): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
    const plainText = this.values.get(encrypted.toString());
    if (plainText === undefined) {
      throw new Error('Protected value is unavailable');
    }
    return { plainText, shouldReEncrypt: false };
  }
}

test('encrypted image codec authenticates content and rejects a wrong key', () => {
  const key = Buffer.alloc(32, 0x23);
  const content = Buffer.from('PNG image bytes');
  const encrypted = encryptImage(content, key);

  assert.deepEqual(decryptImage(encrypted, key), content);
  assert.throws(() => decryptImage(encrypted, Buffer.alloc(32, 0x24)));

  const tampered = Buffer.from(encrypted);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => decryptImage(tampered, key), /authentication failed/);
});

test('image files are encrypted individually and recover after reopening', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-images-'));
  const key = Buffer.alloc(32, 0x45);
  const content = Buffer.from('private PNG payload');
  const imageStore = new ImageFileStore(directory, key);
  t.after(async () => {
    imageStore.close();
    await rm(directory, { recursive: true, force: true });
  });

  await imageStore.initialize();
  const filename = await imageStore.write(content);
  const encryptedFile = await readFile(path.join(directory, filename));
  assert.match(filename, /^image-[a-f0-9-]{36}\.csi$/);
  assert.equal(encryptedFile.includes(content), false);
  assert.deepEqual(await imageStore.read(filename), content);

  imageStore.close();
  const reopened = new ImageFileStore(directory, key);
  assert.deepEqual(await reopened.read(filename), content);
  reopened.close();
});

test('local key store protects and recovers the same key across restarts', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-key-'));
  const protector = new TestKeyProtector();
  t.after(() => rm(directory, { recursive: true, force: true }));

  const firstRun = await LocalKeyStore.create(directory, {
    protector,
    hasEncryptedData: false,
  });
  const firstKey = firstRun.getKey();
  firstRun.close();
  const persisted = await readFile(
    path.join(directory, 'local-encryption-key.bin'),
  );
  assert.equal(persisted.includes(firstKey), false);

  const secondRun = await LocalKeyStore.create(directory, {
    protector,
    hasEncryptedData: true,
  });
  assert.deepEqual(secondRun.getKey(), firstKey);
  secondRun.close();
  firstKey.fill(0);
});

test('a missing local key does not create a replacement for encrypted data', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  await assert.rejects(
    LocalKeyStore.create(directory, {
      protector: new TestKeyProtector(),
      hasEncryptedData: true,
    }),
    EncryptionKeyUnavailableError,
  );
  assert.deepEqual(await readdir(directory), []);
});

test('a corrupt local key file fails closed', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'local-encryption-key.bin'), 'corrupt');

  await assert.rejects(
    LocalKeyStore.create(directory, {
      protector: new TestKeyProtector(),
      hasEncryptedData: false,
    }),
    EncryptionKeyUnavailableError,
  );
});
