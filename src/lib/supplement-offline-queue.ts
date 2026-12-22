/**
 * Offline-first queue for supplement taken/untaken toggles (set_supplement_taken RPC).
 * Mirrors meal-offline-queue.ts / daily-log-offline-queue.ts:
 * - namespaced per user id
 * - mismatched userId entries quarantined instead of replayed
 * - left in place on sign-out (per-user key isolates accounts)
 * - keyed by (date, supplementId): latest toggle wins
 * - flush re-reads the queue before each item and removes by id
 * - serialized per (userId, date, supplementId) via offline-write-lock
 */

import { withWriteLock } from './offline-write-lock';
import { DeviceStorageError, classifySaveError, rejectReasonFor, type RejectReason } from './user-errors';

const QUEUE_KEY_PREFIX = 'fac-supplement-offline-queue-v1';
const QUARANTINE_KEY = 'fac-supplement-offline-queue-quarantine-v1';

let idSeq = 0;

export interface QueuedSupplementToggle {
  id: string;
  userId: string;
  date: string;
  supplementId: string;
  taken: boolean;
  enqueuedAt: string;
  lastError?: string;
  attempts: number;
  /**
   * 'rejected' when the server answered and refused the change. Rejected items
   * stay on the device but are only retried by an explicit user Retry.
   * Missing (older entries) means pending.
   */
  status?: 'pending' | 'rejected';
  /** Sanitized reason code for a rejected item; never raw server text. */
  rejectReason?: RejectReason;
}

export interface SupplementFlushOptions {
  /** The one rejected toggle the user explicitly asked to retry. */
  retryRejected?: { date: string; supplementId: string };
}

/** Queue fields recording why the last attempt failed. */
function failureFields(error: unknown, fallback: string) {
  const kind = classifySaveError(error);
  return {
    lastError: error instanceof Error ? error.message : fallback,
    status: kind === 'rejected' ? ('rejected' as const) : ('pending' as const),
    rejectReason: kind === 'rejected' ? rejectReasonFor(error) : undefined,
  };
}

export function isRejectedSupplementToggle(item: QueuedSupplementToggle): boolean {
  return item.status === 'rejected';
}

function queueKeyFor(userId: string): string {
  return `${QUEUE_KEY_PREFIX}:${userId}`;
}

