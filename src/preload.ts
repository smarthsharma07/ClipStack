import { contextBridge, ipcRenderer } from 'electron';

const clipStackApi: Window['clipStack'] = {
  async getElectronVersion(): Promise<string> {
    const version: unknown = await ipcRenderer.invoke(
      'app:get-electron-version',
    );

    if (typeof version !== 'string' || version.length === 0) {
      throw new TypeError('Invalid Electron version response');
    }

    return version;
  },
};

contextBridge.exposeInMainWorld('clipStack', clipStackApi);
