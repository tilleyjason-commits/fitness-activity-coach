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

import type { MealFood, MealLog, MealSlot } from './types';
import { withWriteLock } from './offline-write-lock';
import { DeviceStorageError, classifySaveError, rejectReasonFor, type RejectReason } from './user-errors';

const QUEUE_KEY_PREFIX = 'fac-meal-offline-queue-v1';
const QUARANTINE_KEY = 'fac-meal-offline-queue-quarantine-v1';

let idSeq = 0;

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
  /**
   * 'rejected' when the server answered and refused the change. Rejected items
   * stay on the device but are only retried by an explicit user Retry.
   * Missing (older entries) means pending.
   */
  status?: 'pending' | 'rejected';
  /** Sanitized reason code for a rejected item; never raw server text. */
  rejectReason?: RejectReason;
}

export interface MealFlushOptions {
  /** The one rejected slot the user explicitly asked to retry. */
  retryRejected?: { date: string; slot: MealSlot };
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

export function isRejectedMealSave(item: QueuedMealSave): boolean {
  return item.status === 'rejected';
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
  try {
    if (items.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(items));
  } catch (cause) {
    throw new DeviceStorageError({ cause });
  }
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
  failure?: Pick<QueuedMealSave, 'status' | 'rejectReason'>,
): void {
  const queue = readQueue(userId).filter((item) => !(item.date === date && item.slot === slot));
  queue.push({
    id: `${date}-${slot}-${Date.now()}-${++idSeq}`,
    userId,
    date,
    slot,
    input,
    enqueuedAt: new Date().toISOString(),
    lastError: errorMessage,
    attempts: 0,
    ...(failure?.status === 'rejected'
      ? { status: 'rejected' as const, rejectReason: failure.rejectReason ?? 'server' }
      : {}),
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

/**
 * Discard one queued save by id (the user chose to drop a change the server
 * rejected). Other queued saves are untouched.
 */
export function discardQueuedMealSave(userId: string, id: string): void {
  removeById(userId, id);
}

function recordFailure(userId: string, id: string, error: unknown, fallback: string): string {
  const fields = failureFields(error, fallback);
  writeQueue(
    userId,
    readQueue(userId).map((item) => {
      if (item.id !== id) return item;
      const next: QueuedMealSave = { ...item, attempts: item.attempts + 1, ...fields };
      if (!fields.rejectReason) delete next.rejectReason;
      return next;
    }),
  );
  return fields.lastError;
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
  allowRejected = false,
): Promise<{ flushed: number; error: string | null }> {
  let flushed = 0;
  // A rejected item is only sent again when the user explicitly retries it,
  // and only once per retry (a newer edit queued meanwhile is pending again).
  let retryRejected = allowRejected;
  for (let attempt = 0; attempt < MAX_SAME_SLOT_DRAIN; attempt += 1) {
    const current = queuedForSlot(userId, date, slot);
    if (!current) return { flushed, error: null };
    if (isRejectedMealSave(current) && !retryRejected) return { flushed, error: null };
    let dailyLogId: string;
    try {
      dailyLogId = await ensureDailyLogId(current.date);
    } catch (error) {
      const message = errorText(error, 'Offline sync failed');
      const after = readQueue(userId).find((item) => item.id === current.id);
      if (after && sameInput(after.input, current.input)) {
        recordFailure(userId, current.id, error, 'Offline sync failed');
      }
      return { flushed, error: message };
    }
    const latest = queuedForSlot(userId, date, slot);
    if (!latest) return { flushed, error: null };
    if (isRejectedMealSave(latest) && !retryRejected) return { flushed, error: null };
    retryRejected = false;
    const sentId = latest.id;
    const sent = latest.input;
    try {
      await save(dailyLogId, latest.slot, sent);
    } catch (error) {
      const message = errorText(error, 'Offline sync failed');
      const after = readQueue(userId).find((item) => item.id === sentId);
      if (after && sameInput(after.input, sent)) {
        recordFailure(userId, sentId, error, 'Offline sync failed');
      }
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
 * Items the server rejected are skipped unless `options.retryRejected` names
 * that slot (an explicit user Retry).
 */
export async function flushMealSaveQueue(
  userId: string,
  ensureDailyLogId: (date: string) => Promise<string>,
  save: (dailyLogId: string, slot: MealSlot, input: QueuedMealInput) => Promise<void>,
  options: MealFlushOptions = {},
): Promise<{ flushed: number; remaining: number; flushedDates: string[]; lastError: string | null }> {
  const queue = readQueue(userId);
  if (queue.length === 0) return { flushed: 0, remaining: 0, flushedDates: [], lastError: null };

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
    const key = `${item.date}:${item.slot}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const allowRejected =
      options.retryRejected?.date === item.date && options.retryRejected.slot === item.slot;
    const result = await withWriteLock(slotLockKey(userId, item.date, item.slot), () =>
      flushSlotWhileLocked(userId, item.date, item.slot, ensureDailyLogId, save, allowRejected),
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
 * Try a live save first; on failure, queue for later replay and rethrow so
 * the caller can surface the error (matches saveWorkoutWithOfflineQueue).
 * The queued item records whether the server rejected it (no auto-retry) or
 * it failed on the network/session (auto-retried).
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
      // If the older queued copy vanished meanwhile (another tab synced it), this
      // newer input still has to be sent: losing its predecessor is not an ack.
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
        const fields = failureFields(error, 'Meal save failed');
        enqueueMealSave(userId, date, slot, input, fields.lastError, fields);
      }
      throw error;
    }
  });
  // Other queued items are drained by the caller's flush (page/hook), which
  // also refreshes their pending notices when it finishes.
}

function roundMacro(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Overlay locally queued meal saves for `date` onto the server read so slots
 * and daily macro totals show queued entries right away, even offline or while
 * a mount/reconnect flush is still in flight.
 */
export function overlayQueuedMeals(
  serverLogs: readonly MealLog[],
  serverFoods: readonly MealFood[],
  pending: readonly QueuedMealSave[],
  date: string,
): {
  mealLogs: MealLog[];
  mealFoods: MealFood[];
  pendingBySlot: Map<MealSlot, QueuedMealSave>;
} {
  const pendingBySlot = new Map<MealSlot, QueuedMealSave>();
  for (const item of pending) {
    if (item.date === date) pendingBySlot.set(item.slot, item);
  }
  if (pendingBySlot.size === 0) {
    return {
      mealLogs: [...serverLogs],
      mealFoods: [...serverFoods],
      pendingBySlot,
    };
  }

  const replacedIds = new Set<string>();
  const mealLogs: MealLog[] = [];
  for (const row of serverLogs) {
    if (pendingBySlot.has(row.meal_slot)) {
      replacedIds.add(row.id);
    } else {
      mealLogs.push(row);
    }
  }
  const mealFoods = serverFoods.filter((f) => !replacedIds.has(f.meal_log_id));

  for (const item of pendingBySlot.values()) {
    const existingServer = serverLogs.find((m) => m.meal_slot === item.slot);
    const syntheticId = `queued:${item.id}`;
    const totals = item.input.foods.reduce(
      (acc, f) => ({
        calories: acc.calories + Math.round(f.calories),
        protein: acc.protein + f.protein_g,
        carbs: acc.carbs + f.carbs_g,
        fat: acc.fat + f.fat_g,
      }),
      { calories: 0, protein: 0, carbs: 0, fat: 0 },
    );
    mealLogs.push({
      id: syntheticId,
      daily_log_id: existingServer?.daily_log_id ?? 'offline-pending',
      meal_slot: item.slot,
      meal_time: item.input.mealTime,
      raw_input: item.input.rawInput || null,
      total_calories: totals.calories,
      total_protein_g: roundMacro(totals.protein),
      total_carbs_g: roundMacro(totals.carbs),
      total_fat_g: roundMacro(totals.fat),
      created_at: item.enqueuedAt,
    });
    item.input.foods.forEach((f, idx) => {
      mealFoods.push({
        id: `${syntheticId}:food:${idx}`,
        meal_log_id: syntheticId,
        food_name: f.food_name,
        quantity: f.quantity,
        unit: f.unit,
        calories: f.calories,
        protein_g: f.protein_g,
        carbs_g: f.carbs_g,
        fat_g: f.fat_g,
        confidence: f.confidence,
        created_at: item.enqueuedAt,
      });
    });
  }

  return { mealLogs, mealFoods, pendingBySlot };
}
