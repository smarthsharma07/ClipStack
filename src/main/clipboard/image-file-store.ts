import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { decryptImage, encryptImage } from '../security/encrypted-image';

export const IMAGE_FILENAME_PATTERN = /^image-[a-f0-9-]{36}\.csi$/;

export class ImageFileStore {
  private readonly key: Buffer;

  constructor(
    readonly directory: string,
    key: Uint8Array,
  ) {
    if (key.byteLength !== 32) {
      throw new TypeError('Clipboard image key must be 32 bytes');
    }
    this.key = Buffer.from(key);
  }

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  async write(png: Uint8Array): Promise<string> {
    const id = randomUUID();
    const filename = `image-${id}.csi`;
    const temporaryPath = path.join(this.directory, `.${id}.tmp`);
    const finalPath = path.join(this.directory, filename);
    const encrypted = encryptImage(png, this.key);

    try {
      await writeFile(temporaryPath, encrypted, { flag: 'wx' });
      const written = await readFile(temporaryPath);
      if (!decryptImage(written, this.key).equals(Buffer.from(png))) {
        throw new Error('Clipboard image verification failed');
      }
      await rename(temporaryPath, finalPath);
      return filename;
    } catch (error) {
      try {
        await rm(temporaryPath, { force: true });
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Failed to write image; temporary file remains at ${temporaryPath}`,
        );
      }

      throw error;
    }
  }

  async read(filename: string): Promise<Uint8Array> {
    return decryptImage(await readFile(this.getPath(filename)), this.key);
  }

  async remove(filename: string): Promise<void> {
    await rm(this.getPath(filename), { force: true });
  }

  close(): void {
    this.key.fill(0);
  }

  async listStoredImages(): Promise<string[]> {
    const entries = await readdir(this.directory, { withFileTypes: true });
    return entries
      .filter(
        (entry) => entry.isFile() && IMAGE_FILENAME_PATTERN.test(entry.name),
      )
      .map((entry) => entry.name);
  }

  private getPath(filename: string): string {
    if (
      path.basename(filename) !== filename ||
      !IMAGE_FILENAME_PATTERN.test(filename)
    ) {
      throw new TypeError('Invalid clipboard image filename');
    }

    return path.join(this.directory, filename);
  }
}
