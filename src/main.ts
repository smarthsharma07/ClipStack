import {
  app,
  BrowserWindow,
  ClipboardItem,
  clipboard,
  ipcMain,
} from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import started from 'electron-squirrel-startup';
import type { IpcMainInvokeEvent } from 'electron';
import { ClipboardMonitor } from './main/clipboard/clipboard-monitor';
import { electronClipboardReader } from './main/clipboard/electron-clipboard-reader';
import { PersistentClipboardStore } from './main/clipboard/persistent-clipboard-store';
import { parseClipboardHistoryFilters } from './main/clipboard/clipboard-types';

const EXPIRY_SWEEP_INTERVAL_MS = 60 * 1000;

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

const getMainWindowHtmlPath = () =>
  path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`);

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
  const packagedRendererUrl = pathToFileURL(getMainWindowHtmlPath()).href;

  if (senderUrl.href === packagedRendererUrl) {
    return true;
  }

  return (
    MAIN_WINDOW_VITE_DEV_SERVER_URL !== undefined &&
    senderUrl.origin === new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin
  );
};

const assertTrustedRenderer = (event: IpcMainInvokeEvent): void => {
  if (!isTrustedRenderer(event)) {
    throw new Error('IPC requests can only be made by the app renderer');
  }
};

const registerTrustedHandler = (
  channel: string,
  handler: (...args: unknown[]) => unknown | Promise<unknown>,
): void => {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    assertTrustedRenderer(event);
    return handler(...args);
  });
};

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

registerTrustedHandler('app:get-electron-version', (...args) => {
  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }

  return process.versions.electron;
});

registerTrustedHandler('clipboard:get-history', (...args) => {
  if (args.length !== 1) {
    throw new TypeError('History filters are required');
  }

  return getClipboardStore().getHistory(parseClipboardHistoryFilters(args[0]));
});

registerTrustedHandler('clipboard:set-pinned', (...args) => {
  if (args.length !== 2 || typeof args[1] !== 'boolean') {
    throw new TypeError('A clipboard hash and pin state are required');
  }

  return getClipboardStore().setPinned(assertHash(args[0]), args[1]);
});

registerTrustedHandler('clipboard:delete-item', (...args) => {
  if (args.length !== 1) {
    throw new TypeError('A clipboard hash is required');
  }

  return getClipboardStore().deleteByHash(assertHash(args[0]));
});

registerTrustedHandler('clipboard:restore-item', async (...args) => {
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
});

let clipboardStore: PersistentClipboardStore | null = null;
let clipboardMonitor: ClipboardMonitor | null = null;
let expirySweepTimer: ReturnType<typeof setInterval> | null = null;

const createWindow = () => {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 800,
    height: 600,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // and load the index.html of the app.
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(getMainWindowHtmlPath());
  }

  // Open the DevTools.
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainWindow.webContents.openDevTools();
  }
};

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app
  .whenReady()
  .then(async () => {
    const store = await PersistentClipboardStore.create(
      app.getPath('userData'),
    );
    clipboardStore = store;
    await store.expireEntries();
    expirySweepTimer = setInterval(() => {
      void store.expireEntries().catch((error: unknown) => {
        console.error('Failed to expire clipboard history', error);
      });
    }, EXPIRY_SWEEP_INTERVAL_MS);
    const monitor = new ClipboardMonitor({
      reader: electronClipboardReader,
      store,
    });
    clipboardMonitor = monitor;
    void monitor.start();
    createWindow();

    // On OS X it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  })
  .catch((error: unknown) => {
    console.error('Failed to initialize persistent clipboard storage', error);
    app.quit();
  });

app.on('before-quit', () => {
  clipboardMonitor?.stop();
});

app.on('will-quit', () => {
  if (expirySweepTimer) {
    clearInterval(expirySweepTimer);
  }
  clipboardStore?.close();
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
