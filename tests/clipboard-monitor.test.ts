import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClipboardMonitor } from '../src/main/clipboard/clipboard-monitor';
import { createElectronClipboardReader } from '../src/main/clipboard/electron-clipboard-reader';
import { hashClipboardContent } from '../src/main/clipboard/content-processor';
import { InMemoryClipboardStore } from '../src/main/clipboard/in-memory-clipboard-store';
import type {
  ClipboardContent,
  ClipboardReader,
  StoredClipboardItem,
} from '../src/main/clipboard/clipboard-types';

class ManualInterval {
  callback: (() => Promise<void>) | null = null;
  intervalMs: number | null = null;

  schedule = (
    callback: () => Promise<void>,
    intervalMs: number,
  ): (() => void) => {
    this.callback = callback;
    this.intervalMs = intervalMs;

    return () => {
      this.callback = null;
    };
  };

  async tick(): Promise<void> {
    await this.callback?.();
  }
}

const createReader = (
  ...values: Array<ClipboardContent | null | Error>
): ClipboardReader => {
  let index = 0;

  return {
    read() {
      const value = values[Math.min(index, values.length - 1)];
      index += 1;

      if (value instanceof Error) {
        throw value;
      }

      return value ?? null;
    },
  };
};

const createMonitor = (
  reader: ClipboardReader,
  store: InMemoryClipboardStore,
  interval: ManualInterval,
  options: {
    now?: () => Date;
    onError?: (error: unknown) => void;
    wait?: (delayMs: number) => Promise<void>;
  } = {},
): ClipboardMonitor =>
  new ClipboardMonitor({
    reader,
    store,
    scheduleInterval: interval.schedule,
    wait: options.wait ?? (async () => {}),
    now: options.now,
    onError: options.onError,
  });

const text = (content: string): ClipboardContent => ({
  type: 'text',
  content,
});

class FindFailsOnceStore extends InMemoryClipboardStore {
  private shouldFail = true;

  override async findByHash(hash: string): Promise<StoredClipboardItem | null> {
    if (this.shouldFail) {
      this.shouldFail = false;
      throw new Error('Storage lookup failed');
    }

    return super.findByHash(hash);
  }
}

test('inserts newly copied text without normalizing it', async (t) => {
  const content = text('  Exact text\nwith spacing\t');
  const store = new InMemoryClipboardStore();
  const interval = new ManualInterval();
  const monitor = createMonitor(createReader(content), store, interval, {
    now: () => new Date('2026-12-23T10:00:00.000Z'),
  });
  t.after(() => monitor.stop());

  await monitor.start();

  const [item] = await store.getAll();
  assert.ok(item);
  assert.equal(item.type, 'text');
  assert.equal(item.content, content.content);
  assert.equal(item.hash, hashClipboardContent(content));
  assert.equal(item.lastCopiedAt, '2026-12-23T10:00:00.000Z');
  assert.equal(interval.intervalMs, 500);
});

test('inserts new images using their PNG bytes', async (t) => {
  const content: ClipboardContent = {
    type: 'image',
    content: Uint8Array.of(137, 80, 78, 71),
  };
  const store = new InMemoryClipboardStore();
  const monitor = createMonitor(
    createReader(content),
    store,
    new ManualInterval(),
  );
  t.after(() => monitor.stop());

  await monitor.start();

  const [item] = await store.getAll();
  assert.ok(item);
  assert.equal(item.type, 'image');
  assert.deepEqual(item.content, content.content);
  assert.equal(item.hash, hashClipboardContent(content));
});

test('converts clipboard images to PNG and ignores other rich formats', async () => {
  const png = Uint8Array.of(137, 80, 78, 71);
  const reader = createElectronClipboardReader({
    read: async () => [
      {
        types: ['image/jpeg', 'text/html'],
        getType: async (type) => {
          assert.equal(type, 'image/jpeg');
          return new Blob(['jpeg image bytes']);
        },
      },
    ],
    decodeImage: (buffer) => {
      assert.equal(buffer.toString(), 'jpeg image bytes');
      return {
        isEmpty: () => false,
        toPNG: () => png,
      };
    },
  });

  assert.deepEqual(await reader.read(), { type: 'image', content: png });
});

test('reads only plain text and ignores HTML-only clipboard contents', async () => {
  const plainTextReader = createElectronClipboardReader({
    read: async () => [
      {
        types: ['text/html', 'text/plain'],
        getType: async (type) => {
          assert.equal(type, 'text/plain');
          return new Blob([' exact plain text ']);
        },
      },
    ],
    decodeImage: () => {
      throw new Error('No image should be decoded');
    },
  });
  const htmlOnlyReader = createElectronClipboardReader({
    read: async () => [
      {
        types: ['text/html'],
        getType: async () => new Blob(['<b>not plain text</b>']),
      },
    ],
    decodeImage: () => {
      throw new Error('No image should be decoded');
    },
  });

  assert.deepEqual(await plainTextReader.read(), {
    type: 'text',
    content: ' exact plain text ',
  });
  assert.equal(await htmlOnlyReader.read(), null);
});

