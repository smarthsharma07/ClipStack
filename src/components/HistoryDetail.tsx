import { useEffect, useState } from 'react';
import type { ClipboardHistoryEntry } from '../main/clipboard/clipboard-types';
import Icon from './Icon';
import { isCodeLikeText } from './text-formatting';

interface HistoryDetailProps {
  item: ClipboardHistoryEntry | null;
  busy: boolean;
  onBack?: () => void;
  onRestore: (item: ClipboardHistoryEntry) => void;
  onTogglePinned: (item: ClipboardHistoryEntry) => void;
  onDelete: (item: ClipboardHistoryEntry) => void;
}

function HistoryDetail({
  item,
  busy,
  onBack,
  onRestore,
  onTogglePinned,
  onDelete,
}: HistoryDetailProps) {
  const [imagePreview, setImagePreview] = useState<{
    hash: string;
    url: string;
  } | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [isLoadingImage, setIsLoadingImage] = useState(false);
  const selectedHash = item?.hash;
  const selectedType = item?.type;

  useEffect(() => {
    if (!selectedHash || selectedType !== 'image') {
      setImagePreview(null);
      setImageError(null);
      setIsLoadingImage(false);
      return;
    }

    let isCurrent = true;
    let objectUrl: string | null = null;
    setImagePreview(null);
    setImageError(null);
    setIsLoadingImage(true);

    window.clipStack.getImagePreview(selectedHash).then(
      (imageBytes) => {
        if (!isCurrent) {
          return;
        }
        const imageBuffer = new ArrayBuffer(imageBytes.byteLength);
        new Uint8Array(imageBuffer).set(imageBytes);
        objectUrl = URL.createObjectURL(
          new Blob([imageBuffer], { type: 'image/png' }),
        );
        setImagePreview({ hash: selectedHash, url: objectUrl });
        setIsLoadingImage(false);
      },
      (reason: unknown) => {
        if (isCurrent) {
          setImageError(
            reason instanceof Error
              ? reason.message
              : 'Unable to load image preview',
          );
          setIsLoadingImage(false);
        }
      },
    );

    return () => {
      isCurrent = false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [selectedHash, selectedType]);

  if (!item) {
    return (
      <aside className="detail-pane is-empty" aria-label="Clipboard details">
        <div className="detail-empty-state">
          <span className="detail-empty-icon">
            <Icon name="clipboard" size={25} />
          </span>
          <h2>Select a clip</h2>
          <p>Choose an item from your clipboard history to see its details.</p>
        </div>
      </aside>
    );
  }

  const copiedAt = new Date(item.lastCopiedAt);
  const expiresAt = item.expiresAt ? new Date(item.expiresAt) : null;
  const imageUrl = imagePreview?.hash === item.hash ? imagePreview.url : null;

  return (
    <aside className="detail-pane" aria-label="Clipboard details">
      <header className="detail-header">
        {onBack && (
          <button
            type="button"
            className="detail-back"
            onClick={onBack}
            aria-label="Back to clipboard history"
          >
            <Icon name="arrow-left" size={18} />
            Back to clips
          </button>
        )}
        <span className="detail-kicker">CLIP DETAILS</span>
        <span className={`type-badge type-${item.type}`}>
          <Icon name={item.type === 'text' ? 'text' : 'image'} size={13} />
          {item.type === 'text' ? 'Text clip' : 'Image clip'}
        </span>
      </header>

      <div className="detail-content">
        {item.type === 'text' ? (
          <div
            className={`detail-text${isCodeLikeText(item.content) ? ' is-code-like' : ''}`}
            tabIndex={0}
            aria-label="Full clipboard text"
          >
            {item.content}
          </div>
        ) : (
          <div className="detail-image-area">
            {imageUrl ? (
              <img
                className="detail-image"
                src={imageUrl}
                alt="Selected clipboard image"
              />
            ) : (
              <p
                className={imageError ? 'error-message' : 'detail-image-status'}
              >
                {imageError ??
                  (isLoadingImage
                    ? 'Loading image preview…'
                    : 'Image preview unavailable.')}
              </p>
            )}
          </div>
        )}
      </div>

      <dl className="detail-metadata">
        <div>
          <dt>Copied</dt>
          <dd>
            <time dateTime={item.lastCopiedAt}>
              {copiedAt.toLocaleString()}
            </time>
          </dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>
            {item.isPinned
              ? 'Never — pinned'
              : expiresAt
                ? expiresAt.toLocaleString()
                : 'No expiration'}
          </dd>
        </div>
        <div>
          <dt>Pin status</dt>
          <dd>{item.isPinned ? 'Pinned' : 'Not pinned'}</dd>
        </div>
      </dl>

      <footer className="detail-actions">
        <button
          type="button"
          className="button-primary"
          disabled={busy}
          onClick={() => onRestore(item)}
        >
          Copy to clipboard
        </button>
        <button
          type="button"
          className="button-secondary"
          disabled={busy}
          onClick={() => onTogglePinned(item)}
        >
          {item.isPinned ? 'Unpin' : 'Pin'}
        </button>
        <button
          type="button"
          className="button-danger"
          disabled={busy}
          onClick={() => onDelete(item)}
        >
          Delete
        </button>
      </footer>
    </aside>
  );
}

export default HistoryDetail;
