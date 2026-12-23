import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import { ImageFileStore } from '../src/main/clipboard/image-file-store';
import { PersistentClipboardStore } from '../src/main/clipboard/persistent-clipboard-store';
import { parseClipboardHistoryFilters } from '../src/main/clipboard/clipboard-types';
import type { NewClipboardItem } from '../src/main/clipboard/clipboard-types';
import {
  createTestStore,
  openTestEncryptedDatabase,
} from './test-store-helpers';

const createTextItem = (
  content: string,
  lastCopiedAt: string,
): NewClipboardItem => {
  const textContent = { type: 'text' as const, content };

  return {
    ...textContent,
    hash: hashClipboardContent(textContent),
    lastCopiedAt,
  };
};

const createImageItem = (
  content: Uint8Array,
  lastCopiedAt: string,
): NewClipboardItem => {
  const imageContent = { type: 'image' as const, content };

  return {
    ...imageContent,
    hash: hashClipboardContent(imageContent),
    lastCopiedAt,
  };
};

const failRemovalOf = (filename: string): (() => void) => {
  const originalRemove = ImageFileStore.prototype.remove;
  ImageFileStore.prototype.remove = async function (
    this: ImageFileStore,
    target: string,
  ): Promise<void> {
    if (target === filename) {
      throw new Error('Simulated image file cleanup failure');
    }

    return originalRemove.call(this, target);
  };

  return () => {
    ImageFileStore.prototype.remove = originalRemove;
  };
};

test('clipboard history filters validate the pinned-only option', () => {
  const filters = {
    query: '',
    type: 'all',
    fromDate: '',
    toDate: '',
  };
  assert.equal(
    parseClipboardHistoryFilters({ ...filters, pinnedOnly: true }).pinnedOnly,
    true,
  );
  assert.throws(
    () => parseClipboardHistoryFilters({ ...filters, pinnedOnly: 'yes' }),
    /pinned clipboard filter/,
  );
  assert.throws(
    () => parseClipboardHistoryFilters({ ...filters, limit: 0 }),
    /history limit/,
  );
  assert.throws(
    () => parseClipboardHistoryFilters({ ...filters, limit: 101 }),
    /history limit/,
  );
});

test('reopens the database and recovers persisted text and image content', async (t) => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const userDataPath = path.join(tempRoot, 'nested', 'user-data');
  let store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(tempRoot, { recursive: true, force: true });
  });
  assert.deepEqual(await readdir(store.imageDirectory), []);

  const textItem = createTextItem(
    'persist exact text\n',
    '2026-12-23T10:00:00.000Z',
  );
  const imageBytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const imageItem = createImageItem(imageBytes, '2026-12-23T10:01:00.000Z');

  await store.insert(textItem);
  await store.insert(imageItem);
  store.close();

  store = await createTestStore(userDataPath);

  const storedText = await store.findByHash(textItem.hash);
  assert.ok(storedText && storedText.type === 'text');
  assert.equal(storedText.content, textItem.content);
  assert.equal(storedText.lastCopiedAt, textItem.lastCopiedAt);

  const storedImage = await store.findByHash(imageItem.hash);
  assert.ok(storedImage && storedImage.type === 'image');
  assert.deepEqual(new Uint8Array(storedImage.content), imageBytes);
  assert.equal(storedImage.lastCopiedAt, imageItem.lastCopiedAt);

  const schema = openTestEncryptedDatabase(store.databasePath, {
    readonly: true,
  });
  assert.equal(schema.pragma('user_version', { simple: true }), 3);
  assert.deepEqual(
    schema
      .prepare<[], { version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      )
      .all(),
    [{ version: 1 }, { version: 2 }, { version: 3 }],
  );
  schema.close();
});

test('rejects an incorrect encryption key for an existing database', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  let store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const item = createTextItem('encrypted history', '2026-12-23T10:00:00.000Z');
  await store.insert(item);
  store.close();

  await assert.rejects(
    PersistentClipboardStore.create(userDataPath, {
      encryptionKey: Buffer.alloc(32, 0x92),
    }),
  );
});

