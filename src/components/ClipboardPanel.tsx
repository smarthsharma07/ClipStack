import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ClipboardHistoryEntry,
  MonitoringStatus,
} from '../main/clipboard/clipboard-types';
import { MAX_CLIPBOARD_HISTORY_RESULTS } from '../main/clipboard/clipboard-types';
import HistoryItem from './HistoryItem';
import Icon from './Icon';

const PANEL_HISTORY_LIMIT = Math.min(50, MAX_CLIPBOARD_HISTORY_RESULTS);
const SEARCH_DEBOUNCE_MS = 180;
const HIGHLIGHT_DURATION_MS = 350;

interface HistoryRequestQueue {
  isRunning: boolean;
  queuedQuery: string | null;
}

const getErrorMessage = (reason: unknown, fallback: string): string =>
  reason instanceof Error ? reason.message : fallback;

const getMonitoringDetail = (status: MonitoringStatus | null): string => {
  if (!status) {
    return 'Checking monitoring status';
  }
  if (!status.isPaused) {
    return 'Clipboard monitoring active';
  }

  switch (status.reason) {
    case 'user':
      return 'Paused by you';
    case 'system-locked':
      return 'Paused while Windows is locked';
    case 'semi-auto':
      return 'Waiting for you to resume';
    case 'storage-pressure':
      return 'Paused because storage is full';
  }
  return 'Monitoring status unavailable';
};

