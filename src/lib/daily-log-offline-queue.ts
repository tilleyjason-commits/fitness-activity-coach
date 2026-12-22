/**
 * Offline-first queue for daily_logs patch saves — the write path behind
 * useDailyLog's save(), used by sleep, nutrition, subjective, weight, and
 * manual training logging. Mirrors workout-offline-queue.ts: namespaced per
 * user id, tamper/mismatch entries quarantined instead of replayed,
 * quarantined (not deleted) on sign-out.
 *
 * Patches for the same date are merged, not replaced, while queued: two
 * different pages (e.g. sleep then nutrition) can each patch the same day
 * offline, and losing an earlier page's fields to the last save would drop
 * real user data.
 */

import type { DailyLog } from './types';
import { withWriteLock } from './offline-write-lock';
import { DeviceStorageError, classifySaveError, type SaveFailureKind } from './user-errors';

const QUEUE_KEY_PREFIX = 'fac-daily-log-offline-queue-v1';
const QUARANTINE_KEY = 'fac-daily-log-offline-queue-quarantine-v1';

export interface QueuedDailyLogSave {
  id: string;
  userId: string;
  date: string;
  patch: Partial<DailyLog>;
  enqueuedAt: string;
  lastError?: string;
  attempts: number;
  /**
   * How the last attempt failed. Only drives the notice copy: this queue
   * still replays every item automatically, rejected or not. Missing on items
   * written by older builds and on items queued without an attempt.
   */
  lastFailureKind?: SaveFailureKind;
}

function queueKeyFor(userId: string): string {
  return `${QUEUE_KEY_PREFIX}:${userId}`;
}

