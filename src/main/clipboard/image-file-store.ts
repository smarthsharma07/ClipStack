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

const IMAGE_FILENAME_PATTERN = /^[a-f0-9]{64}\.[a-f0-9-]{36}\.png$/;

export class ImageFileStore {
  constructor(readonly directory: string) {}

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  async write(hash: string, png: Uint8Array): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      throw new TypeError('Image hash must be a SHA-256 hex digest');
    }

    const id = randomUUID();
    const filename = `${hash}.${id}.png`;
    const temporaryPath = path.join(this.directory, `.${hash}.${id}.tmp`);
    const finalPath = path.join(this.directory, filename);

    try {
      await writeFile(temporaryPath, png, { flag: 'wx' });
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
    return readFile(this.getPath(filename));
  }

  async remove(filename: string): Promise<void> {
    await rm(this.getPath(filename), { force: true });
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