function readRaw(key: string): QueuedSupplementToggle[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as QueuedSupplementToggle[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRaw(key: string, items: QueuedSupplementToggle[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(items));
  } catch (cause) {
    throw new DeviceStorageError({ cause });
  }
}

function quarantine(items: QueuedSupplementToggle[]): void {
  if (items.length === 0) return;
  writeRaw(QUARANTINE_KEY, [...readRaw(QUARANTINE_KEY), ...items]);
}

function readQueue(userId: string): QueuedSupplementToggle[] {
  return readRaw(queueKeyFor(userId));
}

function writeQueue(userId: string, items: QueuedSupplementToggle[]): void {
  writeRaw(queueKeyFor(userId), items);
}

export function getPendingSupplementToggles(userId: string): QueuedSupplementToggle[] {
  return readQueue(userId);
}

export function hasPendingSupplementToggles(userId: string): boolean {
  return readQueue(userId).length > 0;
}

/** Enqueue (or replace) the latest taken/untaken state for (date, supplementId). */
export function enqueueSupplementToggle(
  userId: string,
  date: string,
  supplementId: string,
  taken: boolean,
  errorMessage?: string,
  failure?: Pick<QueuedSupplementToggle, 'status' | 'rejectReason'>,
): QueuedSupplementToggle {
  const queue = readQueue(userId).filter(
    (item) => !(item.date === date && item.supplementId === supplementId),
  );
  const entry: QueuedSupplementToggle = {
    id: `${date}-${supplementId}-${Date.now()}-${++idSeq}`,
    userId,
    date,
    supplementId,
    taken,
    enqueuedAt: new Date().toISOString(),
    lastError: errorMessage,
    attempts: 0,
    ...(failure?.status === 'rejected'
      ? { status: 'rejected' as const, rejectReason: failure.rejectReason ?? 'server' }
      : {}),
  };
  queue.push(entry);
  writeQueue(userId, queue);
  return entry;
}

export function dequeueSupplementToggle(
  userId: string,
  date: string,
  supplementId: string,
): void {
  const queue = readQueue(userId);
  const next = queue.filter(
    (item) => !(item.date === date && item.supplementId === supplementId),
  );
  if (next.length !== queue.length) writeQueue(userId, next);
}

export function quarantineSupplementToggleQueue(userId: string): void {
  const queue = readQueue(userId);
  if (queue.length === 0) return;
  quarantine(queue);
  writeQueue(userId, []);
}

export function clearSupplementToggleQueue(userId: string): void {
  writeQueue(userId, []);
}

function removeById(userId: string, id: string): void {
  writeQueue(
    userId,
    readQueue(userId).filter((item) => item.id !== id),
  );
}

/**
 * Discard one queued toggle by id (the user chose to drop a change the server
 * rejected). Other queued toggles are untouched.
 */
export function discardQueuedSupplementToggle(userId: string, id: string): void {
  removeById(userId, id);
}

function recordFailure(userId: string, id: string, error: unknown, fallback: string): void {
  const fields = failureFields(error, fallback);
  writeQueue(
    userId,
    readQueue(userId).map((item) => {
      if (item.id !== id) return item;
      const next: QueuedSupplementToggle = { ...item, attempts: item.attempts + 1, ...fields };
      if (!fields.rejectReason) delete next.rejectReason;
      return next;
    }),
  );
}

function toggleLockKey(userId: string, date: string, supplementId: string): string {
  return `supplement:${userId}:${date}:${supplementId}`;
}

/**
 * Run `task` only when no save for this toggle is in flight in this browser
 * context (used by Discard so an in-flight attempt can't land afterwards).
 */
export function runExclusiveSupplementToggle<T>(
  userId: string,
  date: string,
  supplementId: string,
  task: () => Promise<T>,
): Promise<T> {
  return withWriteLock(toggleLockKey(userId, date, supplementId), task);
}

function queuedForKey(
  userId: string,
  date: string,
  supplementId: string,
): QueuedSupplementToggle | undefined {
  return readQueue(userId).find(
    (item) =>
      item.userId === userId && item.date === date && item.supplementId === supplementId,
  );
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

const MAX_SAME_KEY_DRAIN = 32;

async function flushKeyWhileLocked(
  userId: string,
  date: string,
  supplementId: string,
  save: (supplementId: string, date: string, taken: boolean) => Promise<void>,
  allowRejected = false,
): Promise<{ flushed: number; error: string | null }> {
  let flushed = 0;
  // A rejected toggle is only sent again on an explicit user Retry, once.
  let retryRejected = allowRejected;
  for (let attempt = 0; attempt < MAX_SAME_KEY_DRAIN; attempt += 1) {
    const current = queuedForKey(userId, date, supplementId);
    if (!current) return { flushed, error: null };
    if (isRejectedSupplementToggle(current) && !retryRejected) return { flushed, error: null };
    retryRejected = false;
    const sentId = current.id;
    const sentTaken = current.taken;
    try {
      await save(current.supplementId, current.date, sentTaken);
    } catch (error) {
      const message = errorText(error, 'Offline sync failed');
      const after = readQueue(userId).find((item) => item.id === sentId);
      if (after && after.taken === sentTaken) {
        recordFailure(userId, sentId, error, 'Offline sync failed');
      }
      return { flushed, error: message };
    }
    const after = readQueue(userId).find((item) => item.id === sentId);
    if (after && after.taken === sentTaken) {
      removeById(userId, sentId);
      return { flushed: flushed + 1, error: null };
    }
    flushed += 1;
  }
  return { flushed, error: null };
}

/**
 * Attempt every pending supplement toggle for this user. Re-reads the queue
 * before each item and removes only the sent revision by id. A newer toggle
 * queued while a write is in flight stays and is written before the lock
 * releases, unless the save fails. Mismatched userIds are quarantined.
 * Toggles the server rejected are skipped unless `options.retryRejected`
 * names that toggle (an explicit user Retry).
 */
export async function flushSupplementToggleQueue(
  userId: string,
  save: (supplementId: string, date: string, taken: boolean) => Promise<void>,
  options: SupplementFlushOptions = {},
): Promise<{
  flushed: number;
  remaining: number;
  flushedDates: string[];
  lastError: string | null;
}> {
  const queue = readQueue(userId);
  if (queue.length === 0) {
    return { flushed: 0, remaining: 0, flushedDates: [], lastError: null };
  }

  const mismatched = queue.filter((item) => item.userId !== userId);
  if (mismatched.length > 0) {
    quarantine(mismatched);
    writeQueue(
      userId,
      queue.filter((item) => item.userId === userId),
    );
  }

  const owned = queue.filter((item) => item.userId === userId);
  const seen = new Set<string>();
  const flushedDates = new Set<string>();
  let flushed = 0;
  let lastError: string | null = null;

  for (const item of owned) {
    const key = `${item.date}:${item.supplementId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const allowRejected =
      options.retryRejected?.date === item.date &&
      options.retryRejected.supplementId === item.supplementId;
    const result = await withWriteLock(toggleLockKey(userId, item.date, item.supplementId), () =>
      flushKeyWhileLocked(userId, item.date, item.supplementId, save, allowRejected),
    );
    flushed += result.flushed;
    if (result.flushed > 0) flushedDates.add(item.date);
    if (result.error) lastError = result.error;
  }

  return {
    flushed,
    remaining: readQueue(userId).length,
    flushedDates: [...flushedDates],
    lastError,
  };
}

/**
 * Try a live toggle first; on failure, queue for later replay and rethrow.
 * Serialized per (userId, date, supplementId) so a newer toggle cannot be
 * clobbered by an older in-flight attempt's success or failure.
 */
export async function saveSupplementToggleWithOfflineQueue(
  userId: string,
  date: string,
  supplementId: string,
  taken: boolean,
  save: (supplementId: string, date: string, taken: boolean) => Promise<void>,
): Promise<void> {
  await withWriteLock(toggleLockKey(userId, date, supplementId), async () => {
    const before = queuedForKey(userId, date, supplementId);
    try {
      await save(supplementId, date, taken);
      const after = queuedForKey(userId, date, supplementId);
      if (after && before && after.id === before.id && after.taken === before.taken) {
        dequeueSupplementToggle(userId, date, supplementId);
      }
      await flushKeyWhileLocked(userId, date, supplementId, save);
    } catch (error) {
      const after = queuedForKey(userId, date, supplementId);
      const replacedDuringFlight =
        after != null &&
        (!before || after.id !== before.id || after.taken !== before.taken);
      if (!replacedDuringFlight) {
        const fields = failureFields(error, 'Supplement save failed');
        enqueueSupplementToggle(userId, date, supplementId, taken, fields.lastError, fields);
      }
      throw error;
    }
  });
  // Other queued toggles are drained by the caller's flush (the hook), which
  // also refreshes their pending notices when it finishes.
}

/** Overlay pending queued toggles for `date` onto a server taken-id set. */
export function applyQueuedSupplementToggles(
  serverTakenIds: ReadonlySet<string>,
  pending: readonly QueuedSupplementToggle[],
  date: string,
): Set<string> {
  const next = new Set(serverTakenIds);
  for (const item of pending) {
    if (item.date !== date) continue;
    if (item.taken) next.add(item.supplementId);
    else next.delete(item.supplementId);
  }
  return next;
}
