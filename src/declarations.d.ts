/// <reference types="@electron-forge/plugin-vite/forge-vite-env" />

export {};

declare global {
  interface Window {
    clipStack: {
      getElectronVersion: () => Promise<string>;
    };
  }
}
