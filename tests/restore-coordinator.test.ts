import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import type { NewClipboardItem } from '../src/main/clipboard/clipboard-types';
import {
  CURRENT_SCHEMA_VERSION,
  DATABASE_FILENAME,
  IMAGE_DIRECTORY_NAME,
  PersistentClipboardStore,
} from '../src/main/clipboard/persistent-clipboard-store';
import {
  BUNDLE_MANIFEST_FILENAME,
  RestoreCoordinator,
  RestoreInterruptedError,
  RestorePaths,
  RestorePreparationError,
} from '../src/main/recovery/restore-coordinator';
import {
  directoryFingerprint,
  fileFingerprint,
  inspectEntry,
} from '../src/main/recovery/restore-fs';
import {
  decodeJournal,
  serializeJournal,
  UntrustedDataError,
} from '../src/main/recovery/restore-journal';
import {
  BUNDLE_MANIFEST_VERSION,
  type BundleManifest,
} from '../src/main/recovery/restore-types';
import Database from 'better-sqlite3-multiple-ciphers';
import { computeKeyFingerprint } from '../src/main/recovery/storage-verification';

const PRIMARY_KEY = Buffer.alloc(32, 0x31);
const OTHER_KEY = Buffer.alloc(32, 0x7a);

const makeTextItem = (
  content: string,
  lastCopiedAt = new Date().toISOString(),
): NewClipboardItem => ({
  type: 'text',
  content,
  hash: hashClipboardContent({ type: 'text', content }),
  lastCopiedAt,
});

const makeImageItem = (
  bytes: number[],
  lastCopiedAt = new Date().toISOString(),
): NewClipboardItem => {
  const content = Uint8Array.from(bytes);
  return {
    type: 'image',
    content,
    hash: hashClipboardContent({ type: 'image', content }),
    lastCopiedAt,
  };
};

async function populateStore(
  userDataPath: string,
  key: Uint8Array,
  texts: string[],
  images: number[][],
): Promise<void> {
  const store = await PersistentClipboardStore.create(userDataPath, {
    encryptionKey: key,
  });
  try {
    for (const text of texts) {
      await store.insert(makeTextItem(text));
    }
    for (const img of images) {
      await store.insert(makeImageItem(img));
    }
  } finally {
    store.close();
  }
  // Checkpoint WAL into single-file DELETE mode for staging/clean inspection
  const db = new Database(path.join(userDataPath, DATABASE_FILENAME));
  try {
    db.pragma("cipher='sqlcipher'");
    db.pragma('legacy=4');
    db.key(Buffer.from(key));
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
}

async function createStagedBundle(
  targetUserDataPath: string,
  operationId: string,
  key: Uint8Array,
  texts: string[],
  images: number[][],
): Promise<void> {
  const tempSource = await mkdtemp(
    path.join(tmpdir(), 'clipstack-bundle-src-'),
  );
  try {
    await populateStore(tempSource, key, texts, images);
    const paths = new RestorePaths(targetUserDataPath);
    const stagingDir = paths.stagingDirectory(operationId);
    await mkdir(stagingDir, { recursive: true });
    await rename(
      path.join(tempSource, DATABASE_FILENAME),
      paths.location('staging-db', operationId),
    );
    await rename(
      path.join(tempSource, IMAGE_DIRECTORY_NAME),
      paths.location('staging-images', operationId),
    );
    const manifest: BundleManifest = {
      version: BUNDLE_MANIFEST_VERSION,
      operationId,
      keyFingerprint: computeKeyFingerprint(key),
      schemaVersion: CURRENT_SCHEMA_VERSION,
      database: await fileFingerprint(
        paths.location('staging-db', operationId),
      ),
      images: await directoryFingerprint(
        paths.location('staging-images', operationId),
      ),
    };
    await writeFile(
      paths.manifestPath(operationId),
      JSON.stringify(manifest, null, 2),
      'utf8',
    );
  } finally {
    await rm(tempSource, { recursive: true, force: true });
  }
}

async function readStoredTexts(
  userDataPath: string,
  key: Uint8Array,
): Promise<string[]> {
  const store = await PersistentClipboardStore.create(userDataPath, {
    encryptionKey: key,
  });
  try {
    const entries = await store.getHistory({
      query: '',
      type: 'all',
      fromDate: '',
      toDate: '',
    });
    return entries
      .filter(
        (entry): entry is Extract<typeof entry, { type: 'text' }> =>
          entry.type === 'text',
      )
      .map((entry) => entry.content);
  } finally {
    store.close();
  }
}

test('successful restore commits candidate and preserves original rollback data', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-restore-ok-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['original-text'], [[1, 2, 3]]);
  const opId = randomUUID();
  await createStagedBundle(
    dir,
    opId,
    PRIMARY_KEY,
    ['restored-text'],
    [[4, 5, 6]],
  );

  const coordinator = new RestoreCoordinator(dir);
  const result = await coordinator.executeRestore(opId, PRIMARY_KEY);
  assert.equal(result.status, 'ready');
  assert.equal(result.action, 'completed');
  assert.equal(result.journalState, 'committed');

  const texts = await readStoredTexts(dir, PRIMARY_KEY);
  assert.deepEqual(texts, ['restored-text']);

  // Safety requirement: rollback data is never automatically deleted
  const rollbackDb = coordinator.paths.location('rollback-db', opId);
  const rollbackImages = coordinator.paths.location('rollback-images', opId);
  assert.equal(await inspectEntry(rollbackDb), 'file');
  assert.equal(await inspectEntry(rollbackImages), 'directory');

  // Subsequent startup recovery is a no-op
  const nextRecover = await coordinator.recover(PRIMARY_KEY);
  assert.equal(nextRecover.status, 'ready');
  assert.equal(nextRecover.action, 'none');
});