test('migrates existing temporary entries to the 24-hour expiry policy', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const item = createTextItem(
    'existing temporary item',
    '2026-12-23T10:00:00.000Z',
  );
  const database = new Database(path.join(userDataPath, 'clipstack.sqlite3'));
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE clipboard_items (
      hash TEXT PRIMARY KEY NOT NULL,
      type TEXT NOT NULL,
      text_content TEXT,
      image_path TEXT,
      last_copied_at TEXT NOT NULL,
      expires_at TEXT
    );
    PRAGMA user_version = 1;
  `);
  database
    .prepare(
      `INSERT INTO clipboard_items
        (hash, type, text_content, image_path, last_copied_at, expires_at)
       VALUES (?, 'text', ?, NULL, ?, NULL)`,
    )
    .run(item.hash, item.content, item.lastCopiedAt);
  database.close();

  const store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const migrated = await store.findByHash(item.hash);
  assert.ok(migrated);
  assert.equal(migrated.expiresAt, '2026-12-24T10:00:00.000Z');
  assert.equal(migrated.isPinned, false);
  assert.equal(store.getLegacyStartupMode(), 'manual');
});

test('migrates and verifies legacy text and image data without deleting plaintext originals', async (t) => {
  const userDataPath = await mkdtemp(
    path.join(tmpdir(), 'clipstack-migration-'),
  );
  const legacyDatabasePath = path.join(userDataPath, 'clipstack.sqlite3');
  const legacyImageDirectory = path.join(userDataPath, 'clipboard-images');
  await mkdir(legacyImageDirectory);

  const textItem = createTextItem(
    'preserved legacy text',
    '2026-12-23T10:00:00.000Z',
  );
  const imageBytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 3, 4);
  const imageItem = createImageItem(imageBytes, '2026-12-23T10:01:00.000Z');
  const legacyImageName = `${imageItem.hash}.${randomUUID()}.png`;
  const legacyImagePath = path.join(legacyImageDirectory, legacyImageName);
  await writeFile(legacyImagePath, imageBytes);

  const legacyDatabase = new Database(legacyDatabasePath);
  legacyDatabase.exec(`
    CREATE TABLE clipboard_items (
      hash TEXT PRIMARY KEY NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('text', 'image')),
      text_content TEXT,
      image_path TEXT,
      last_copied_at TEXT NOT NULL,
      expires_at TEXT,
      is_pinned INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE app_preferences (
      setting_key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    PRAGMA user_version = 3;
  `);
  const insertLegacy = legacyDatabase.prepare(
    `INSERT INTO clipboard_items
      (hash, type, text_content, image_path, last_copied_at, expires_at, is_pinned)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertLegacy.run(
    textItem.hash,
    'text',
    textItem.content,
    null,
    textItem.lastCopiedAt,
    '2026-12-24T10:00:00.000Z',
    0,
  );
  insertLegacy.run(
    imageItem.hash,
    'image',
    null,
    legacyImageName,
    imageItem.lastCopiedAt,
    null,
    1,
  );
  legacyDatabase
    .prepare('INSERT INTO app_preferences (setting_key, value) VALUES (?, ?)')
    .run('startup_mode', 'semi-auto');
  legacyDatabase.close();

  let store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  assert.deepEqual(await store.findByHash(textItem.hash), {
    ...textItem,
    expiresAt: '2026-12-24T10:00:00.000Z',
    isPinned: false,
  });
  const migratedImage = await store.findByHash(imageItem.hash);
  assert.ok(migratedImage && migratedImage.type === 'image');
  assert.deepEqual(new Uint8Array(migratedImage.content), imageBytes);
  assert.equal(migratedImage.expiresAt, null);
  assert.equal(migratedImage.isPinned, true);
  assert.equal(store.getLegacyStartupMode(), 'semi-auto');
  assert.deepEqual(await readFile(legacyImagePath), Buffer.from(imageBytes));
  assert.deepEqual(await readdir(legacyImageDirectory), [legacyImageName]);
  assert.equal((await readdir(store.imageDirectory)).length, 1);

  const [encryptedImageName] = await readdir(store.imageDirectory);
  const encryptedImage = await readFile(
    path.join(store.imageDirectory, encryptedImageName),
  );
  assert.equal(encryptedImage.subarray(0, 8).toString('ascii'), 'CLPIMG01');

  store.close();
  const encryptedDatabase = await readFile(store.databasePath);
  assert.equal(
    encryptedDatabase
      .subarray(0, 16)
      .equals(Buffer.from('SQLite format 3\0', 'ascii')),
    false,
  );
  assert.deepEqual(await readFile(legacyImagePath), Buffer.from(imageBytes));
  assert.equal(
    (await readFile(legacyDatabasePath))
      .subarray(0, 16)
      .equals(Buffer.from('SQLite format 3\0', 'ascii')),
    true,
  );
});

