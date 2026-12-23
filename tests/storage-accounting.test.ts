import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import { ImageFileStore } from '../src/main/clipboard/image-file-store';
import { PersistentClipboardStore } from '../src/main/clipboard/persistent-clipboard-store';
import type { NewClipboardItem } from '../src/main/clipboard/clipboard-types';

const textItem = (content: string, lastCopiedAt: string): NewClipboardItem => {
  const clipboardContent = { type: 'text' as const, content };
  return {
    ...clipboardContent,
    hash: hashClipboardContent(clipboardContent),
    lastCopiedAt,
  };
};

const imageItem = (
  content: Uint8Array,
  lastCopiedAt: string,
): NewClipboardItem => {
  const clipboardContent = { type: 'image' as const, content };
  return {
    ...clipboardContent,
    hash: hashClipboardContent(clipboardContent),
    lastCopiedAt,
  };
};

test('storage accounting includes SQLite files and identifiable images only', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-storage-'));
  const store = await PersistentClipboardStore.create(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const item = imageItem(
    Uint8Array.of(1, 2, 3, 4, 5),
    '2099-06-01T09:00:00.000Z',
  );
  await store.insert(item);
  const [referencedImage] = await readdir(store.imageDirectory);
  const orphanImage = `${'a'.repeat(64)}.123e4567-e89b-12d3-a456-426614174000.png`;
  await writeFile(
    path.join(store.imageDirectory, orphanImage),
    Buffer.alloc(19),
  );
  await writeFile(
    path.join(store.imageDirectory, 'unrelated.png'),
    Buffer.alloc(37),
  );
  await writeFile(path.join(userDataPath, 'application.log'), Buffer.alloc(43));

  const sidecars = [
    `${store.databasePath}-wal`,
    `${store.databasePath}-shm`,
    `${store.databasePath}-journal`,
  ];
  const sidecarSizes = [11, 13, 17];
  for (let index = 0; index < sidecars.length; index += 1) {
    await writeFile(sidecars[index], Buffer.alloc(sidecarSizes[index]));
  }

  const usage = await store.getManagedStorageUsage();
  const databaseSize = (await stat(store.databasePath)).size;
  const referencedSize = (
    await stat(path.join(store.imageDirectory, referencedImage))
  ).size;
  assert.equal(
    usage.databaseBytes,
    databaseSize + sidecarSizes.reduce((sum, size) => sum + size, 0),
  );
  assert.equal(usage.imageBytes, referencedSize + 19);
});

test('cleanup preview excludes pins and selected cleanup deletes oldest first transactionally', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-storage-'));
  const store = await PersistentClipboardStore.create(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const pinned = textItem('keep pinned', '2099-05-31T09:00:00.000Z');
  const oldest = textItem('oldest temporary', '2099-06-01T09:00:00.000Z');
  const middle = imageItem(Uint8Array.of(1, 2, 3), '2099-06-02T09:00:00.000Z');
  const newest = textItem('newest temporary', '2099-06-03T09:00:00.000Z');
  await store.insert(pinned);
  await store.insert(oldest);
  await store.insert(middle);
  await store.insert(newest);
  await store.setPinned(pinned.hash, true);

  const database = new Database(store.databasePath);
  database.exec(`
    CREATE TABLE cleanup_order (sequence INTEGER PRIMARY KEY, hash TEXT);
    CREATE TRIGGER record_clipboard_cleanup
    AFTER DELETE ON clipboard_items
    BEGIN
      INSERT INTO cleanup_order (hash) VALUES (OLD.hash);
    END;
  `);
  database.close();

  const preview = await store.previewTemporaryCleanup();
  assert.deepEqual(
    preview.map((entry) => entry.hash),
    [oldest.hash, middle.hash, newest.hash],
  );
  assert.ok(preview[1].imageBytes > 0);

  await assert.rejects(
    store.deleteTemporaryEntries([oldest.hash, pinned.hash]),
    /not eligible/,
  );
  assert.ok(await store.findByHash(oldest.hash));
  assert.ok(await store.findByHash(pinned.hash));

  assert.equal(
    await store.deleteTemporaryEntries([newest.hash, middle.hash, oldest.hash]),
    3,
  );
  const resultDatabase = new Database(store.databasePath, { readonly: true });
  const deletionOrder = resultDatabase
    .prepare<[], { hash: string }>(
      'SELECT hash FROM cleanup_order ORDER BY sequence',
    )
    .all();
  resultDatabase.close();
  assert.deepEqual(deletionOrder, [
    { hash: oldest.hash },
    { hash: middle.hash },
    { hash: newest.hash },
  ]);
  assert.ok(await store.findByHash(pinned.hash));
});

test('failed image cleanup is diagnosed while cleanup deletion succeeds', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-storage-'));
  const diagnostics: Error[] = [];
  const store = await PersistentClipboardStore.create(userDataPath, {
    onCleanupError: (error) => diagnostics.push(error),
  });
  const originalRemove = ImageFileStore.prototype.remove;
  t.after(async () => {
    ImageFileStore.prototype.remove = originalRemove;
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const item = imageItem(Uint8Array.of(1, 2, 3), '2099-06-01T09:00:00.000Z');
  await store.insert(item);
  const [filename] = await readdir(store.imageDirectory);
  ImageFileStore.prototype.remove = async function (
    this: ImageFileStore,
    target: string,
  ): Promise<void> {
    if (target === filename) {
      throw new Error('Simulated cleanup failure');
    }
    return originalRemove.call(this, target);
  };

  await assert.doesNotReject(store.deleteTemporaryEntries([item.hash]));
  assert.equal(await store.findByHash(item.hash), null);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0].message, new RegExp(filename));
  assert.deepEqual(await readdir(store.imageDirectory), [filename]);
});
