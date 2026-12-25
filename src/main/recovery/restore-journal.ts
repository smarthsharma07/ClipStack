import { createHash } from 'node:crypto';
import { CURRENT_SCHEMA_VERSION } from '../clipboard/persistent-clipboard-store';
import {
  BUNDLE_MANIFEST_VERSION,
  FORWARD_STATES,
  isPreserveStep,
  isRestoreState,
  RESTORE_FAILURE_CODES,
  RESTORE_JOURNAL_VERSION,
  RESTORE_STEP_IDS,
  RESTORE_STEP_STATUSES,
  stepFingerprintKind,
} from './restore-types';
import type {
  BundleManifest,
  DirectoryFingerprint,
  FileFingerprint,
  Fingerprint,
  RestoreFailure,
  RestoreJournal,
  RestoreState,
  RestoreStep,
  RestoreStepId,
  RestoreStepStatus,
} from './restore-types';

/**
 * The journal and the bundle manifest are treated as untrusted input: anything
 * able to write to the user data directory can edit them. Defences:
 *
 * - Hard size limits and fatal UTF-8 decoding before JSON parsing.
 * - Exact key sets at every level (no extra keys, so no `__proto__` tricks).
 * - Every scalar is type, range and pattern checked.
 * - The journal contains no filesystem paths at all. Paths are derived in code
 *   from fixed names plus a validated lowercase UUID, so a forged journal
 *   cannot direct the coordinator outside its own directories.
 * - Cross-field consistency (step order, state vs. step statuses) is verified.
 * - A SHA-256 checksum over the canonical body detects torn or accidental
 *   corruption. It is not an authenticity proof; safety does not depend on it
 *   because every action is additionally gated by filesystem fingerprints.
 */

export const MAX_JOURNAL_BYTES = 64 * 1024;
export const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_FAILURE_MESSAGE_LENGTH = 1000;
const MAX_ENTRY_COUNT = 10_000_000;

const OPERATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export class UntrustedDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UntrustedDataError';
  }
}

export const isOperationId = (value: unknown): value is string =>
  typeof value === 'string' && OPERATION_ID_PATTERN.test(value);

const fail = (message: string): never => {
  throw new UntrustedDataError(message);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const expectRecord = (
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> => {
  if (!isRecord(value)) {
    return fail(`${label} must be an object`);
  }
  const actual = Object.keys(value);
  if (
    actual.length !== keys.length ||
    keys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))
  ) {
    return fail(`${label} has unexpected or missing fields`);
  }
  return value;
};

const expectSafeInteger = (
  value: unknown,
  min: number,
  max: number,
  label: string,
): number => {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    return fail(`${label} is out of range`);
  }
  return value;
};

const expectPattern = (
  value: unknown,
  pattern: RegExp,
  label: string,
): string => {
  if (typeof value !== 'string' || !pattern.test(value)) {
    return fail(`${label} is malformed`);
  }
  return value;
};

const expectTimestamp = (value: unknown, label: string): string => {
  const text = expectPattern(value, TIMESTAMP_PATTERN, label);
  const time = Date.parse(text);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== text) {
    return fail(`${label} is not a valid timestamp`);
  }
  return text;
};

const expectOneOf = <T extends string>(
  value: unknown,
  options: readonly T[],
  label: string,
): T => {
  if (
    typeof value !== 'string' ||
    !(options as readonly string[]).includes(value)
  ) {
    return fail(`${label} is not recognised`);
  }
  return value as T;
};

const parseFileFingerprint = (
  value: unknown,
  label: string,
): FileFingerprint => {
  const record = expectRecord(value, ['kind', 'size', 'sha256'], label);
  if (record.kind !== 'file') {
    fail(`${label} must describe a file`);
  }
  return {
    kind: 'file',
    size: expectSafeInteger(record.size, 0, Number.MAX_SAFE_INTEGER, label),
    sha256: expectPattern(record.sha256, SHA256_PATTERN, label),
  };
};

const parseDirectoryFingerprint = (
  value: unknown,
  label: string,
): DirectoryFingerprint => {
  const record = expectRecord(
    value,
    ['kind', 'entryCount', 'totalBytes', 'sha256'],
    label,
  );
  if (record.kind !== 'directory') {
    fail(`${label} must describe a directory`);
  }
  return {
    kind: 'directory',
    entryCount: expectSafeInteger(record.entryCount, 0, MAX_ENTRY_COUNT, label),
    totalBytes: expectSafeInteger(
      record.totalBytes,
      0,
      Number.MAX_SAFE_INTEGER,
      label,
    ),
    sha256: expectPattern(record.sha256, SHA256_PATTERN, label),
  };
};

const parseFingerprint = (
  value: unknown,
  kind: Fingerprint['kind'],
  label: string,
): Fingerprint =>
  kind === 'file'
    ? parseFileFingerprint(value, label)
    : parseDirectoryFingerprint(value, label);