test('retrieves history newest first with text, type, and date filters', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const olderText = createTextItem(
    'A needle in the archive',
    '2099-06-01T09:00:00.000Z',
  );
  const image = createImageItem(
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    '2099-06-02T12:00:00.000Z',
  );
  const newerText = createTextItem(
    'Needle, newest result',
    '2099-06-03T08:00:00.000Z',
  );
  const literalSearchText = createTextItem(
    'Literal 100% path_',
    '2099-06-04T08:00:00.000Z',
  );
  await store.insert(olderText);
  await store.insert(image);
  await store.insert(newerText);
  await store.insert(literalSearchText);

  const filters = {
    query: '',
    type: 'all' as const,
    fromDate: '',
    toDate: '',
  };
  const history = await store.getHistory(filters);
  assert.deepEqual(
    history.map((item) => item.hash),
    [literalSearchText.hash, newerText.hash, image.hash, olderText.hash],
  );
  const recentHistory = await store.getHistory({ ...filters, limit: 2 });
  assert.deepEqual(
    recentHistory.map((item) => item.hash),
    [literalSearchText.hash, newerText.hash],
  );

  await store.setPinned(olderText.hash, true);
  const pinnedResults = await store.getHistory({
    ...filters,
    pinnedOnly: true,
  });
  assert.deepEqual(
    pinnedResults.map((item) => item.hash),
    [olderText.hash],
  );

  const searchResults = await store.getHistory({
    ...filters,
    query: 'needle',
  });
  assert.deepEqual(
    searchResults.map((item) => item.hash),
    [newerText.hash, olderText.hash],
  );

  const literalSearchResults = await store.getHistory({
    ...filters,
    query: '100%',
  });
  assert.deepEqual(
    literalSearchResults.map((item) => item.hash),
    [literalSearchText.hash],
  );

  const imageResults = await store.getHistory({ ...filters, type: 'image' });
  assert.deepEqual(
    imageResults.map((item) => item.hash),
    [image.hash],
  );

  const dateResults = await store.getHistory({
    ...filters,
    fromDate: '2099-06-02',
    toDate: '2099-06-02',
  });
  assert.deepEqual(
    dateResults.map((item) => item.hash),
    [image.hash],
  );
});

test('enforces unique hashes and removes images after failed database inserts', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const textItem = createTextItem('unique item', '2026-12-23T10:00:00.000Z');
  await store.insert(textItem);
  await assert.rejects(store.insert(textItem));

  const imageItem = createImageItem(
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    '2026-12-23T10:01:00.000Z',
  );
  await store.insert(imageItem);
  const filesBeforeDuplicate = await readdir(store.imageDirectory);

  await assert.rejects(store.insert(imageItem));

  const filesAfterDuplicate = await readdir(store.imageDirectory);
  assert.deepEqual(filesAfterDuplicate, filesBeforeDuplicate);
  assert.ok(filesAfterDuplicate.every((filename) => filename.endsWith('.csi')));
});

test('updates recency without changing the stored expiry', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const item = createTextItem('expiring item', '2026-12-23T10:00:00.000Z');
  await store.insert(item);

  const original = await store.findByHash(item.hash);
  assert.ok(original);
  assert.equal(original.expiresAt, '2026-12-24T10:00:00.000Z');

  await store.updateLastCopiedAt(item.hash, '2026-12-23T11:00:00.000Z');

  const updatedItem = await store.findByHash(item.hash);
  assert.ok(updatedItem);
  assert.equal(updatedItem.lastCopiedAt, '2026-12-23T11:00:00.000Z');
  assert.equal(updatedItem.expiresAt, original.expiresAt);
});

test('pinning disables expiry, unpinning starts a fresh day, and expiration skips pins', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const expiredItem = createTextItem(
    'temporary item',
    new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
  );
  const pinnedImage = createImageItem(
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
  );
  await store.insert(expiredItem);
  await store.insert(pinnedImage);
  await store.setPinned(pinnedImage.hash, true);

  assert.equal(await store.expireEntries(), 1);
  assert.equal(await store.findByHash(expiredItem.hash), null);

  const pinned = await store.findByHash(pinnedImage.hash);
  assert.ok(pinned);
  assert.equal(pinned.isPinned, true);
  assert.equal(pinned.expiresAt, null);

  const unpinStartedAt = Date.now();
  await store.setPinned(pinnedImage.hash, false);
  const unpinned = await store.findByHash(pinnedImage.hash);
  assert.ok(unpinned);
  assert.equal(unpinned.isPinned, false);
  assert.ok(unpinned.expiresAt);
  const unpinExpiry = Date.parse(unpinned.expiresAt);
  assert.ok(unpinExpiry >= unpinStartedAt + 24 * 60 * 60 * 1000 - 1000);
  assert.ok(unpinExpiry <= Date.now() + 24 * 60 * 60 * 1000);

  assert.equal(await store.expireEntries(new Date(unpinExpiry + 1)), 1);
  assert.equal(await store.findByHash(pinnedImage.hash), null);
  assert.deepEqual(await readdir(store.imageDirectory), []);
});

