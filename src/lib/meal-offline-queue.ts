/**
 * Offline-first queue for meal saves (save_meal RPC). Mirrors
 * workout-offline-queue.ts / daily-log-offline-queue.ts: namespaced per
 * user id, mismatched entries quarantined instead of replayed. Left in place on
 * sign-out (the per-user key already isolates accounts).
 *
 * Meals are keyed by (date, slot) — a later offline edit to the same slot
 * replaces the earlier queued one, matching what save_meal itself does
 * online (each slot holds exactly one meal_logs row).
 */

import type { MealSlot } from './types';
import { withWriteLock } from './offline-write-lock';

const QUEUE_KEY_PREFIX = 'fac-meal-offline-queue-v1';
const QUARANTINE_KEY = 'fac-meal-offline-queue-quarantine-v1';

/** Matches MealSaveInput['foods'][number] structurally — kept local so this
 * module has no dependency on the meal-favorites/favorites-UI feature. */
export interface QueuedMealFood {
  food_name: string;
  quantity: number | null;
  unit: string | null;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  confidence: 'high' | 'medium' | 'low' | null;
}

export interface QueuedMealInput {
  rawInput: string;
  mealTime: string | null;
  foods: QueuedMealFood[];
}

export interface QueuedMealSave {
  id: string;
  userId: string;
  date: string;
  slot: MealSlot;
  input: QueuedMealInput;
  enqueuedAt: string;
  lastError?: string;
  attempts: number;
}

function queueKeyFor(userId: string): string {
  return `${QUEUE_KEY_PREFIX}:${userId}`;
}

