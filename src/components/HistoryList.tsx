import type { ClipboardHistoryEntry } from '../main/clipboard/clipboard-types';
import HistoryItem from './HistoryItem';

interface HistoryListProps {
  items: ClipboardHistoryEntry[];
  busyHash: string | null;
  selectedHash?: string | null;
  showActions?: boolean;
  emptyMessage?: string;
  onTogglePinned: (item: ClipboardHistoryEntry) => void;
  onDelete: (item: ClipboardHistoryEntry) => void;
  onRestore: (item: ClipboardHistoryEntry) => void;
  onSelectItem?: (item: ClipboardHistoryEntry) => void;
}

function HistoryList({
  items,
  busyHash,
  selectedHash,
  showActions = true,
  emptyMessage = 'No clipboard history matches.',
  onTogglePinned,
  onDelete,
  onRestore,
  onSelectItem,
}: HistoryListProps) {
  if (items.length === 0) {
    return <p className="empty-state">{emptyMessage}</p>;
  }

  return (
    <section className="history-list" aria-label="Clipboard history">
      {items.map((item) =>
        showActions ? (
          <HistoryItem
            key={item.hash}
            item={item}
            busy={busyHash === item.hash}
            selected={selectedHash === item.hash}
            showActions
            onTogglePinned={onTogglePinned}
            onDelete={onDelete}
            onRestore={onRestore}
            onSelect={onSelectItem}
          />
        ) : (
          <HistoryItem
            key={item.hash}
            item={item}
            busy={busyHash === item.hash}
            selected={selectedHash === item.hash}
            showActions={false}
            onSelect={onSelectItem}
          />
        ),
      )}
    </section>
  );
}

export default HistoryList;
