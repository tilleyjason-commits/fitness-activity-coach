/**
 * Offline-first queue for workout saves.
 *
 * When save_workout fails (network / transient), the snapshot is persisted to
 * localStorage and replayed later. Ownership is always auth.uid() on the server
 * via the RPC — queued payloads never include a client-supplied user id.
 *
 * The queue is namespaced per signed-in user: a shared browser can have more
 * than one account sign in across a session, and a snapshot queued while
 * offline as user A must never be flushed (and re-attributed) under user B's
 * session after an account switch. Each item also carries its own `userId` so
 * a flush defensively refuses to replay anything that doesn't match the
 * caller's current user, quarantining it instead.
 */

import type { WorkoutState } from './types';
import { withWriteLock } from './offline-write-lock';
import { DeviceStorageError } from './user-errors';

const QUEUE_KEY_PREFIX = 'fac-workout-offline-queue-v1';
const LEGACY_QUEUE_KEY = 'fac-workout-offline-queue-v1';
const QUARANTINE_KEY = 'fac-workout-offline-queue-quarantine-v1';

let legacyMigrated = false;

export interface QueuedWorkoutSave {
  id: string;
  userId: string;
  enqueuedAt: string;
  snapshot: WorkoutState;
  lastError?: string;
  attempts: number;
}

function queueKeyFor(userId: string): string {
  return `${QUEUE_KEY_PREFIX}:${userId}`;
}

