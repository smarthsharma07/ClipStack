import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_NORMAL_QUOTA_BYTES,
  DEFAULT_RECOVERY_THRESHOLD_BYTES,
  EMERGENCY_BUFFER_CAPACITY_BYTES,
  MEGABYTE,
} from '../src/main/storage/storage-types';
import { StorageQuotaManager } from '../src/main/storage/storage-quota-manager';
import { MonitoringLifecycle } from '../src/main/lifecycle';
import type { StorageState } from '../src/main/storage/storage-types';

const createHarness = (initialUsage: {
  databaseBytes: number;
  imageBytes: number;
}) => {
  let usage = { ...initialUsage };
  let quota = DEFAULT_NORMAL_QUOTA_BYTES;
  let recoveryThreshold = DEFAULT_RECOVERY_THRESHOLD_BYTES;
  let deleteCalls = 0;
  let insertCalls = 0;
  const notifications: StorageState[] = [];
  const actions: string[] = [];
  const candidates = [
    {
      hash: 'a'.repeat(64),
      type: 'text' as const,
      lastCopiedAt: '2026-01-01T00:00:00.000Z',
      imageBytes: 0,
    },
    {
      hash: 'b'.repeat(64),
      type: 'image' as const,
      lastCopiedAt: '2026-01-02T00:00:00.000Z',
      imageBytes: 8 * MEGABYTE,
    },
  ];
  const store = {
    findByHash: async () => null,
    insert: async () => {
      insertCalls += 1;
    },
    updateLastCopiedAt: async () => {},
    getManagedStorageUsage: async () => ({ ...usage }),
    previewTemporaryCleanup: async () => candidates,
    deleteTemporaryEntries: async (hashes: readonly string[]) => {
      deleteCalls += hashes.length;
      return hashes.length;
    },
  };
  const settings = {
    getNormalQuotaBytes: () => quota,
    setNormalQuotaBytes: async (bytes: number) => {
      quota = bytes;
    },
    getRecoveryThresholdBytes: () => recoveryThreshold,
  };
  const monitoring = new MonitoringLifecycle({
    start: () => actions.push('start'),
    pause: () => actions.push('pause'),
    resume: () => actions.push('resume'),
  });
  monitoring.initialize('automatic', false);
  const manager = new StorageQuotaManager({
    store,
    settings,
    monitoring,
    notify: (state) => notifications.push(state),
  });

  return {
    manager,
    monitoring,
    notifications,
    actions,
    candidates,
    get deleteCalls() {
      return deleteCalls;
    },
    get insertCalls() {
      return insertCalls;
    },
    setUsage(next: { databaseBytes: number; imageBytes: number }) {
      usage = { ...next };
    },
    setRecoveryThreshold(bytes: number) {
      recoveryThreshold = bytes;
    },
    setQuotaValue(bytes: number) {
      quota = bytes;
    },
  };
};

test('storage state reports normal usage below the normal quota', async () => {
  const harness = createHarness({
    databaseBytes: DEFAULT_NORMAL_QUOTA_BYTES - 1,
    imageBytes: 0,
  });
  const statistics = await harness.manager.getStatistics();
  assert.equal(statistics.state, 'normal');
  assert.equal(statistics.emergencyBufferBytes, 0);
  assert.deepEqual(harness.actions, ['start']);
  assert.deepEqual(harness.notifications, []);
});

test('reaching the normal quota reports emergency buffer usage without deleting data', async () => {
  const usage =
    DEFAULT_NORMAL_QUOTA_BYTES + EMERGENCY_BUFFER_CAPACITY_BYTES / 2;
  const harness = createHarness({
    databaseBytes: DEFAULT_NORMAL_QUOTA_BYTES,
    imageBytes: 0,
  });
  let statistics = await harness.manager.getStatistics();
  assert.equal(statistics.state, 'emergency');
  assert.equal(statistics.emergencyBufferBytes, 0);

  harness.setUsage({ databaseBytes: usage, imageBytes: 0 });
  statistics = await harness.manager.getStatistics();
  assert.equal(statistics.state, 'emergency');
  assert.equal(
    statistics.emergencyBufferBytes,
    EMERGENCY_BUFFER_CAPACITY_BYTES / 2,
  );
  assert.deepEqual(harness.notifications, ['emergency']);
  assert.equal(harness.deleteCalls, 0);
  assert.deepEqual(harness.actions, ['start']);
});