const parseStep = (value: unknown, index: number): RestoreStep => {
  const label = `Journal step ${index}`;
  const record = expectRecord(value, ['id', 'status', 'fingerprint'], label);
  const id = expectOneOf<RestoreStepId>(record.id, RESTORE_STEP_IDS, label);
  return {
    id,
    status: expectOneOf<RestoreStepStatus>(
      record.status,
      RESTORE_STEP_STATUSES,
      label,
    ),
    fingerprint: parseFingerprint(
      record.fingerprint,
      stepFingerprintKind(id),
      label,
    ),
  };
};

const parseFailure = (value: unknown): RestoreFailure | null => {
  if (value === null) {
    return null;
  }
  const record = expectRecord(value, ['code', 'message'], 'Journal failure');
  const message = record.message;
  if (
    typeof message !== 'string' ||
    message.length === 0 ||
    message.length > MAX_FAILURE_MESSAGE_LENGTH
  ) {
    fail('Journal failure message is invalid');
  }
  return {
    code: expectOneOf(record.code, RESTORE_FAILURE_CODES, 'Journal failure'),
    message: message as string,
  };
};

export const createFailure = (
  code: RestoreFailure['code'],
  message: string,
): RestoreFailure => ({
  code,
  message: (message.length === 0 ? code : message).slice(
    0,
    MAX_FAILURE_MESSAGE_LENGTH,
  ),
});

/** Validates the fixed, canonical ordering of a journal's steps. */
export const validateStepStructure = (steps: readonly RestoreStep[]): void => {
  if (steps.length < 2 || steps.length > RESTORE_STEP_IDS.length) {
    fail('Journal has an invalid number of steps');
  }
  let lastIndex = -1;
  for (const step of steps) {
    const index = RESTORE_STEP_IDS.indexOf(step.id);
    if (index <= lastIndex) {
      fail('Journal steps are duplicated or out of order');
    }
    lastIndex = index;
  }
  const ids = new Set(steps.map((step) => step.id));
  if (!ids.has('install-db') || !ids.has('install-images')) {
    fail('Journal must install both a database and an image directory');
  }
  const hasSidecar =
    ids.has('preserve-db-wal') ||
    ids.has('preserve-db-shm') ||
    ids.has('preserve-db-journal');
  if (hasSidecar && !ids.has('preserve-db')) {
    fail('Journal preserves database sidecars without the database');
  }
};

export const countPreserveSteps = (steps: readonly RestoreStep[]): number =>
  steps.filter((step) => isPreserveStep(step.id)).length;

/** The forward state that corresponds to `completed` finished steps. */
export const forwardStateFor = (
  steps: readonly RestoreStep[],
  completed: number,
): RestoreState => {
  const preserveCount = countPreserveSteps(steps);
  if (completed < preserveCount) {
    return 'prepared';
  }
  if (completed === preserveCount) {
    return 'original_data_preserved';
  }
  if (completed === preserveCount + 1) {
    return 'candidate_db_installed';
  }
  return 'candidate_image_dir_installed';
};

const allowedForwardStates = (
  steps: readonly RestoreStep[],
  completed: number,
): RestoreState[] => {
  const state = forwardStateFor(steps, completed);
  return completed === 0 && countPreserveSteps(steps) === 0
    ? ['prepared', state]
    : [state];
};

const validateStateConsistency = (journal: RestoreJournal): void => {
  const statuses = journal.steps.map((step) => step.status);
  const { state } = journal;

  if (FORWARD_STATES.includes(state)) {
    if (journal.failure !== null) {
      fail('A forward journal state cannot carry a failure');
    }
    // Pattern: done* intent? pending*
    let index = 0;
    while (index < statuses.length && statuses[index] === 'done') {
      index += 1;
    }
    const completed = index;
    if (index < statuses.length && statuses[index] === 'intent') {
      index += 1;
    }
    while (index < statuses.length && statuses[index] === 'pending') {
      index += 1;
    }
    if (index !== statuses.length) {
      fail('Journal step statuses do not match a forward state');
    }
    if (!allowedForwardStates(journal.steps, completed).includes(state)) {
      fail('Journal state does not match its completed steps');
    }
    return;
  }

  if (state === 'validation_successful' || state === 'committed') {
    if (journal.failure !== null || statuses.some((s) => s !== 'done')) {
      fail('Journal claims success but steps are incomplete');
    }
    return;
  }

  if (journal.failure === null) {
    fail('Journal rollback or halt state must record a failure');
  }
  if (
    state === 'rolled_back' &&
    statuses.some((s) => s !== 'pending' && s !== 'reverted')
  ) {
    fail('Journal claims rollback but steps remain applied');
  }
  // rolling_back and recovery_required may hold any statuses; the coordinator
  // determines the real position from the filesystem.
};

