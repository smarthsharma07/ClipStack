export type ClipboardContent =
  | { type: 'text'; content: string }
  | { type: 'image'; content: Uint8Array };

export type ClipboardItemType = ClipboardContent['type'];

export type NewClipboardItem = ClipboardContent & {
  hash: string;
  lastCopiedAt: string;
};

export type StoredClipboardItem = NewClipboardItem & {
  expiresAt: string | null;
  isPinned: boolean;
};

export type ClipboardHistoryEntry = Omit<
  StoredClipboardItem,
  'content' | 'type'
> &
  ({ type: 'text'; content: string } | { type: 'image'; content: null });

export const MAX_CLIPBOARD_HISTORY_RESULTS = 100;

export interface ClipboardHistoryFilters {
  query: string;
  type: ClipboardItemType | 'all';
  fromDate: string;
  toDate: string;
  pinnedOnly?: boolean;
  limit?: number;
}

export type StartupMode = 'automatic' | 'semi-auto' | 'manual';

export type MonitoringStatus =
  | { isPaused: false; reason: null }
  | {
      isPaused: true;
      reason: 'user' | 'system-locked' | 'semi-auto' | 'storage-pressure';
    };

export const isStartupMode = (value: unknown): value is StartupMode =>
  value === 'automatic' || value === 'semi-auto' || value === 'manual';

export interface ClipboardReader {
  read(): ClipboardContent | null | Promise<ClipboardContent | null>;
}

const isCalendarDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)
  );
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const parseClipboardHistoryFilters = (
  value: unknown,
): ClipboardHistoryFilters => {
  if (!isRecord(value)) {
    throw new TypeError('Invalid clipboard history filters');
  }

  const allowedKeys = new Set([
    'query',
    'type',
    'fromDate',
    'toDate',
    'pinnedOnly',
    'limit',
  ]);

  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new TypeError('Unexpected clipboard history filter');
  }

  const { query, type, fromDate, toDate } = value;
  const pinnedOnly = value.pinnedOnly === undefined ? false : value.pinnedOnly;
  const limit = value.limit;

  if (typeof query !== 'string' || query.length > 500) {
    throw new TypeError('Invalid clipboard search query');
  }

  if (type !== 'all' && type !== 'text' && type !== 'image') {
    throw new TypeError('Invalid clipboard content type filter');
  }

  if (
    typeof fromDate !== 'string' ||
    (fromDate !== '' && !isCalendarDate(fromDate)) ||
    typeof toDate !== 'string' ||
    (toDate !== '' && !isCalendarDate(toDate))
  ) {
    throw new TypeError('Invalid clipboard history date filter');
  }

  if (typeof pinnedOnly !== 'boolean') {
    throw new TypeError('Invalid pinned clipboard filter');
  }

  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_CLIPBOARD_HISTORY_RESULTS)
  ) {
    throw new TypeError('Invalid clipboard history limit');
  }

  if (fromDate !== '' && toDate !== '' && fromDate > toDate) {
    throw new TypeError(
      'Clipboard history start date must not be after end date',
    );
  }

  return {
    query,
    type,
    fromDate,
    toDate,
    pinnedOnly,
    ...(limit === undefined ? {} : { limit }),
  };
};