function readRaw(key: string): QueuedWorkoutSave[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as QueuedWorkoutSave[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRaw(key: string, items: QueuedWorkoutSave[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(items));
  } catch (cause) {
    throw new DeviceStorageError({ cause });
  }
}

function quarantine(items: QueuedWorkoutSave[]): void {
  if (items.length === 0) return;
  const existing = readRaw(QUARANTINE_KEY);
  writeRaw(QUARANTINE_KEY, [...existing, ...items]);
}

/**
 * One-time sweep of the pre-namespacing global queue key. These items predate
 * per-user isolation, so we cannot safely attribute them to whichever user
 * happens to be signed in first after upgrade — quarantine them instead of
 * silently adopting or discarding them.
 */
function migrateLegacyQueueOnce(): void {
  if (legacyMigrated) return;
  legacyMigrated = true;
  try {
    const raw = localStorage.getItem(LEGACY_QUEUE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      // Legacy items lack userId; tag them so quarantine review can spot them.
      const tagged = (parsed as Array<Partial<QueuedWorkoutSave>>).map((item) => ({
        id: item.id ?? `legacy-${Date.now()}`,
        userId: item.userId ?? 'unknown-legacy',
        enqueuedAt: item.enqueuedAt ?? new Date().toISOString(),
        snapshot: item.snapshot as WorkoutState,
        lastError: item.lastError,
        attempts: item.attempts ?? 0,
      }));
      quarantine(tagged);
    }
  } catch {
    // Malformed legacy payload — drop it rather than block startup.
  } finally {
    localStorage.removeItem(LEGACY_QUEUE_KEY);
  }
}

function readQueue(userId: string): QueuedWorkoutSave[] {
  migrateLegacyQueueOnce();
  return readRaw(queueKeyFor(userId));
}

function writeQueue(userId: string, items: QueuedWorkoutSave[]): void {
  writeRaw(queueKeyFor(userId), items);
}

export function getPendingWorkoutSaves(userId: string): QueuedWorkoutSave[] {
  return readQueue(userId);
}

export function hasPendingWorkoutSaves(userId: string): boolean {
  return readQueue(userId).length > 0;
}

/** Enqueue (or replace same-date) a failed workout snapshot for this user. */
export function enqueueWorkoutSave(
  userId: string,
  snapshot: WorkoutState,
  errorMessage?: string,
): void {
  const queue = readQueue(userId).filter((item) => item.snapshot.date !== snapshot.date);
  queue.push({
    id: `${snapshot.date}-${Date.now()}`,
    userId,
    enqueuedAt: new Date().toISOString(),
    snapshot,
    lastError: errorMessage,
    attempts: 0,
  });
  writeQueue(userId, queue);
}

/** Quarantine (not delete) a user's pending queue, e.g. on sign-out. */
export function quarantineWorkoutSaveQueue(userId: string): void {
  const queue = readQueue(userId);
  if (queue.length === 0) return;
  quarantine(queue);
  writeQueue(userId, []);
}

export function clearWorkoutSaveQueue(userId: string): void {
  writeQueue(userId, []);
}

/**
 * Drop the queued snapshot for a date. Called when a live save for that date
 * succeeds (the queued snapshot is now older than what the server has) and
 * when the workout is finished, so a later flush cannot write stale state or
 * recreate an active workout for a day that is already completed.
 */
export function dequeueWorkoutSave(userId: string, date: string): void {
  const queue = readQueue(userId);
  const next = queue.filter((item) => item.snapshot.date !== date);
  if (next.length !== queue.length) writeQueue(userId, next);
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

function dateLockKey(userId: string, date: string): string {
  return `workout:${userId}:${date}`;
}

function sameSnapshot(a: WorkoutState, b: WorkoutState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function queuedForDate(userId: string, date: string): QueuedWorkoutSave | undefined {
  return readQueue(userId).find((item) => item.userId === userId && item.snapshot.date === date);
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

const MAX_SAME_DAY_DRAIN = 32;

async function flushDateWhileLocked(
  userId: string,
  date: string,
  save: (snapshot: WorkoutState) => Promise<void>,
): Promise<{ flushed: number; error: string | null }> {
  let flushed = 0;
  for (let attempt = 0; attempt < MAX_SAME_DAY_DRAIN; attempt += 1) {
    const current = queuedForDate(userId, date);
    if (!current) return { flushed, error: null };
    const sentId = current.id;
    const sent = current.snapshot;
    try {
      await save(sent);
    } catch (error) {
      const message = errorText(error, 'Offline sync failed');
      const after = readQueue(userId).find((item) => item.id === sentId);
      if (after && sameSnapshot(after.snapshot, sent)) recordFailure(userId, sentId, message);
      return { flushed, error: message };
    }
    const after = readQueue(userId).find((item) => item.id === sentId);
    if (after && sameSnapshot(after.snapshot, sent)) {
      removeById(userId, sentId);
      return { flushed: flushed + 1, error: null };
    }
    flushed += 1;
  }
  return { flushed, error: null };
}

/**
 * Run `task` only when no save for this user and date is in flight in this
 * browser context. Finish uses this so a stale flush cannot land after the
 * workout is completed. Other tabs and devices are not covered.
 */
export function runExclusiveWorkoutDate<T>(
  userId: string,
  date: string,
  task: () => Promise<T>,
): Promise<T> {
  return withWriteLock(dateLockKey(userId, date), task);
}

/**
 * Write a snapshot after any in-flight save for this date, without queueing a
 * failure. Explicit start uses this so a stale flush cannot land afterwards,
 * while a failed start still surfaces instead of being replayed later.
 */
export async function saveWorkoutAheadOfQueue(
  userId: string,
  snapshot: WorkoutState,
  save: (snapshot: WorkoutState) => Promise<void>,
): Promise<void> {
  await withWriteLock(dateLockKey(userId, snapshot.date), async () => {
    const before = queuedForDate(userId, snapshot.date);
    await save(snapshot);
    const after = queuedForDate(userId, snapshot.date);
    if (
      !after ||
      (before != null && after.id === before.id && sameSnapshot(after.snapshot, before.snapshot))
    ) {
      dequeueWorkoutSave(userId, snapshot.date);
    }
    await flushDateWhileLocked(userId, snapshot.date, save);
  });
}

/**
 * Attempt every pending save for this user with the provided saver. The saver
 * must bind the initiating account; this queue does not attach a session
 * token. A save that refuses the current session leaves that snapshot pending.
 * A successful attempt removes only the snapshot it sent. A newer snapshot
 * queued during the save stays and is written before this flush returns,
 * unless the save fails. Failures stay queued. Mismatched userIds are
 * quarantined instead of replayed.
 */
export async function flushWorkoutSaveQueue(
  userId: string,
  save: (snapshot: WorkoutState) => Promise<void>,
): Promise<{ flushed: number; remaining: number; lastError: string | null }> {
  const queue = readQueue(userId);
  if (queue.length === 0) return { flushed: 0, remaining: 0, lastError: null };

  const mismatched = queue.filter((item) => item.userId !== userId);
  if (mismatched.length > 0) {
    quarantine(mismatched);
  }

  const owned = queue.filter((item) => item.userId === userId);
  const seenDates = new Set<string>();
  let flushed = 0;
  let lastError: string | null = null;

  for (const item of owned) {
    const date = item.snapshot.date;
    if (seenDates.has(date)) continue;
    seenDates.add(date);
    const result = await withWriteLock(dateLockKey(userId, date), () =>
      flushDateWhileLocked(userId, date, save),
    );
    flushed += result.flushed;
    if (result.error) lastError = result.error;
  }

  return { flushed, remaining: readQueue(userId).length, lastError };
}

/**
 * Try a live save first; on failure, queue for later replay and rethrow so the
 * autosave controller can surface the error + retry affordance. A snapshot
 * queued while this save is in flight is not deleted by the success ack and
 * is written before the date lock is released.
 */
export async function saveWorkoutWithOfflineQueue(
  userId: string,
  snapshot: WorkoutState,
  save: (snapshot: WorkoutState) => Promise<void>,
): Promise<void> {
  await withWriteLock(dateLockKey(userId, snapshot.date), async () => {
    const before = queuedForDate(userId, snapshot.date);
    try {
      await save(snapshot);
      const after = queuedForDate(userId, snapshot.date);
      if (
        after &&
        after.id === before?.id &&
        before &&
        sameSnapshot(after.snapshot, before.snapshot)
      ) {
        dequeueWorkoutSave(userId, snapshot.date);
      }
      await flushDateWhileLocked(userId, snapshot.date, save);
    } catch (error) {
      const after = queuedForDate(userId, snapshot.date);
      const replacedDuringFlight =
        after != null &&
        (after.id !== before?.id || !before || !sameSnapshot(after.snapshot, before.snapshot));
      if (!replacedDuringFlight) {
        enqueueWorkoutSave(userId, snapshot, errorText(error, 'Workout save failed'));
      }
      throw error;
    }
  });
  if (hasPendingWorkoutSaves(userId)) {
    void flushWorkoutSaveQueue(userId, save);
  }
}
