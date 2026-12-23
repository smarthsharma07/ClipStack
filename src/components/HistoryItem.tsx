import type { ClipboardHistoryEntry } from '../main/clipboard/clipboard-types';

interface HistoryItemProps {
  item: ClipboardHistoryEntry;
  busy: boolean;
  onTogglePinned: (item: ClipboardHistoryEntry) => void;
  onDelete: (item: ClipboardHistoryEntry) => void;
  onRestore: (item: ClipboardHistoryEntry) => void;
}

function HistoryItem({
  item,
  busy,
  onTogglePinned,
  onDelete,
  onRestore,
}: HistoryItemProps) {
  const preview = item.type === 'text' ? item.content : 'Image clipboard item';

  return (
    <article className="history-item">
      <div className="history-item-content">
        <div className="item-meta">
          <span className={`type-badge type-${item.type}`}>
            {item.type === 'text' ? 'Text' : 'Image'}
          </span>
          {item.isPinned && <span className="pinned-badge">Pinned</span>}
          <time dateTime={item.lastCopiedAt}>
            {new Date(item.lastCopiedAt).toLocaleString()}
          </time>
        </div>
        <p className="item-preview">{preview}</p>
        {!item.isPinned && item.expiresAt && (
          <p className="expiry-note">
            Expires {new Date(item.expiresAt).toLocaleString()}
          </p>
        )}
      </div>
      <div className="item-actions">
        <button
          type="button"
          disabled={busy}
          onClick={() => onRestore(item)}
          aria-label="Restore clipboard item"
        >
          Restore
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onTogglePinned(item)}
          aria-label={
            item.isPinned ? 'Unpin clipboard item' : 'Pin clipboard item'
          }
        >
          {item.isPinned ? 'Unpin' : 'Pin'}
        </button>
        <button
          type="button"
          className="delete-button"
          disabled={busy}
          onClick={() => onDelete(item)}
          aria-label="Delete clipboard item"
        >
          Delete
        </button>
      </div>
    </article>
  );
}

export default HistoryItem;
