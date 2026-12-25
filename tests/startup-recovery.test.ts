import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { AppSettings } from '../src/main/app-settings';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import {
  CURRENT_SCHEMA_VERSION,
  DATABASE_FILENAME,
  IMAGE_DIRECTORY_NAME,
  PersistentClipboardStore,
} from '../src/main/clipboard/persistent-clipboard-store';
import {
  RestoreCoordinator,
  RestoreInterruptedError,
  RestorePaths,
} from '../src/main/recovery/restore-coordinator';
import {
  directoryFingerprint,
  fileFingerprint,
} from '../src/main/recovery/restore-fs';
import {
  BUNDLE_MANIFEST_VERSION,
  type BundleManifest,
} from '../src/main/recovery/restore-types';
import { computeKeyFingerprint } from '../src/main/recovery/storage-verification';
import { runStartupRecovery } from '../src/main/recovery/startup-recovery';
import type { KeyProtector } from '../src/main/security/local-key-store';
import { LocalKeyStore } from '../src/main/security/local-key-store';

const createMemoryProtector = (): KeyProtector => ({
  ensureAvailable: async () => undefined,
  encrypt: async (plainText) => Buffer.from(plainText, 'utf8'),
  decrypt: async (encrypted) => ({
    plainText: encrypted.toString('utf8'),
    shouldReEncrypt: false,
  }),
});

test('startup recovery completes an interrupted restore before opening PersistentClipboardStore', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-startup-rec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const protector = createMemoryProtector();
  const keyStore = await LocalKeyStore.create(dir, {
    protector,
    hasEncryptedData: false,
  });
  const key = keyStore.getKey();
  keyStore.close();

  // Create initial store
  const initialStore = await PersistentClipboardStore.create(dir, {
    encryptionKey: key,
  });
  const nowIso = new Date().toISOString();
  const origContent = 'before-restore';
  await initialStore.insert({
    type: 'text',
    content: origContent,
    hash: hashClipboardContent({ type: 'text', content: origContent }),
    lastCopiedAt: nowIso,
  });
  initialStore.close();
  const origDb = new Database(path.join(dir, DATABASE_FILENAME));
  origDb.pragma("cipher='sqlcipher'");
  origDb.pragma('legacy=4');
  origDb.key(Buffer.from(key));
  origDb.close();

  // Stage candidate bundle
  const opId = randomUUID();
  const tempSource = await mkdtemp(
    path.join(tmpdir(), 'clipstack-startup-src-'),
  );
  t.after(() => rm(tempSource, { recursive: true, force: true }));
  const candStore = await PersistentClipboardStore.create(tempSource, {
    encryptionKey: key,
  });
  const candContent = 'after-restore';
  await candStore.insert({
    type: 'text',
    content: candContent,
    hash: hashClipboardContent({ type: 'text', content: candContent }),
    lastCopiedAt: nowIso,
  });
  candStore.close();
  const candDb = new Database(path.join(tempSource, DATABASE_FILENAME));
  candDb.pragma("cipher='sqlcipher'");
  candDb.pragma('legacy=4');
  candDb.key(Buffer.from(key));
  candDb.pragma('journal_mode = DELETE');
  candDb.close();

  const paths = new RestorePaths(dir);
  await mkdir(paths.stagingDirectory(opId), { recursive: true });
  await rename(
    path.join(tempSource, DATABASE_FILENAME),
    paths.location('staging-db', opId),
  );
  await rename(
    path.join(tempSource, IMAGE_DIRECTORY_NAME),
    paths.location('staging-images', opId),
  );
  const manifest: BundleManifest = {
    version: BUNDLE_MANIFEST_VERSION,
    operationId: opId,
    keyFingerprint: computeKeyFingerprint(key),
    schemaVersion: CURRENT_SCHEMA_VERSION,
    database: await fileFingerprint(paths.location('staging-db', opId)),
    images: await directoryFingerprint(paths.location('staging-images', opId)),
  };
  await writeFile(
    paths.manifestPath(opId),
    JSON.stringify(manifest, null, 2),
    'utf8',
  );

  // Crash mid-restore
  await assert.rejects(
    () =>
      new RestoreCoordinator(dir, {
        checkpoint: (label) => {
          if (label === 'journal:done:install-db') {
            throw new Error('Crash mid-install');
          }
        },
      }).executeRestore(opId, key),
    RestoreInterruptedError,
  );

  // Run startup recovery (Step 2: independent settings, Steps 3-6: recovery + store)
  const settings = await AppSettings.create(dir, {
    onError: (err) => {
      throw err;
    },
  });
  const outcome = await runStartupRecovery({
    userDataPath: dir,
    protector,
    appSettings: settings,
  });

  assert.equal(outcome.mode, 'normal');
  assert.equal(outcome.recoveryResult.status, 'ready');
  assert.equal(outcome.recoveryResult.action, 'completed');
  try {
    const history = await outcome.store.getHistory({
      query: '',
      type: 'all',
      fromDate: '',
      toDate: '',
    });
    assert.deepEqual(
      history.map((item) => item.content),
      [candContent],
    );
  } finally {
    outcome.store.close();
    outcome.localKeyStore.close();
    key.fill(0);
  }
});

test('corrupt active database enters recovery mode instead of throwing or deleting data', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-startup-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const protector = createMemoryProtector();
  const keyStore = await LocalKeyStore.create(dir, {
    protector,
    hasEncryptedData: false,
  });
  keyStore.close();

  // Corrupt the database file
  await writeFile(path.join(dir, DATABASE_FILENAME), 'not-a-sqlite-db', 'utf8');

  const settings = await AppSettings.create(dir, {
    onError: (err) => {
      throw err;
    },
  });
  const outcome = await runStartupRecovery({
    userDataPath: dir,
    protector,
    appSettings: settings,
  });

  assert.equal(outcome.mode, 'recovery');
  assert.equal(outcome.status.isRecoveryMode, true);
  assert.equal(outcome.status.reason, 'DATABASE_INIT_FAILED');
});
