import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isStartupMode } from './clipboard/clipboard-types';
import type { StartupMode } from './clipboard/clipboard-types';
import {
  DEFAULT_NORMAL_QUOTA_BYTES,
  DEFAULT_RECOVERY_THRESHOLD_BYTES,
  MAX_NORMAL_QUOTA_BYTES,
  MIN_NORMAL_QUOTA_BYTES,
} from './storage/storage-types';

const SETTINGS_FILENAME = 'settings.json';
export type LegacyPlaintextDisposition = 'pending' | 'kept' | 'removed';

interface AppSettingsData {
  startupMode: StartupMode;
  normalQuotaBytes: number;
  recoveryThresholdBytes: number;
  legacyPlaintextDisposition: LegacyPlaintextDisposition;
}

interface AppSettingsOptions {
  getLegacyStartupMode?: () => unknown;
  clearLegacyStartupMode?: () => void;
  onError: (error: Error) => void;
}

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isLegacyPlaintextDisposition = (
  value: unknown,
): value is LegacyPlaintextDisposition =>
  value === 'pending' || value === 'kept' || value === 'removed';

const parseSettings = (
  value: unknown,
): { settings: AppSettingsData; needsRewrite: boolean } => {
  if (
    !isRecord(value) ||
    !('startupMode' in value) ||
    !isStartupMode(value.startupMode)
  ) {
    throw new TypeError('Invalid ClipStack settings file');
  }

  const normalQuotaBytes =
    value.normalQuotaBytes === undefined
      ? DEFAULT_NORMAL_QUOTA_BYTES
      : value.normalQuotaBytes;
  const recoveryThresholdBytes =
    value.recoveryThresholdBytes === undefined
      ? DEFAULT_RECOVERY_THRESHOLD_BYTES
      : value.recoveryThresholdBytes;
  const legacyPlaintextDisposition =
    value.legacyPlaintextDisposition === undefined
      ? 'pending'
      : value.legacyPlaintextDisposition;
  if (
    !isPositiveSafeInteger(normalQuotaBytes) ||
    normalQuotaBytes < MIN_NORMAL_QUOTA_BYTES ||
    normalQuotaBytes > MAX_NORMAL_QUOTA_BYTES ||
    !isPositiveSafeInteger(recoveryThresholdBytes) ||
    recoveryThresholdBytes > MAX_NORMAL_QUOTA_BYTES ||
    !isLegacyPlaintextDisposition(legacyPlaintextDisposition)
  ) {
    throw new TypeError('Invalid ClipStack storage settings');
  }

  return {
    settings: {
      startupMode: value.startupMode,
      normalQuotaBytes,
      recoveryThresholdBytes,
      legacyPlaintextDisposition,
    },
    needsRewrite:
      value.normalQuotaBytes === undefined ||
      value.recoveryThresholdBytes === undefined ||
      value.legacyPlaintextDisposition === undefined,
  };
};

export class AppSettings {
  private readonly filePath: string;
  private readonly getLegacyStartupMode?: () => unknown;
  private readonly clearLegacyStartupMode?: () => void;
  private readonly onError: (error: Error) => void;
  private writeQueue: Promise<void> = Promise.resolve();
  private pendingLegacyMigration = false;

  private constructor(userDataPath: string, options: AppSettingsOptions) {
    this.filePath = path.join(userDataPath, SETTINGS_FILENAME);
    this.getLegacyStartupMode = options.getLegacyStartupMode;
    this.clearLegacyStartupMode = options.clearLegacyStartupMode;
    this.onError = options.onError;
  }

  static async create(
    userDataPath: string,
    options: AppSettingsOptions,
  ): Promise<AppSettings> {
    await mkdir(userDataPath, { recursive: true });
    const settings = new AppSettings(userDataPath, options);
    await settings.initialize();
    return settings;
  }

  private currentSettings: AppSettingsData = {
    startupMode: 'manual',
    normalQuotaBytes: DEFAULT_NORMAL_QUOTA_BYTES,
    recoveryThresholdBytes: DEFAULT_RECOVERY_THRESHOLD_BYTES,
    legacyPlaintextDisposition: 'pending',
  };

  getStartupMode(): StartupMode {
    return this.currentSettings.startupMode;
  }

  async setStartupMode(mode: StartupMode): Promise<void> {
    if (!isStartupMode(mode)) {
      throw new TypeError('Invalid Windows startup preference');
    }

    await this.updateSettings((settings) => ({
      ...settings,
      startupMode: mode,
    }));
  }

  getNormalQuotaBytes(): number {
    return this.currentSettings.normalQuotaBytes;
  }

  async setNormalQuotaBytes(bytes: number): Promise<void> {
    if (
      !isPositiveSafeInteger(bytes) ||
      bytes < MIN_NORMAL_QUOTA_BYTES ||
      bytes > MAX_NORMAL_QUOTA_BYTES
    ) {
      throw new TypeError('Storage quota is outside the supported range');
    }

    await this.updateSettings((settings) => ({
      ...settings,
      normalQuotaBytes: bytes,
    }));
  }

