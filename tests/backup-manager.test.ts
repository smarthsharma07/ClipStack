import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  BackupCryptoError,
  decryptAndVerifyBackupArchive,
} from '../src/main/backup/backup-crypto';
import { BackupManager } from '../src/main/backup/backup-manager';
import { BACKUP_INTERVAL_MS } from '../src/main/backup/backup-types';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import { PersistentClipboardStore } from '../src/main/clipboard/persistent-clipboard-store';

const LOCAL_KEY = Buffer.alloc(32, 0x42);

async function setupStore(dir: string): Promise<PersistentClipboardStore> {
  const store = await PersistentClipboardStore.create(dir, {
    encryptionKey: LOCAL_KEY,
  });
  const nowIso = new Date().toISOString();

  const pinnedText = 'pinned-secret-note';
  const pinnedTextHash = hashClipboardContent({
    type: 'text',
    content: pinnedText,
  });
  await store.insert({
    type: 'text',
    content: pinnedText,
    hash: pinnedTextHash,
    lastCopiedAt: nowIso,
  });
  await store.setPinned(pinnedTextHash, true);

  const pinnedImage = Uint8Array.from([137, 80, 78, 71, 1, 2, 3, 4]);
  const pinnedImageHash = hashClipboardContent({
    type: 'image',
    content: pinnedImage,
  });
  await store.insert({
    type: 'image',
    content: pinnedImage,
    hash: pinnedImageHash,
    lastCopiedAt: nowIso,
  });
  await store.setPinned(pinnedImageHash, true);

  const tempText = 'temporary-unpinned-clip';
  await store.insert({
    type: 'text',
    content: tempText,
    hash: hashClipboardContent({ type: 'text', content: tempText }),
    lastCopiedAt: nowIso,
  });

  return store;
}

test('automatic backups include only pinned items, run on 12-hour schedule, and retain latest 5', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-backup-mgr-'));
  const store = await setupStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  let currentTimeMs = Date.parse('2026-12-25T00:00:00.000Z');
  const manager = new BackupManager({
    userDataPath: dir,
    getStore: () => store,
    getLocalKey: () => Buffer.from(LOCAL_KEY),
    now: () => new Date(currentTimeMs),
  });

  // 1. Initial backup runs immediately when none exists
  const first = await manager.runAutomaticBackupIfDue();
  assert.ok(first);
  assert.equal(first.itemCount, 2);
  assert.equal(first.verified, true);

  // Verify pinned-only content (no temporary unpinned item)
  const firstPath = await manager.resolveAutomaticBackupPath(first.backupId);
  const decrypted = await decryptAndVerifyBackupArchive(
    await readFile(firstPath),
    { mode: 'local-key', localKey: LOCAL_KEY },
  );
  assert.equal(decrypted.payload.scope, 'pinned-only');
  assert.deepEqual(decrypted.decodedItems.map((i) => i.type).sort(), [
    'image',
    'text',
  ]);

  // 2. Before 12 hours have elapsed, runAutomaticBackupIfDue skips
  currentTimeMs += BACKUP_INTERVAL_MS - 60_000;
  assert.equal(await manager.runAutomaticBackupIfDue(), null);

  // 3. Create 6 more backups at 12-hour intervals (7 total -> retains latest 5)
  for (let index = 0; index < 6; index += 1) {
    currentTimeMs += BACKUP_INTERVAL_MS;
    const summary = await manager.runAutomaticBackupIfDue();
    assert.ok(summary);
  }

  const retained = await manager.listBackups();
  assert.equal(retained.length, 5);
  assert.ok(retained.every((entry) => entry.verified));
});

test('backup verification detects tampered archives and wrong credentials', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-backup-verify-'));
  const store = await setupStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const manager = new BackupManager({
    userDataPath: dir,
    getStore: () => store,
    getLocalKey: () => Buffer.from(LOCAL_KEY),
  });

  const summary = await manager.createAutomaticBackup();
  const backupPath = await manager.resolveAutomaticBackupPath(summary.backupId);

  const verified = await manager.verifyBackupFile(backupPath);
  assert.equal(verified.verified, true);
  assert.equal(verified.itemCount, 2);
  assert.equal(verified.imageCount, 1);

  // Tamper with a byte in the ciphertext
  const bytes = Buffer.from(await readFile(backupPath));
  bytes[bytes.length - 20] ^= 0xff;
  await writeFile(backupPath, bytes);

  await assert.rejects(
    () => manager.verifyBackupFile(backupPath),
    BackupCryptoError,
  );
  const listed = await manager.listBackups();
  assert.equal(listed[0].verified, false);
});

