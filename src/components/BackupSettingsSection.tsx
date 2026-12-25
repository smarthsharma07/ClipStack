import { useCallback, useEffect, useState } from 'react';
import type { BackupSummary } from '../main/backup/backup-types';

function BackupSettingsSection() {
  const [backups, setBackups] = useState<BackupSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [exportPassword, setExportPassword] = useState('');
  const [generatedRecoveryKey, setGeneratedRecoveryKey] = useState<
    string | null
  >(null);
  const [restoreMode, setRestoreMode] = useState<'password' | 'recovery-key'>(
    'password',
  );
  const [restoreSecret, setRestoreSecret] = useState('');

  const refreshBackups = useCallback(async () => {
    try {
      const list = await window.clipStack.listBackups();
      setBackups(list);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : 'Unable to load backups',
      );
    }
  }, []);

  useEffect(() => {
    void refreshBackups();
  }, [refreshBackups]);

  const runAction = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      await action();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : 'Backup action failed',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section" aria-labelledby="backup-settings">
      <div className="settings-section-heading">
        <h2 id="backup-settings">Backup and Recovery</h2>
        <p>
          Automatic pinned-only encrypted backups run every 12 hours, keeping
          the latest 5 verified snapshots.
        </p>
      </div>

      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      {statusMessage && (
        <p className="settings-success" role="status">
          {statusMessage}
        </p>
      )}

      <div className="settings-row">
        <div>
          <h3>Automatic pinned backups</h3>
          <p>
            Create and verify an encrypted pinned-only backup now, or restore
            from a retained snapshot.
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void runAction(async () => {
              const summary = await window.clipStack.createBackupNow();
              setStatusMessage(
                `Created & verified backup (${summary.itemCount} pinned items).`,
              );
              await refreshBackups();
            })
          }
        >
          Back up now
        </button>
      </div>

      {backups.length > 0 && (
        <ul className="backup-list">
          {backups.map((backup) => (
            <li key={backup.backupId} className="backup-list-item">
              <div>
                <strong>{new Date(backup.createdAt).toLocaleString()}</strong>
                <span>
                  {' '}
                  — {backup.itemCount} pinned items ·{' '}
                  {backup.verified ? 'Verified' : 'Unverified'}
                </span>
              </div>
              <div className="backup-item-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      const result =
                        await window.clipStack.verifyAutomaticBackup(
                          backup.backupId,
                        );
                      setStatusMessage(
                        `Verified ${result.itemCount} items (${result.imageCount} images).`,
                      );
                    })
                  }
                >
                  Verify
                </button>
                <button
                  type="button"
                  disabled={busy || !backup.verified}
                  onClick={() =>
                    void runAction(async () => {
                      const result =
                        await window.clipStack.restoreAutomaticBackup(
                          backup.backupId,
                        );
                      if (result.restored) {
                        setStatusMessage(
                          `Restored ${result.itemCount} pinned items.`,
                        );
                        await refreshBackups();
                      }
                    })
                  }
                >
                  Restore
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="settings-row">
        <div>
          <h3>Portable encrypted export</h3>
          <p>
            Export pinned items into one portable file unlockable by either your
            password (min 8 chars) or the generated recovery key.
          </p>
        </div>
        <div className="backup-inline-controls">
          <input
            type="password"
            placeholder="Backup password"
            value={exportPassword}
            disabled={busy}
            onChange={(event) => setExportPassword(event.target.value)}
          />
          <button
            type="button"
            disabled={busy || exportPassword.length < 8}
            onClick={() =>
              void runAction(async () => {
                const res =
                  await window.clipStack.exportBackupWithPassword(
                    exportPassword,
                  );
                if (!res.canceled) {
                  setExportPassword('');
                  if (res.recoveryKey) {
                    setGeneratedRecoveryKey(res.recoveryKey);
                  }
                  setStatusMessage(
                    `Exported ${res.itemCount} pinned items to ${res.filename}. Save your recovery key below.`,
                  );
                }
              })
            }
          >
            Export portable backup
          </button>
        </div>
      </div>

      {generatedRecoveryKey && (
        <div className="recovery-key-banner" role="status">
          <strong>Recovery Key (save this safely):</strong>{' '}
          <code>{generatedRecoveryKey}</code>
        </div>
      )}

      <div className="settings-row">
        <div>
          <h3>Restore portable backup</h3>
          <p>Import and verify a password- or recovery-key-protected file.</p>
        </div>
        <div className="backup-inline-controls">
          <select
            value={restoreMode}
            disabled={busy}
            onChange={(event) =>
              setRestoreMode(
                event.target.value === 'recovery-key'
                  ? 'recovery-key'
                  : 'password',
              )
            }
          >
            <option value="password">Password</option>
            <option value="recovery-key">Recovery key</option>
          </select>
          <input
            type="password"
            placeholder={
              restoreMode === 'password'
                ? 'Backup password'
                : '64-hex recovery key'
            }
            value={restoreSecret}
            disabled={busy}
            onChange={(event) => setRestoreSecret(event.target.value)}
          />
          <button
            type="button"
            disabled={busy || restoreSecret.length === 0}
            onClick={() =>
              void runAction(async () => {
                const res = await window.clipStack.restorePortableBackup(
                  restoreMode,
                  restoreSecret,
                );
                if (!res.canceled && res.restored) {
                  setRestoreSecret('');
                  setStatusMessage(
                    `Restored ${res.itemCount} pinned items from portable backup.`,
                  );
                  await refreshBackups();
                }
              })
            }
          >
            Import & restore
          </button>
        </div>
      </div>
    </section>
  );
}

export default BackupSettingsSection;