function readRaw(key: string): QueuedDailyLogSave[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as QueuedDailyLogSave[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRaw(key: string, items: QueuedDailyLogSave[]): void {
  try {
    if (items.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(items));
  } catch (cause) {
    throw new DeviceStorageError({ cause });
  }
}

function quarantine(items: QueuedDailyLogSave[]): void {
  if (items.length === 0) return;
  writeRaw(QUARANTINE_KEY, [...readRaw(QUARANTINE_KEY), ...items]);
}

function readQueue(userId: string): QueuedDailyLogSave[] {
  return readRaw(queueKeyFor(userId));
}

function writeQueue(userId: string, items: QueuedDailyLogSave[]): void {
  writeRaw(queueKeyFor(userId), items);
}

/**
 * In-memory per-field revisions for this realm. A field queued while a save
 * of that field is in flight gets a newer revision and must not be acked by
 * the older attempt. Not persisted: a reload has no in-flight save left.
 */
const fieldRevisions = new Map<string, Map<string, number>>();

function revisionKey(userId: string, date: string): string {
  return `${userId}\0${date}`;
}

function dateLockKey(userId: string, date: string): string {
  return `daily-log:${userId}:${date}`;
}

function fieldRevision(userId: string, date: string, field: string): number {
  return fieldRevisions.get(revisionKey(userId, date))?.get(field) ?? 0;
}

function bumpFieldRevisions(userId: string, date: string, fields: string[]): void {
  if (fields.length === 0) return;
  const key = revisionKey(userId, date);
  let revisions = fieldRevisions.get(key);
  if (!revisions) {
    revisions = new Map();
    fieldRevisions.set(key, revisions);
  }
  let max = 0;
  for (const value of revisions.values()) max = Math.max(max, value);
  const next = max + 1;
  for (const field of fields) revisions.set(field, next);
}

function captureFieldRevisions(
  userId: string,
  date: string,
  fields: string[],
): Record<string, number> {
  const captured: Record<string, number> = {};
  for (const field of fields) captured[field] = fieldRevision(userId, date, field);
  return captured;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function getPendingDailyLogSaves(userId: string): QueuedDailyLogSave[] {
  return readQueue(userId);
}

export function hasPendingDailyLogSaves(userId: string): boolean {
  return readQueue(userId).length > 0;
}

/** Enqueue a patch, merging onto any already-queued patch for the same date. */
export function enqueueDailyLogSave(
  userId: string,
  date: string,
  patch: Partial<DailyLog>,
  errorMessage?: string,
  failureKind?: SaveFailureKind,
): void {
  bumpFieldRevisions(userId, date, Object.keys(patch));
  const queue = readQueue(userId);
  const idx = queue.findIndex((item) => item.date === date);
  if (idx === -1) {
    queue.push({
      id: `${date}-${Date.now()}`,
      userId,
      date,
      patch,
      enqueuedAt: new Date().toISOString(),
      lastError: errorMessage,
      attempts: 0,
      ...(failureKind ? { lastFailureKind: failureKind } : {}),
    });
  } else {
    const merged: QueuedDailyLogSave = {
      ...queue[idx],
      patch: { ...queue[idx].patch, ...patch },
      lastError: errorMessage,
    };
    if (failureKind) merged.lastFailureKind = failureKind;
    else delete merged.lastFailureKind;
    queue[idx] = merged;
  }
  writeQueue(userId, queue);
}

/** Quarantine (not delete) a user's pending queue, e.g. on sign-out. */
export function quarantineDailyLogSaveQueue(userId: string): void {
  const queue = readQueue(userId);
  if (queue.length === 0) return;
  quarantine(queue);
  writeQueue(userId, []);
}

export function clearDailyLogSaveQueue(userId: string): void {
  writeQueue(userId, []);
}

/**
 * A live save just wrote `patch` for `date`. Remove those fields from any
 * queued patch for the same date (they are now older than the server copy)
 * and drop the queue item if nothing is left. Fields the live save did not
 * touch stay queued: they are still unsaved.
 */
export function supersedeDailyLogSave(
  userId: string,
  date: string,
  patch: Partial<DailyLog>,
): void {
  const queue = readQueue(userId);
  const written = new Set(Object.keys(patch));
  let changed = false;
  const next: QueuedDailyLogSave[] = [];
  for (const item of queue) {
    if (item.date !== date) {
      next.push(item);
      continue;
    }
    const kept = Object.fromEntries(
      Object.entries(item.patch).filter(([key]) => !written.has(key)),
    ) as Partial<DailyLog>;
    if (Object.keys(kept).length !== Object.keys(item.patch).length) changed = true;
    if (Object.keys(kept).length > 0) next.push({ ...item, patch: kept });
  }
  if (changed) writeQueue(userId, next);
}

function recordFailure(
  userId: string,
  id: string,
  lastError: string,
  failureKind: SaveFailureKind,
): void {
  writeQueue(
    userId,
    readQueue(userId).map((item) =>
      item.id === id
        ? { ...item, attempts: item.attempts + 1, lastError, lastFailureKind: failureKind }
        : item,
    ),
  );
}

/**
 * Drop queued fields whose revision is still the one this attempt sent.
 * A field merged in during the save has a newer revision and stays queued.
 * Untouched fields stay queued. This is field-wise supersession, not a
 * whole-item ack.
 */
function acknowledgeSentFields(
  userId: string,
  date: string,
  sentPatch: Partial<DailyLog>,
  sentRevisions: Record<string, number>,
): void {
  const queue = readQueue(userId);
  let changed = false;
  const next: QueuedDailyLogSave[] = [];
  for (const item of queue) {
    if (item.date !== date) {
      next.push(item);
      continue;
    }
    const kept = Object.fromEntries(
      Object.entries(item.patch).filter(([key]) => {
        if (!Object.prototype.hasOwnProperty.call(sentPatch, key)) return true;
        return fieldRevision(userId, date, key) !== sentRevisions[key];
      }),
    ) as Partial<DailyLog>;
    if (Object.keys(kept).length !== Object.keys(item.patch).length) changed = true;
    if (Object.keys(kept).length > 0) next.push({ ...item, patch: kept });
  }
  if (changed) writeQueue(userId, next);
}

/**
 * Queue only the failed attempt's fields that nobody edited while it was in
 * flight. A newer value, or a newer successful save that already cleared the
 * field, must not be replaced by this stale failure.
 */
function enqueueFailedAttempt(
  userId: string,
  date: string,
  patch: Partial<DailyLog>,
  sentRevisions: Record<string, number>,
  message: string,
  failureKind: SaveFailureKind,
): void {
  const safe: Partial<DailyLog> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (fieldRevision(userId, date, key) === (sentRevisions[key] ?? 0)) {
      Object.assign(safe, { [key]: value });
    }
  }
  if (Object.keys(safe).length === 0) return;
  enqueueDailyLogSave(userId, date, safe, message, failureKind);
}

const MAX_SAME_DAY_DRAIN = 32;

async function flushDateWhileLocked(
  userId: string,
  date: string,
  save: (date: string, patch: Partial<DailyLog>) => Promise<DailyLog>,
): Promise<{ wrote: string[]; error: string | null; lastSaved: DailyLog | null }> {
  const wrote: string[] = [];
  let lastSaved: DailyLog | null = null;
  for (let attempt = 0; attempt < MAX_SAME_DAY_DRAIN; attempt += 1) {
    const current = readQueue(userId).find((item) => item.date === date && item.userId === userId);
    if (!current || Object.keys(current.patch).length === 0) return { wrote, error: null, lastSaved };
    const sentPatch = { ...current.patch };
    const sentRevisions = captureFieldRevisions(userId, date, Object.keys(sentPatch));
    try {
      lastSaved = await save(date, sentPatch);
    } catch (error) {
      const message = errorMessage(error, 'Offline sync failed');
      const unchanged = Object.keys(sentPatch).every(
        (key) => fieldRevision(userId, date, key) === sentRevisions[key],
      );
      if (unchanged) recordFailure(userId, current.id, message, classifySaveError(error));
      return { wrote, error: message, lastSaved };
    }
    acknowledgeSentFields(userId, date, sentPatch, sentRevisions);
    wrote.push(date);
  }
  return { wrote, error: null, lastSaved };
}

/**
 * Attempt every pending save for this user. A successful attempt removes only
 * the fields it sent, and only if those fields were not edited again while
 * the save was in flight. Newer fields stay queued and are written before
 * this flush returns, unless the save fails. Failures stay queued.
 * Items whose stored userId doesn't match the caller are quarantined
 * instead of replayed.
 *
 * Writes for one user and date are serialized in this browser context.
 * Another tab or device is not covered.
 */
export async function flushDailyLogSaveQueue(
  userId: string,
  save: (date: string, patch: Partial<DailyLog>) => Promise<DailyLog>,
): Promise<{ flushed: number; remaining: number; flushedDates: string[]; lastError: string | null }> {
  const queue = readQueue(userId);
  if (queue.length === 0) return { flushed: 0, remaining: 0, flushedDates: [], lastError: null };

  const mismatched = queue.filter((item) => item.userId !== userId);
  if (mismatched.length > 0) quarantine(mismatched);

  const owned = queue.filter((item) => item.userId === userId);
  const seenDates = new Set<string>();
  const flushedDates: string[] = [];
  let lastError: string | null = null;

  for (const item of owned) {
    if (seenDates.has(item.date)) continue;
    seenDates.add(item.date);
    const result = await withWriteLock(dateLockKey(userId, item.date), () =>
      flushDateWhileLocked(userId, item.date, save),
    );
    flushedDates.push(...result.wrote);
    if (result.error) lastError = result.error;
  }

  return {
    flushed: flushedDates.length,
    remaining: readQueue(userId).length,
    flushedDates,
    lastError,
  };
}

/**
 * Try a live save first; on failure, queue for later replay and rethrow so
 * the caller can surface the error (matches saveWorkoutWithOfflineQueue).
 * A field edited while this save is in flight is not superseded and is
 * written before the date lock is released.
 */
export async function saveDailyLogWithOfflineQueue(
  userId: string,
  date: string,
  patch: Partial<DailyLog>,
  save: (date: string, patch: Partial<DailyLog>) => Promise<DailyLog>,
): Promise<DailyLog> {
  const result = await withWriteLock(dateLockKey(userId, date), async () => {
    const sentRevisions = captureFieldRevisions(userId, date, Object.keys(patch));
    try {
      const saved = await save(date, patch);
      acknowledgeSentFields(userId, date, patch, sentRevisions);
      const drained = await flushDateWhileLocked(userId, date, save);
      return drained.lastSaved ?? saved;
    } catch (error) {
      enqueueFailedAttempt(
        userId,
        date,
        patch,
        sentRevisions,
        errorMessage(error, 'Daily log save failed'),
        classifySaveError(error),
      );
      throw error;
    }
  });
  if (hasPendingDailyLogSaves(userId)) {
    void flushDailyLogSaveQueue(userId, save);
  }
  return result;
}
