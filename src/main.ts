import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  screen,
  Tray,
} from 'electron';
import type { IpcMainInvokeEvent, MenuItemConstructorOptions } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import started from 'electron-squirrel-startup';
import { AppSettings } from './main/app-settings';
import { ClipboardMonitor } from './main/clipboard/clipboard-monitor';
import { electronClipboardReader } from './main/clipboard/electron-clipboard-reader';
import {
  isStartupMode,
  parseClipboardHistoryFilters,
} from './main/clipboard/clipboard-types';
import type {
  MonitoringStatus,
  StartupMode,
} from './main/clipboard/clipboard-types';
import { PersistentClipboardStore } from './main/clipboard/persistent-clipboard-store';
import { StorageQuotaManager } from './main/storage/storage-quota-manager';
import { LocalKeyStore } from './main/security/local-key-store';
import { SafeStorageKeyProtector } from './main/security/safe-storage-key-protector';
import { runStartupRecovery } from './main/recovery/startup-recovery';
import type { RecoveryModeStatus } from './main/recovery/startup-recovery';
import { BackupManager } from './main/backup/backup-manager';
import { restoreFromEncryptedBackup } from './main/backup/backup-restore';
import type { BackupCredential } from './main/backup/backup-crypto';
import type {
  BackupRestoreResult,
  PortableExportResult,
} from './main/backup/backup-types';
import {
  MAX_NORMAL_QUOTA_BYTES,
  MIN_NORMAL_QUOTA_BYTES,
} from './main/storage/storage-types';
import type {
  StorageState,
  StorageStatistics,
} from './main/storage/storage-types';
import {
  applyWindowsStartupRegistration,
  MonitoringLifecycle,
  registerGlobalShortcut,
  SingleInstanceLifecycle,
} from './main/lifecycle';
import {
  buildEditableContextMenuTemplate,
  isBlockedProductionShortcut,
} from './main/window-policy';

const EXPIRY_SWEEP_INTERVAL_MS = 60 * 1000;
const TRAY_ICON_FILENAME = 'clipstack-tray.png';
const APP_ICON_FILENAME = 'clipstack-icon.png';

if (started) {
  app.quit();
}

const singleInstance = started
  ? null
  : SingleInstanceLifecycle.acquire(app, showMainWindow);

