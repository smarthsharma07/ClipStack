export type ClipboardContent =
  | { type: 'text'; content: string }
  | { type: 'image'; content: Uint8Array };

export type NewClipboardItem = ClipboardContent & {
  hash: string;
  lastCopiedAt: string;
};

export type StoredClipboardItem = NewClipboardItem & {
  expiresAt: string | null;
};

export interface ClipboardReader {
  read(): ClipboardContent | null | Promise<ClipboardContent | null>;
}
