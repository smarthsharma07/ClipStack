import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  CleanupPreview,
  CleanupPreviewEntry,
  StorageStatistics,
} from '../main/storage/storage-types';
import {
  MAX_NORMAL_QUOTA_BYTES,
  MEGABYTE,
  MIN_NORMAL_QUOTA_BYTES,
} from '../main/storage/storage-types';

const formatBytes = (bytes: number): string => {
  if (bytes >= 1_000_000_000) {
    return `${(bytes / 1_000_000_000).toLocaleString(undefined, {
      maximumFractionDigits: 2,
    })} GB`;
  }
  if (bytes >= MEGABYTE) {
    return `${(bytes / MEGABYTE).toLocaleString(undefined, {
      maximumFractionDigits: 1,
    })} MB`;
  }
  if (bytes >= 1_000) {
    return `${(bytes / 1_000).toLocaleString(undefined, {
      maximumFractionDigits: 1,
    })} KB`;
  }
  return `${bytes.toLocaleString()} B`;
};

const formatMegabytes = (bytes: number): string =>
  String(Number((bytes / MEGABYTE).toFixed(6)));

const formatCopiedAt = (timestamp: string): string =>
  new Date(timestamp).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });

const getStateLabel = (state: StorageStatistics['state']): string => {
  switch (state) {
    case 'normal':
      return 'Normal';
    case 'emergency':
      return 'Emergency buffer';
    case 'critical':
      return 'Critical';
  }
};

