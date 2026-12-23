import type { ClipboardHistoryEntry } from '../main/clipboard/clipboard-types';
import Icon from './Icon';
import { isCodeLikeText } from './text-formatting';

interface HistoryItemBaseProps {
  item: ClipboardHistoryEntry;
  busy: boolean;
  selected?: boolean;
  relativeTime?: boolean;
  onSelect?: (item: ClipboardHistoryEntry) => void;
}

type HistoryItemProps = HistoryItemBaseProps &
  (
    | {
        showActions?: true;
        onTogglePinned: (item: ClipboardHistoryEntry) => void;
        onDelete: (item: ClipboardHistoryEntry) => void;
        onRestore: (item: ClipboardHistoryEntry) => void;
      }
    | {
        showActions: false;
        onTogglePinned?: never;
        onDelete?: never;
        onRestore?: never;
      }
  );

const formatRelativeTime = (timestamp: string): string => {
  const elapsed = Date.now() - new Date(timestamp).getTime();
  if (!Number.isFinite(elapsed)) {
    return 'Unknown time';
  }
  if (elapsed < 60_000) {
    return 'Just now';
  }
  if (elapsed < 60 * 60_000) {
    return `${Math.floor(elapsed / 60_000)}m ago`;
  }
  if (elapsed < 24 * 60 * 60_000) {
    return `${Math.floor(elapsed / (60 * 60_000))}h ago`;
  }
  if (elapsed < 7 * 24 * 60 * 60_000) {
    return `${Math.floor(elapsed / (24 * 60 * 60_000))}d ago`;
  }
  if (elapsed < 30 * 24 * 60 * 60_000) {
    return `${Math.floor(elapsed / (7 * 24 * 60 * 60_000))}w ago`;
  }
  if (elapsed < 365 * 24 * 60 * 60_000) {
    return `${Math.floor(elapsed / (30 * 24 * 60 * 60_000))}mo ago`;
  }
  return `${Math.floor(elapsed / (365 * 24 * 60 * 60_000))}y ago`;
};

function HistoryItem(props: HistoryItemProps) {
  const {
    item,
    busy,
    selected = false,
    relativeTime = false,
    onSelect,
  } = props;
  const actionProps = props.showActions === false ? null : props;
  const isCodeLike = item.type === 'text' && isCodeLikeText(item.content);
  const exactCopiedAt = new Date(item.lastCopiedAt).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const copiedAt = relativeTime
    ? formatRelativeTime(item.lastCopiedAt)
    : exactCopiedAt;

  return (
    <article
      className={`history-item${selected ? ' is-selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      aria-busy={busy || undefined}
    >
      <div
        className="history-item-content"
        onClick={onSelect ? () => onSelect(item) : undefined}
        onKeyDown={(event) => {
          if (onSelect && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            onSelect(item);
          }
        }}
        role={onSelect ? 'button' : undefined}
        tabIndex={onSelect ? 0 : undefined}
        aria-pressed={onSelect ? selected : undefined}
      >
        <div className="item-meta">
          <span className={`type-badge type-${item.type}`}>
            <Icon name={item.type === 'text' ? 'text' : 'image'} size={13} />
            {item.type === 'text' ? 'Text' : 'Image'}
          </span>
          {item.isPinned && <span className="pinned-badge">Pinned</span>}
          <time dateTime={item.lastCopiedAt} title={exactCopiedAt}>
            {copiedAt}
          </time>
          {item.type === 'text' && (
            <span className="item-character-count">
              {item.content.length.toLocaleString()} chars
            </span>
          )}
        </div>
        {item.type === 'text' ? (
          <p
            className={`item-preview${isCodeLike ? ' is-code-like' : ''}`}
            aria-label={`${item.content.length.toLocaleString()} character text clip`}
          >
            {item.content}
          </p>
        ) : (
          <p className="item-preview image-preview">
            <Icon name="image" size={17} />
            Image clipboard item
          </p>
        )}
      </div>
      {actionProps && (
        <div className="item-actions">
          <button
            type="button"
            disabled={busy}
            onClick={() => actionProps.onRestore(item)}
            aria-label="Restore clipboard item"
          >
            Restore
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => actionProps.onTogglePinned(item)}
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
            onClick={() => actionProps.onDelete(item)}
            aria-label="Delete clipboard item"
          >
            Delete
          </button>
        </div>
      )}
    </article>
  );
}

export default HistoryItem;