test('encryption key mismatch is rejected explicitly before touching original data', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-restore-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['original-text'], [[1, 2, 3]]);
  const opId = randomUUID();
  await createStagedBundle(
    dir,
    opId,
    OTHER_KEY,
    ['other-key-text'],
    [[9, 8, 7]],
  );

  const coordinator = new RestoreCoordinator(dir);
  await assert.rejects(
    () => coordinator.prepareRestore(opId, PRIMARY_KEY),
    (error: unknown) =>
      error instanceof RestorePreparationError && error.code === 'KEY_MISMATCH',
  );

  // Original data untouched
  assert.deepEqual(await readStoredTexts(dir, PRIMARY_KEY), ['original-text']);
  assert.equal(await inspectEntry(coordinator.paths.journalPath), 'absent');
});

test('untrusted journal inputs are rejected and block startup safely', async (t) => {
  const dir = await mkdtemp(
    path.join(tmpdir(), 'clipstack-restore-untrusted-'),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['original-text'], []);
  const opId = randomUUID();
  await createStagedBundle(dir, opId, PRIMARY_KEY, ['restored-text'], []);

  const coordinator = new RestoreCoordinator(dir);
  const journal = await coordinator.prepareRestore(opId, PRIMARY_KEY);

  // 1. Tampered checksum / extra field
  const raw = JSON.parse(serializeJournal(journal)) as Record<string, unknown>;
  raw.extra = 'malicious';
  assert.throws(
    () => decodeJournal(Buffer.from(JSON.stringify(raw), 'utf8')),
    UntrustedDataError,
  );

  // 2. Corrupt journal on disk blocks recover() without deleting anything
  await writeFile(coordinator.paths.journalPath, '{not-valid-json', 'utf8');
  const blocked = await coordinator.recover(PRIMARY_KEY);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'JOURNAL_INVALID');
  assert.deepEqual(await readStoredTexts(dir, PRIMARY_KEY), ['original-text']);
});