test('portable password and recovery-key exports are verified and independent of local key', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-backup-portable-'));
  const store = await setupStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const manager = new BackupManager({
    userDataPath: dir,
    getStore: () => store,
    getLocalKey: () => Buffer.from(LOCAL_KEY),
  });

  const passwordPath = path.join(dir, 'portable-pw.csbackup');
  const pwExport = await manager.exportPortableWithPassword(
    passwordPath,
    'CorrectHorseBattery99',
  );
  assert.equal(pwExport.itemCount, 2);

  const pwVerified = await manager.verifyBackupFile(passwordPath, {
    mode: 'password',
    password: 'CorrectHorseBattery99',
  });
  assert.equal(pwVerified.protectionMode, 'password');
  assert.equal(pwVerified.itemCount, 2);

  await assert.rejects(
    () =>
      manager.verifyBackupFile(passwordPath, {
        mode: 'password',
        password: 'WrongPassword123',
      }),
    BackupCryptoError,
  );

  const recoveryPath = path.join(dir, 'portable-rk.csbackup');
  const rkExport = await manager.exportPortableWithRecoveryKey(recoveryPath);
  assert.equal(rkExport.itemCount, 2);
  assert.ok(rkExport.recoveryKey.length >= 64);

  const rkVerified = await manager.verifyBackupFile(recoveryPath, {
    mode: 'recovery-key',
    recoveryKey: rkExport.recoveryKey,
  });
  assert.equal(rkVerified.protectionMode, 'recovery-key');
  assert.equal(rkVerified.itemCount, 2);
});

test('ONE dual-wrapped portable backup unlocks independently with EITHER password OR recovery key', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-backup-dual-'));
  const store = await setupStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const manager = new BackupManager({
    userDataPath: dir,
    getStore: () => store,
    getLocalKey: () => Buffer.from(LOCAL_KEY),
  });

  const dualPath = path.join(dir, 'dual-portable.csbackup');
  const exported = await manager.exportDualPortableBackup(
    dualPath,
    'SharedPortablePass!99',
  );
  assert.equal(exported.itemCount, 2);
  assert.ok(exported.recoveryKey.length >= 64);

  // 1. Unlock with password
  const byPassword = await manager.verifyBackupFile(dualPath, {
    mode: 'password',
    password: 'SharedPortablePass!99',
  });
  assert.equal(byPassword.protectionMode, 'portable');
  assert.equal(byPassword.backupId, exported.backupId);
  assert.equal(byPassword.itemCount, 2);

  // 2. Unlock the SAME file with recovery key
  const byRecoveryKey = await manager.verifyBackupFile(dualPath, {
    mode: 'recovery-key',
    recoveryKey: exported.recoveryKey,
  });
  assert.equal(byRecoveryKey.protectionMode, 'portable');
  assert.equal(byRecoveryKey.backupId, exported.backupId);
  assert.equal(byRecoveryKey.itemCount, 2);

  // 3. Reject wrong password & wrong recovery key
  await assert.rejects(
    () =>
      manager.verifyBackupFile(dualPath, {
        mode: 'password',
        password: 'WrongPassword!99',
      }),
    BackupCryptoError,
  );
  await assert.rejects(
    () =>
      manager.verifyBackupFile(dualPath, {
        mode: 'recovery-key',
        recoveryKey: '0000'.repeat(16),
      }),
    BackupCryptoError,
  );

  // 4. Reject truncated file & unsupported format version
  const raw = await readFile(dualPath);
  const truncatedPath = path.join(dir, 'truncated.csbackup');
  await writeFile(truncatedPath, raw.subarray(0, 64));
  await assert.rejects(
    () =>
      manager.verifyBackupFile(truncatedPath, {
        mode: 'password',
        password: 'SharedPortablePass!99',
      }),
    BackupCryptoError,
  );

  const badVersion = Buffer.from(raw);
  badVersion[8] = 99;
  const badVerPath = path.join(dir, 'bad-ver.csbackup');
  await writeFile(badVerPath, badVersion);
  await assert.rejects(
    () =>
      manager.verifyBackupFile(badVerPath, {
        mode: 'password',
        password: 'SharedPortablePass!99',
      }),
    BackupCryptoError,
  );
});
