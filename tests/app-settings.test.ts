import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppSettings } from '../src/main/app-settings';
import { PersistentClipboardStore } from '../src/main/clipboard/persistent-clipboard-store';
import {
  DEFAULT_NORMAL_QUOTA_BYTES,
  DEFAULT_RECOVERY_THRESHOLD_BYTES,
} from '../src/main/storage/storage-types';

const createSettings = (
  directory: string,
  legacyMode: 'automatic' | 'semi-auto' | 'manual' = 'manual',
  errors: Error[] = [],
) =>
  AppSettings.create(directory, {
    getLegacyStartupMode: () => legacyMode,
    clearLegacyStartupMode: () => {},
    onError: (error) => errors.push(error),
  });

test('missing settings default to Manual', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const settings = await createSettings(directory);
  assert.equal(settings.getStartupMode(), 'manual');
  assert.equal(settings.getNormalQuotaBytes(), DEFAULT_NORMAL_QUOTA_BYTES);
  assert.equal(
    settings.getRecoveryThresholdBytes(),
    DEFAULT_RECOVERY_THRESHOLD_BYTES,
  );
  assert.deepEqual(
    JSON.parse(await readFile(path.join(directory, 'settings.json'), 'utf8')),
    {
      startupMode: 'manual',
      normalQuotaBytes: DEFAULT_NORMAL_QUOTA_BYTES,
      recoveryThresholdBytes: DEFAULT_RECOVERY_THRESHOLD_BYTES,
    },
  );
});

test('valid settings survive application restarts', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const firstRun = await createSettings(directory);
  await firstRun.setStartupMode('automatic');
  await firstRun.setNormalQuotaBytes(512 * 1024 * 1024);
  const secondRun = await createSettings(directory, 'manual');
  assert.equal(secondRun.getStartupMode(), 'automatic');
  assert.equal(secondRun.getNormalQuotaBytes(), 512 * 1024 * 1024);
});

test('legacy settings upgrade preserves startup mode and adds quota defaults', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    path.join(directory, 'settings.json'),
    JSON.stringify({ startupMode: 'semi-auto' }),
    'utf8',
  );
  let legacyCleared = false;
  const settings = await AppSettings.create(directory, {
    getLegacyStartupMode: () => 'automatic',
    clearLegacyStartupMode: () => {
      legacyCleared = true;
    },
    onError: (error) => {
      throw error;
    },
  });

  assert.equal(settings.getStartupMode(), 'semi-auto');
  assert.equal(settings.getNormalQuotaBytes(), DEFAULT_NORMAL_QUOTA_BYTES);
  assert.equal(legacyCleared, true);
});

test('concurrent settings updates preserve each other', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const settings = await createSettings(directory);
  await Promise.all([
    settings.setStartupMode('semi-auto'),
    settings.setNormalQuotaBytes(512 * 1024 * 1024),
    settings.setRecoveryThresholdBytes(700 * 1024 * 1024),
  ]);
  assert.equal(settings.getStartupMode(), 'semi-auto');
  assert.equal(settings.getNormalQuotaBytes(), 512 * 1024 * 1024);
  assert.equal(settings.getRecoveryThresholdBytes(), 700 * 1024 * 1024);
});

test('corrupt settings recover to Manual and report the problem', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'settings.json'), '{ invalid', 'utf8');
  const errors: Error[] = [];

  const settings = await createSettings(directory, 'automatic', errors);
  assert.equal(settings.getStartupMode(), 'manual');
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /corrupt/);
});

test('missing settings migrate the existing SQLite preference', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const store = await PersistentClipboardStore.create(directory);
  const database = new Database(store.databasePath);
  database
    .prepare(
      `UPDATE app_preferences SET value = 'semi-auto'
       WHERE setting_key = 'startup_mode'`,
    )
    .run();
  database.close();

  const settings = await AppSettings.create(directory, {
    getLegacyStartupMode: () => store.getLegacyStartupMode(),
    clearLegacyStartupMode: () => store.clearLegacyStartupMode(),
    onError: (error) => {
      throw error;
    },
  });
  assert.equal(settings.getStartupMode(), 'semi-auto');
  assert.throws(() => store.getLegacyStartupMode());

  store.close();
  const reopened = await createSettings(directory, 'manual');
  assert.equal(reopened.getStartupMode(), 'semi-auto');
});

test('failed settings writes reject without changing the in-memory value', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'clipstack-settings-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'settings.json'));
  const errors: Error[] = [];

  const settings = await createSettings(directory, 'manual', errors);
  assert.equal(settings.getStartupMode(), 'manual');
  await assert.rejects(settings.setStartupMode('automatic'));
  assert.equal(settings.getStartupMode(), 'manual');
  assert.ok(errors.length > 0);
});
