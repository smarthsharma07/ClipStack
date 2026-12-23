import type { NewClipboardItem, StoredClipboardItem } from './clipboard-types';

export interface ClipboardStore {
  findByHash(hash: string): Promise<StoredClipboardItem | null>;
  insert(item: NewClipboardItem): Promise<void>;
  updateLastCopiedAt(hash: string, lastCopiedAt: string): Promise<void>;
}
