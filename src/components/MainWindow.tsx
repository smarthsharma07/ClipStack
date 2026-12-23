import { useEffect, useState } from 'react';
import type {
  MonitoringStatus,
  StartupMode,
} from '../main/clipboard/clipboard-types';
import HistoryPage from './HistoryPage';
import Icon from './Icon';
import MonitoringControl from './MonitoringControl';
import SettingsPage from './SettingsPage';

type Destination = 'history' | 'pinned' | 'settings';

function MainWindow() {
  const [destination, setDestination] = useState<Destination>('history');
  const [electronVersion, setElectronVersion] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [startupMode, setStartupMode] = useState<StartupMode | null>(null);
  const [monitoringStatus, setMonitoringStatus] =
    useState<MonitoringStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isStartupUpdating, setIsStartupUpdating] = useState(false);
  const [isMonitoringUpdating, setIsMonitoringUpdating] = useState(false);

  useEffect(() => {
    let isMounted = true;

    window.clipStack.getElectronVersion().then(
      (version) => {
        if (isMounted) {
          setElectronVersion(version);
        }
      },
      (reason: unknown) => {
        if (isMounted) {
          setError(
            reason instanceof Error
              ? reason.message
              : 'Unable to retrieve the application version',
          );
        }
      },
    );
    window.clipStack.getAppVersion().then(
      (version) => {
        if (isMounted) {
          setAppVersion(version);
        }
      },
      (reason: unknown) => {
        if (isMounted) {
          setError(
            reason instanceof Error
              ? reason.message
              : 'Unable to retrieve the application version',
          );
        }
      },
    );
    window.clipStack.getStartupMode().then(
      (mode) => {
        if (isMounted) {
          setStartupMode(mode);
        }
      },
      (reason: unknown) => {
        if (isMounted) {
          setError(
            reason instanceof Error
              ? reason.message
              : 'Unable to retrieve startup preference',
          );
        }
      },
    );
    window.clipStack.getMonitoringStatus().then(
      (status) => {
        if (isMounted) {
          setMonitoringStatus(status);
        }
      },
      (reason: unknown) => {
        if (isMounted) {
          setError(
            reason instanceof Error
              ? reason.message
              : 'Unable to retrieve monitoring status',
          );
        }
      },
    );
    const unsubscribe =
      window.clipStack.onMonitoringStatusChanged(setMonitoringStatus);

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  const updateStartupMode = async (mode: StartupMode): Promise<void> => {
    if (isStartupUpdating) {
      return;
    }
    setIsStartupUpdating(true);
    setError(null);
    setSuccess(null);
    try {
      await window.clipStack.setStartupMode(mode);
      setStartupMode(mode);
      setSuccess('Windows startup preference saved.');
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to update startup preference',
      );
    } finally {
      setIsStartupUpdating(false);
    }
  };

  const toggleMonitoring = async (): Promise<void> => {
    if (!monitoringStatus || isMonitoringUpdating) {
      return;
    }
    setIsMonitoringUpdating(true);
    setError(null);
    setSuccess(null);
    try {
      const status = await window.clipStack.setMonitoringPaused(
        !monitoringStatus.isPaused,
      );
      setMonitoringStatus(status);
      setSuccess(
        status.isPaused
          ? 'Clipboard monitoring paused.'
          : 'Clipboard monitoring resumed.',
      );
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to change monitoring status',
      );
    } finally {
      setIsMonitoringUpdating(false);
    }
  };

  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="clipboard" size={21} />
          </span>
          <span className="brand-name">ClipStack</span>
        </div>

        <nav className="primary-navigation" aria-label="Main navigation">
          <button
            type="button"
            className={`navigation-item${destination === 'history' ? ' is-active' : ''}`}
            aria-current={destination === 'history' ? 'page' : undefined}
            aria-label="History"
            title="History"
            onClick={() => setDestination('history')}
          >
            <Icon name="history" />
            <span>History</span>
          </button>
          <button
            type="button"
            className={`navigation-item${destination === 'pinned' ? ' is-active' : ''}`}
            aria-current={destination === 'pinned' ? 'page' : undefined}
            aria-label="Pinned"
            title="Pinned"
            onClick={() => setDestination('pinned')}
          >
            <Icon name="pin" />
            <span>Pinned</span>
          </button>
        </nav>

        <div className="sidebar-spacer" />

        <section className="sidebar-monitoring" aria-label="Monitoring status">
          <p className="sidebar-section-label">CLIPBOARD MONITORING</p>
          <MonitoringControl
            status={monitoringStatus}
            onToggle={() => void toggleMonitoring()}
            compact
            showControl={false}
          />
        </section>

        <nav className="secondary-navigation" aria-label="Preferences">
          <button
            type="button"
            className={`navigation-item${destination === 'settings' ? ' is-active' : ''}`}
            aria-current={destination === 'settings' ? 'page' : undefined}
            aria-label="Settings"
            title="Settings"
            onClick={() => setDestination('settings')}
          >
            <Icon name="settings" />
            <span>Settings</span>
          </button>
        </nav>

        <p className="sidebar-version">Electron {electronVersion ?? '…'}</p>
      </aside>

      <div className="app-content">
        {destination === 'settings' ? (
          <SettingsPage
            startupMode={startupMode}
            appVersion={appVersion}
            electronVersion={electronVersion}
            error={error}
            success={success}
            isStartupUpdating={isStartupUpdating}
            monitoringStatus={monitoringStatus}
            isMonitoringUpdating={isMonitoringUpdating}
            onMonitoringToggle={() => void toggleMonitoring()}
            onStartupModeChange={(mode) => void updateStartupMode(mode)}
          />
        ) : (
          <>
            {error && (
              <p className="global-error" role="alert">
                {error}
              </p>
            )}
            <HistoryPage
              key={destination}
              pinnedOnly={destination === 'pinned'}
            />
          </>
        )}
      </div>
    </div>
  );
}

export default MainWindow;
