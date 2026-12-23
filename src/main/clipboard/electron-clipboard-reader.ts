import { Buffer } from 'node:buffer';
import { clipboard, nativeImage } from 'electron';
import type { ClipboardContent, ClipboardReader } from './clipboard-types';

interface ClipboardDataItem {
  types: string[];
  getType(type: string): Promise<Blob | Electron.ClipboardBookmark>;
}

interface NativeImageReader {
  isEmpty(): boolean;
  toPNG(): Uint8Array;
}

interface ElectronClipboardReaderPort {
  read(): Promise<ClipboardDataItem[]>;
  decodeImage(buffer: Buffer): NativeImageReader;
}

export const createElectronClipboardReader = (
  source: ElectronClipboardReaderPort,
): ClipboardReader => ({
  async read(): Promise<ClipboardContent | null> {
    const items = await source.read();

    for (const item of items) {
      const imageType = item.types.find((type) => type.startsWith('image/'));

      if (!imageType) {
        continue;
      }

      const imageData = await item.getType(imageType);

      if (!(imageData instanceof Blob)) {
        throw new TypeError('Clipboard image data was not a Blob');
      }

      const imageBuffer = Buffer.from(await imageData.arrayBuffer());
      const image = source.decodeImage(imageBuffer);

      if (!image.isEmpty()) {
        return { type: 'image', content: image.toPNG() };
      }
    }

    const textItem = items.find((item) => item.types.includes('text/plain'));

    if (!textItem) {
      return null;
    }

    const textData = await textItem.getType('text/plain');

    if (!(textData instanceof Blob)) {
      throw new TypeError('Clipboard text data was not a Blob');
    }

    const text = await textData.text();

    return text.length > 0 ? { type: 'text', content: text } : null;
  },
});

export const electronClipboardReader = createElectronClipboardReader({
  read: () => clipboard.read(),
  decodeImage: (buffer) => nativeImage.createFromBuffer(buffer),
});
