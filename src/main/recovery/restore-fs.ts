import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  DirectoryFingerprint,
  FileFingerprint,
  Fingerprint,
} from './restore-types';

/**
 * Conservative filesystem primitives used by the restore coordinator.
 *
 * Rules enforced here:
 * - Symbolic links and Windows junctions (both reported by lstat as symbolic
 *   links) are never followed; they are reported as 'reparse'.
 * - Moves never replace an existing destination. On Windows fs.rename uses
 *   MoveFileEx(MOVEFILE_REPLACE_EXISTING) for files, so the destination is
 *   checked explicitly first.
 * - There is no copy fallback. Restore data only moves by rename inside the
 *   user data directory, so an interrupted move can never leave a half copy.
 * - Transient Windows sharing violations (antivirus, indexer, backup agents)
 *   are retried a bounded number of times and then surfaced, never ignored.
 * - Nothing in this module deletes managed data. The only removal is of a
 *   temporary file this module created itself during an atomic write.
 */

export type EntryKind = 'absent' | 'file' | 'directory' | 'reparse' | 'other';

export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [
  50, 100, 200, 400, 800,
];
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface FilesystemOptions {
  rename?: (from: string, to: string) => Promise<void>;
  retryDelaysMs?: readonly number[];
}

export class TransientFilesystemError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TransientFilesystemError';
  }
}

export class DestinationOccupiedError extends Error {
  constructor(readonly destination: string) {
    super(`Refusing to replace existing path: ${destination}`);
    this.name = 'DestinationOccupiedError';
  }
}

export const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;

export const inspectEntry = async (target: string): Promise<EntryKind> => {
  try {
    const stats = await lstat(target);
    if (stats.isSymbolicLink()) {
      return 'reparse';
    }
    if (stats.isFile()) {
      return 'file';
    }
    if (stats.isDirectory()) {
      return 'directory';
    }
    return 'other';
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return 'absent';
    }
    throw error;
  }
};

/** Creates a single directory level, refusing links and non-directories. */
export const ensureDirectory = async (target: string): Promise<void> => {
  const kind = await inspectEntry(target);
  if (kind === 'directory') {
    return;
  }
  if (kind !== 'absent') {
    throw new Error(`Expected a real directory at ${target} but found ${kind}`);
  }
  try {
    await mkdir(target);
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
  }
  if ((await inspectEntry(target)) !== 'directory') {
    throw new Error(`Unable to create a real directory at ${target}`);
  }
};

export const fileFingerprint = async (
  target: string,
): Promise<FileFingerprint> => {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(target)) {
    const buffer = chunk as Buffer;
    hash.update(buffer);
    size += buffer.length;
  }
  return { kind: 'file', size, sha256: hash.digest('hex') };
};

/**
 * Identifies a directory by its immediate entries (type, name, size). It does
 * not descend into subdirectories; managed image directories are flat.
 */
export const directoryFingerprint = async (
  target: string,
): Promise<DirectoryFingerprint> => {
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const hash = createHash('sha256');
  let totalBytes = 0;
  for (const entry of entries) {
    const stats = await lstat(path.join(target, entry.name));
    const type = stats.isSymbolicLink()
      ? 'l'
      : stats.isFile()
        ? 'f'
        : stats.isDirectory()
          ? 'd'
          : 'o';
    const size = type === 'f' ? stats.size : 0;
    totalBytes += size;
    hash.update(`${type}\0${entry.name}\0${size}\n`, 'utf8');
  }
  return {
    kind: 'directory',
    entryCount: entries.length,
    totalBytes,
    sha256: hash.digest('hex'),
  };
};

export const fingerprintsEqual = (left: Fingerprint, right: Fingerprint) => {
  if (left.kind === 'file' && right.kind === 'file') {
    return left.size === right.size && left.sha256 === right.sha256;
  }
  if (left.kind === 'directory' && right.kind === 'directory') {
    return (
      left.entryCount === right.entryCount &&
      left.totalBytes === right.totalBytes &&
      left.sha256 === right.sha256
    );
  }
  return false;
};

const sleep = (delayMs: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, delayMs));

/**
 * Renames with bounded retries for Windows sharing violations. After each
 * failed attempt the filesystem is re-inspected, because a rename reported as
 * failed may still have taken effect.
 */
export const renameWithRetry = async (
  from: string,
  to: string,
  options: FilesystemOptions = {},
): Promise<void> => {
  const renameImpl = options.rename ?? rename;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (code === undefined || !RETRYABLE_RENAME_CODES.has(code)) {
        throw error;
      }
      if (
        (await inspectEntry(from)) === 'absent' &&
        (await inspectEntry(to)) !== 'absent'
      ) {
        return;
      }
      if (attempt >= delays.length) {
        throw new TransientFilesystemError(
          `Rename stayed blocked (${code}) after ${attempt + 1} attempts: ${from}`,
          { cause: error },
        );
      }
      await sleep(delays[attempt]);
    }
  }
};

/** Moves a file or directory without ever replacing the destination. */
export const moveWithoutReplacing = async (
  from: string,
  to: string,
  options: FilesystemOptions = {},
): Promise<void> => {
  if ((await inspectEntry(to)) !== 'absent') {
    throw new DestinationOccupiedError(to);
  }
  await renameWithRetry(from, to, options);
  await syncDirectory(path.dirname(from));
  await syncDirectory(path.dirname(to));
};

/**
 * Directory fsync makes renames durable on POSIX filesystems. Windows cannot
 * open directory handles through Node's fs API; NTFS journals the metadata of
 * a completed MoveFileEx, so this is a documented no-op there.
 */
export const syncDirectory = async (directory: string): Promise<void> => {
  if (process.platform === 'win32') {
    return;
  }
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(directory, 'r');
    await handle.sync();
  } catch {
    // Best effort: some filesystems reject directory fsync.
  } finally {
    await handle?.close();
  }
};

/**
 * Writes a whole file atomically: exclusive temporary file, fsync, close,
 * rename over the target. Readers see either the old or the new contents.
 */
export const writeFileAtomic = async (
  target: string,
  contents: string | Uint8Array,
  options: FilesystemOptions = {},
): Promise<void> => {
  const temporaryPath = `${target}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, 'wx');
  try {
    if (typeof contents === 'string') {
      await handle.writeFile(contents, 'utf8');
    } else {
      await handle.writeFile(contents);
    }
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temporaryPath, { force: true });
    throw error;
  }
  await handle.close();

  try {
    await renameWithRetry(temporaryPath, target, options);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await syncDirectory(path.dirname(target));
};
