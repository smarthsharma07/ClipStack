import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BackupManager } from '../src/main/backup/backup-manager';
import { restoreFromEncryptedBackup } from '../src/main/backup/backup-restore';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import { PersistentClipboardStore } from '../src/main/clipboard/persistent-clipboard-store';
import {
  LocalKeyStore,
  type KeyProtector,
} from '../src/main/security/local-key-store';
import {
  exportPortableCredentialFile,
  importPortableCredentialFile,
  PortableCredentialError,
  PortableKeyProtector,
  unwrapStorageKeyPortable,
  wrapStorageKeyPortable,
} from '../src/main/security/portable-key-protector';

const createDeviceDpapiProtector = (deviceTag: string): KeyProtector => ({
  ensureAvailable: async () => undefined,
  encrypt: async (plainText) =>
    Buffer.from(`DPAPI:${deviceTag}:${plainText}`, 'utf8'),
  decrypt: async (encrypted) => {
    const text = encrypted.toString('utf8');
    const prefix = `DPAPI:${deviceTag}:`;
    if (!text.startsWith(prefix)) {
      throw new Error(`DPAPI mismatch: not encrypted on ${deviceTag}`);
    }
    return {
      plainText: text.slice(prefix.length),
      shouldReEncrypt: false,
    };
  },
});

test('portable credentials wrap and unwrap 32-byte keys independently of DPAPI', async () => {
  const rawKey = Buffer.alloc(32, 0xab);

  const pwWrapped = await wrapStorageKeyPortable(rawKey, {
    mode: 'password',
    password: 'CrossDevicePassword!42',
  });
  const pwUnwrapped = await unwrapStorageKeyPortable(pwWrapped, {
    mode: 'password',
    password: 'CrossDevicePassword!42',
  });
  assert.deepEqual(pwUnwrapped, rawKey);

  await assert.rejects(
    () =>
      unwrapStorageKeyPortable(pwWrapped, {
        mode: 'password',
        password: 'WrongPassword!42',
      }),
    PortableCredentialError,
  );

  // Tamper with ciphertext
  const tampered = Buffer.from(pwWrapped);
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(
    () =>
      unwrapStorageKeyPortable(tampered, {
        mode: 'password',
        password: 'CrossDevicePassword!42',
      }),
    PortableCredentialError,
  );
});

test('PortableKeyProtector unlocks encrypted store on a device without DPAPI', async (t) => {
  const deviceADir = await mkdtemp(path.join(tmpdir(), 'clipstack-dev-a-'));
  const deviceBDir = await mkdtemp(path.join(tmpdir(), 'clipstack-dev-b-'));
  t.after(async () => {
    await rm(deviceADir, { recursive: true, force: true });
    await rm(deviceBDir, { recursive: true, force: true });
  });

  // Device A creates a store protected by Device A's DPAPI
  const keyStoreA = await LocalKeyStore.create(deviceADir, {
    protector: createDeviceDpapiProtector('DEVICE-A'),
    hasEncryptedData: false,
  });
  const keyA = keyStoreA.getKey();
  keyStoreA.close();

  const storeA = await PersistentClipboardStore.create(deviceADir, {
    encryptionKey: keyA,
  });
  const secretText = 'cross-device-secret';
  const secretHash = hashClipboardContent({
    type: 'text',
    content: secretText,
  });
  await storeA.insert({
    type: 'text',
    content: secretText,
    hash: secretHash,
    lastCopiedAt: new Date().toISOString(),
  });
  await storeA.setPinned(secretHash, true);
  storeA.close();

  // Export portable credential independent of Device A's DPAPI
  const credFile = path.join(deviceADir, 'device-a.cscred');
  const exported = await exportPortableCredentialFile(credFile, keyA);
  assert.ok(exported.recoveryKey);
  keyA.fill(0);

  // Device B has NO DPAPI; it uses PortableKeyProtector to unlock and persist
  const importedKey = await importPortableCredentialFile(credFile, {
    mode: 'recovery-key',
    recoveryKey: exported.recoveryKey,
  });
  const portableProtector = new PortableKeyProtector({
    mode: 'password',
    password: 'DeviceBPortablePass99',
  });
  const keyStoreB = await LocalKeyStore.create(deviceBDir, {
    protector: portableProtector,
    hasEncryptedData: false,
  });
  keyStoreB.close();

  // Reopen Device B's key store using only PortableKeyProtector (no DPAPI)
  const reopenedKeyStoreB = await LocalKeyStore.create(deviceBDir, {
    protector: portableProtector,
    hasEncryptedData: true,
  });
  assert.equal(reopenedKeyStoreB.getKey().length, 32);
  reopenedKeyStoreB.close();

  // Device B can also open Device A's database directly using the imported key
  const storeOnB = await PersistentClipboardStore.create(deviceADir, {
    encryptionKey: importedKey,
  });
  try {
    const item = await storeOnB.findByHash(secretHash);
    assert.ok(item && item.type === 'text');
    assert.equal(item.content, secretText);
  } finally {
    storeOnB.close();
    importedKey.fill(0);
  }
});

