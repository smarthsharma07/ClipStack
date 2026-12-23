import { useEffect, useState } from 'react';
import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
} from '../main/clipboard/clipboard-types';
import HistoryDetail from './HistoryDetail';
import HistoryFilters from './HistoryFilters';
import HistoryList from './HistoryList';

interface HistoryPageProps {
  pinnedOnly: boolean;
}

type HistoryAction = () => Promise<void>;

const HISTORY_REFRESH_INTERVAL_MS = 2000;

function HistoryPage({ pinnedOnly }: HistoryPageProps) {
  const [filters, setFilters] = useState<ClipboardHistoryFilters>({
    query: '',
    type: 'all',
    fromDate: '',
    toDate: '',
    pinnedOnly,
  });
  const [items, setItems] = useState<ClipboardHistoryEntry[]>([]);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);
  const [busyHash, setBusyHash] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [isNarrow, setIsNarrow] = useState(
    () => window.matchMedia('(max-width: 1120px)').matches,
  );

  useEffect(() => {
    const media = window.matchMedia('(max-width: 1120px)');
    const update = () => setIsNarrow(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    let isMounted = true;
    const timeout = window.setTimeout(() => {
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
    }, 120);

    return () => {
      isMounted = false;
      window.clearTimeout(timeout);
    };
  }, [filters, refreshKey]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      setRefreshKey((key) => key + 1);
    }, HISTORY_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, []);

  const selectedItem = items.find((item) => item.hash === selectedHash) ?? null;

  useEffect(() => {
    if (selectedHash && !items.some((item) => item.hash === selectedHash)) {
      setSelectedHash(null);
    }
  }, [items, selectedHash]);

  const performAction = async (
    item: ClipboardHistoryEntry,
    action: HistoryAction,
  ): Promise<void> => {
    setBusyHash(item.hash);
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

  const restoreItem = (item: ClipboardHistoryEntry) =>
    performAction(item, () => window.clipStack.restoreToClipboard(item.hash));
  const togglePinned = (item: ClipboardHistoryEntry) =>
    performAction(item, () =>
      window.clipStack.setPinned(item.hash, !item.isPinned),
    );
  const deleteItem = (item: ClipboardHistoryEntry) =>
    performAction(item, () => window.clipStack.deleteHistoryItem(item.hash));

  const title = pinnedOnly ? 'Pinned' : 'History';
  const context = pinnedOnly
    ? 'Clips you have chosen to keep.'
    : 'Your recent clipboard activity.';
  const hasActiveFilters =
    filters.query !== '' ||
    filters.type !== 'all' ||
    filters.fromDate !== '' ||
    filters.toDate !== '';
  const emptyMessage = pinnedOnly
    ? hasActiveFilters
      ? 'No pinned clips match these filters.'
      : 'No pinned clips yet. Pin a clip from History to keep it here.'
    : hasActiveFilters
      ? 'No clips match these filters.'
      : 'Your clipboard history is empty.';

  return (
    <main
      className={`history-layout${isNarrow ? ' is-narrow' : ''}${selectedItem ? ' has-selection' : ''}`}
    >
      <section className="history-list-pane" aria-label={`${title} view`}>
        <header className="page-heading">
          <div>
            <p className="eyebrow">
              {pinnedOnly ? 'SAVED CLIPS' : 'CLIPBOARD'}
            </p>
            <h1>{title}</h1>
            <p className="page-context">{context}</p>
          </div>
          <span className="entry-count">
            {items.length.toLocaleString()}{' '}
            {items.length === 1 ? 'clip' : 'clips'}
          </span>
        </header>

        <HistoryFilters filters={filters} onChange={setFilters} />
        {error && (
          <p className="error-message" role="alert">
            {error}
          </p>
        )}
        <div className="history-scroll">
          {isLoading ? (
            <p className="empty-state">Loading clipboard history…</p>
          ) : (
            <HistoryList
              items={items}
              busyHash={busyHash}
              selectedHash={selectedHash}
              showActions={false}
              emptyMessage={emptyMessage}
              onSelectItem={(item) => setSelectedHash(item.hash)}
              onTogglePinned={(item) => void togglePinned(item)}
              onDelete={(item) => void deleteItem(item)}
              onRestore={(item) => void restoreItem(item)}
            />
          )}
        </div>
      </section>

      <HistoryDetail
        item={selectedItem}
        busy={busyHash === selectedItem?.hash}
        onBack={isNarrow ? () => setSelectedHash(null) : undefined}
        onRestore={(item) => void restoreItem(item)}
        onTogglePinned={(item) => void togglePinned(item)}
        onDelete={(item) => void deleteItem(item)}
      />
    </main>
  );
}

export default HistoryPage;
