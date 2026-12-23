import type { ClipboardHistoryEntry } from '../main/clipboard/clipboard-types';
import HistoryItem from './HistoryItem';

interface HistoryListProps {
  items: ClipboardHistoryEntry[];
  busyHash: string | null;
  onTogglePinned: (item: ClipboardHistoryEntry) => void;
  onDelete: (item: ClipboardHistoryEntry) => void;
  onRestore: (item: ClipboardHistoryEntry) => void;
  onSelectItem?: (item: ClipboardHistoryEntry) => void;
}

function HistoryList({
  items,
  busyHash,
  onTogglePinned,
  onDelete,
  onRestore,
  onSelectItem,
}: HistoryListProps) {
  if (items.length === 0) {
    return <p className="empty-state">No clipboard history matches.</p>;
  }

  return (
    <section className="history-list" aria-label="Clipboard history">
      {items.map((item) => (
        <HistoryItem
          key={item.hash}
          item={item}
          busy={busyHash !== null}
          onTogglePinned={onTogglePinned}
          onDelete={onDelete}
          onRestore={onRestore}
          onSelect={onSelectItem}
        />
      ))}
    </section>
  );
}

export default HistoryList;
