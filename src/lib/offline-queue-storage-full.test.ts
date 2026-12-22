import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPendingDailyLogSaves, saveDailyLogWithOfflineQueue } from '~/lib/daily-log-offline-queue';
import {
  clearMealSaveQueue,
  getPendingMealSaves,
  saveMealWithOfflineQueue,
  type QueuedMealInput,
} from '~/lib/meal-offline-queue';
import { saveSupplementToggleWithOfflineQueue } from '~/lib/supplement-offline-queue';
import { DeviceStorageError, friendlyErrorMessage, looksTechnicalError } from '~/lib/user-errors';
import { saveWorkoutWithOfflineQueue } from '~/lib/workout-offline-queue';
import type { WorkoutState } from '~/lib/types';

const USER = 'user-a';
const DATE = '2026-12-01';
const NETWORK = new Error('TypeError: Failed to fetch');
const meal = (rawInput: string): QueuedMealInput => ({ rawInput, mealTime: '12:00', foods: [] });

function fillStorage() {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('a failed save that cannot be stored on this device', () => {
  const offline = () => Promise.reject(NETWORK);

  it.each([
    ['meal', () => saveMealWithOfflineQueue(USER, DATE, 'lunch', meal('B'), async () => 'dl-1', offline)],
    ['daily log', () => saveDailyLogWithOfflineQueue(USER, DATE, { notes: 'B' }, offline)],
    ['supplement', () => saveSupplementToggleWithOfflineQueue(USER, DATE, 's1', true, offline)],
    ['workout', () => saveWorkoutWithOfflineQueue(USER, { date: DATE } as WorkoutState, offline)],
  ])('%s: rejects with DeviceStorageError, not the network error', async (_name, save) => {
    fillStorage();
    await expect(save()).rejects.toBeInstanceOf(DeviceStorageError);
  });

  it('keeps the older queued meal untouched and still reports the new one as not saved', async () => {
    await expect(
      saveMealWithOfflineQueue(USER, DATE, 'lunch', meal('A'), async () => 'dl-1', offline),
    ).rejects.toThrow(/fetch/);
    fillStorage();
    await expect(
      saveMealWithOfflineQueue(USER, DATE, 'lunch', meal('B'), async () => 'dl-1', offline),
    ).rejects.toBeInstanceOf(DeviceStorageError);
    expect(getPendingMealSaves(USER).map((item) => item.input.rawInput)).toEqual(['A']);
    expect(getPendingDailyLogSaves(USER)).toEqual([]);
  });

  it('never claims the change is on the device, online or offline', () => {
    const error = new DeviceStorageError({ cause: NETWORK });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    for (const context of ['save', 'save-queued'] as const) {
      expect(friendlyErrorMessage(error, context)).toMatch(/^Not saved\./);
    }
    expect(looksTechnicalError(error)).toBe(false);
  });
});

describe('a newer meal edit when the older queued copy disappears', () => {
  async function queueOlder() {
    await saveMealWithOfflineQueue(USER, DATE, 'lunch', meal('A'), async () => 'dl-1', () =>
      Promise.reject(NETWORK),
    ).catch(() => undefined);
  }
  /** Another tab syncs and removes the older copy while the day id is looked up. */
  const ensureWhileOtherTabSyncs = async () => {
    clearMealSaveQueue(USER);
    return 'dl-1';
  };

  it('still sends the newer edit', async () => {
    await queueOlder();
    const save = vi.fn().mockResolvedValue(undefined);
    await saveMealWithOfflineQueue(USER, DATE, 'lunch', meal('B'), ensureWhileOtherTabSyncs, save);
    expect(save).toHaveBeenCalledExactlyOnceWith('dl-1', 'lunch', meal('B'));
    expect(getPendingMealSaves(USER)).toEqual([]);
  });

  it('queues the newer edit when that send fails', async () => {
    await queueOlder();
    await expect(
      saveMealWithOfflineQueue(USER, DATE, 'lunch', meal('B'), ensureWhileOtherTabSyncs, () =>
        Promise.reject(NETWORK),
      ),
    ).rejects.toThrow(/fetch/);
    expect(getPendingMealSaves(USER).map((item) => item.input.rawInput)).toEqual(['B']);
  });
});
