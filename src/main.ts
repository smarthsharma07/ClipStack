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
import {
  hasEncryptedStoreArtifacts,
  LocalKeyStore,
} from './main/security/local-key-store';
import { SafeStorageKeyProtector } from './main/security/safe-storage-key-protector';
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

const EXPIRY_SWEEP_INTERVAL_MS = 60 * 1000;
const TRAY_ICON_FILENAME = 'clipstack-tray.png';

if (started) {
  app.quit();
}

const singleInstance = started
  ? null
  : SingleInstanceLifecycle.acquire(app, showMainWindow);

const getMainWindowHtmlPath = () =>
  path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`);

const isAllowedPanelQuery = (searchParams: URLSearchParams): boolean => {
  const entries = Array.from(searchParams.entries());
  return (
    entries.length === 0 ||
    (entries.length === 1 && entries[0][0] === 'panel' && entries[0][1] === '1')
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
  if (!isAllowedPanelQuery(senderUrl.searchParams) || senderUrl.hash !== '') {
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
let storageState: StorageState = 'normal';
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
}): BrowserWindow {
  const isPanel = options.panel === true;
  const window = new BrowserWindow({
    width: isPanel ? 420 : 1320,
    height: isPanel ? 620 : 820,
    minWidth: isPanel ? 360 : 960,
    minHeight: isPanel ? 420 : 640,
    show: options.show,
    frame: !isPanel,
    resizable: !isPanel,
    minimizable: !isPanel,
    maximizable: !isPanel,
    alwaysOnTop: isPanel,
    skipTaskbar: isPanel,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const rendererUrl = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    if (isPanel) {
      rendererUrl.searchParams.set('panel', '1');
    }
    void window.loadURL(rendererUrl.href).catch((error: unknown) => {
      console.error('Failed to load ClipStack renderer', error);
    });
  } else {
    void window
      .loadFile(getMainWindowHtmlPath(), {
        query: isPanel ? { panel: '1' } : undefined,
      })
      .catch((error: unknown) => {
        console.error('Failed to load ClipStack renderer', error);
      });
  }

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    window.webContents.openDevTools();
  }

  window.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      window.hide();
    }
  });

  window.on('closed', () => {
    if (isPanel) {
      if (panelWindow === window) {
        panelWindow = null;
      }
    } else if (mainWindow === window) {
      mainWindow = null;
    }
  });
  return window;
}

function showMainWindow(): void {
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

const getTrayIconPath = (): string =>
  app.isPackaged
    ? path.join(process.resourcesPath, 'assets', TRAY_ICON_FILENAME)
    : path.join(__dirname, '../../src/assets', TRAY_ICON_FILENAME);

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

app
  .whenReady()
  .then(async () => {
    if (!singleInstance) {
      return;
    }

    const userDataPath = app.getPath('userData');
    localKeyStore = await LocalKeyStore.create(userDataPath, {
      protector: new SafeStorageKeyProtector(),
      hasEncryptedData: await hasEncryptedStoreArtifacts(userDataPath),
    });
    const encryptionKey = localKeyStore.getKey();
    let store: PersistentClipboardStore;
    try {
      store = await PersistentClipboardStore.create(userDataPath, {
        encryptionKey,
        onCleanupError: reportLifecycleError,
      });
    } finally {
      encryptionKey.fill(0);
    }
    clipboardStore = store;
    appSettings = await AppSettings.create(userDataPath, {
      getLegacyStartupMode: () => store.getLegacyStartupMode(),
      clearLegacyStartupMode: () => store.clearLegacyStartupMode(),
      onError: reportLifecycleError,
    });
    if (
      (await store.hasLegacyPlaintextData()) &&
      appSettings.getLegacyPlaintextDisposition() === 'pending'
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
          await appSettings.setLegacyPlaintextDisposition('removed');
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
        await appSettings.setLegacyPlaintextDisposition('kept');
      }
    }
    startupMode = appSettings.getStartupMode();
    if (process.platform === 'win32') {
      try {
        applyWindowsStartupRegistration(
          startupMode,
          process.execPath,
          app.getName(),
          app.isPackaged,
          (settings) => app.setLoginItemSettings(settings),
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
      settings: appSettings,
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

    createTray();
    mainWindow = createWindow({ show: !startedAtLogin });
    registerGlobalShortcut(
      (accelerator, callback) => globalShortcut.register(accelerator, callback),
      showPanel,
      reportLifecycleError,
    );
    powerMonitor.on('lock-screen', () => {
      monitoringLifecycle?.lock();
      broadcastMonitoringStatus();
    });
    powerMonitor.on('unlock-screen', () => {
      monitoringLifecycle?.unlock();
      broadcastMonitoringStatus();
    });

    app.on('activate', () => {
      showMainWindow();
    });
    broadcastMonitoringStatus();
    singleInstance.markReady();
  })
  .catch((error: unknown) => {
    console.error('Failed to initialize ClipStack', error);
    app.quit();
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
  storageQuotaManager?.stop();
  tray?.destroy();
  clipboardStore?.close();
  localKeyStore?.close();
});

app.on('window-all-closed', () => {
  // ClipStack remains available in the system tray until explicitly quit.
});
