import { app, BrowserWindow, ipcMain } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import started from 'electron-squirrel-startup';
import type { IpcMainInvokeEvent } from 'electron';
import { ClipboardMonitor } from './main/clipboard/clipboard-monitor';
import { electronClipboardReader } from './main/clipboard/electron-clipboard-reader';
import { PersistentClipboardStore } from './main/clipboard/persistent-clipboard-store';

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

ipcMain.handle('app:get-electron-version', (event, ...args: unknown[]) => {
  if (!isTrustedRenderer(event)) {
    throw new Error(
      'Electron version can only be requested by the app renderer',
    );
  }

  if (args.length !== 0) {
    throw new TypeError('This IPC handler does not accept arguments');
  }

  return process.versions.electron;
});

let clipboardStore: PersistentClipboardStore | null = null;
let clipboardMonitor: ClipboardMonitor | null = null;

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
  mainWindow.webContents.openDevTools();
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
