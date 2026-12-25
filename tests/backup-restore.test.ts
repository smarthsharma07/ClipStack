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
  RestoreCoordinator,
  RestoreInterruptedError,
} from '../src/main/recovery/restore-coordinator';
import { inspectEntry } from '../src/main/recovery/restore-fs';

const ORIGINAL_LOCAL_KEY = Buffer.alloc(32, 0x51);
const NEW_MACHINE_LOCAL_KEY = Buffer.alloc(32, 0x99);

test('restoreFromEncryptedBackup integrates with RestoreCoordinator journal and recovers from mid-restore crash', async (t) => {
  const sourceDir = await mkdtemp(path.join(tmpdir(), 'clipstack-bk-src-'));
  const targetDir = await mkdtemp(path.join(tmpdir(), 'clipstack-bk-tgt-'));
  t.after(async () => {
    await rm(sourceDir, { recursive: true, force: true });
    await rm(targetDir, { recursive: true, force: true });
  });

  // 1. Create source store with pinned text + image and export with recovery key
  const sourceStore = await PersistentClipboardStore.create(sourceDir, {
    encryptionKey: ORIGINAL_LOCAL_KEY,
  });
  const nowIso = new Date().toISOString();
  const pinnedText = 'portable-pinned-text';
  const pinnedHash = hashClipboardContent({
    type: 'text',
    content: pinnedText,
  });
  await sourceStore.insert({
    type: 'text',
    content: pinnedText,
    hash: pinnedHash,
    lastCopiedAt: nowIso,
  });
  await sourceStore.setPinned(pinnedHash, true);

  const pinnedImg = Uint8Array.from([137, 80, 78, 71, 9, 8, 7]);
  const imgHash = hashClipboardContent({ type: 'image', content: pinnedImg });
  await sourceStore.insert({
    type: 'image',
    content: pinnedImg,
    hash: imgHash,
    lastCopiedAt: nowIso,
  });
  await sourceStore.setPinned(imgHash, true);

  const manager = new BackupManager({
    userDataPath: sourceDir,
    getStore: () => sourceStore,
    getLocalKey: () => Buffer.from(ORIGINAL_LOCAL_KEY),
  });
  const exportPath = path.join(sourceDir, 'portable.csbackup');
  const exported = await manager.exportPortableWithRecoveryKey(exportPath);
  sourceStore.close();

  // 2. Populate target store with existing data on a different machine key
  const targetStore = await PersistentClipboardStore.create(targetDir, {
    encryptionKey: NEW_MACHINE_LOCAL_KEY,
  });
  const oldText = 'target-existing-item';
  await targetStore.insert({
    type: 'text',
    content: oldText,
    hash: hashClipboardContent({ type: 'text', content: oldText }),
    lastCopiedAt: nowIso,
  });

  let stopped = false;
  const stopActiveServices = () => {
    stopped = true;
    targetStore.close();
  };

  // 3. Inject a crash mid-restore (after install-db) during backup restore
  await assert.rejects(
    () =>
      restoreFromEncryptedBackup({
        userDataPath: targetDir,
        backupFilePath: exportPath,
        credential: {
          mode: 'recovery-key',
          recoveryKey: exported.recoveryKey,
        },
        localKey: NEW_MACHINE_LOCAL_KEY,
        stopActiveServices,
        coordinatorOptions: {
          checkpoint: (label) => {
            if (label === 'journal:done:install-db') {
              throw new Error('Simulated crash during backup restore');
            }
          },
        },
      }),
    RestoreInterruptedError,
  );
  assert.equal(stopped, true);

  // 4. Startup recovery finishes the journaled restore cleanly
  const coordinator = new RestoreCoordinator(targetDir);
  const recovery = await coordinator.recover(NEW_MACHINE_LOCAL_KEY);
  assert.equal(recovery.status, 'ready');
  assert.equal(recovery.action, 'completed');
  assert.equal(recovery.journalState, 'committed');

  // 5. Preserved rollback data exists and restored store has pinned items
  assert.ok(recovery.operationId);
  assert.equal(
    await inspectEntry(
      coordinator.paths.location('rollback-db', recovery.operationId),
    ),
    'file',
  );

  const reopened = await PersistentClipboardStore.create(targetDir, {
    encryptionKey: NEW_MACHINE_LOCAL_KEY,
  });
  try {
    const history = await reopened.getHistory({
      query: '',
      type: 'all',
      fromDate: '',
      toDate: '',
    });
    assert.equal(history.length, 2);
    const restoredImg = await reopened.findByHash(imgHash);
    assert.ok(restoredImg && restoredImg.type === 'image');
    assert.deepEqual(Array.from(restoredImg.content), Array.from(pinnedImg));
  } finally {
    reopened.close();
  }
});