test('separates text and image hashes for identical bytes', () => {
  const bytes = Uint8Array.of(65, 66, 67);

  assert.notEqual(
    hashClipboardContent({ type: 'text', content: 'ABC' }),
    hashClipboardContent({ type: 'image', content: bytes }),
  );
});

test('does not update an existing startup item or its expiry', async (t) => {
  const content = text('already stored');
  const hash = hashClipboardContent(content);
  const store = new InMemoryClipboardStore();
  const existing: StoredClipboardItem = {
    ...content,
    hash,
    lastCopiedAt: '2026-12-20T10:00:00.000Z',
    expiresAt: '2027-01-20T10:00:00.000Z',
    isPinned: false,
  };
  store.seed(existing);
  const monitor = createMonitor(
    createReader(content),
    store,
    new ManualInterval(),
    { now: () => new Date('2026-12-23T10:00:00.000Z') },
  );
  t.after(() => monitor.stop());

  await monitor.start();

  const [item] = await store.getAll();
  assert.deepEqual(item, existing);
});

test('failed startup lookup does not cause a recency update on the next poll', async (t) => {
  const content = text('stored before startup');
  const hash = hashClipboardContent(content);
  const store = new FindFailsOnceStore();
  store.seed({
    ...content,
    hash,
    lastCopiedAt: '2026-12-20T10:00:00.000Z',
    expiresAt: '2027-01-20T10:00:00.000Z',
    isPinned: false,
  });
  const errors: unknown[] = [];
  const interval = new ManualInterval();
  const monitor = createMonitor(
    createReader(content, content),
    store,
    interval,
    {
      now: () => new Date('2026-12-23T10:00:00.000Z'),
      onError: (error) => errors.push(error),
    },
  );
  t.after(() => monitor.stop());

  await monitor.start();
  await interval.tick();

  assert.equal(errors.length, 1);
  const item = await store.findByHash(hash);
  assert.ok(item);
  assert.equal(item.lastCopiedAt, '2026-12-20T10:00:00.000Z');
});

test('counts an empty initial clipboard as the completed startup snapshot', async (t) => {
  const content = text('copied after startup');
  const hash = hashClipboardContent(content);
  const store = new InMemoryClipboardStore();
  store.seed({
    ...content,
    hash,
    lastCopiedAt: '2026-12-20T10:00:00.000Z',
    expiresAt: '2027-01-20T10:00:00.000Z',
    isPinned: false,
  });

  let now = new Date('2026-12-23T10:00:00.000Z');
  const interval = new ManualInterval();
  const monitor = createMonitor(createReader(null, content), store, interval, {
    now: () => now,
  });
  t.after(() => monitor.stop());

  await monitor.start();
  now = new Date('2026-12-23T11:00:00.000Z');
  await interval.tick();

  const item = await store.findByHash(hash);
  assert.ok(item);
  assert.equal(item.lastCopiedAt, '2026-12-23T11:00:00.000Z');
  assert.equal(item.expiresAt, '2027-01-20T10:00:00.000Z');
});

test('inserts an unknown item on startup', async (t) => {
  const content = text('unknown at startup');
  const store = new InMemoryClipboardStore();
  const monitor = createMonitor(
    createReader(content),
    store,
    new ManualInterval(),
  );
  t.after(() => monitor.stop());

  await monitor.start();

  const [item] = await store.getAll();
  assert.ok(item);
  assert.equal(item.hash, hashClipboardContent(content));
});

test('updates an existing item after startup without changing its expiry', async (t) => {
  const baseline = text('baseline');
  const observed = text('existing item');
  const store = new InMemoryClipboardStore();
  const observedHash = hashClipboardContent(observed);
  store.seed({
    ...observed,
    hash: observedHash,
    lastCopiedAt: '2026-12-20T10:00:00.000Z',
    expiresAt: '2027-01-20T10:00:00.000Z',
    isPinned: false,
  });

  let now = new Date('2026-12-23T10:00:00.000Z');
  const interval = new ManualInterval();
  const monitor = createMonitor(
    createReader(baseline, observed, observed, observed),
    store,
    interval,
    { now: () => now },
  );
  t.after(() => monitor.stop());

  await monitor.start();
  now = new Date('2026-12-23T11:00:00.000Z');
  await interval.tick();

  const [item] = (await store.getAll()).filter(
    (storedItem) => storedItem.hash === observedHash,
  );
  assert.ok(item);
  assert.equal(item.lastCopiedAt, '2026-12-23T11:00:00.000Z');
  assert.equal(item.expiresAt, '2027-01-20T10:00:00.000Z');

  now = new Date('2026-12-23T12:00:00.000Z');
  await interval.tick();
  const [afterRepeat] = (await store.getAll()).filter(
    (storedItem) => storedItem.hash === observedHash,
  );
  assert.ok(afterRepeat);
  assert.equal(afterRepeat.lastCopiedAt, '2026-12-23T11:00:00.000Z');
});

