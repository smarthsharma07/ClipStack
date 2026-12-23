import { useEffect, useState } from 'react';
import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
  MonitoringStatus,
} from '../main/clipboard/clipboard-types';
import HistoryFilters from './HistoryFilters';
import HistoryList from './HistoryList';
import MonitoringControl from './MonitoringControl';

const INITIAL_FILTERS: ClipboardHistoryFilters = {
  query: '',
  type: 'all',
  fromDate: '',
  toDate: '',
};

function ClipboardPanel() {
  const [filters, setFilters] =
    useState<ClipboardHistoryFilters>(INITIAL_FILTERS);
  const [items, setItems] = useState<ClipboardHistoryEntry[]>([]);
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [monitoringStatus, setMonitoringStatus] =
    useState<MonitoringStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState(false);

  useEffect(() => {
    const unsubscribe = window.clipStack.onPanelHighlight(() => {
      setHighlighted(true);
      window.setTimeout(() => setHighlighted(false), 350);
    });
    const unsubscribeStatus =
      window.clipStack.onMonitoringStatusChanged(setMonitoringStatus);

    window.clipStack
      .getMonitoringStatus()
      .then(setMonitoringStatus, (reason: unknown) => {
        setError(
          reason instanceof Error
            ? reason.message
            : 'Unable to retrieve monitoring status',
        );
      });

    return () => {
      unsubscribe();
      unsubscribeStatus();
    };
  }, []);

  useEffect(() => {
    let isMounted = true;
    const timeout = window.setTimeout(() => {
      window.clipStack.getHistory(filters).then(
        (history) => {
          if (isMounted) {
            setItems(history);
            setError(null);
          }
        },
        (reason: unknown) => {
          if (isMounted) {
            setError(
              reason instanceof Error
                ? reason.message
                : 'Unable to load clipboard history',
            );
          }
        },
      );
    }, 100);

    return () => {
      isMounted = false;
      window.clearTimeout(timeout);
    };
  }, [filters]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      window.clipStack.getHistory(filters).then(setItems, (reason: unknown) => {
        setError(
          reason instanceof Error
            ? reason.message
            : 'Unable to refresh clipboard history',
        );
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [filters]);

  const performAction = async (
    item: ClipboardHistoryEntry,
    action: () => Promise<void>,
  ): Promise<void> => {
    setBusyHash(item.hash);
    setError(null);
    try {
      await action();
      await window.clipStack.getHistory(filters).then(setItems);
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

  const closePanel = () => {
    void window.clipStack.closePanel().catch((reason: unknown) => {
      setError(
        reason instanceof Error ? reason.message : 'Unable to close panel',
      );
    });
  };

  return (
    <main
      className={`clipboard-panel-shell${highlighted ? ' is-highlighted' : ''}`}
    >
      <header className="panel-header">
        <div>
          <p className="eyebrow">CLIPSTACK</p>
          <h1>Quick paste</h1>
        </div>
        <button type="button" className="panel-close" onClick={closePanel}>
          Close
        </button>
      </header>
      <MonitoringControl
        status={monitoringStatus}
        onToggle={() => void toggleMonitoring()}
      />
      <HistoryFilters filters={filters} onChange={setFilters} />
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      <section className="panel-history">
        <HistoryList
          items={items}
          busyHash={busyHash}
          onTogglePinned={(item) =>
            void performAction(item, () =>
              window.clipStack.setPinned(item.hash, !item.isPinned),
            )
          }
          onDelete={(item) =>
            void performAction(item, () =>
              window.clipStack.deleteHistoryItem(item.hash),
            )
          }
          onRestore={(item) =>
            void performAction(item, () =>
              window.clipStack.restoreToClipboard(item.hash),
            )
          }
          onSelectItem={(item) =>
            void performAction(item, () =>
              window.clipStack.restoreToClipboard(item.hash),
            )
          }
        />
      </section>
    </main>
  );
}

export default ClipboardPanel;
