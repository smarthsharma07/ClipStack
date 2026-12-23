import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isStartupMode } from './clipboard/clipboard-types';
import type { StartupMode } from './clipboard/clipboard-types';

const SETTINGS_FILENAME = 'settings.json';

interface AppSettingsData {
  startupMode: StartupMode;
}

interface AppSettingsOptions {
  getLegacyStartupMode: () => unknown;
  clearLegacyStartupMode: () => void;
  onError: (error: Error) => void;
}

const parseSettings = (value: unknown): AppSettingsData => {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !('startupMode' in value) ||
    !isStartupMode(value.startupMode)
  ) {
    throw new TypeError('Invalid ClipStack settings file');
  }

  return { startupMode: value.startupMode };
};

export class AppSettings {
  private readonly filePath: string;
  private readonly getLegacyStartupMode: () => unknown;
  private readonly clearLegacyStartupMode: () => void;
  private readonly onError: (error: Error) => void;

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

  private currentStartupMode: StartupMode = 'manual';

  getStartupMode(): StartupMode {
    return this.currentStartupMode;
  }

  async setStartupMode(mode: StartupMode): Promise<void> {
    if (!isStartupMode(mode)) {
      throw new TypeError('Invalid Windows startup preference');
    }

    await this.write({ startupMode: mode });
    this.currentStartupMode = mode;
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
      this.currentStartupMode = parseSettings(JSON.parse(contents)).startupMode;
    } catch (error) {
      this.report(error, 'ClipStack settings are corrupt; using safe defaults');
      await this.recoverWithDefaults();
    }
  }

  private async migrateLegacyPreference(): Promise<void> {
    try {
      const legacyMode = this.getLegacyStartupMode();
      if (!isStartupMode(legacyMode)) {
        throw new TypeError('Invalid legacy Windows startup preference');
      }
      this.currentStartupMode = legacyMode;
    } catch (error) {
      this.report(error, 'Unable to migrate the saved startup preference');
      this.currentStartupMode = 'manual';
    }

    try {
      await this.write({ startupMode: this.currentStartupMode });
      this.clearLegacyPreference();
    } catch (error) {
      this.report(error, 'Unable to persist migrated ClipStack settings');
    }
  }

  private async recoverWithDefaults(): Promise<void> {
    this.currentStartupMode = 'manual';
    try {
      await this.write({ startupMode: 'manual' });
      this.clearLegacyPreference();
    } catch (error) {
      this.report(error, 'Unable to persist default ClipStack settings');
    }
  }

  private clearLegacyPreference(): void {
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