const getMainWindowHtmlPath = () =>
  path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`);

const isAllowedWindowQuery = (searchParams: URLSearchParams): boolean => {
  const entries = Array.from(searchParams.entries());
  return (
    entries.length === 0 ||
    (entries.length === 1 &&
      ((entries[0][0] === 'panel' && entries[0][1] === '1') ||
        (entries[0][0] === 'recovery' && entries[0][1] === '1')))
  );
};

const assertStorageQuota = (value: unknown): number => {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_NORMAL_QUOTA_BYTES ||
    value > MAX_NORMAL_QUOTA_BYTES
  ) {
    throw new TypeError('Invalid storage quota');
  }
  return value;
};

const assertCleanupTarget = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError('Invalid storage cleanup target');
  }
  return value;
};

const assertCleanupHashes = (value: unknown): string[] => {
  if (!Array.isArray(value) || value.length > 100_000) {
    throw new TypeError('Invalid storage cleanup selection');
  }

  const hashes: string[] = [];
  for (const hash of value as unknown[]) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new TypeError('Invalid storage cleanup selection');
    }
    hashes.push(hash);
  }
  if (new Set(hashes).size !== hashes.length) {
    throw new TypeError('Invalid storage cleanup selection');
  }
  return hashes;
};

const isTrustedRenderer = (event: IpcMainInvokeEvent): boolean => {
  const senderFrame = event.senderFrame;

  if (
    !senderFrame ||
    senderFrame !== event.sender.mainFrame ||
    !URL.canParse(senderFrame.url)
  ) {
    return false;
  }

  const senderUrl = new URL(senderFrame.url);
  if (!isAllowedWindowQuery(senderUrl.searchParams) || senderUrl.hash !== '') {
    return false;
  }

  if (senderUrl.protocol === 'file:') {
    return (
      path.resolve(fileURLToPath(senderUrl)) ===
      path.resolve(getMainWindowHtmlPath())
    );
  }

  if (!MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    return false;
  }

  const devServerUrl = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  return (
    senderUrl.origin === devServerUrl.origin &&
    senderUrl.pathname === devServerUrl.pathname
  );
};

const assertTrustedRenderer = (event: IpcMainInvokeEvent): void => {
  if (!isTrustedRenderer(event)) {
    throw new Error('IPC requests can only be made by the app renderer');
  }
};

const registerTrustedHandler = (
  channel: string,
  handler: (
    event: IpcMainInvokeEvent,
    ...args: unknown[]
  ) => unknown | Promise<unknown>,
): void => {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    assertTrustedRenderer(event);
    return handler(event, ...args);
  });
};

let clipboardStore: PersistentClipboardStore | null = null;
let clipboardMonitor: ClipboardMonitor | null = null;
let expirySweepTimer: ReturnType<typeof setInterval> | null = null;
let tray: Tray | null = null;
let mainWindow: BrowserWindow | null = null;
let panelWindow: BrowserWindow | null = null;
let startupMode: StartupMode = 'manual';
let appSettings: AppSettings | null = null;
let localKeyStore: LocalKeyStore | null = null;
let monitoringLifecycle: MonitoringLifecycle | null = null;
let storageQuotaManager: StorageQuotaManager | null = null;
let backupManager: BackupManager | null = null;
let storageState: StorageState = 'normal';
let recoveryModeStatus: RecoveryModeStatus | null = null;
let recoveryWindow: BrowserWindow | null = null;
let powerMonitorAttached = false;
let isQuitting = false;

const getClipboardStore = (): PersistentClipboardStore => {
  if (!clipboardStore) {
    throw new Error('Clipboard history is not initialized');
  }

  return clipboardStore;
};

const assertHash = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new TypeError('Invalid clipboard item hash');
  }

  return value;
};

const getMonitoringStatus = (): MonitoringStatus => {
  if (!monitoringLifecycle) {
    return { isPaused: false, reason: null };
  }
  return monitoringLifecycle.getStatus();
};

const getStorageQuotaManager = (): StorageQuotaManager => {
  if (!storageQuotaManager) {
    throw new Error('Storage management is not initialized');
  }
  return storageQuotaManager;
};

const updateTrayMenu = (): void => {
  if (!tray) {
    return;
  }

  const status = getMonitoringStatus();
  const storageLabel =
    storageState === 'critical'
      ? 'Storage: Critical — captures paused'
      : storageState === 'emergency'
        ? 'Storage: Emergency buffer in use'
        : 'Storage: Normal';
  const template: MenuItemConstructorOptions[] = [
    { label: 'Open ClipStack', click: showMainWindow },
    { label: 'Open quick paste', click: showPanel },
    { label: storageLabel, enabled: false },
    { type: 'separator' },
    {
      label: status.isPaused ? 'Resume monitoring' : 'Pause monitoring',
      enabled: status.reason !== 'system-locked',
      click: () => {
        void setMonitoringPaused(!status.isPaused).catch(reportLifecycleError);
      },
    },
    {
      label: 'Start with Windows',
      submenu: [
        {
          label: 'Automatic — start and monitor',
          type: 'radio',
          checked: startupMode === 'automatic',
          click: () =>
            void updateStartupMode('automatic').catch(reportLifecycleError),
        },
        {
          label: 'Semi-auto — start paused',
          type: 'radio',
          checked: startupMode === 'semi-auto',
          click: () =>
            void updateStartupMode('semi-auto').catch(reportLifecycleError),
        },
        {
          label: 'Manual — do not start at sign-in',
          type: 'radio',
          checked: startupMode === 'manual',
          click: () =>
            void updateStartupMode('manual').catch(reportLifecycleError),
        },
      ],
    },
    { type: 'separator' },
    { label: 'Quit ClipStack', click: () => app.quit() },
  ];

  tray.setToolTip(
    status.isPaused
      ? 'ClipStack — monitoring paused'
      : 'ClipStack — monitoring',
  );
  tray.setContextMenu(Menu.buildFromTemplate(template));
};

const broadcastMonitoringStatus = (): void => {
  const status = getMonitoringStatus();
  for (const window of [mainWindow, panelWindow]) {
    if (window && !window.isDestroyed()) {
      window.webContents.send('monitoring:status-changed', status);
    }
  }
  updateTrayMenu();
};

const broadcastStorageStatistics = (statistics: StorageStatistics): void => {
  storageState = statistics.state;
  for (const window of [mainWindow, panelWindow]) {
    if (window && !window.isDestroyed()) {
      window.webContents.send('storage:statistics-changed', statistics);
    }
  }
  updateTrayMenu();
};

const notifyStorageState = (state: Exclude<StorageState, 'normal'>): void => {
  try {
    if (!Notification.isSupported()) {
      console.error(
        'System notifications are unavailable for storage warnings',
      );
      return;
    }

    const isCritical = state === 'critical';
    new Notification({
      title: isCritical
        ? 'ClipStack storage is full'
        : 'ClipStack storage warning',
      body: isCritical
        ? 'Clipboard monitoring is paused until storage is below its recovery threshold.'
        : 'The normal storage quota is reached; ClipStack is using its emergency buffer.',
    }).show();
  } catch (error) {
    reportLifecycleError(error);
  }
};

function reportLifecycleError(error: unknown): void {
  console.error('ClipStack lifecycle operation failed', error);
}

function startMonitoring(): void {
  if (!clipboardMonitor) {
    return;
  }

  void clipboardMonitor.start().catch(reportLifecycleError);
}

async function setMonitoringPaused(
  isPaused: boolean,
): Promise<MonitoringStatus> {
  if (!monitoringLifecycle) {
    throw new Error('Clipboard monitoring is not initialized');
  }

  const status = monitoringLifecycle.setPaused(isPaused);
  broadcastMonitoringStatus();
  return status;
}

function createWindow(options: {
  show: boolean;
  panel?: boolean;
  recovery?: boolean;
}): BrowserWindow {
  const isPanel = options.panel === true;
  const isRecovery = options.recovery === true;
  const window = new BrowserWindow({
    width: isPanel ? 420 : isRecovery ? 760 : 1320,
    height: isPanel ? 620 : isRecovery ? 620 : 820,
    minWidth: isPanel ? 360 : isRecovery ? 600 : 960,
    minHeight: isPanel ? 420 : isRecovery ? 480 : 640,
    show: options.show,
    frame: !isPanel,
    resizable: !isPanel,
    minimizable: !isPanel,
    maximizable: !isPanel,
    alwaysOnTop: isPanel,
    skipTaskbar: isPanel,
    autoHideMenuBar: app.isPackaged,
    icon: getAssetPath(APP_ICON_FILENAME),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });

  if (app.isPackaged) {
    window.removeMenu();
    window.setMenuBarVisibility(false);
    window.webContents.on('before-input-event', (event, input) => {
      if (isBlockedProductionShortcut(input)) {
        event.preventDefault();
      }
    });
  }

  window.webContents.on('context-menu', (_event, params) => {
    const template = buildEditableContextMenuTemplate(params);
    if (template) {
      Menu.buildFromTemplate(template).popup({ window });
    }
  });

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const rendererUrl = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    if (isPanel) {
      rendererUrl.searchParams.set('panel', '1');
    } else if (isRecovery) {
      rendererUrl.searchParams.set('recovery', '1');
    }
    void window.loadURL(rendererUrl.href).catch((error: unknown) => {
      console.error('Failed to load ClipStack renderer', error);
    });
  } else {
    const query: Record<string, string> | undefined = isPanel
      ? { panel: '1' }
      : isRecovery
        ? { recovery: '1' }
        : undefined;
    void window
      .loadFile(getMainWindowHtmlPath(), { query })
      .catch((error: unknown) => {
        console.error('Failed to load ClipStack renderer', error);
      });
  }

  if (!app.isPackaged && MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    window.webContents.openDevTools();
  }

  window.on('close', (event) => {
    if (!isQuitting && !isRecovery) {
      event.preventDefault();
      window.hide();
    }
  });

  window.on('closed', () => {
    if (isPanel) {
      if (panelWindow === window) {
        panelWindow = null;
      }
    } else if (isRecovery) {
      if (recoveryWindow === window) {
        recoveryWindow = null;
        if (recoveryModeStatus !== null && !isQuitting) {
          app.quit();
        }
      }
    } else if (mainWindow === window) {
      mainWindow = null;
    }
  });
  return window;
}

function showRecoveryWindow(): void {
  if (!recoveryWindow || recoveryWindow.isDestroyed()) {
    recoveryWindow = createWindow({ show: true, recovery: true });
  } else {
    if (recoveryWindow.isMinimized()) {
      recoveryWindow.restore();
    } else {
      recoveryWindow.show();
    }
    recoveryWindow.focus();
  }
}

function showMainWindow(): void {
  if (recoveryModeStatus !== null) {
    showRecoveryWindow();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow({ show: true });
  } else {
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    } else {
      mainWindow.show();
    }
    mainWindow.focus();
  }
}

function showPanel(): void {
  if (!panelWindow || panelWindow.isDestroyed()) {
    const panel = createWindow({ show: false, panel: true });
    panelWindow = panel;
    panel.once('ready-to-show', () => {
      if (panelWindow !== panel || isQuitting) {
        return;
      }
      const cursor = screen.getCursorScreenPoint();
      const workArea = screen.getDisplayNearestPoint(cursor).workArea;
      panel.setPosition(
        workArea.x + workArea.width - panel.getBounds().width - 16,
        workArea.y + 32,
      );
      panel.show();
      panel.focus();
      panel.webContents.send('panel:highlight');
    });
    return;
  }

  if (panelWindow.webContents.isLoading()) {
    return;
  }

  panelWindow.show();
  panelWindow.focus();
  panelWindow.webContents.send('panel:highlight');
}

const getAssetPath = (filename: string): string =>
  app.isPackaged
    ? path.join(process.resourcesPath, 'assets', filename)
    : path.join(__dirname, '../../src/assets', filename);

const getTrayIconPath = (): string => getAssetPath(TRAY_ICON_FILENAME);

const createTray = (): void => {
  const icon = nativeImage.createFromPath(getTrayIconPath());
  if (icon.isEmpty()) {
    throw new Error(`Unable to load system tray icon: ${getTrayIconPath()}`);
  }

  tray = new Tray(icon);
  tray.on('click', showMainWindow);
  tray.on('double-click', showPanel);
  updateTrayMenu();
};

const updateStartupMode = async (mode: StartupMode): Promise<void> => {
  if (!isStartupMode(mode)) {
    throw new TypeError('Invalid Windows startup preference');
  }

  if (!appSettings) {
    throw new Error('Application settings are not initialized');
  }
  const previousMode = appSettings.getStartupMode();
  await appSettings.setStartupMode(mode);

  try {
    if (process.platform === 'win32') {
      applyWindowsStartupRegistration(
        mode,
        process.execPath,
        app.getName(),
        app.isPackaged,
        (settings) => app.setLoginItemSettings(settings),
        (options) => app.getLoginItemSettings(options),
      );
    }
  } catch (error) {
    try {
      await appSettings.setStartupMode(previousMode);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        'Windows startup registration failed and settings rollback also failed',
      );
    }
    throw error;
  }

  startupMode = mode;
  broadcastMonitoringStatus();
};

registerTrustedHandler('app:get-electron-version', (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  return process.versions.electron;
});

registerTrustedHandler('app:get-version', (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  return app.getVersion();
});

registerTrustedHandler('clipboard:get-history', (_event, ...args) => {
  if (args.length !== 1) {
    throw new TypeError('History filters are required');
  }
  return getClipboardStore().getHistory(parseClipboardHistoryFilters(args[0]));
});

registerTrustedHandler(
  'clipboard:get-image-preview',
  async (_event, ...args) => {
    if (args.length !== 1) {
      throw new TypeError('A clipboard image hash is required');
    }
    const item = await getClipboardStore().findByHash(assertHash(args[0]));
    if (!item || item.type !== 'image') {
      throw new Error('Clipboard image not found');
    }
    return Uint8Array.from(item.content);
  },
);

registerTrustedHandler('clipboard:set-pinned', (_event, ...args) => {
  if (args.length !== 2 || typeof args[1] !== 'boolean') {
    throw new TypeError('A clipboard hash and pin state are required');
  }
  return getClipboardStore().setPinned(assertHash(args[0]), args[1]);
});

registerTrustedHandler('clipboard:delete-item', (_event, ...args) => {
  if (args.length !== 1) {
    throw new TypeError('A clipboard hash is required');
  }
  return getClipboardStore().deleteByHash(assertHash(args[0]));
});

registerTrustedHandler('clipboard:restore-item', async (event, ...args) => {
  if (args.length !== 1) {
    throw new TypeError('A clipboard hash is required');
  }
  const item = await getClipboardStore().findByHash(assertHash(args[0]));
  if (!item) {
    throw new Error('Clipboard item not found');
  }

  if (item.type === 'text') {
    await clipboard.writeText(item.content);
  } else {
    const image = new Blob([Buffer.from(item.content)], { type: 'image/png' });
    await clipboard.write([new ClipboardItem({ 'image/png': image })]);
  }

  if (event.sender === panelWindow?.webContents) {
    panelWindow.hide();
  }
});

registerTrustedHandler('app:get-startup-mode', (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  if (!appSettings) {
    throw new Error('Application settings are not initialized');
  }
  return appSettings.getStartupMode();
});

registerTrustedHandler('app:set-startup-mode', async (_event, ...args) => {
  if (args.length !== 1 || !isStartupMode(args[0])) {
    throw new TypeError('A valid Windows startup preference is required');
  }
  await updateStartupMode(args[0]);
  return args[0];
});

registerTrustedHandler('monitoring:get-status', (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  return getMonitoringStatus();
});

registerTrustedHandler('monitoring:set-paused', async (_event, ...args) => {
  if (args.length !== 1 || typeof args[0] !== 'boolean') {
    throw new TypeError('A monitoring pause state is required');
  }
  return setMonitoringPaused(args[0]);
});

registerTrustedHandler('panel:close', (event, ...args) => {
  if (args.length !== 0 || event.sender !== panelWindow?.webContents) {
    throw new Error('Only the quick paste panel can request to close itself');
  }
  panelWindow.hide();
});

registerTrustedHandler('storage:get-statistics', (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  return getStorageQuotaManager().getStatistics();
});

registerTrustedHandler('storage:set-quota', async (_event, ...args) => {
  if (args.length !== 1) {
    throw new TypeError('A storage quota is required');
  }
  return getStorageQuotaManager().setNormalQuota(assertStorageQuota(args[0]));
});

registerTrustedHandler('storage:preview-cleanup', async (_event, ...args) => {
  if (
    args.length > 1 ||
    (args.length === 1 &&
      (typeof args[0] !== 'number' ||
        !Number.isSafeInteger(args[0]) ||
        args[0] < 0))
  ) {
    throw new TypeError('Invalid storage cleanup target');
  }
  return getStorageQuotaManager().previewCleanup(
    args.length === 0 ? undefined : assertCleanupTarget(args[0]),
  );
});

registerTrustedHandler('storage:confirm-cleanup', async (_event, ...args) => {
  if (args.length !== 1) {
    throw new TypeError('A storage cleanup selection is required');
  }
  return getStorageQuotaManager().confirmCleanup(assertCleanupHashes(args[0]));
});

registerTrustedHandler('recovery:get-status', (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  return recoveryModeStatus;
});

registerTrustedHandler('recovery:retry-startup', async (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  if (recoveryModeStatus === null) {
    return null;
  }
  await initializeApplication(app.getPath('userData'));
  return recoveryModeStatus;
});

const assertBackupId = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  ) {
    throw new TypeError('Invalid backup identifier');
  }
  return value;
};

const getBackupManager = (): BackupManager => {
  if (backupManager) {
    return backupManager;
  }
  return new BackupManager({
    userDataPath: app.getPath('userData'),
    getStore: () => clipboardStore,
    getLocalKey: () => (localKeyStore ? localKeyStore.getKey() : null),
    onError: reportLifecycleError,
  });
};

const stopActiveServicesForRestore = (): void => {
  clipboardMonitor?.stop();
  clipboardMonitor = null;
  if (expirySweepTimer) {
    clearInterval(expirySweepTimer);
    expirySweepTimer = null;
  }
  storageQuotaManager?.stop();
  storageQuotaManager = null;
  backupManager?.stop();
  backupManager = null;
  clipboardStore?.close();
  clipboardStore = null;
};

const executeBackupRestore = async (
  backupFilePath: string,
  credential: BackupCredential,
): Promise<BackupRestoreResult> => {
  const userDataPath = app.getPath('userData');
  let keyStoreForRestore = localKeyStore;
  if (!keyStoreForRestore) {
    keyStoreForRestore = await LocalKeyStore.create(userDataPath, {
      protector: new SafeStorageKeyProtector(),
      hasEncryptedData: false,
    });
    localKeyStore = keyStoreForRestore;
  }
  const localKey = keyStoreForRestore.getKey();
  try {
    const outcome = await restoreFromEncryptedBackup({
      userDataPath,
      backupFilePath,
      credential,
      localKey,
      stopActiveServices: stopActiveServicesForRestore,
    });
    if (outcome.recoveryResult.status === 'ready') {
      await initializeApplication(userDataPath);
      return {
        canceled: false,
        restored: true,
        enteredRecoveryMode: false,
        operationId: outcome.operationId,
        itemCount: outcome.itemCount,
      };
    }
    recoveryModeStatus = {
      isRecoveryMode: true,
      reason: outcome.recoveryResult.reason,
      detail: outcome.recoveryResult.message,
      operationId: outcome.operationId,
      journalState: outcome.recoveryResult.journalState,
      failure: outcome.recoveryResult.failure,
      hasPreservedRollback: true,
      rollbackPath: null,
    };
    showRecoveryWindow();
    return {
      canceled: false,
      restored: false,
      enteredRecoveryMode: true,
      operationId: outcome.operationId,
      itemCount: outcome.itemCount,
      error: outcome.recoveryResult.message,
    };
  } finally {
    localKey.fill(0);
  }
};

registerTrustedHandler('backups:list', async (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  return getBackupManager().listBackups();
});

registerTrustedHandler('backups:create-now', async (_event, ...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }
  return getBackupManager().createAutomaticBackup();
});

registerTrustedHandler('backups:verify-automatic', async (_event, ...args) => {
  if (args.length !== 1) {
    throw new TypeError('A backup identifier is required');
  }
  const manager = getBackupManager();
  const filePath = await manager.resolveAutomaticBackupPath(
    assertBackupId(args[0]),
  );
  return manager.verifyBackupFile(filePath);
});

registerTrustedHandler('backups:export-password', async (_event, ...args) => {
  if (args.length !== 1 || typeof args[0] !== 'string') {
    throw new TypeError('A backup password is required');
  }
  const parentWindow = mainWindow ?? undefined;
  const saveResult = parentWindow
    ? await dialog.showSaveDialog(parentWindow, {
        title: 'Export Password-Protected Backup',
        defaultPath: 'clipstack-pinned-backup.csbackup',
        filters: [{ name: 'ClipStack Backup', extensions: ['csbackup'] }],
      })
    : await dialog.showSaveDialog({
        title: 'Export Password-Protected Backup',
        defaultPath: 'clipstack-pinned-backup.csbackup',
        filters: [{ name: 'ClipStack Backup', extensions: ['csbackup'] }],
      });
  if (saveResult.canceled || !saveResult.filePath) {
    const canceledResult: PortableExportResult = {
      canceled: true,
      filename: null,
      backupId: null,
      itemCount: 0,
    };
    return canceledResult;
  }
  const exported = await getBackupManager().exportDualPortableBackup(
    saveResult.filePath,
    args[0],
  );
  const result: PortableExportResult = {
    canceled: false,
    filename: path.basename(saveResult.filePath),
    backupId: exported.backupId,
    itemCount: exported.itemCount,
    recoveryKey: exported.recoveryKey,
  };
  return result;
});

registerTrustedHandler(
  'backups:export-recovery-key',
  async (_event, ...args) => {
    if (args.length !== 0) {
      throw new TypeError('This IPC handler does not accept arguments');
    }
    const parentWindow = mainWindow ?? undefined;
    const saveResult = parentWindow
      ? await dialog.showSaveDialog(parentWindow, {
          title: 'Export Recovery-Key Backup',
          defaultPath: 'clipstack-recovery-backup.csbackup',
          filters: [{ name: 'ClipStack Backup', extensions: ['csbackup'] }],
        })
      : await dialog.showSaveDialog({
          title: 'Export Recovery-Key Backup',
          defaultPath: 'clipstack-recovery-backup.csbackup',
          filters: [{ name: 'ClipStack Backup', extensions: ['csbackup'] }],
        });
    if (saveResult.canceled || !saveResult.filePath) {
      const canceledResult: PortableExportResult = {
        canceled: true,
        filename: null,
        backupId: null,
        itemCount: 0,
      };
      return canceledResult;
    }
    const exported = await getBackupManager().exportPortableWithRecoveryKey(
      saveResult.filePath,
    );
    const result: PortableExportResult = {
      canceled: false,
      filename: path.basename(saveResult.filePath),
      backupId: exported.backupId,
      itemCount: exported.itemCount,
      recoveryKey: exported.recoveryKey,
    };
    return result;
  },
);

registerTrustedHandler('backups:restore-automatic', async (_event, ...args) => {
  if (args.length !== 1) {
    throw new TypeError('A backup identifier is required');
  }
  const manager = getBackupManager();
  const filePath = await manager.resolveAutomaticBackupPath(
    assertBackupId(args[0]),
  );
  if (!localKeyStore) {
    throw new Error('Local encryption key is unavailable');
  }
  const localKey = localKeyStore.getKey();
  try {
    return await executeBackupRestore(filePath, {
      mode: 'local-key',
      localKey,
    });
  } finally {
    localKey.fill(0);
  }
});

registerTrustedHandler('backups:restore-portable', async (_event, ...args) => {
  if (
    args.length !== 2 ||
    (args[0] !== 'password' && args[0] !== 'recovery-key') ||
    typeof args[1] !== 'string' ||
    args[1].length === 0
  ) {
    throw new TypeError('A valid portable backup credential is required');
  }
  const parentWindow = mainWindow ?? recoveryWindow ?? undefined;
  const openResult = parentWindow
    ? await dialog.showOpenDialog(parentWindow, {
        title: 'Select ClipStack Backup to Restore',
        properties: ['openFile'],
        filters: [{ name: 'ClipStack Backup', extensions: ['csbackup'] }],
      })
    : await dialog.showOpenDialog({
        title: 'Select ClipStack Backup to Restore',
        properties: ['openFile'],
        filters: [{ name: 'ClipStack Backup', extensions: ['csbackup'] }],
      });
  if (openResult.canceled || openResult.filePaths.length === 0) {
    const canceledResult: BackupRestoreResult = {
      canceled: true,
      restored: false,
      enteredRecoveryMode: false,
      operationId: null,
      itemCount: 0,
    };
    return canceledResult;
  }
  const credential: BackupCredential =
    args[0] === 'password'
      ? { mode: 'password', password: args[1] }
      : { mode: 'recovery-key', recoveryKey: args[1] };
  return executeBackupRestore(openResult.filePaths[0], credential);
});

async function startNormalServices(
  store: PersistentClipboardStore,
  settings: AppSettings,
): Promise<void> {
  if (
    (await store.hasLegacyPlaintextData()) &&
    settings.getLegacyPlaintextDisposition() === 'pending'
  ) {
    const choice = await dialog.showMessageBox({
      type: 'warning',
      title: 'Plaintext clipboard data remains',
      message:
        'ClipStack has verified the encrypted copy of your clipboard history.',
      detail:
        'The original database and image files are still unencrypted. Removing them reduces exposure, but file deletion cannot guarantee secure erasure on SSDs. You can keep the originals or remove the recognized legacy files now.',
      buttons: ['Keep originals', 'Remove plaintext originals'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response === 1) {
      try {
        await store.removeLegacyPlaintextData();
        await settings.setLegacyPlaintextDisposition('removed');
      } catch (error) {
        reportLifecycleError(error);
        await dialog.showMessageBox({
          type: 'error',
          title: 'Could not remove all plaintext originals',
          message:
            'The encrypted history is available, but some original files may remain.',
          detail:
            'ClipStack will preserve them and ask again after restart. No encrypted history was removed.',
        });
      }
    } else {
      await settings.setLegacyPlaintextDisposition('kept');
    }
  }
  startupMode = settings.getStartupMode();
  if (process.platform === 'win32') {
    try {
      applyWindowsStartupRegistration(
        startupMode,
        process.execPath,
        app.getName(),
        app.isPackaged,
        (loginSettings) => app.setLoginItemSettings(loginSettings),
        (options) => app.getLoginItemSettings(options),
      );
    } catch (error) {
      reportLifecycleError(error);
    }
  }

  await store.expireEntries();
  expirySweepTimer = setInterval(() => {
    void store.expireEntries().catch((error: unknown) => {
      console.error('Failed to expire clipboard history', error);
    });
  }, EXPIRY_SWEEP_INTERVAL_MS);

  monitoringLifecycle = new MonitoringLifecycle({
    start: startMonitoring,
    pause: () => clipboardMonitor?.pause(),
    resume: () => clipboardMonitor?.resume(),
  });
  storageQuotaManager = new StorageQuotaManager({
    store,
    settings,
    monitoring: monitoringLifecycle,
    notify: notifyStorageState,
    onStatistics: broadcastStorageStatistics,
    onError: reportLifecycleError,
  });
  clipboardMonitor = new ClipboardMonitor({
    reader: electronClipboardReader,
    store: storageQuotaManager.createMonitorStore(),
  });
  await storageQuotaManager.start();

  const startedAtLogin =
    process.platform === 'win32' && process.argv.includes('--hidden');
  monitoringLifecycle.initialize(startupMode, startedAtLogin);

  backupManager = new BackupManager({
    userDataPath: app.getPath('userData'),
    getStore: () => clipboardStore,
    getLocalKey: () => (localKeyStore ? localKeyStore.getKey() : null),
    onError: reportLifecycleError,
  });
  backupManager.start();

  if (!tray) {
    createTray();
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow({ show: !startedAtLogin });
  } else {
    showMainWindow();
  }
  registerGlobalShortcut(
    (accelerator, callback) => globalShortcut.register(accelerator, callback),
    showPanel,
    reportLifecycleError,
  );
  if (!powerMonitorAttached) {
    powerMonitorAttached = true;
    powerMonitor.on('lock-screen', () => {
      monitoringLifecycle?.lock();
      broadcastMonitoringStatus();
    });
    powerMonitor.on('unlock-screen', () => {
      monitoringLifecycle?.unlock();
      broadcastMonitoringStatus();
    });
  }

  broadcastMonitoringStatus();
}

async function initializeApplication(userDataPath: string): Promise<void> {
  // Step 2: Load independent settings (settings.json) before touching database.
  if (!appSettings) {
    appSettings = await AppSettings.create(userDataPath, {
      onError: reportLifecycleError,
    });
  }

  // Steps 3-6: Inspect journal, complete/roll back, validate active storage,
  // and initialize PersistentClipboardStore.
  const outcome = await runStartupRecovery({
    userDataPath,
    protector: new SafeStorageKeyProtector(),
    appSettings,
    onCleanupError: reportLifecycleError,
  });

  if (outcome.mode === 'recovery') {
    recoveryModeStatus = outcome.status;
    showRecoveryWindow();
    return;
  }

  recoveryModeStatus = null;
  localKeyStore = outcome.localKeyStore;
  clipboardStore = outcome.store;

  const previousRecoveryWindow = recoveryWindow;
  recoveryWindow = null;
  if (previousRecoveryWindow && !previousRecoveryWindow.isDestroyed()) {
    previousRecoveryWindow.close();
  }

  // Steps 7-8: Initialize services and normal windows.
  await startNormalServices(outcome.store, appSettings);
}

app
  .whenReady()
  .then(async () => {
    if (!singleInstance) {
      return;
    }

    if (app.isPackaged) {
      Menu.setApplicationMenu(null);
    }

    const userDataPath = app.getPath('userData');
    await initializeApplication(userDataPath);

    app.on('activate', () => {
      showMainWindow();
    });
    singleInstance.markReady();
  })
  .catch((error: unknown) => {
    console.error('Failed to initialize ClipStack', error);
    recoveryModeStatus = {
      isRecoveryMode: true,
      reason: 'STARTUP_ERROR',
      detail: error instanceof Error ? error.message : String(error),
      operationId: null,
      journalState: null,
      failure: null,
      hasPreservedRollback: false,
      rollbackPath: null,
    };
    showRecoveryWindow();
    singleInstance?.markReady();
  });

app.on('before-quit', () => {
  isQuitting = true;
  clipboardMonitor?.stop();
  globalShortcut.unregisterAll();
});

app.on('will-quit', () => {
  if (expirySweepTimer) {
    clearInterval(expirySweepTimer);
  }
  backupManager?.stop();
  storageQuotaManager?.stop();
  tray?.destroy();
  clipboardStore?.close();
  localKeyStore?.close();
});

app.on('window-all-closed', () => {
  // ClipStack remains available in the system tray until explicitly quit.
});
