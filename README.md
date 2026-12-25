# ClipStack

ClipStack is a local-first Windows desktop clipboard manager built with Electron,
React, TypeScript, and SQLCipher. It keeps recent text and image clips available
locally with encrypted storage, search, pinned items, automatic and portable
backups, crash-safe restoration, and a compact Quick Panel for retrieving a clip
without switching to the main window.

The official distribution website lives in a separate repository:
[smarthsharma07/clipstack_website](https://github.com/smarthsharma07/clipstack_website).

## Overview

Clipboard contents are easy to lose when replaced by the next copy. ClipStack
records clipboard history so you can find and reuse recent text or images. The
main window provides History, Pinned, and Settings views; the floating Quick
Panel is a separate window for fast retrieval, and Recovery Startup Mode handles
startup storage failures without losing data.

## Features

- **Text and image history** — records plain text (including multiline code) and
  PNG image clipboard contents locally.
- **Search and filters** — search text clips and filter history by content type,
  date range, and pinned status.
- **Pinned clips** — pin entries to disable 24-hour expiration and protect them
  from storage quota cleanup; browse them in a dedicated Pinned view.
- **Automatic expiration** — temporary entries expire after 24 hours by default.
- **Quick Panel** — press **Ctrl + Shift + V** on Windows to open the
  always-on-top panel near your cursor, filter, and restore any clip.
- **System tray and lock awareness** — access ClipStack and pause/resume
  monitoring from the tray; monitoring pauses automatically when Windows is
  locked.
- **Startup preferences** — choose Manual (default), Semi-auto, or Automatic
  Windows startup behavior in Settings.
- **Storage management** — 1 GB default quota with a 200 MB emergency buffer,
  900 MB recovery threshold, and explicit cleanup previews.
- **Encrypted local storage** — SQLCipher database (`better-sqlite3-multiple-ciphers`)
  and per-image AES-256-GCM encryption protected by Electron `safeStorage`
  (Windows DPAPI) or `PortableKeyProtector`.
- **Automatic pinned-only backups** — runs every 12 hours locally, verifies
  each archive on disk before pruning, and retains the latest five snapshots.
- **Portable cross-device backups** — exports a single `.csbackup` file
  unlockable independently by either a password (`scrypt`) or a generated
  256-bit recovery key, independent of Windows DPAPI.
- **Crash-safe restore and recovery** — journaled filesystem state machine
  (`RestoreCoordinator`) with rollback preservation and a dedicated Recovery
  Startup Mode UI.

## Architecture

```text
Electron main process
├── Single-instance lock & independent AppSettings (settings.json)
├── Startup recovery coordinator & RestoreCoordinator (restore-journal.json)
├── LocalKeyStore (safeStorage / DPAPI) & PortableKeyProtector
├── PersistentClipboardStore (SQLCipher) & ImageFileStore (AES-256-GCM)
├── ClipboardMonitor, StorageQuotaManager & BackupManager (12h pinned backups)
└── Trusted IPC handlers
    └── Preload bridge (typed & validated window.clipStack API)
        └── React renderer
            ├── Main window: History, Pinned, and Settings
            ├── Quick Panel: separate compact retrieval window
            └── Recovery window: safe-halt diagnostics & portable restore
```

- **Startup ordering** acquires the single-instance lock and loads
  `settings.json` before touching the database, reconciles any interrupted
  restore journal, validates active storage, and enters Recovery Startup Mode if
  storage cannot be opened safely.
- **Preload and IPC** expose a strictly validated `window.clipStack` API. Main
  handlers verify trusted renderer frames and never accept arbitrary filesystem
  paths from renderer IPC.
- **Restore journal** (`recovery/restore-journal.json`) treats its own JSON and
  manifests as untrusted input, derives all paths internally, rejects symlinks
  and junctions, and preserves original data in `recovery/rollback/`.

## Technology stack

| Area                       | Technology                                             |
| -------------------------- | ------------------------------------------------------ |
| Desktop runtime            | Electron (`45.8.2`)                                    |
| Main and renderer language | TypeScript                                             |
| UI                         | React and CSS                                          |
| Build and development      | Vite and Electron Forge                                |
| Persistence                | SQLite/SQLCipher via `better-sqlite3-multiple-ciphers` |
| Linting and formatting     | Oxlint and Oxfmt                                       |
| Tests                      | Node.js test runner via `tsx`                          |

## Installation and development

Use a Windows development environment with Node.js and npm installed:

```powershell
git clone https://github.com/smarthsharma07/ClipStack.git
cd ClipStack
npm install
npm run start
```

The application stores its data in the current user's local application-data
directory and requires no account or cloud service.

## Development commands

| Command             | Purpose                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| `npm run start`     | Start the application in development mode.                                 |
| `npm run typecheck` | Run the TypeScript compiler without emitting files.                        |
| `npm test`          | Run the automated test suite in `tests/`.                                  |
| `npm run lint`      | Run Oxlint and check formatting with Oxfmt.                                |
| `npm run lint:fix`  | Apply Oxlint fixes and write formatting changes.                           |
| `npm run package`   | Build and package the Electron application for the current platform.       |
| `npm run make`      | Create distributable artifacts using the configured Electron Forge makers. |
| `npm run release`   | Run the configured Electron Forge release workflow.                        |

## Privacy and security

- Clipboard history and settings are stored locally with no cloud
  synchronization or server-side storage.
- Renderers run with `contextIsolation: true`, `nodeIntegration: false`, and
  `sandbox: true`, and packaged builds remove the developer menu bar and block
  DevTools shortcuts while keeping native right-click editing on text inputs.
- **Security boundary:** Windows DPAPI-backed local key protection via Electron
  `safeStorage` protects stored data against offline disk theft and other OS
  users, but not against arbitrary processes running under the same Windows user
  session.

## Current limitations

- Deleting SQLite rows does not automatically run `VACUUM` to shrink the
  database file on disk.
- Clipboard polling (500 ms) deduplicates by content hash and cannot distinguish
  two identical copies if the clipboard did not change between polls.
- The application is Windows-focused.

## Project status

ClipStack `1.0.0` is at Release Candidate stage with 83 passing automated tests
and verified Windows Electron Forge packaging.

## License

ClipStack is distributed under the MIT License. See [LICENSE](./LICENSE).
