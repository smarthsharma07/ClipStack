import type { NewClipboardItem, StoredClipboardItem } from './clipboard-types';
import type { ClipboardStore } from './clipboard-store';

const copyItem = (item: StoredClipboardItem): StoredClipboardItem => {
  if (item.type === 'image') {
    return { ...item, content: new Uint8Array(item.content) };
  }

  return { ...item };
};

export class InMemoryClipboardStore implements ClipboardStore {
  private readonly items = new Map<string, StoredClipboardItem>();

  seed(item: StoredClipboardItem): void {
    this.items.set(item.hash, copyItem(item));
  }

  async findByHash(hash: string): Promise<StoredClipboardItem | null> {
    const item = this.items.get(hash);
    return item ? copyItem(item) : null;
  }

  async insert(item: NewClipboardItem): Promise<void> {
    if (this.items.has(item.hash)) {
      throw new Error(`Clipboard item already exists: ${item.hash}`);
    }

    this.items.set(
      item.hash,
      copyItem({ ...item, expiresAt: null, isPinned: false }),
    );
  }

  async updateLastCopiedAt(hash: string, lastCopiedAt: string): Promise<void> {
    const item = this.items.get(hash);

    if (!item) {
      throw new Error(`Clipboard item not found: ${hash}`);
    }

    this.items.set(hash, { ...item, lastCopiedAt });
  }

  async getAll(): Promise<StoredClipboardItem[]> {
    return [...this.items.values()].map(copyItem);
  }
}