test('failure injection after every forward checkpoint recovers idempotently to committed', async (t) => {
  const baseDir = await mkdtemp(path.join(tmpdir(), 'clipstack-restore-inj-'));
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  // Discover all checkpoints from a clean run
  const probeDir = path.join(baseDir, 'probe');
  await mkdir(probeDir);
  await populateStore(probeDir, PRIMARY_KEY, ['orig'], [[1, 2]]);
  const probeOp = randomUUID();
  await createStagedBundle(probeDir, probeOp, PRIMARY_KEY, ['cand'], [[3, 4]]);
  const observedCheckpoints: string[] = [];
  await new RestoreCoordinator(probeDir, {
    checkpoint: (label) => {
      observedCheckpoints.push(label);
    },
  }).executeRestore(probeOp, PRIMARY_KEY);

  assert.ok(observedCheckpoints.includes('journal:prepared'));
  assert.ok(observedCheckpoints.includes('renamed:preserve-db'));
  assert.ok(observedCheckpoints.includes('renamed:preserve-images'));
  assert.ok(observedCheckpoints.includes('renamed:install-db'));
  assert.ok(observedCheckpoints.includes('renamed:install-images'));
  assert.ok(observedCheckpoints.includes('validated'));
  assert.ok(observedCheckpoints.includes('journal:committed'));

  // Inject a simulated crash at EVERY checkpoint (except after already committed)
  for (const targetCheckpoint of observedCheckpoints) {
    if (targetCheckpoint === 'journal:committed') {
      continue;
    }
    const runDir = path.join(
      baseDir,
      `crash-${targetCheckpoint.replace(/[:]/g, '_')}`,
    );
    await mkdir(runDir);
    await populateStore(runDir, PRIMARY_KEY, ['orig'], [[1, 2]]);
    const opId = randomUUID();
    await createStagedBundle(runDir, opId, PRIMARY_KEY, ['cand'], [[3, 4]]);

    const crashingCoordinator = new RestoreCoordinator(runDir, {
      checkpoint: (label) => {
        if (label === targetCheckpoint) {
          throw new Error(`Simulated crash at ${label}`);
        }
      },
    });

    await assert.rejects(
      () => crashingCoordinator.executeRestore(opId, PRIMARY_KEY),
      RestoreInterruptedError,
    );

    // Resume with a healthy coordinator
    const recovery = await new RestoreCoordinator(runDir).recover(PRIMARY_KEY);
    assert.equal(
      recovery.status,
      'ready',
      `Expected ready after crash at ${targetCheckpoint}, got ${JSON.stringify(recovery)}`,
    );
    assert.equal(recovery.action, 'completed');
    assert.equal(recovery.journalState, 'committed');
    assert.deepEqual(await readStoredTexts(runDir, PRIMARY_KEY), ['cand']);
  }
});

test('missing candidate mid-install triggers automatic rollback and survives interrupted rollback', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-restore-rb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['orig'], [[1, 2]]);
  const opId = randomUUID();
  await createStagedBundle(dir, opId, PRIMARY_KEY, ['cand'], [[3, 4]]);

  // Crash right after install-db
  await assert.rejects(
    () =>
      new RestoreCoordinator(dir, {
        checkpoint: (label) => {
          if (label === 'journal:done:install-db') {
            throw new Error('Crash after install-db');
          }
        },
      }).executeRestore(opId, PRIMARY_KEY),
    RestoreInterruptedError,
  );

  // Simulate missing candidate images before recovery runs
  const stagingImages = new RestorePaths(dir).location('staging-images', opId);
  await rm(stagingImages, { recursive: true, force: true });

  // Crash AGAIN mid-rollback (right after reverting install-db)
  await assert.rejects(
    () =>
      new RestoreCoordinator(dir, {
        checkpoint: (label) => {
          if (label === 'reverted:install-db') {
            throw new Error('Crash mid-rollback');
          }
        },
      }).recover(PRIMARY_KEY),
    RestoreInterruptedError,
  );

  // Second recovery attempt finishes rollback cleanly
  const finalResult = await new RestoreCoordinator(dir).recover(PRIMARY_KEY);
  assert.equal(finalResult.status, 'ready');
  assert.equal(finalResult.action, 'rolled-back');
  assert.equal(finalResult.journalState, 'rolled_back');
  assert.deepEqual(await readStoredTexts(dir, PRIMARY_KEY), ['orig']);
});

