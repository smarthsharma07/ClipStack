import type { MonitoringStatus } from '../main/clipboard/clipboard-types';
import Icon from './Icon';

interface MonitoringControlProps {
  status: MonitoringStatus | null;
  onToggle: () => void;
  compact?: boolean;
  busy?: boolean;
  showControl?: boolean;
}

function MonitoringControl({
  status,
  onToggle,
  compact = false,
  busy = false,
  showControl = true,
}: MonitoringControlProps) {
  const label = status?.isPaused ? 'Monitoring paused' : 'Monitoring active';
  const detail =
    status?.reason === 'system-locked'
      ? 'Windows is locked'
      : status?.reason === 'semi-auto'
        ? 'Waiting for you to resume'
        : status?.reason === 'storage-pressure'
          ? 'Storage is full'
          : status?.reason === 'user'
            ? 'Paused by you'
            : null;

  return (
    <div
      className={`monitoring-control${compact ? ' is-compact' : ''}`}
      aria-label="Clipboard monitoring"
      role="group"
    >
      <div className="monitoring-label">
        <span
          className={`monitoring-dot ${status?.isPaused ? 'is-paused' : ''}`}
          aria-hidden="true"
        />
        <span>{status ? label : 'Checking monitoring status…'}</span>
        {detail && <small>{detail}</small>}
      </div>
      {showControl && (
        <button
          type="button"
          title={status?.isPaused ? 'Resume monitoring' : 'Pause monitoring'}
          aria-label={
            status?.isPaused
              ? 'Resume clipboard monitoring'
              : 'Pause clipboard monitoring'
          }
          disabled={
            busy ||
            !status ||
            status.reason === 'system-locked' ||
            status.reason === 'storage-pressure'
          }
          onClick={onToggle}
        >
          {compact && (
            <Icon name={status?.isPaused ? 'play' : 'pause'} size={14} />
          )}
          <span>
            {status?.reason === 'system-locked'
              ? 'Locked'
              : status?.reason === 'storage-pressure'
                ? 'Storage full'
                : status?.isPaused
                  ? 'Resume'
                  : 'Pause'}
          </span>
        </button>
      )}
    </div>
  );
}

export default MonitoringControl;
