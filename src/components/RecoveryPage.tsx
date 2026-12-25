import { useEffect, useState } from 'react';
import type { RecoveryModeStatus } from '../main/recovery/startup-recovery';

function RecoveryPage() {
  const [status, setStatus] = useState<RecoveryModeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [restoreMode, setRestoreMode] = useState<'password' | 'recovery-key'>(
    'password',
  );
  const [restoreSecret, setRestoreSecret] = useState('');

  useEffect(() => {
    let isMounted = true;
    window.clipStack.getRecoveryStatus().then(
      (result) => {
        if (isMounted) {
          setStatus(result);
        }
      },
      (reason: unknown) => {
        if (isMounted) {
          setError(
            reason instanceof Error
              ? reason.message
              : 'Unable to load recovery diagnostics',
          );
        }
      },
    );
    return () => {
      isMounted = false;
    };
  }, []);

  const handleRetry = async () => {
    setIsRetrying(true);
    setError(null);
    try {
      const nextStatus = await window.clipStack.retryRecoveryStartup();
      setStatus(nextStatus);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to retry startup recovery',
      );
    } finally {
      setIsRetrying(false);
    }
  };

  return (
    <main className="recovery-shell">
      <section className="recovery-card" aria-labelledby="recovery-title">
        <p className="eyebrow">ClipStack Recovery Mode</p>
        <h1 id="recovery-title">Startup paused to protect your data</h1>
        <p className="recovery-lead">
          ClipStack did not start clipboard monitoring or open the history
          database because storage verification or a prior restore requires
          attention. No existing data was deleted.
        </p>

        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        {success && (
          <p className="settings-success" role="status">
            {success}
          </p>
        )}

        {status && (
          <dl className="recovery-details">
            <div>
              <dt>Reason</dt>
              <dd>{status.reason}</dd>
            </div>
            <div>
              <dt>Details</dt>
              <dd>{status.detail}</dd>
            </div>
            {status.operationId && (
              <div>
                <dt>Operation ID</dt>
                <dd>
                  <code>{status.operationId}</code>
                </dd>
              </div>
            )}
            {status.journalState && (
              <div>
                <dt>Journal State</dt>
                <dd>
                  <code>{status.journalState}</code>
                </dd>
              </div>
            )}
            {status.rollbackPath && (
              <div>
                <dt>Preserved Rollback Location</dt>
                <dd>
                  <code>{status.rollbackPath}</code>
                </dd>
              </div>
            )}
          </dl>
        )}

        <div className="recovery-actions">
          <button
            type="button"
            onClick={() => void handleRetry()}
            disabled={isRetrying}
          >
            {isRetrying ? 'Checking storage…' : 'Retry Startup'}
          </button>
        </div>

        <section
          className="recovery-portable-restore"
          aria-labelledby="recovery-portable-heading"
        >
          <h2 id="recovery-portable-heading">
            Restore from portable backup (cross-device)
          </h2>
          <p>
            Import a password- or recovery-key-protected <code>.csbackup</code>{' '}
            file independent of this device&apos;s previous OS credentials.
          </p>
          <div className="backup-inline-controls">
            <select
              value={restoreMode}
              disabled={isRetrying}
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
              disabled={isRetrying}
              onChange={(event) => setRestoreSecret(event.target.value)}
            />
            <button
              type="button"
              disabled={isRetrying || restoreSecret.length === 0}
              onClick={() => {
                setIsRetrying(true);
                setError(null);
                setSuccess(null);
                void window.clipStack
                  .restorePortableBackup(restoreMode, restoreSecret)
                  .then((result) => {
                    if (!result.canceled && result.restored) {
                      setRestoreSecret('');
                      setSuccess(
                        `Restored ${result.itemCount} pinned items from portable backup.`,
                      );
                    } else if (result.error) {
                      setError(result.error);
                    }
                  })
                  .catch((reason: unknown) => {
                    setError(
                      reason instanceof Error
                        ? reason.message
                        : 'Portable restore failed',
                    );
                  })
                  .finally(() => setIsRetrying(false));
              }}
            >
              Import &amp; Restore
            </button>
          </div>
        </section>
      </section>
    </main>
  );
}

export default RecoveryPage;