function CleanupPreviewList({
  preview,
  onCancel,
  onConfirm,
  isConfirming,
}: {
  preview: CleanupPreview;
  onCancel: () => void;
  onConfirm: () => void;
  isConfirming: boolean;
}) {
  return (
    <div className="cleanup-preview" aria-label="Cleanup preview">
      <div className="cleanup-preview-heading">
        <div>
          <h3>Cleanup preview</h3>
          <p>
            {preview.selectedEntries.length} of {preview.eligibleEntries.length}{' '}
            eligible temporary clips are selected, oldest first.
          </p>
        </div>
        <button
          type="button"
          className="text-button"
          onClick={onCancel}
          disabled={isConfirming}
        >
          Dismiss
        </button>
      </div>

      <dl className="cleanup-estimate">
        <div>
          <dt>Current managed storage</dt>
          <dd>{formatBytes(preview.currentUsageBytes)}</dd>
        </div>
        <div>
          <dt>Selected image data</dt>
          <dd>{formatBytes(preview.estimatedImageBytesFreed)}</dd>
        </div>
      </dl>

      {preview.selectedEntries.length === 0 ? (
        <p className="settings-note">
          No temporary clips are selected for cleanup at this target.
        </p>
      ) : (
        <ul className="cleanup-entry-list">
          {preview.selectedEntries.map((entry: CleanupPreviewEntry) => (
            <li key={entry.hash}>
              <span className={`type-badge type-${entry.type}`}>
                {entry.type === 'image' ? 'Image' : 'Text'}
              </span>
              <time dateTime={entry.lastCopiedAt}>
                {formatCopiedAt(entry.lastCopiedAt)}
              </time>
              {entry.imageBytes > 0 && (
                <span className="cleanup-entry-size">
                  {formatBytes(entry.imageBytes)}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      <p className="settings-note">
        Pinned clips are excluded. Deleting rows does not guarantee that SQLite
        will reduce the database file size. Image-file cleanup is best effort;
        failures are diagnosed and can be retried during recovery.
      </p>
      {preview.selectedEntries.length > 0 && (
        <div className="cleanup-confirmation">
          <p>
            Confirm deletion of {preview.selectedEntries.length} temporary{' '}
            {preview.selectedEntries.length === 1 ? 'clip' : 'clips'}?
          </p>
          <button
            type="button"
            className="button-danger"
            disabled={isConfirming}
            onClick={onConfirm}
          >
            {isConfirming ? 'Cleaning…' : 'Confirm cleanup'}
          </button>
        </div>
      )}
    </div>
  );
}

function StorageSettingsSection() {
  const [statistics, setStatistics] = useState<StorageStatistics | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [quotaDraft, setQuotaDraft] = useState('');
  const [isUpdatingQuota, setIsUpdatingQuota] = useState(false);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [isConfirmingCleanup, setIsConfirmingCleanup] = useState(false);
  const [preview, setPreview] = useState<CleanupPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    let isMounted = true;
    let hasInitializedQuota = false;

    const updateStatistics = (nextStatistics: StorageStatistics) => {
      if (!isMounted) {
        return;
      }
      setStatistics(nextStatistics);
      if (!hasInitializedQuota) {
        setQuotaDraft(formatMegabytes(nextStatistics.normalQuotaBytes));
        hasInitializedQuota = true;
      }
      setIsLoading(false);
    };
    const unsubscribe =
      window.clipStack.onStorageStatisticsChanged(updateStatistics);

    window.clipStack
      .getStorageStatistics()
      .then(updateStatistics, (reason: unknown) => {
        if (isMounted) {
          setError(
            reason instanceof Error
              ? reason.message
              : 'Unable to load storage statistics',
          );
          setIsLoading(false);
        }
      });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  const updateQuota = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const megabytes = Number(quotaDraft);
    const bytes = Math.round(megabytes * MEGABYTE);
    if (
      !Number.isFinite(megabytes) ||
      !Number.isSafeInteger(bytes) ||
      bytes < MIN_NORMAL_QUOTA_BYTES ||
      bytes > MAX_NORMAL_QUOTA_BYTES
    ) {
      setError('Enter a quota in MB within the supported range.');
      setSuccess(null);
      return;
    }

    setIsUpdatingQuota(true);
    setError(null);
    setSuccess(null);
    setPreview(null);
    try {
      const result = await window.clipStack.setStorageQuota(bytes);
      setQuotaDraft(formatMegabytes(result.proposedQuotaBytes));
      setPreview(result.cleanupPreview ?? null);
      setSuccess(
        result.requiresCleanup
          ? `Quota saved. Current usage (${formatBytes(result.currentUsageBytes)}) exceeds the new quota; review the cleanup preview before deleting anything.`
          : 'Normal storage quota saved.',
      );
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to update storage quota',
      );
    } finally {
      setIsUpdatingQuota(false);
    }
  };

  const createPreview = async () => {
    setIsLoadingPreview(true);
    setError(null);
    setSuccess(null);
    try {
      const nextPreview = await window.clipStack.previewStorageCleanup(
        statistics?.recoveryThresholdBytes,
      );
      setPreview(nextPreview);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to preview storage cleanup',
      );
    } finally {
      setIsLoadingPreview(false);
    }
  };

  const confirmCleanup = async () => {
    if (!preview || preview.selectedEntries.length === 0) {
      return;
    }
    setIsConfirmingCleanup(true);
    setError(null);
    setSuccess(null);
    try {
      const result = await window.clipStack.confirmStorageCleanup(
        preview.selectedEntries.map((entry) => entry.hash),
      );
      setStatistics(result.statistics);
      setPreview(null);
      setSuccess(
        `${result.deletedCount} temporary ${result.deletedCount === 1 ? 'clip' : 'clips'} removed from history.`,
      );
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to complete storage cleanup',
      );
    } finally {
      setIsConfirmingCleanup(false);
    }
  };

  const usageLimit = statistics?.criticalThresholdBytes ?? 0;
  const usagePercent =
    statistics && usageLimit > 0
      ? Math.min(100, (statistics.totalBytes / usageLimit) * 100)
      : 0;
  const quotaMarkerPercent =
    statistics && usageLimit > 0
      ? Math.min(100, (statistics.normalQuotaBytes / usageLimit) * 100)
      : 0;

  return (
    <section className="settings-section" aria-labelledby="storage-settings">
      <div className="settings-section-heading">
        <h2 id="storage-settings">Storage</h2>
        <p>Review managed storage and remove temporary clips when needed.</p>
      </div>

      {isLoading ? (
        <p className="settings-loading" role="status">
          Loading storage statistics…
        </p>
      ) : statistics ? (
        <>
          <div className="storage-overview">
            <div className="storage-state-heading">
              <div>
                <span className="storage-label">Total managed storage</span>
                <strong>{formatBytes(statistics.totalBytes)}</strong>
              </div>
              <span className={`storage-state-badge is-${statistics.state}`}>
                {getStateLabel(statistics.state)}
              </span>
            </div>

            <div
              className={`storage-meter is-${statistics.state}`}
              role="progressbar"
              aria-label="Managed storage quota consumption"
              aria-valuemin={0}
              aria-valuemax={usageLimit}
              aria-valuenow={Math.min(statistics.totalBytes, usageLimit)}
            >
              <span
                className="storage-meter-fill"
                style={{ width: `${usagePercent}%` }}
              />
              <span
                className="storage-quota-marker"
                style={{ left: `${quotaMarkerPercent}%` }}
                aria-hidden="true"
              />
            </div>
            <div className="storage-meter-caption">
              <span>
                Normal quota {formatBytes(statistics.normalQuotaBytes)}
              </span>
              <span>
                Critical at {formatBytes(statistics.criticalThresholdBytes)}
              </span>
            </div>

            <dl className="storage-stats-grid">
              <div>
                <dt>Database</dt>
                <dd>{formatBytes(statistics.databaseBytes)}</dd>
              </div>
              <div>
                <dt>Images</dt>
                <dd>{formatBytes(statistics.imageBytes)}</dd>
              </div>
              <div>
                <dt>Emergency buffer used</dt>
                <dd>{formatBytes(statistics.emergencyBufferBytes)}</dd>
              </div>
              <div>
                <dt>Emergency buffer capacity</dt>
                <dd>{formatBytes(statistics.emergencyBufferCapacityBytes)}</dd>
              </div>
            </dl>
          </div>

          <form
            className="quota-form"
            onSubmit={(event) => void updateQuota(event)}
          >
            <div className="quota-form-copy">
              <label htmlFor="normal-storage-quota">Normal quota</label>
              <p>
                Changing the quota does not remove existing clips. Cleanup is
                always previewed and confirmed separately.
              </p>
            </div>
            <div className="quota-form-control">
              <div className="quota-input-wrap">
                <input
                  id="normal-storage-quota"
                  type="number"
                  min={Math.ceil(MIN_NORMAL_QUOTA_BYTES / MEGABYTE)}
                  max={Math.floor(MAX_NORMAL_QUOTA_BYTES / MEGABYTE)}
                  step="0.000001"
                  required
                  value={quotaDraft}
                  disabled={isUpdatingQuota}
                  onChange={(event) => {
                    setQuotaDraft(event.currentTarget.value);
                    setPreview(null);
                    setError(null);
                    setSuccess(null);
                  }}
                />
                <span>MB</span>
              </div>
              <button
                type="submit"
                className="button-secondary"
                disabled={isUpdatingQuota || isLoading}
              >
                {isUpdatingQuota ? 'Saving…' : 'Save quota'}
              </button>
            </div>
          </form>
        </>
      ) : (
        <p className="settings-note">Storage statistics are unavailable.</p>
      )}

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

      <div className="cleanup-controls">
        <div>
          <h3>Temporary clip cleanup</h3>
          <p>
            Preview the oldest eligible clips against the recovery threshold.
            Pinned clips are never included.
          </p>
        </div>
        <button
          type="button"
          className="button-secondary"
          disabled={!statistics || isLoadingPreview || isConfirmingCleanup}
          onClick={() => void createPreview()}
        >
          {isLoadingPreview ? 'Preparing preview…' : 'Preview cleanup'}
        </button>
      </div>

      {preview && (
        <CleanupPreviewList
          preview={preview}
          onCancel={() => setPreview(null)}
          onConfirm={() => void confirmCleanup()}
          isConfirming={isConfirmingCleanup}
        />
      )}
    </section>
  );
}

export default StorageSettingsSection;