function ClipboardPanel() {
  const [query, setQuery] = useState('');
  const [refreshCount, setRefreshCount] = useState(0);
  const [items, setItems] = useState<ClipboardHistoryEntry[]>([]);
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [monitoringStatus, setMonitoringStatus] =
    useState<MonitoringStatus | null>(null);
  const [monitoringError, setMonitoringError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [highlighted, setHighlighted] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const currentQueryRef = useRef('');
  const isMountedRef = useRef(false);
  const highlightTimeoutRef = useRef<number | null>(null);
  const historyRequestQueueRef = useRef<HistoryRequestQueue>({
    isRunning: false,
    queuedQuery: null,
  });

  const loadHistory = useCallback((requestedQuery: string) => {
    const requestQueue = historyRequestQueueRef.current;
    requestQueue.queuedQuery = requestedQuery;
    if (requestQueue.isRunning) {
      return;
    }

    requestQueue.isRunning = true;
    void (async () => {
      while (requestQueue.queuedQuery !== null) {
        const nextQuery = requestQueue.queuedQuery;
        requestQueue.queuedQuery = null;
        try {
          const history = await window.clipStack.getHistory({
            query: nextQuery,
            type: 'all',
            fromDate: '',
            toDate: '',
            limit: PANEL_HISTORY_LIMIT,
          });
          if (
            isMountedRef.current &&
            nextQuery === currentQueryRef.current &&
            requestQueue.queuedQuery === null
          ) {
            setItems(history);
            setError(null);
          }
        } catch (reason) {
          if (
            isMountedRef.current &&
            nextQuery === currentQueryRef.current &&
            requestQueue.queuedQuery === null
          ) {
            setError(
              getErrorMessage(reason, 'Unable to load clipboard history'),
            );
          }
        }

        if (
          isMountedRef.current &&
          nextQuery === currentQueryRef.current &&
          requestQueue.queuedQuery === null
        ) {
          setIsLoading(false);
        }
      }
      requestQueue.isRunning = false;
    })();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    const unsubscribeHighlight = window.clipStack.onPanelHighlight(() => {
      setHighlighted(true);
      searchInputRef.current?.focus();
      setIsLoading(true);
      setRefreshCount((count) => count + 1);

      if (highlightTimeoutRef.current !== null) {
        window.clearTimeout(highlightTimeoutRef.current);
      }
      highlightTimeoutRef.current = window.setTimeout(() => {
        setHighlighted(false);
        highlightTimeoutRef.current = null;
      }, HIGHLIGHT_DURATION_MS);
    });
    const unsubscribeMonitoring = window.clipStack.onMonitoringStatusChanged(
      (status) => {
        setMonitoringStatus(status);
        setMonitoringError(null);
      },
    );

    window.clipStack.getMonitoringStatus().then(
      (status) => {
        if (isMountedRef.current) {
          setMonitoringStatus(status);
          setMonitoringError(null);
        }
      },
      (reason: unknown) => {
        if (isMountedRef.current) {
          setMonitoringError(
            getErrorMessage(reason, 'Unable to retrieve monitoring status'),
          );
        }
      },
    );

    return () => {
      isMountedRef.current = false;
      historyRequestQueueRef.current.queuedQuery = null;
      unsubscribeHighlight();
      unsubscribeMonitoring();
      if (highlightTimeoutRef.current !== null) {
        window.clearTimeout(highlightTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const timeout = window.setTimeout(
      () => loadHistory(query),
      SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [loadHistory, query, refreshCount]);

  const handleQueryChange = (nextQuery: string) => {
    historyRequestQueueRef.current.queuedQuery = null;
    currentQueryRef.current = nextQuery;
    setQuery(nextQuery);
    setItems([]);
    setError(null);
    setIsLoading(true);
  };

  const restoreItem = async (item: ClipboardHistoryEntry): Promise<void> => {
    if (busyHash !== null) {
      return;
    }

    setBusyHash(item.hash);
    setSelectedHash(item.hash);
    setError(null);
    try {
      await window.clipStack.restoreToClipboard(item.hash);
    } catch (reason) {
      setError(
        getErrorMessage(reason, 'Unable to restore this clipboard item'),
      );
      setSelectedHash(null);
    } finally {
      setBusyHash(null);
    }
  };

  const closePanel = () => {
    void window.clipStack.closePanel().catch((reason: unknown) => {
      setError(getErrorMessage(reason, 'Unable to close the quick panel'));
    });
  };

  const monitoringDetail =
    monitoringError ?? getMonitoringDetail(monitoringStatus);
  const monitoringStateClass =
    monitoringError || !monitoringStatus
      ? ' is-unavailable'
      : monitoringStatus.isPaused
        ? ' is-paused'
        : '';

  return (
    <main
      className={`clipboard-panel-shell${highlighted ? ' is-highlighted' : ''}`}
    >
      <header className="panel-header">
        <div className="panel-brand">
          <span className="brand-mark panel-brand-mark">
            <Icon name="clipboard" size={16} />
          </span>
          <span>ClipStack</span>
        </div>
        <div
          className={`panel-monitoring-status${monitoringStateClass}`}
          aria-label={monitoringDetail}
          title={monitoringDetail}
        >
          <span className="monitoring-dot" aria-hidden="true" />
          <span>
            {monitoringError
              ? 'Unavailable'
              : monitoringStatus?.isPaused
                ? 'Paused'
                : monitoringStatus
                  ? 'Monitoring'
                  : 'Checking'}
          </span>
        </div>
        <button
          type="button"
          className="panel-close"
          aria-label="Close quick panel"
          title="Close quick panel"
          onClick={closePanel}
        >
          <Icon name="close" size={16} />
        </button>
      </header>

      <label className="panel-search">
        <span className="visually-hidden">Search clipboard history</span>
        <Icon name="search" size={17} />
        <input
          ref={searchInputRef}
          type="search"
          maxLength={500}
          autoFocus
          placeholder="Search clipboard…"
          value={query}
          onChange={(event) => handleQueryChange(event.currentTarget.value)}
        />
      </label>

      {error && (
        <p className="error-message panel-error" role="alert">
          {error}
        </p>
      )}

      <section className="panel-history" aria-label="Recent clipboard items">
        <div className="panel-list-heading">
          <h1>Recent clips</h1>
          <span>Newest first</span>
        </div>
        <div className="panel-items" aria-busy={isLoading}>
          {isLoading ? (
            <p className="panel-state" role="status">
              Loading clips…
            </p>
          ) : items.length === 0 ? (
            error ? null : (
              <p className="panel-state" role="status">
                {query.length > 0
                  ? 'No clips match your search.'
                  : 'No clipboard history yet.'}
              </p>
            )
          ) : (
            <div className="history-list" aria-label="Clipboard history">
              {items.map((item) => (
                <HistoryItem
                  key={item.hash}
                  item={item}
                  busy={busyHash === item.hash}
                  selected={selectedHash === item.hash}
                  relativeTime
                  showActions={false}
                  onSelect={(selectedItem) => void restoreItem(selectedItem)}
                />
              ))}
            </div>
          )}
        </div>
      </section>
    </main>
  );
}

export default ClipboardPanel;
