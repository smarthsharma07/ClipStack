import type { ForgeConfig } from '@electron-forge/shared-types';

import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';

import { VitePlugin } from '@electron-forge/plugin-vite';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { FusesPlugin } from '@electron-forge/plugin-fuses';

import { FuseV1Options, FuseVersion } from '@electron/fuses';

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,

    // Application icon
    icon: 'src/assets/clipstack-icon',

    // Assets required by the packaged application
    extraResource: ['src/assets'],

    // Vite bundles JavaScript dependencies.
    // Keep the native SQLite addon available to Electron.
    ignore: (file) => {
      if (!file) {
        return false;
      }

      return !(
        file.startsWith('/.vite') ||
        file === '/node_modules' ||
        file === '/node_modules/better-sqlite3-multiple-ciphers' ||
        file.startsWith('/node_modules/better-sqlite3-multiple-ciphers/')
      );
    },
  },

  // The SQLite addon uses compatible prebuilt Node-API binaries.
  // Do not unnecessarily rebuild it during Electron packaging.
  rebuildConfig: {
    ignoreModules: ['better-sqlite3-multiple-ciphers'],
  },

  makers: [
    // Windows installer
    new MakerSquirrel({
      setupIcon: 'src/assets/clipstack-icon.ico',
    }),

    // macOS ZIP distribution
    new MakerZIP({}, ['darwin']),

    // Linux Debian distribution
    new MakerDeb({}),

    // Linux RPM distribution
    new MakerRpm({}),
  ],

  plugins: [
    new AutoUnpackNativesPlugin({}),

    new VitePlugin({
      build: [
        {
          entry: 'src/main.ts',
          config: 'vite.main.config.mts',
          target: 'main',
        },
        {
          entry: 'src/preload.ts',
          config: 'vite.preload.config.mts',
          target: 'preload',
        },
      ],

      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.mts',
        },
      ],
    }),

    // Electron security fuses
    new FusesPlugin({
      version: FuseVersion.V1,

      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
