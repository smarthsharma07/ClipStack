import path from 'node:path';
import type {
  MonitoringStatus,
  StartupMode,
} from './clipboard/clipboard-types';

interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  on(event: 'second-instance', listener: () => void): void;
}

export class SingleInstanceLifecycle {
  private ready = false;
  private pendingActivation = false;

  private constructor(private readonly activatePrimary: () => void) {}

  static acquire(
    app: SingleInstanceApp,
    activatePrimary: () => void,
  ): SingleInstanceLifecycle | null {
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return null;
    }

    const lifecycle = new SingleInstanceLifecycle(activatePrimary);
    app.on('second-instance', () => lifecycle.onSecondInstance());
    return lifecycle;
  }

  markReady(): void {
    this.ready = true;
    if (this.pendingActivation) {
      this.pendingActivation = false;
      this.activatePrimary();
    }
  }

  private onSecondInstance(): void {
    if (!this.ready) {
      this.pendingActivation = true;
      return;
    }
    this.activatePrimary();
  }
}

export const shouldStartMonitoringAtLaunch = (
  mode: StartupMode,
  startedAtLogin: boolean,
): boolean => mode !== 'semi-auto' || !startedAtLogin;

export const getWindowsLoginItemSettings = (
  mode: StartupMode,
  executablePath: string,
  appName: string,
  isPackaged: boolean,
) => ({
  openAtLogin: mode !== 'manual',
  path: isPackaged
    ? path.resolve(path.dirname(executablePath), '..', `${appName}.exe`)
    : executablePath,
  args: mode === 'manual' ? [] : ['--hidden'],
});

export const applyWindowsStartupRegistration = (
  mode: StartupMode,
  executablePath: string,
  appName: string,
  isPackaged: boolean,
  setLoginItemSettings: (
    settings: ReturnType<typeof getWindowsLoginItemSettings>,
  ) => void,
  getLoginItemSettings: (
    options: Pick<
      ReturnType<typeof getWindowsLoginItemSettings>,
      'path' | 'args'
    >,
  ) => { openAtLogin: boolean },
): void => {
  const settings = getWindowsLoginItemSettings(
    mode,
    executablePath,
    appName,
    isPackaged,
  );
  setLoginItemSettings(settings);
  const actual = getLoginItemSettings({
    path: settings.path,
    args: settings.args,
  });
  if (actual.openAtLogin !== settings.openAtLogin) {
    throw new Error('Windows did not apply the requested startup registration');
  }
};

export interface MonitoringLifecycleActions {
  start(): void;
  pause(): void;
  resume(): void;
}

export class MonitoringLifecycle {
  private initialized = false;
  private started = false;
  private monitorPaused = false;
  private startupWaiting = false;
  private userPaused = false;
  private systemLocked = false;
  private storagePressure = false;

  constructor(private readonly actions: MonitoringLifecycleActions) {}

  initialize(mode: StartupMode, startedAtLogin: boolean): void {
    this.initialized = true;
    this.startupWaiting = !shouldStartMonitoringAtLaunch(mode, startedAtLogin);
    this.syncMonitoring();
  }

  setPaused(isPaused: boolean): MonitoringStatus {
    if (this.systemLocked) {
      throw new Error('Monitoring cannot be changed while Windows is locked');
    }

    if (isPaused) {
      this.userPaused = true;
    } else {
      this.userPaused = false;
      this.startupWaiting = false;
    }
    this.syncMonitoring();
    return this.getStatus();
  }

  lock(): MonitoringStatus {
    if (this.systemLocked) {
      return this.getStatus();
    }

    this.systemLocked = true;
    this.syncMonitoring();
    return this.getStatus();
  }

  unlock(): MonitoringStatus {
    if (!this.systemLocked) {
      return this.getStatus();
    }

    this.systemLocked = false;
    this.syncMonitoring();
    return this.getStatus();
  }

  setStoragePressure(isUnderPressure: boolean): MonitoringStatus {
    this.storagePressure = isUnderPressure;
    this.syncMonitoring();
    return this.getStatus();
  }

  getStatus(): MonitoringStatus {
    if (this.systemLocked) {
      return { isPaused: true, reason: 'system-locked' };
    }
    if (this.userPaused) {
      return { isPaused: true, reason: 'user' };
    }
    if (this.startupWaiting) {
      return { isPaused: true, reason: 'semi-auto' };
    }
    if (this.storagePressure) {
      return { isPaused: true, reason: 'storage-pressure' };
    }
    return { isPaused: false, reason: null };
  }

  private syncMonitoring(): void {
    const shouldRun =
      this.initialized &&
      !this.userPaused &&
      !this.systemLocked &&
      !this.startupWaiting &&
      !this.storagePressure;
    if (shouldRun && !this.started) {
      this.started = true;
      this.monitorPaused = false;
      this.actions.start();
      return;
    }

    if (!this.started || shouldRun === !this.monitorPaused) {
      return;
    }

    this.monitorPaused = !shouldRun;
    if (this.monitorPaused) {
      this.actions.pause();
    } else {
      this.actions.resume();
    }
  }
}

export const registerGlobalShortcut = (
  register: (accelerator: string, callback: () => void) => boolean,
  callback: () => void,
  reportFailure: (error: Error) => void,
): boolean => {
  try {
    if (register('CommandOrControl+Shift+V', callback)) {
      return true;
    }
  } catch (error) {
    reportFailure(
      error instanceof Error
        ? error
        : new Error(`Global shortcut registration failed: ${String(error)}`),
    );
    return false;
  }

  reportFailure(new Error('Global shortcut Ctrl+Shift+V is unavailable'));
  return false;
};