test('missing original files during rollback enters recovery_required without deleting remaining data', async (t) => {
  const dir = await mkdtemp(
    path.join(tmpdir(), 'clipstack-restore-missing-orig-'),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['orig'], [[1, 2]]);
  const opId = randomUUID();
  await createStagedBundle(dir, opId, PRIMARY_KEY, ['cand'], [[3, 4]]);

  await assert.rejects(
    () =>
      new RestoreCoordinator(dir, {
        checkpoint: (label) => {
          if (label === 'journal:done:install-db') {
            throw new Error('Crash after install-db');
          }
        },
      }).executeRestore(opId, PRIMARY_KEY),
    RestoreInterruptedError,
  );

  // Delete candidate images AND preserved original DB to force unrecoverable rollback
  const paths = new RestorePaths(dir);
  await rm(paths.location('staging-images', opId), {
    recursive: true,
    force: true,
  });
  await rm(paths.location('rollback-db', opId), { force: true });

  const result = await new RestoreCoordinator(dir).recover(PRIMARY_KEY);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'RESTORE_HALTED');
  assert.equal(result.journalState, 'recovery_required');

  // Repeated recovery stays safely blocked
  const repeated = await new RestoreCoordinator(dir).recover(PRIMARY_KEY);
  assert.equal(repeated.status, 'blocked');
  assert.equal(repeated.journalState, 'recovery_required');
  assert.equal(
    await inspectEntry(paths.location('rollback-images', opId)),
    'directory',
  );
});

test('transient Windows EBUSY rename errors are retried before succeeding', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-restore-ebusy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['orig'], []);
  const opId = randomUUID();
  await createStagedBundle(dir, opId, PRIMARY_KEY, ['cand'], []);

  let attempts = 0;
  const coordinator = new RestoreCoordinator(dir, {
    retryDelaysMs: [1, 1, 1],
    rename: async (from, to) => {
      attempts += 1;
      if (attempts === 2) {
        const err = new Error('Simulated EBUSY') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      await rename(from, to);
    },
  });

  const result = await coordinator.executeRestore(opId, PRIMARY_KEY);
  assert.equal(result.status, 'ready');
  assert.equal(result.action, 'completed');
  assert.ok(attempts >= 3);
});

test('manifest mismatch or extra unreferenced files in staging are rejected', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-restore-bad-cand-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['orig'], []);
  const opId = randomUUID();
  await createStagedBundle(dir, opId, PRIMARY_KEY, ['cand'], []);

  // Drop an unreferenced file into staging images
  const stagingImages = new RestorePaths(dir).location('staging-images', opId);
  await writeFile(
    path.join(stagingImages, `image-${randomUUID()}.csi`),
    'junk',
    'utf8',
  );

  const coordinator = new RestoreCoordinator(dir);
  await assert.rejects(
    () => coordinator.prepareRestore(opId, PRIMARY_KEY),
    (error: unknown) =>
      error instanceof RestorePreparationError &&
      error.code === 'CANDIDATE_INVALID',
  );
  assert.equal(await readdir(stagingImages).then((e) => e.length), 1);
  assert.equal(
    await inspectEntry(path.join(dir, 'recovery', BUNDLE_MANIFEST_FILENAME)),
    'absent',
  );
});

test('real child-process SIGKILL mid-restore recovers cleanly on next startup', async (t) => {
  const { spawn } = await import('node:child_process');
  const dir = await mkdtemp(path.join(tmpdir(), 'clipstack-proc-kill-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await populateStore(dir, PRIMARY_KEY, ['orig-proc'], [[1, 2]]);
  const opId = randomUUID();
  await createStagedBundle(dir, opId, PRIMARY_KEY, ['cand-proc'], [[3, 4]]);

  const childCode = `
    import { RestoreCoordinator } from './src/main/recovery/restore-coordinator.ts';
    const key = Buffer.alloc(32, 0x31);
    await new RestoreCoordinator(${JSON.stringify(dir)}, {
      checkpoint: (label) => {
        if (label === 'renamed:install-db') {
          process.kill(process.pid, 'SIGKILL');
        }
      },
    }).executeRestore(${JSON.stringify(opId)}, key);
  `;

  const child = spawn(process.execPath, ['--import', 'tsx', '-e', childCode], {
    cwd: process.cwd(),
    stdio: 'pipe',
  });
  await new Promise<void>((resolve) => {
    child.on('exit', () => resolve());
  });

  const recovered = await new RestoreCoordinator(dir).recover(PRIMARY_KEY);
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.action, 'completed');
  assert.equal(recovered.journalState, 'committed');
  assert.deepEqual(await readStoredTexts(dir, PRIMARY_KEY), ['cand-proc']);
});