function readRaw(key: string): QueuedMealSave[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as QueuedMealSave[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeRaw(key: string, items: QueuedMealSave[]): void {
  if (items.length === 0) {
    localStorage.removeItem(key);
    return;
  }
  localStorage.setItem(key, JSON.stringify(items));
}

function quarantine(items: QueuedMealSave[]): void {
  if (items.length === 0) return;
  writeRaw(QUARANTINE_KEY, [...readRaw(QUARANTINE_KEY), ...items]);
}

function readQueue(userId: string): QueuedMealSave[] {
  return readRaw(queueKeyFor(userId));
}

function writeQueue(userId: string, items: QueuedMealSave[]): void {
  writeRaw(queueKeyFor(userId), items);
}

export function getPendingMealSaves(userId: string): QueuedMealSave[] {
  return readQueue(userId);
}

export function hasPendingMealSaves(userId: string): boolean {
  return readQueue(userId).length > 0;
}

export function enqueueMealSave(
  userId: string,
  date: string,
  slot: MealSlot,
  input: QueuedMealInput,
  errorMessage?: string,
): void {
  const queue = readQueue(userId).filter((item) => !(item.date === date && item.slot === slot));
  queue.push({
    id: `${date}-${slot}-${Date.now()}`,
    userId,
    date,
    slot,
    input,
    enqueuedAt: new Date().toISOString(),
    lastError: errorMessage,
    attempts: 0,
  });
  writeQueue(userId, queue);
}

export function quarantineMealSaveQueue(userId: string): void {
  const queue = readQueue(userId);
  if (queue.length === 0) return;
  quarantine(queue);
  writeQueue(userId, []);
}

export function clearMealSaveQueue(userId: string): void {
  writeQueue(userId, []);
}

/** Drop the queued save for one date + slot (live save succeeded, or the meal was cleared). */
export function dequeueMealSave(userId: string, date: string, slot: MealSlot): void {
  const queue = readQueue(userId);
  const next = queue.filter((item) => !(item.date === date && item.slot === slot));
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

function slotLockKey(userId: string, date: string, slot: MealSlot): string {
  return `meal:${userId}:${date}:${slot}`;
}

function sameInput(a: QueuedMealInput, b: QueuedMealInput): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function queuedForSlot(userId: string, date: string, slot: MealSlot): QueuedMealSave | undefined {
  return readQueue(userId).find(
    (item) => item.userId === userId && item.date === date && item.slot === slot,
  );
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

const MAX_SAME_SLOT_DRAIN = 32;

async function flushSlotWhileLocked(
  userId: string,
  date: string,
  slot: MealSlot,
  ensureDailyLogId: (date: string) => Promise<string>,
  save: (dailyLogId: string, slot: MealSlot, input: QueuedMealInput) => Promise<void>,
): Promise<{ flushed: number; error: string | null }> {
  let flushed = 0;
  for (let attempt = 0; attempt < MAX_SAME_SLOT_DRAIN; attempt += 1) {
    const current = queuedForSlot(userId, date, slot);
    if (!current) return { flushed, error: null };
    let dailyLogId: string;
    try {
      dailyLogId = await ensureDailyLogId(current.date);
    } catch (error) {
      const message = errorText(error, 'Offline sync failed');
      const after = readQueue(userId).find((item) => item.id === current.id);
      if (after && sameInput(after.input, current.input)) recordFailure(userId, current.id, message);
      return { flushed, error: message };
    }
    const latest = queuedForSlot(userId, date, slot);
    if (!latest) return { flushed, error: null };
    const sentId = latest.id;
    const sent = latest.input;
    try {
      await save(dailyLogId, latest.slot, sent);
    } catch (error) {
      const message = errorText(error, 'Offline sync failed');
      const after = readQueue(userId).find((item) => item.id === sentId);
      if (after && sameInput(after.input, sent)) recordFailure(userId, sentId, message);
      return { flushed, error: message };
    }
    const after = readQueue(userId).find((item) => item.id === sentId);
    if (after && sameInput(after.input, sent)) {
      removeById(userId, sentId);
      return { flushed: flushed + 1, error: null };
    }
    flushed += 1;
  }
  return { flushed, error: null };
}

/**
 * Run `task` only when no save for this slot is in flight in this browser
 * context. Meal clear uses this so a stale save cannot land after the delete.
 * Other tabs and devices are not covered.
 */
export function runExclusiveMealSlot<T>(
  userId: string,
  date: string,
  slot: MealSlot,
  task: () => Promise<T>,
): Promise<T> {
  return withWriteLock(slotLockKey(userId, date, slot), task);
}

/**
 * Attempt every pending save. `ensureDailyLogId` resolves (creating if
 * necessary) the daily_logs row id for a queued item's date. A successful
 * attempt removes only the input it sent. A newer input queued during the
 * save stays and is written before this flush returns, unless the save fails.
 * Items whose stored userId doesn't match the caller are quarantined.
 */
export async function flushMealSaveQueue(
  userId: string,
  ensureDailyLogId: (date: string) => Promise<string>,
  save: (dailyLogId: string, slot: MealSlot, input: QueuedMealInput) => Promise<void>,
): Promise<{ flushed: number; remaining: number; lastError: string | null }> {
  const queue = readQueue(userId);
  if (queue.length === 0) return { flushed: 0, remaining: 0, lastError: null };

  const mismatched = queue.filter((item) => item.userId !== userId);
  if (mismatched.length > 0) quarantine(mismatched);

  const owned = queue.filter((item) => item.userId === userId);
  const seen = new Set<string>();
  let flushed = 0;
  let lastError: string | null = null;

  for (const item of owned) {
    const key = `${item.date}:${item.slot}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await withWriteLock(slotLockKey(userId, item.date, item.slot), () =>
      flushSlotWhileLocked(userId, item.date, item.slot, ensureDailyLogId, save),
    );
    flushed += result.flushed;
    if (result.error) lastError = result.error;
  }

  return { flushed, remaining: readQueue(userId).length, lastError };
}

/**
 * Try a live save first; on failure, queue for later replay and rethrow so
 * the caller can surface the error (matches saveWorkoutWithOfflineQueue).
 * An input queued while this save is in flight is not deleted by the success
 * ack and is written before the slot lock is released.
 */
export async function saveMealWithOfflineQueue(
  userId: string,
  date: string,
  slot: MealSlot,
  input: QueuedMealInput,
  ensureDailyLogId: (date: string) => Promise<string>,
  save: (dailyLogId: string, slot: MealSlot, input: QueuedMealInput) => Promise<void>,
): Promise<void> {
  await withWriteLock(slotLockKey(userId, date, slot), async () => {
    const before = queuedForSlot(userId, date, slot);
    try {
      const dailyLogId = await ensureDailyLogId(date);
      const mid = queuedForSlot(userId, date, slot);
      if (before && !mid) return;
      if (mid && (mid.id !== before?.id || !sameInput(mid.input, before?.input ?? mid.input))) {
        await flushSlotWhileLocked(userId, date, slot, ensureDailyLogId, save);
        return;
      }
      await save(dailyLogId, slot, input);
      const after = queuedForSlot(userId, date, slot);
      if (after && before && after.id === before.id && sameInput(after.input, before.input)) {
        dequeueMealSave(userId, date, slot);
      }
      await flushSlotWhileLocked(userId, date, slot, ensureDailyLogId, save);
    } catch (error) {
      const after = queuedForSlot(userId, date, slot);
      const replacedDuringFlight =
        after != null &&
        (after.id !== before?.id || !before || !sameInput(after.input, before.input));
      if (!replacedDuringFlight) {
        enqueueMealSave(userId, date, slot, input, errorText(error, 'Meal save failed'));
      }
      throw error;
    }
  });
  if (hasPendingMealSaves(userId)) {
    void flushMealSaveQueue(userId, ensureDailyLogId, save);
  }
}