test('portable backup restores cleanly from Device A DPAPI to incompatible Device B DPAPI using either password or recovery key', async (t) => {
  const deviceADir = await mkdtemp(path.join(tmpdir(), 'clipstack-xdev-a-'));
  const deviceBDirPw = await mkdtemp(
    path.join(tmpdir(), 'clipstack-xdev-bpw-'),
  );
  const deviceBDirRk = await mkdtemp(
    path.join(tmpdir(), 'clipstack-xdev-brk-'),
  );
  t.after(async () => {
    await rm(deviceADir, { recursive: true, force: true });
    await rm(deviceBDirPw, { recursive: true, force: true });
    await rm(deviceBDirRk, { recursive: true, force: true });
  });

  // Device A setup
  const keyStoreA = await LocalKeyStore.create(deviceADir, {
    protector: createDeviceDpapiProtector('DEVICE-A'),
    hasEncryptedData: false,
  });
  const keyA = keyStoreA.getKey();
  const storeA = await PersistentClipboardStore.create(deviceADir, {
    encryptionKey: keyA,
  });
  const nowIso = new Date().toISOString();
  const text = 'pinned-on-device-a';
  const textHash = hashClipboardContent({ type: 'text', content: text });
  await storeA.insert({
    type: 'text',
    content: text,
    hash: textHash,
    lastCopiedAt: nowIso,
  });
  await storeA.setPinned(textHash, true);

  const imgBytes = Uint8Array.from([137, 80, 78, 71, 42, 43, 44]);
  const imgHash = hashClipboardContent({ type: 'image', content: imgBytes });
  await storeA.insert({
    type: 'image',
    content: imgBytes,
    hash: imgHash,
    lastCopiedAt: nowIso,
  });
  await storeA.setPinned(imgHash, true);

  const managerA = new BackupManager({
    userDataPath: deviceADir,
    getStore: () => storeA,
    getLocalKey: () => keyStoreA.getKey(),
  });
  const portableBackupPath = path.join(deviceADir, 'xdev.csbackup');
  const exported = await managerA.exportDualPortableBackup(
    portableBackupPath,
    'PortableTransfer2026!',
  );
  storeA.close();
  keyStoreA.close();

  // Verify both password and recovery-key restore onto Device B with its own key
  for (const [targetDir, credential] of [
    [
      deviceBDirPw,
      { mode: 'password' as const, password: 'PortableTransfer2026!' },
    ],
    [
      deviceBDirRk,
      { mode: 'recovery-key' as const, recoveryKey: exported.recoveryKey },
    ],
  ] as const) {
    const keyStoreB = await LocalKeyStore.create(targetDir, {
      protector: createDeviceDpapiProtector('DEVICE-B'),
      hasEncryptedData: false,
    });
    const keyB = keyStoreB.getKey();

    const restoreOutcome = await restoreFromEncryptedBackup({
      userDataPath: targetDir,
      backupFilePath: portableBackupPath,
      credential,
      localKey: keyB,
      stopActiveServices: () => {},
    });
    assert.equal(restoreOutcome.recoveryResult.status, 'ready');
    assert.equal(restoreOutcome.itemCount, 2);

    // Destination DB must NOT open with Device A's key
    await assert.rejects(() =>
      PersistentClipboardStore.create(targetDir, {
        encryptionKey: keyA,
      }),
    );

    const storeB = await PersistentClipboardStore.create(targetDir, {
      encryptionKey: keyB,
    });
    try {
      const restoredText = await storeB.findByHash(textHash);
      const restoredImg = await storeB.findByHash(imgHash);
      assert.ok(restoredText && restoredText.type === 'text');
      assert.equal(restoredText.content, text);
      assert.equal(restoredText.isPinned, true);
      assert.equal(restoredText.expiresAt, null);
      assert.ok(restoredImg && restoredImg.type === 'image');
      assert.deepEqual(Array.from(restoredImg.content), Array.from(imgBytes));
    } finally {
      storeB.close();
      keyStoreB.close();
      keyB.fill(0);
    }
  }

  keyA.fill(0);
});