test('clears the previous hash after a successful empty clipboard read', async (t) => {
  const content = text('Hello');
  const hash = hashClipboardContent(content);
  const store = new InMemoryClipboardStore();
  store.seed({
    ...content,
    hash,
    lastCopiedAt: '2026-12-20T10:00:00.000Z',
    expiresAt: '2027-01-20T10:00:00.000Z',
    isPinned: false,
  });

  let now = new Date('2026-12-23T10:00:00.000Z');
  const interval = new ManualInterval();
  const monitor = createMonitor(
    createReader(content, null, content),
    store,
    interval,
    { now: () => now },
  );
  t.after(() => monitor.stop());

  await monitor.start();
  await interval.tick();
  now = new Date('2026-12-23T11:00:00.000Z');
  await interval.tick();

  const item = await store.findByHash(hash);
  assert.ok(item);
  assert.equal(item.lastCopiedAt, '2026-12-23T11:00:00.000Z');
});

test('ignores empty clipboard contents', async (t) => {
  const store = new InMemoryClipboardStore();
  const interval = new ManualInterval();
  const monitor = createMonitor(createReader(null, text('')), store, interval);
  t.after(() => monitor.stop());

  await monitor.start();
  await interval.tick();

  assert.deepEqual(await store.getAll(), []);
});

test('retries clipboard read failures three times, then recovers on a later poll', async (t) => {
  let readCount = 0;
  const reader: ClipboardReader = {
    read() {
      readCount += 1;
      if (readCount <= 4) {
        throw new Error('Clipboard temporarily unavailable');
      }
      return text('recovered');
    },
  };
  const errors: unknown[] = [];
  const retryDelays: number[] = [];
  const store = new InMemoryClipboardStore();
  const interval = new ManualInterval();
  const monitor = createMonitor(reader, store, interval, {
    onError: (error) => errors.push(error),
    wait: async (delayMs) => {
      retryDelays.push(delayMs);
    },
  });
  t.after(() => monitor.stop());

  await monitor.start();
  assert.equal(readCount, 4);
  assert.deepEqual(await store.getAll(), []);
  assert.equal(errors.length, 1);
  assert.deepEqual(retryDelays, [100, 100, 100]);

  await interval.tick();
  assert.equal(readCount, 5);
  assert.equal((await store.getAll()).length, 1);
});

test('does not complete the startup snapshot after failed clipboard reads', async (t) => {
  const content = text('present at startup');
  const hash = hashClipboardContent(content);
  const store = new InMemoryClipboardStore();
  store.seed({
    ...content,
    hash,
    lastCopiedAt: '2026-12-20T10:00:00.000Z',
    expiresAt: '2027-01-20T10:00:00.000Z',
    isPinned: false,
  });
  const interval = new ManualInterval();
  const errors: unknown[] = [];
  const monitor = createMonitor(
    createReader(
      new Error('Clipboard temporarily unavailable'),
      new Error('Clipboard temporarily unavailable'),
      new Error('Clipboard temporarily unavailable'),
      new Error('Clipboard temporarily unavailable'),
      content,
    ),
    store,
    interval,
    { onError: (error) => errors.push(error) },
  );
  t.after(() => monitor.stop());

  await monitor.start();
  await interval.tick();

  assert.equal(errors.length, 1);
  const item = await store.findByHash(hash);
  assert.ok(item);
  assert.equal(item.lastCopiedAt, '2026-12-20T10:00:00.000Z');
});

test('does not overlap asynchronous clipboard reads', async (t) => {
  let resolveRead: ((content: ClipboardContent) => void) | undefined;
  let readCount = 0;
  const reader: ClipboardReader = {
    read: () => {
      readCount += 1;
      return new Promise<ClipboardContent>((resolve) => {
        resolveRead = resolve;
      });
    },
  };
  const store = new InMemoryClipboardStore();
  const interval = new ManualInterval();
  const monitor = createMonitor(reader, store, interval);
  t.after(() => monitor.stop());

  const startupPoll = monitor.start();
  await interval.tick();
  assert.equal(readCount, 1);

  resolveRead?.(text('single active poll'));
  await startupPoll;

  assert.equal((await store.getAll()).length, 1);
});

test('pause and resume controls polling', async (t) => {
  const store = new InMemoryClipboardStore();
  const interval = new ManualInterval();
  const monitor = createMonitor(
    createReader(text('before pause'), text('after resume')),
    store,
    interval,
  );
  t.after(() => monitor.stop());

  await monitor.start();
  monitor.pause();
  assert.equal(interval.callback, null);

  monitor.resume();
  assert.equal((await store.getAll()).length, 1);
  assert.ok(interval.callback);
  await interval.tick();

  assert.equal((await store.getAll()).length, 2);
  assert.equal(interval.intervalMs, 500);
});
