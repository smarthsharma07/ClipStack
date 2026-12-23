import type { MonitoringStatus } from '../main/clipboard/clipboard-types';

interface MonitoringControlProps {
  status: MonitoringStatus | null;
  onToggle: () => void;
}

function MonitoringControl({ status, onToggle }: MonitoringControlProps) {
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
    <div className="monitoring-control">
      <div className="monitoring-label">
        <span
          className={`monitoring-dot ${status?.isPaused ? 'is-paused' : ''}`}
          aria-hidden="true"
        />
        <span>{status ? label : 'Checking monitoring status…'}</span>
        {detail && <small>{detail}</small>}
      </div>
      <button
        type="button"
        disabled={
          !status ||
          status.reason === 'system-locked' ||
          status.reason === 'storage-pressure'
        }
        onClick={onToggle}
      >
        {status?.reason === 'system-locked'
          ? 'Locked'
          : status?.reason === 'storage-pressure'
            ? 'Storage full'
            : status?.isPaused
              ? 'Resume'
              : 'Pause'}
      </button>
    </div>
  );
}

export default MonitoringControl;
