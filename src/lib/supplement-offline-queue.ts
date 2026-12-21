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
  if (items.length === 0) {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, JSON.stringify(items));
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

function recordFailure(userId: string, id: string, lastError: string): void {
  writeQueue(
    userId,
    readQueue(userId).map((item) =>
      item.id === id ? { ...item, attempts: item.attempts + 1, lastError } : item,
    ),
  );
}

function toggleLockKey(userId: string, date: string, supplementId: string): string {
  return `supplement:${userId}:${date}:${supplementId}`;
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
): Promise<{ flushed: number; error: string | null }> {
  let flushed = 0;
  for (let attempt = 0; attempt < MAX_SAME_KEY_DRAIN; attempt += 1) {
    const current = queuedForKey(userId, date, supplementId);
    if (!current) return { flushed, error: null };
    const sentId = current.id;
    const sentTaken = current.taken;
    try {
      await save(current.supplementId, current.date, sentTaken);
    } catch (error) {
      const message = errorText(error, 'Offline sync failed');
      const after = readQueue(userId).find((item) => item.id === sentId);
      if (after && after.taken === sentTaken) recordFailure(userId, sentId, message);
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
 */
export async function flushSupplementToggleQueue(
  userId: string,
  save: (supplementId: string, date: string, taken: boolean) => Promise<void>,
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
    const result = await withWriteLock(toggleLockKey(userId, item.date, item.supplementId), () =>
      flushKeyWhileLocked(userId, item.date, item.supplementId, save),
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
        enqueueSupplementToggle(
          userId,
          date,
          supplementId,
          taken,
          errorText(error, 'Supplement save failed'),
        );
      }
      throw error;
    }
  });
  if (hasPendingSupplementToggles(userId)) {
    void flushSupplementToggleQueue(userId, save);
  }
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