test('expiry cleanup failures are diagnosed without failing history retrieval', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const diagnostics: Error[] = [];
  const store = await createTestStore(userDataPath, {
    onCleanupError: (error) => diagnostics.push(error),
  });
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const expiredImage = createImageItem(
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
  );
  await store.insert(expiredImage);
  const [imageFilename] = await readdir(store.imageDirectory);
  const restoreRemove = failRemovalOf(imageFilename);
  t.after(restoreRemove);

  assert.equal(await store.expireEntries(), 1);
  assert.equal(await store.findByHash(expiredImage.hash), null);
  assert.deepEqual(
    await store.getHistory({
      query: '',
      type: 'all',
      fromDate: '',
      toDate: '',
    }),
    [],
  );
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].message, new RegExp(imageFilename));
  assert.deepEqual(await readdir(store.imageDirectory), [imageFilename]);
});

test('startup recovers only identifiable unreferenced image files and tolerates cleanup failures', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const originalRemove = ImageFileStore.prototype.remove;
  let store: PersistentClipboardStore | null =
    await createTestStore(userDataPath);
  t.after(async () => {
    ImageFileStore.prototype.remove = originalRemove;
    store?.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const orphanItem = createImageItem(
    Uint8Array.of(1, 2, 3),
    '2099-06-01T09:00:00.000Z',
  );
  const referencedItem = createImageItem(
    Uint8Array.of(4, 5, 6),
    '2099-06-02T09:00:00.000Z',
  );
  await store.insert(orphanItem);
  const [orphanFilename] = await readdir(store.imageDirectory);
  await store.insert(referencedItem);
  const imageFiles = await readdir(store.imageDirectory);
  const referencedFilename = imageFiles.find(
    (filename) => filename !== orphanFilename,
  );
  assert.ok(referencedFilename);

  store.close();
  const database = openTestEncryptedDatabase(
    path.join(userDataPath, 'clipstack.encrypted.sqlite3'),
  );
  database
    .prepare('DELETE FROM clipboard_items WHERE hash = ?')
    .run(orphanItem.hash);
  database.close();
  await writeFile(path.join(store.imageDirectory, 'keep-this.txt'), 'unknown');

  const diagnostics: Error[] = [];
  const restoreRemove = failRemovalOf(orphanFilename);
  store = null;
  const reopened = await createTestStore(userDataPath, {
    onCleanupError: (error) => diagnostics.push(error),
  });
  store = reopened;
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].message, new RegExp(orphanFilename));
  assert.deepEqual(
    (await readdir(reopened.imageDirectory)).sort(),
    [orphanFilename, referencedFilename, 'keep-this.txt'].sort(),
  );
  restoreRemove();

  reopened.close();
  store = await createTestStore(userDataPath);
  const recoveredItem = await store.findByHash(referencedItem.hash);
  assert.ok(recoveredItem);
  assert.deepEqual(
    (await readdir(store.imageDirectory)).sort(),
    [referencedFilename, 'keep-this.txt'].sort(),
  );
});

test('individual deletion succeeds and recovers when image cleanup fails', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const diagnostics: Error[] = [];
  let store = await createTestStore(userDataPath, {
    onCleanupError: (error) => diagnostics.push(error),
  });
  const originalRemove = ImageFileStore.prototype.remove;
  t.after(async () => {
    ImageFileStore.prototype.remove = originalRemove;
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const item = createImageItem(
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    '2099-06-02T12:00:00.000Z',
  );
  await store.insert(item);
  const [imageFilename] = await readdir(store.imageDirectory);
  const restoreRemove = failRemovalOf(imageFilename);
  t.after(restoreRemove);

  await assert.doesNotReject(store.deleteByHash(item.hash));
  assert.equal(await store.findByHash(item.hash), null);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].message, new RegExp(imageFilename));
  assert.deepEqual(await readdir(store.imageDirectory), [imageFilename]);

  restoreRemove();
  store.close();
  store = await createTestStore(userDataPath);
  assert.deepEqual(await readdir(store.imageDirectory), []);
});

test('deletes an individual image and removes its file', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const store = await createTestStore(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const item = createImageItem(
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    '2099-06-02T12:00:00.000Z',
  );
  await store.insert(item);
  await store.setPinned(item.hash, true);
  assert.equal((await readdir(store.imageDirectory)).length, 1);

  await store.deleteByHash(item.hash);

  assert.equal(await store.findByHash(item.hash), null);
  assert.deepEqual(await readdir(store.imageDirectory), []);
});
