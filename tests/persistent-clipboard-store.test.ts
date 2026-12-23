import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import { PersistentClipboardStore } from '../src/main/clipboard/persistent-clipboard-store';
import type { NewClipboardItem } from '../src/main/clipboard/clipboard-types';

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

test('reopens the database and recovers persisted text and image content', async (t) => {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const userDataPath = path.join(tempRoot, 'nested', 'user-data');
  let store = await PersistentClipboardStore.create(userDataPath);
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

  store = await PersistentClipboardStore.create(userDataPath);

  const storedText = await store.findByHash(textItem.hash);
  assert.ok(storedText && storedText.type === 'text');
  assert.equal(storedText.content, textItem.content);
  assert.equal(storedText.lastCopiedAt, textItem.lastCopiedAt);

  const storedImage = await store.findByHash(imageItem.hash);
  assert.ok(storedImage && storedImage.type === 'image');
  assert.deepEqual(new Uint8Array(storedImage.content), imageBytes);
  assert.equal(storedImage.lastCopiedAt, imageItem.lastCopiedAt);

  const schema = new Database(store.databasePath, { readonly: true });
  assert.equal(schema.pragma('user_version', { simple: true }), 1);
  assert.deepEqual(
    schema
      .prepare<[], { version: number }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      )
      .all(),
    [{ version: 1 }],
  );
  schema.close();
});

test('enforces unique hashes and removes images after failed database inserts', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const store = await PersistentClipboardStore.create(userDataPath);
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
  assert.ok(filesAfterDuplicate.every((filename) => filename.endsWith('.png')));
});

test('updates recency without changing the stored expiry', async (t) => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'clipstack-store-'));
  const store = await PersistentClipboardStore.create(userDataPath);
  t.after(async () => {
    store.close();
    await rm(userDataPath, { recursive: true, force: true });
  });

  const item = createTextItem('expiring item', '2026-12-23T10:00:00.000Z');
  await store.insert(item);

  const database = new Database(store.databasePath);
  database
    .prepare('UPDATE clipboard_items SET expires_at = ? WHERE hash = ?')
    .run('2027-01-23T10:00:00.000Z', item.hash);
  database.close();

  await store.updateLastCopiedAt(item.hash, '2026-12-23T11:00:00.000Z');

  const updatedItem = await store.findByHash(item.hash);
  assert.ok(updatedItem);
  assert.equal(updatedItem.lastCopiedAt, '2026-12-23T11:00:00.000Z');
  assert.equal(updatedItem.expiresAt, '2027-01-23T10:00:00.000Z');
});
