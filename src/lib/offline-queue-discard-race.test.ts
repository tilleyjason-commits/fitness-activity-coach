import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMealSaveQueue,
  discardQueuedMealSave,
  getPendingMealSaves,
  runExclusiveMealSlot,
  saveMealWithOfflineQueue,
  type QueuedMealInput,
} from '~/lib/meal-offline-queue';
import {
  clearSupplementToggleQueue,
  discardQueuedSupplementToggle,
  getPendingSupplementToggles,
  runExclusiveSupplementToggle,
  saveSupplementToggleWithOfflineQueue,
} from '~/lib/supplement-offline-queue';

/**
 * Discard on a rejected item must drop only that item. A newer revision of
 * the same meal slot or supplement toggle that is in flight when Discard is
 * clicked must survive, whether its save then fails or succeeds.
 *
 * The discard helpers mirror MacroTrackerPage.handleDiscard and
 * useSupplementDay.discardItem: find the item by slot before taking the lock,
 * then remove it by id under the slot/toggle lock. Real queues, synthetic data.
 */

const USER = 'user-a';
const DATE = '2026-12-01';
const REJECTED_EDIT: QueuedMealInput = { rawInput: 'A', mealTime: '12:00', foods: [] };
const NEWER_EDIT: QueuedMealInput = { rawInput: 'B', mealTime: '12:00', foods: [] };
const RLS = Object.assign(
  new Error('Meal save failed (save_meal): new row violates row-level security policy'),
  { status: 403, code: '42501' },
);
const NETWORK = new Error('Meal save failed (save_meal): TypeError: Failed to fetch');

function deferred() {
  let resolve!: () => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  localStorage.clear();
  clearMealSaveQueue(USER);
  clearSupplementToggleQueue(USER);
});

/** Mirrors MacroTrackerPage.handleDiscard. */
async function discardMeal(slot: 'lunch') {
  const item = getPendingMealSaves(USER).find((q) => q.date === DATE && q.slot === slot);
  if (!item) return;
  await runExclusiveMealSlot(USER, DATE, slot, async () => {
    discardQueuedMealSave(USER, item.id);
  });
}

/** Mirrors useSupplementDay.discardItem. */
async function discardToggle(supplementId: string) {
  const item = getPendingSupplementToggles(USER).find(
    (q) => q.date === DATE && q.supplementId === supplementId,
  );
  if (!item) return;
  await runExclusiveSupplementToggle(USER, DATE, supplementId, async () => {
    discardQueuedSupplementToggle(USER, item.id);
  });
}

async function queueRejectedLunch(ensure: (date: string) => Promise<string>) {
  await expect(
    saveMealWithOfflineQueue(USER, DATE, 'lunch', REJECTED_EDIT, ensure, vi.fn().mockRejectedValue(RLS)),
  ).rejects.toThrow();
  expect(getPendingMealSaves(USER)[0].status).toBe('rejected');
}

describe('Discard on a rejected meal vs a newer edit of the same slot in flight', () => {
  it('keeps the newer edit, pending, when its save then fails on the network', async () => {
    const ensure = vi.fn().mockResolvedValue('dl-1');
    await queueRejectedLunch(ensure);

    const inFlight = deferred();
    const live = saveMealWithOfflineQueue(USER, DATE, 'lunch', NEWER_EDIT, ensure, () => inFlight.promise);
    await tick();
    const discard = discardMeal('lunch');
    await tick();
    inFlight.reject(NETWORK);
    await expect(live).rejects.toThrow();
    await discard;

    const left = getPendingMealSaves(USER);
    expect(left).toHaveLength(1);
    expect(left[0].input.rawInput).toBe('B');
    expect(left[0].status).not.toBe('rejected');
  });

  it('leaves the queue empty, without resending the discarded edit, when the newer save succeeds', async () => {
    const ensure = vi.fn().mockResolvedValue('dl-1');
    await queueRejectedLunch(ensure);

    const sent: string[] = [];
    const inFlight = deferred();
    const live = saveMealWithOfflineQueue(USER, DATE, 'lunch', NEWER_EDIT, ensure, async (_id, _slot, input) => {
      sent.push(input.rawInput);
      await inFlight.promise;
    });
    await tick();
    const discard = discardMeal('lunch');
    await tick();
    inFlight.resolve();
    await live;
    await discard;

    expect(sent).toEqual(['B']);
    expect(getPendingMealSaves(USER)).toEqual([]);
  });
});

describe('Discard on a rejected supplement toggle vs a newer toggle in flight', () => {
  it('keeps the newer toggle, pending, when its save then fails on the network', async () => {
    const NOT_OWNED = Object.assign(
      new Error('Supplement save failed (set_supplement_taken): not owned by caller'),
      { status: 400, code: 'P0001' },
    );
    await expect(
      saveSupplementToggleWithOfflineQueue(USER, DATE, 's1', true, vi.fn().mockRejectedValue(NOT_OWNED)),
    ).rejects.toThrow();
    expect(getPendingSupplementToggles(USER)[0].status).toBe('rejected');

    const inFlight = deferred();
    const live = saveSupplementToggleWithOfflineQueue(USER, DATE, 's1', false, () => inFlight.promise);
    await tick();
    const discard = discardToggle('s1');
    await tick();
    inFlight.reject(new Error('Supplement save failed (set_supplement_taken): TypeError: Failed to fetch'));
    await expect(live).rejects.toThrow();
    await discard;

    const left = getPendingSupplementToggles(USER);
    expect(left).toHaveLength(1);
    expect(left[0].taken).toBe(false);
    expect(left[0].status).not.toBe('rejected');
  });
});
