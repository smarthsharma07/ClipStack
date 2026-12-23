import { useEffect, useState } from 'react';
import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
  MonitoringStatus,
  StartupMode,
} from '../main/clipboard/clipboard-types';
import HistoryFilters from './HistoryFilters';
import HistoryList from './HistoryList';
import MonitoringControl from './MonitoringControl';
import StartupPreference from './StartupPreference';

const INITIAL_FILTERS: ClipboardHistoryFilters = {
  query: '',
  type: 'all',
  fromDate: '',
  toDate: '',
};
const HISTORY_REFRESH_INTERVAL_MS = 2000;

function MainWindow() {
  const [electronVersion, setElectronVersion] = useState<string | null>(null);
  const [startupMode, setStartupMode] = useState<StartupMode | null>(null);
  const [monitoringStatus, setMonitoringStatus] =
    useState<MonitoringStatus | null>(null);
  const [filters, setFilters] =
    useState<ClipboardHistoryFilters>(INITIAL_FILTERS);
  const [items, setItems] = useState<ClipboardHistoryEntry[]>([]);
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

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
              : 'Unable to retrieve the Electron version',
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

  useEffect(() => {
    let isMounted = true;
    const timeout = setTimeout(() => {
      setError(null);

      window.clipStack.getHistory(filters).then(
        (history) => {
          if (isMounted) {
            setItems(history);
            setIsLoading(false);
          }
        },
        (reason: unknown) => {
          if (isMounted) {
            setError(
              reason instanceof Error
                ? reason.message
                : 'Unable to load clipboard history',
            );
            setIsLoading(false);
          }
        },
      );
    }, 150);

    return () => {
      isMounted = false;
      clearTimeout(timeout);
    };
  }, [filters, refreshKey]);

  useEffect(() => {
    const interval = setInterval(() => {
      setRefreshKey((key) => key + 1);
    }, HISTORY_REFRESH_INTERVAL_MS);

    return () => clearInterval(interval);
  }, []);

  const performAction = async (
    hash: string,
    action: () => Promise<void>,
  ): Promise<void> => {
    setBusyHash(hash);
    setError(null);

    try {
      await action();
      setRefreshKey((key) => key + 1);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Clipboard history action failed',
      );
    } finally {
      setBusyHash(null);
    }
  };

  const togglePinned = (item: ClipboardHistoryEntry) =>
    performAction(item.hash, () =>
      window.clipStack.setPinned(item.hash, !item.isPinned),
    );

  const deleteItem = (item: ClipboardHistoryEntry) =>
    performAction(item.hash, () =>
      window.clipStack.deleteHistoryItem(item.hash),
    );

  const restoreItem = (item: ClipboardHistoryEntry) =>
    performAction(item.hash, () =>
      window.clipStack.restoreToClipboard(item.hash),
    );

  const updateStartupMode = async (mode: StartupMode) => {
    try {
      await window.clipStack.setStartupMode(mode);
      setStartupMode(mode);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to update startup preference',
      );
    }
  };

  const toggleMonitoring = async () => {
    if (!monitoringStatus) {
      return;
    }

    try {
      await window.clipStack.setMonitoringPaused(!monitoringStatus.isPaused);
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : 'Unable to change monitoring status',
      );
    }
  };

  return (
    <main className="app-shell">
      <header className="app-header">
        <div>
          <p className="eyebrow">CLIPSTACK</p>
          <h1>Clipboard history</h1>
        </div>
        <p className="retention-note">Temporary items expire after 24 hours.</p>
      </header>
      <section className="app-controls" aria-label="Application settings">
        <MonitoringControl
          status={monitoringStatus}
          onToggle={() => void toggleMonitoring()}
        />
        {startupMode && (
          <StartupPreference
            value={startupMode}
            onChange={(mode) => void updateStartupMode(mode)}
          />
        )}
      </section>
      <HistoryFilters filters={filters} onChange={setFilters} />
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      <div className="history-heading">
        <h2>Recent items</h2>
        {isLoading && <span>Loading…</span>}
      </div>
      {isLoading ? (
        <p className="empty-state">Loading clipboard history…</p>
      ) : (
        <HistoryList
          items={items}
          busyHash={busyHash}
          onTogglePinned={(item) => void togglePinned(item)}
          onDelete={(item) => void deleteItem(item)}
          onRestore={(item) => void restoreItem(item)}
        />
      )}
      <footer className="app-footer">
        Electron {electronVersion ?? 'Loading…'}
      </footer>
    </main>
  );
}

export default MainWindow;
