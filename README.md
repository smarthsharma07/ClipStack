# ClipStack

ClipStack is a Windows-focused desktop clipboard manager built with Electron,
React, TypeScript, and SQLite. It keeps recent text and image clips available
locally, with search, pinned items, and a compact Quick Panel for retrieving a
clip without switching to the main window.

## Overview

Clipboard contents are easy to lose when replaced by the next copy. ClipStack
records clipboard history so you can find and reuse recent text or images. The
main window provides History, Pinned, and Settings destinations; the floating
Quick Panel is a separate window for quick retrieval.

ClipStack is under active development. See [Project status](#project-status)
and [Current limitations](#current-limitations) for functionality that is not
yet available.

## Features

- **Text and image history** — records supported text and image clipboard
  contents locally.
- **Search and filters** — search text clips and filter history by content type
  and date.
- **Pinned clips** — pin entries to keep them from expiring; browse them in a
  separate Pinned view.
- **Automatic expiration** — temporary entries expire after 24 hours.
- **Quick Panel** — press **Ctrl + Shift + V** on Windows to bring the
  always-on-top panel forward. Search and select a clip to restore it to the
  clipboard.
- **System tray** — access ClipStack and monitoring controls from the tray.
- **Startup preferences** — choose Automatic, Semi-auto, or Manual startup
  behavior in Settings.
- **Storage management** — view managed storage and quota usage, update the
  normal quota, and preview temporary clips before confirming cleanup.
- **Pinned-item protection** — pinned clips are excluded from expiration and
  temporary-item cleanup.

## Architecture

```text
Electron main process
├── Application lifecycle, system tray, windows, and global shortcut
├── Clipboard monitoring and storage quota management
├── Persistent SQLite-backed clipboard store
└── Trusted IPC handlers
    └── Preload bridge (typed window.clipStack API)
        └── React renderer
            ├── Main window: History, Pinned, and Settings
            └── Quick Panel: separate compact retrieval window
```

- **Electron main process** owns application lifecycle, clipboard access,
  persistence, monitoring, the system tray, and the separate Quick Panel
  window.
- **React renderer** presents the main application and Quick Panel using
  TypeScript and the project's CSS design system.
- **Preload and IPC** expose a typed `window.clipStack` API. Main-process
  handlers validate requests and accept them only from trusted application
  renderers. Renderer Node integration is disabled, with context isolation and
  sandboxing enabled.
- **Clipboard monitoring** polls the system clipboard when monitoring is
  active, avoids recording empty content, and reports monitoring state to the
  UI.
- **Persistence** uses `better-sqlite3-multiple-ciphers` for SQLite-backed
  clipboard records. Image content is stored separately from the database.
  Temporary entries use a 24-hour expiry; pinned entries do not expire.

## Technology stack

| Area                       | Technology                                   |
| -------------------------- | -------------------------------------------- |
| Desktop runtime            | Electron                                     |
| Main and renderer language | TypeScript                                   |
| UI                         | React and CSS                                |
| Build and development      | Vite and Electron Forge                      |
| Persistence                | SQLite via `better-sqlite3-multiple-ciphers` |
| Linting and formatting     | Oxlint and Oxfmt                             |
| Tests                      | Node.js test runner via `tsx`                |

## Installation and development

Use a supported Windows development environment with Node.js and npm installed.
From a terminal:

```powershell
git clone https://github.com/smarthsharma07/ClipStack.git
cd ClipStack
npm install
npm run start
```

The development command starts Electron Forge with the Vite development
build. The application uses the current user's local application-data
directory for its data; it does not require an account or a cloud service.

## Development commands

The following commands are defined in `package.json`:

| Command             | Purpose                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| `npm run start`     | Start the application in development mode.                                 |
| `npm run typecheck` | Run the TypeScript compiler without emitting files.                        |
| `npm test`          | Run the test files in `tests/`.                                            |
| `npm run lint`      | Run Oxlint and check formatting with Oxfmt.                                |
| `npm run lint:fix`  | Apply Oxlint fixes and write formatting changes.                           |
| `npm run package`   | Build and package the Electron application for the current platform.       |
| `npm run make`      | Create distributable artifacts using the configured Electron Forge makers. |
| `npm run release`   | Run the configured Electron Forge release workflow.                        |

## Privacy and security

- Clipboard history and settings are stored locally. No cloud synchronization
  or server-side clipboard storage is implemented.
- The renderer accesses application capabilities through the restricted
  preload bridge rather than raw Electron or Node.js APIs.
- Electron windows use context isolation and sandboxing, and the renderer has
  Node integration disabled.
- Electron `safeStorage` is used by the local key-protection code. However,
  **complete local database and image encryption is unfinished**; do not treat
  local clipboard data as fully protected by end-to-end at-rest encryption.
- **Encrypted automatic backups and portable exports are not implemented.**
  Backup scheduling, recovery-key export, and a complete restore/recovery
  workflow are also unavailable.

## Current limitations

- Database and image encryption still require completion and verification.
- Automatic encrypted backups and password/recovery-key portable exports are
  not available.
- Backup restore, damaged-database recovery, and crash-safe cross-file restore
  are not available.
- Cleanup of temporary entries is previewed and user-confirmed; the UI does
  not promise that deleting rows will reduce SQLite file size.
- The application is Windows-focused. Other packaging targets in the Forge
  configuration do not imply that all application behavior is supported or
  tested on those platforms.

## Roadmap

Planned work includes completing and verifying local data encryption,
implementing encrypted automatic backups and portable exports, and adding a
crash-safe restore and recovery workflow. These items are not current features.

## Project status

ClipStack is an actively developed project. The current codebase includes
clipboard history, the main History and Settings interfaces, the Quick Panel,
tray integration, startup preferences, monitoring controls, and storage
management. Backup and recovery capabilities remain unfinished. No published
release or download statistics are claimed here.

## License

ClipStack is distributed under the MIT License. See [LICENSE](./LICENSE).
