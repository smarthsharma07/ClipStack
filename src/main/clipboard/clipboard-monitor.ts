import {
  hashClipboardContent,
  isEmptyClipboardContent,
} from './content-processor';
import type { ClipboardStore } from './clipboard-store';
import type { ClipboardReader } from './clipboard-types';

const POLL_INTERVAL_MS = 500;
const MAX_CLIPBOARD_READ_ATTEMPTS = 4;
const READ_RETRY_DELAY_MS = 100;

type ClipboardSnapshot =
  | {
      succeeded: true;
      content: Awaited<ReturnType<ClipboardReader['read']>>;
    }
  | { succeeded: false };

type ScheduleInterval = (
  callback: () => Promise<void>,
  intervalMs: number,
) => () => void;

interface ClipboardMonitorOptions {
  reader: ClipboardReader;
  store: ClipboardStore;
  onError?: (error: unknown) => void;
  now?: () => Date;
  wait?: (delayMs: number) => Promise<void>;
  scheduleInterval?: ScheduleInterval;
}

const waitFor = (delayMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

const scheduleInterval: ScheduleInterval = (callback, intervalMs) => {
  const timer = setInterval(() => {
    void callback();
  }, intervalMs);

  return () => clearInterval(timer);
};

export class ClipboardMonitor {
  private readonly reader: ClipboardReader;
  private readonly store: ClipboardStore;
  private readonly onError: (error: unknown) => void;
  private readonly now: () => Date;
  private readonly wait: (delayMs: number) => Promise<void>;
  private readonly scheduleInterval: ScheduleInterval;
  private cancelInterval: (() => void) | null = null;
  private isRunning = false;
  private isPaused = false;
  private isPolling = false;
  private generation = 0;
  private lastObservedHash: string | null = null;
  private hasCompletedStartupSnapshot = false;

  constructor(options: ClipboardMonitorOptions) {
    this.reader = options.reader;
    this.store = options.store;
    this.onError =
      options.onError ??
      ((error) => console.error('Clipboard monitor failed', error));
    this.now = options.now ?? (() => new Date());
    this.wait = options.wait ?? waitFor;
    this.scheduleInterval = options.scheduleInterval ?? scheduleInterval;
  }

  start(): Promise<void> {
    if (this.isRunning) {
      return Promise.resolve();
    }

    this.isRunning = true;
    this.isPaused = false;
    this.generation += 1;
    this.schedule();

    return this.poll();
  }

  stop(): void {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;
    this.isPaused = false;
    this.generation += 1;
    this.cancelScheduledInterval();
    this.lastObservedHash = null;
    this.hasCompletedStartupSnapshot = false;
  }

  pause(): void {
    if (!this.isRunning || this.isPaused) {
      return;
    }

    this.isPaused = true;
    this.generation += 1;
    this.cancelScheduledInterval();
  }

  resume(): void {
    if (!this.isRunning || !this.isPaused) {
      return;
    }

    this.isPaused = false;
    this.generation += 1;
    this.schedule();
  }

  private schedule(): void {
    this.cancelInterval = this.scheduleInterval(
      () => this.poll(),
      POLL_INTERVAL_MS,
    );
  }

  private cancelScheduledInterval(): void {
    this.cancelInterval?.();
    this.cancelInterval = null;
  }

  private isCurrent(generation: number): boolean {
    return this.isRunning && !this.isPaused && this.generation === generation;
  }

  private async poll(): Promise<void> {
    if (!this.isRunning || this.isPaused || this.isPolling) {
      return;
    }

    this.isPolling = true;
    const generation = this.generation;

    try {
      const snapshot = await this.readClipboard(generation);

      if (!snapshot.succeeded || !this.isCurrent(generation)) {
        return;
      }

      const isStartupSnapshot = !this.hasCompletedStartupSnapshot;
      const content = snapshot.content;

      if (!content || isEmptyClipboardContent(content)) {
        this.hasCompletedStartupSnapshot = true;
        this.lastObservedHash = null;
        return;
      }

      const hash = hashClipboardContent(content);

      if (hash === this.lastObservedHash) {
        return;
      }

      const existingItem = await this.store.findByHash(hash);

      if (!this.isCurrent(generation)) {
        return;
      }

      const lastCopiedAt = this.now().toISOString();

      if (existingItem) {
        if (!isStartupSnapshot) {
          await this.store.updateLastCopiedAt(hash, lastCopiedAt);
        }
      } else {
        await this.store.insert({ ...content, hash, lastCopiedAt });
      }

      if (!this.isCurrent(generation)) {
        return;
      }

      this.lastObservedHash = hash;
      this.hasCompletedStartupSnapshot = true;
    } catch (error) {
      this.onError(error);
    } finally {
      this.isPolling = false;
    }
  }

  private async readClipboard(generation: number): Promise<ClipboardSnapshot> {
    for (
      let attempt = 1;
      attempt <= MAX_CLIPBOARD_READ_ATTEMPTS;
      attempt += 1
    ) {
      if (!this.isCurrent(generation)) {
        return { succeeded: false };
      }

      try {
        return { succeeded: true, content: await this.reader.read() };
      } catch (error) {
        if (attempt === MAX_CLIPBOARD_READ_ATTEMPTS) {
          this.onError(error);
          return { succeeded: false };
        }

        await this.wait(READ_RETRY_DELAY_MS);
      }
    }

    return { succeeded: false };
  }
}