const canonicalJournalBody = (journal: RestoreJournal) => ({
  version: journal.version,
  operationId: journal.operationId,
  state: journal.state,
  createdAt: journal.createdAt,
  updatedAt: journal.updatedAt,
  keyFingerprint: journal.keyFingerprint,
  schemaVersion: journal.schemaVersion,
  steps: journal.steps.map((step) => ({
    id: step.id,
    status: step.status,
    fingerprint:
      step.fingerprint.kind === 'file'
        ? {
            kind: 'file',
            size: step.fingerprint.size,
            sha256: step.fingerprint.sha256,
          }
        : {
            kind: 'directory',
            entryCount: step.fingerprint.entryCount,
            totalBytes: step.fingerprint.totalBytes,
            sha256: step.fingerprint.sha256,
          },
  })),
  failure:
    journal.failure === null
      ? null
      : { code: journal.failure.code, message: journal.failure.message },
});

const checksumOf = (body: ReturnType<typeof canonicalJournalBody>) =>
  createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');

export const serializeJournal = (journal: RestoreJournal): string => {
  const body = canonicalJournalBody(journal);
  const text = `${JSON.stringify({ ...body, checksum: checksumOf(body) }, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > MAX_JOURNAL_BYTES) {
    throw new Error('Restore journal exceeds its size limit');
  }
  return text;
};

export const parseJournal = (value: unknown): RestoreJournal => {
  const record = expectRecord(
    value,
    [
      'version',
      'operationId',
      'state',
      'createdAt',
      'updatedAt',
      'keyFingerprint',
      'schemaVersion',
      'steps',
      'failure',
      'checksum',
    ],
    'Restore journal',
  );
  if (record.version !== RESTORE_JOURNAL_VERSION) {
    fail('Unsupported restore journal version');
  }
  if (!isOperationId(record.operationId)) {
    fail('Restore journal operation identifier is malformed');
  }
  if (!isRestoreState(record.state)) {
    fail('Restore journal state is not recognised');
  }
  if (!Array.isArray(record.steps)) {
    fail('Restore journal steps must be an array');
  }
  const journal: RestoreJournal = {
    version: RESTORE_JOURNAL_VERSION,
    operationId: record.operationId as string,
    state: record.state as RestoreState,
    createdAt: expectTimestamp(record.createdAt, 'Journal creation time'),
    updatedAt: expectTimestamp(record.updatedAt, 'Journal update time'),
    keyFingerprint: expectPattern(
      record.keyFingerprint,
      SHA256_PATTERN,
      'Journal key fingerprint',
    ),
    schemaVersion: expectSafeInteger(
      record.schemaVersion,
      1,
      CURRENT_SCHEMA_VERSION,
      'Journal schema version',
    ),
    steps: (record.steps as unknown[]).map(parseStep),
    failure: parseFailure(record.failure),
  };
  if (Date.parse(journal.createdAt) > Date.parse(journal.updatedAt)) {
    fail('Journal update time precedes its creation time');
  }
  validateStepStructure(journal.steps);
  validateStateConsistency(journal);
  const checksum = expectPattern(record.checksum, SHA256_PATTERN, 'Checksum');
  if (checksum !== checksumOf(canonicalJournalBody(journal))) {
    fail('Restore journal checksum does not match its contents');
  }
  return journal;
};

const decodeUtf8Json = (bytes: Uint8Array, limit: number, label: string) => {
  if (bytes.byteLength === 0 || bytes.byteLength > limit) {
    return fail(`${label} has an invalid size`);
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      bytes,
    );
  } catch {
    return fail(`${label} is not valid UTF-8`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return fail(`${label} is not valid JSON`);
  }
};

export const decodeJournal = (bytes: Uint8Array): RestoreJournal =>
  parseJournal(decodeUtf8Json(bytes, MAX_JOURNAL_BYTES, 'Restore journal'));

export const parseBundleManifest = (value: unknown): BundleManifest => {
  const record = expectRecord(
    value,
    [
      'version',
      'operationId',
      'keyFingerprint',
      'schemaVersion',
      'database',
      'images',
    ],
    'Bundle manifest',
  );
  if (record.version !== BUNDLE_MANIFEST_VERSION) {
    fail('Unsupported bundle manifest version');
  }
  if (!isOperationId(record.operationId)) {
    fail('Bundle manifest operation identifier is malformed');
  }
  return {
    version: BUNDLE_MANIFEST_VERSION,
    operationId: record.operationId as string,
    keyFingerprint: expectPattern(
      record.keyFingerprint,
      SHA256_PATTERN,
      'Bundle key fingerprint',
    ),
    schemaVersion: expectSafeInteger(
      record.schemaVersion,
      1,
      CURRENT_SCHEMA_VERSION,
      'Bundle schema version',
    ),
    database: parseFileFingerprint(record.database, 'Bundle database'),
    images: parseDirectoryFingerprint(record.images, 'Bundle images'),
  };
};

export const decodeBundleManifest = (bytes: Uint8Array): BundleManifest =>
  parseBundleManifest(
    decodeUtf8Json(bytes, MAX_MANIFEST_BYTES, 'Bundle manifest'),
  );