test('critical usage pauses monitoring and recovery below 900 MB resumes it', async () => {
  const criticalUsage =
    DEFAULT_NORMAL_QUOTA_BYTES + EMERGENCY_BUFFER_CAPACITY_BYTES;
  const harness = createHarness({
    databaseBytes: criticalUsage,
    imageBytes: 0,
  });
  let statistics = await harness.manager.getStatistics();
  assert.equal(statistics.state, 'critical');
  assert.deepEqual(harness.monitoring.getStatus(), {
    isPaused: true,
    reason: 'storage-pressure',
  });
  assert.deepEqual(harness.actions, ['start', 'pause']);

  harness.setUsage({
    databaseBytes: DEFAULT_RECOVERY_THRESHOLD_BYTES,
    imageBytes: 0,
  });
  statistics = await harness.manager.getStatistics();
  assert.equal(statistics.state, 'normal');
  assert.deepEqual(harness.monitoring.getStatus(), {
    isPaused: true,
    reason: 'storage-pressure',
  });

  harness.setUsage({
    databaseBytes: DEFAULT_RECOVERY_THRESHOLD_BYTES - 1,
    imageBytes: 0,
  });
  statistics = await harness.manager.getStatistics();
  assert.equal(statistics.state, 'normal');
  assert.deepEqual(harness.monitoring.getStatus(), {
    isPaused: false,
    reason: null,
  });
  assert.deepEqual(harness.actions, ['start', 'pause', 'resume']);
});

test('the monitor store rejects new captures while storage is critical', async () => {
  const criticalUsage =
    DEFAULT_NORMAL_QUOTA_BYTES + EMERGENCY_BUFFER_CAPACITY_BYTES;
  const harness = createHarness({
    databaseBytes: criticalUsage,
    imageBytes: 0,
  });
  const monitorStore = harness.manager.createMonitorStore();
  await assert.rejects(
    monitorStore.insert({
      type: 'text',
      content: 'blocked capture',
      hash: 'c'.repeat(64),
      lastCopiedAt: '2099-06-01T00:00:00.000Z',
    }),
    /storage pressure/,
  );
  assert.equal(harness.insertCalls, 0);

  harness.setUsage({
    databaseBytes: DEFAULT_RECOVERY_THRESHOLD_BYTES - 1,
    imageBytes: 0,
  });
  await monitorStore.insert({
    type: 'text',
    content: 'recovered capture',
    hash: 'd'.repeat(64),
    lastCopiedAt: '2099-06-02T00:00:00.000Z',
  });
  assert.equal(harness.insertCalls, 1);
});

test('lowering quota below current usage returns a cleanup preview without deleting', async () => {
  const usage = 250 * MEGABYTE;
  const harness = createHarness({ databaseBytes: usage, imageBytes: 0 });
  const result = await harness.manager.setNormalQuota(50 * MEGABYTE);

  assert.equal(result.previousQuotaBytes, DEFAULT_NORMAL_QUOTA_BYTES);
  assert.equal(result.proposedQuotaBytes, 50 * MEGABYTE);
  assert.equal(result.currentUsageBytes, usage);
  assert.equal(result.requiresCleanup, true);
  assert.deepEqual(
    result.cleanupPreview?.selectedEntries.map((entry) => entry.hash),
    harness.candidates.map((entry) => entry.hash),
  );
  assert.equal(harness.deleteCalls, 0);
  assert.deepEqual(harness.monitoring.getStatus(), {
    isPaused: true,
    reason: 'storage-pressure',
  });
});

test('user pause and Windows lock take precedence over storage pressure', async () => {
  const criticalUsage =
    DEFAULT_NORMAL_QUOTA_BYTES + EMERGENCY_BUFFER_CAPACITY_BYTES;
  const harness = createHarness({
    databaseBytes: DEFAULT_NORMAL_QUOTA_BYTES - 1,
    imageBytes: 0,
  });
  harness.monitoring.setPaused(true);
  harness.setUsage({ databaseBytes: criticalUsage, imageBytes: 0 });
  await harness.manager.getStatistics();
  assert.deepEqual(harness.monitoring.getStatus(), {
    isPaused: true,
    reason: 'user',
  });

  harness.monitoring.lock();
  harness.setUsage({
    databaseBytes: DEFAULT_RECOVERY_THRESHOLD_BYTES - 1,
    imageBytes: 0,
  });
  await harness.manager.getStatistics();
  assert.deepEqual(harness.monitoring.getStatus(), {
    isPaused: true,
    reason: 'system-locked',
  });
  harness.monitoring.unlock();
  assert.deepEqual(harness.monitoring.getStatus(), {
    isPaused: true,
    reason: 'user',
  });
  assert.deepEqual(harness.actions, ['start', 'pause']);
});

test('cleanup preview uses a configured recovery threshold', async () => {
  const harness = createHarness({
    databaseBytes: DEFAULT_NORMAL_QUOTA_BYTES + 40 * MEGABYTE,
    imageBytes: 0,
  });
  harness.setRecoveryThreshold(800 * MEGABYTE);
  const preview = await harness.manager.previewCleanup();
  assert.equal(preview.targetUsageBytes, 800 * MEGABYTE);
  assert.equal(preview.eligibleEntries.length, 2);
});