  getRecoveryThresholdBytes(): number {
    return this.currentSettings.recoveryThresholdBytes;
  }

  getLegacyPlaintextDisposition(): LegacyPlaintextDisposition {
    return this.currentSettings.legacyPlaintextDisposition;
  }

  async setLegacyPlaintextDisposition(
    disposition: LegacyPlaintextDisposition,
  ): Promise<void> {
    if (!isLegacyPlaintextDisposition(disposition)) {
      throw new TypeError('Invalid legacy plaintext disposition');
    }

    await this.updateSettings((settings) => ({
      ...settings,
      legacyPlaintextDisposition: disposition,
    }));
  }

  async setRecoveryThresholdBytes(bytes: number): Promise<void> {
    if (!isPositiveSafeInteger(bytes) || bytes > MAX_NORMAL_QUOTA_BYTES) {
      throw new TypeError('Storage recovery threshold is invalid');
    }

    await this.updateSettings((settings) => ({
      ...settings,
      recoveryThresholdBytes: bytes,
    }));
  }

  private async initialize(): Promise<void> {
    let contents: string;
    try {
      contents = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        await this.migrateLegacyPreference();
        return;
      }

      this.report(error, 'Unable to read ClipStack settings');
      await this.recoverWithDefaults();
      return;
    }

    try {
      const parsed = parseSettings(JSON.parse(contents));
      this.currentSettings = parsed.settings;
      if (parsed.needsRewrite) {
        try {
          await this.write(this.currentSettings);
          this.clearLegacyPreference();
        } catch (error) {
          this.report(error, 'Unable to upgrade ClipStack settings');
        }
      }
    } catch (error) {
      this.report(error, 'ClipStack settings are corrupt; using safe defaults');
      await this.recoverWithDefaults();
    }
  }

  private async migrateLegacyPreference(): Promise<void> {
    if (!this.getLegacyStartupMode) {
      this.pendingLegacyMigration = true;
      return;
    }

    try {
      const legacyMode = this.getLegacyStartupMode();
      if (!isStartupMode(legacyMode)) {
        throw new TypeError('Invalid legacy Windows startup preference');
      }
      this.currentSettings = {
        ...this.currentSettings,
        startupMode: legacyMode,
      };
    } catch (error) {
      this.report(error, 'Unable to migrate the saved startup preference');
      this.currentSettings = { ...this.currentSettings, startupMode: 'manual' };
    }

    try {
      await this.write(this.currentSettings);
      this.clearLegacyPreference();
    } catch (error) {
      this.report(error, 'Unable to persist migrated ClipStack settings');
    }
  }

  async completeDeferredLegacyMigration(
    getLegacyStartupMode: () => unknown,
    clearLegacyStartupMode: () => void,
  ): Promise<void> {
    if (!this.pendingLegacyMigration) {
      return;
    }
    this.pendingLegacyMigration = false;

    let legacyMode: StartupMode = 'manual';
    try {
      const candidate = getLegacyStartupMode();
      if (!isStartupMode(candidate)) {
        throw new TypeError('Invalid legacy Windows startup preference');
      }
      legacyMode = candidate;
    } catch (error) {
      this.report(error, 'Unable to migrate the saved startup preference');
    }

    try {
      await this.updateSettings((settings) => ({
        ...settings,
        startupMode: legacyMode,
      }));
      try {
        clearLegacyStartupMode();
      } catch (error) {
        this.report(error, 'Unable to clear the migrated startup preference');
      }
    } catch (error) {
      this.report(error, 'Unable to persist migrated ClipStack settings');
    }
  }

  private async recoverWithDefaults(): Promise<void> {
    this.currentSettings = {
      startupMode: 'manual',
      normalQuotaBytes: DEFAULT_NORMAL_QUOTA_BYTES,
      recoveryThresholdBytes: DEFAULT_RECOVERY_THRESHOLD_BYTES,
      legacyPlaintextDisposition: 'pending',
    };
    try {
      await this.write(this.currentSettings);
      this.clearLegacyPreference();
    } catch (error) {
      this.report(error, 'Unable to persist default ClipStack settings');
    }
  }

  private updateSettings(
    update: (settings: AppSettingsData) => AppSettingsData,
  ): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      const settings = update(this.currentSettings);
      await this.write(settings);
      this.currentSettings = settings;
    });
    this.writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private clearLegacyPreference(): void {
    if (!this.clearLegacyStartupMode) {
      return;
    }
    try {
      this.clearLegacyStartupMode();
    } catch (error) {
      this.report(error, 'Unable to clear the migrated startup preference');
    }
  }

  private async write(settings: AppSettingsData): Promise<void> {
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      try {
        await rm(temporaryPath, { force: true });
      } catch (cleanupError) {
        this.report(cleanupError, 'Unable to remove temporary settings file');
      }
      throw error;
    }
  }

  private report(reason: unknown, message: string): void {
    const error =
      reason instanceof Error
        ? reason
        : new Error(`${message}: ${String(reason)}`);
    this.onError(new Error(message, { cause: error }));
  }
}

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error;
