import type {
  ClipboardHistoryEntry,
  ClipboardHistoryFilters,
  NewClipboardItem,
  StoredClipboardItem,
} from './clipboard-types';

export interface ClipboardStore {
  findByHash(hash: string): Promise<StoredClipboardItem | null>;
  insert(item: NewClipboardItem): Promise<void>;
  updateLastCopiedAt(hash: string, lastCopiedAt: string): Promise<void>;
}

export interface ClipboardHistoryStore extends ClipboardStore {
  getHistory(
    filters: ClipboardHistoryFilters,
  ): Promise<ClipboardHistoryEntry[]>;
  setPinned(hash: string, isPinned: boolean): Promise<void>;
  deleteByHash(hash: string): Promise<void>;
  expireEntries(now?: Date): Promise<number>;
}
