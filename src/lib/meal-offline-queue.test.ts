import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMealSaveQueue,
  discardQueuedMealSave,
  enqueueMealSave,
  flushMealSaveQueue,
  getPendingMealSaves,
  quarantineMealSaveQueue,
  saveMealWithOfflineQueue,
  type QueuedMealInput,
} from '~/lib/meal-offline-queue';

const USER_A = 'user-a';
const USER_B = 'user-b';

const sampleInput: QueuedMealInput = {
  rawInput: 'Chicken and rice',
  mealTime: '12:00',
  foods: [
    {
      food_name: 'Chicken breast',
      quantity: 6,
      unit: 'oz',
      calories: 280,
      protein_g: 52,
      carbs_g: 0,
      fat_g: 6,
      confidence: 'high',
    },
  ],
};

beforeEach(() => {
  localStorage.clear();
  clearMealSaveQueue(USER_A);
  clearMealSaveQueue(USER_B);
});

describe('meal offline queue', () => {
  it('queues a failed save and flushes it later, ensuring the daily log first', async () => {
    const ensureDailyLogId = vi.fn().mockResolvedValue('dl-1');
    const save = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(undefined);

    await expect(
      saveMealWithOfflineQueue(USER_A, '2026-07-22', 'lunch', sampleInput, ensureDailyLogId, save),
    ).rejects.toThrow(/failed to fetch/i);
    expect(getPendingMealSaves(USER_A)).toHaveLength(1);

    const result = await flushMealSaveQueue(USER_A, ensureDailyLogId, save);
    expect(result.flushed).toBe(1);
    expect(ensureDailyLogId).toHaveBeenCalledWith('2026-07-22');
    expect(save).toHaveBeenLastCalledWith('dl-1', 'lunch', sampleInput);
    expect(getPendingMealSaves(USER_A)).toHaveLength(0);
  });

  it('replaces an older queued save for the same date+slot rather than duplicating it', () => {
    enqueueMealSave(USER_A, '2026-07-22', 'lunch', sampleInput, 'first');
    enqueueMealSave(USER_A, '2026-07-22', 'lunch', { ...sampleInput, rawInput: 'updated' }, 'second');
    const pending = getPendingMealSaves(USER_A);
    expect(pending).toHaveLength(1);
    expect(pending[0].input.rawInput).toBe('updated');
  });

  it('keeps user A and user B queues fully isolated', () => {
    enqueueMealSave(USER_A, '2026-07-22', 'lunch', sampleInput);
    enqueueMealSave(USER_B, '2026-07-23', 'dinner', sampleInput);
    expect(getPendingMealSaves(USER_A)).toHaveLength(1);
    expect(getPendingMealSaves(USER_B)).toHaveLength(1);
  });

  it('regression: A queues offline, signs out, B signs in — B never flushes A\'s meal', async () => {
    const ensureDailyLogId = vi.fn().mockResolvedValue('dl-a');
    const saveA = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(
      saveMealWithOfflineQueue(USER_A, '2026-07-22', 'lunch', sampleInput, ensureDailyLogId, saveA),
    ).rejects.toThrow(/failed to fetch/i);
    expect(getPendingMealSaves(USER_A)).toHaveLength(1);

    quarantineMealSaveQueue(USER_A);
    expect(getPendingMealSaves(USER_A)).toHaveLength(0);

    const saveB = vi.fn().mockResolvedValue(undefined);
    const result = await flushMealSaveQueue(USER_B, ensureDailyLogId, saveB);
    expect(result.flushed).toBe(0);
    expect(saveB).not.toHaveBeenCalled();
  });
});

describe('meal queue failure classification (server rejections)', () => {
  const DATE = '2026-12-01';
  const RLS_REJECTION = new Error(
    'Meal save failed (save_meal): new row violates row-level security policy for table "meal_logs"',
  );

  it('marks a server rejection as rejected with a sanitized reason code', async () => {
    const ensure = vi.fn().mockResolvedValue('dl-1');
    await expect(
      saveMealWithOfflineQueue(USER_A, DATE, 'lunch', sampleInput, ensure, vi.fn().mockRejectedValue(RLS_REJECTION)),
    ).rejects.toThrow();
    const [item] = getPendingMealSaves(USER_A);
    expect(item.status).toBe('rejected');
    expect(item.rejectReason).toBe('permission');
  });

  it('keeps network and session failures pending (auto-retried), not rejected', async () => {
    const ensure = vi.fn().mockResolvedValue('dl-1');
    await expect(
      saveMealWithOfflineQueue(
        USER_A, DATE, 'lunch', sampleInput, ensure,
        vi.fn().mockRejectedValue(new Error('Meal save failed (save_meal): TypeError: Failed to fetch')),
      ),
    ).rejects.toThrow();
    await expect(
      saveMealWithOfflineQueue(
        USER_A, DATE, 'dinner', sampleInput, ensure,
        vi.fn().mockRejectedValue(new Error('Meal save refused: no active session')),
      ),
    ).rejects.toThrow();
    for (const item of getPendingMealSaves(USER_A)) {
      expect(item.status).not.toBe('rejected');
      expect(item.rejectReason).toBeUndefined();
    }
  });

  it('automatic flushes skip a rejected item; only an explicit retry of that slot attempts it', async () => {
    const ensure = vi.fn().mockResolvedValue('dl-1');
    await expect(
      saveMealWithOfflineQueue(USER_A, DATE, 'lunch', sampleInput, ensure, vi.fn().mockRejectedValue(RLS_REJECTION)),
    ).rejects.toThrow();
    ensure.mockClear();

    const save = vi.fn().mockResolvedValue(undefined);
    const automatic = await flushMealSaveQueue(USER_A, ensure, save);
    expect(save).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
    expect(automatic.remaining).toBe(1);

    const manual = await flushMealSaveQueue(USER_A, ensure, save, {
      retryRejected: { date: DATE, slot: 'lunch' },
    });
    expect(save).toHaveBeenCalledWith('dl-1', 'lunch', sampleInput);
    expect(manual.flushedDates).toEqual([DATE]);
    expect(getPendingMealSaves(USER_A)).toEqual([]);
  });

  it('a retry rejected again stays rejected, and discard removes exactly that item by id', async () => {
    const ensure = vi.fn().mockResolvedValue('dl-1');
    await expect(
      saveMealWithOfflineQueue(USER_A, DATE, 'lunch', sampleInput, ensure, vi.fn().mockRejectedValue(RLS_REJECTION)),
    ).rejects.toThrow();
    enqueueMealSave(USER_A, DATE, 'dinner', sampleInput, 'TypeError: Failed to fetch');

    const save = vi.fn().mockImplementation(async (_id: string, slot: string) => {
      if (slot === 'lunch') throw RLS_REJECTION;
      throw new TypeError('Failed to fetch');
    });
    await flushMealSaveQueue(USER_A, ensure, save, { retryRejected: { date: DATE, slot: 'lunch' } });
    const lunch = getPendingMealSaves(USER_A).find((item) => item.slot === 'lunch');
    expect(lunch?.status).toBe('rejected');
    expect(lunch?.attempts).toBe(1);

    discardQueuedMealSave(USER_A, lunch!.id);
    expect(getPendingMealSaves(USER_A).map((item) => item.slot)).toEqual(['dinner']);
  });

  it('a temporary server failure during a flush (503 save, 429 daily-log lookup) stays pending and the next automatic flush retries it', async () => {
    enqueueMealSave(USER_A, DATE, 'lunch', sampleInput, 'TypeError: Failed to fetch');
    enqueueMealSave(USER_A, DATE, 'dinner', sampleInput, 'TypeError: Failed to fetch');
    const busySave = Object.assign(new Error('Meal save failed (save_meal): <html>503</html>'), { status: 503 });
    const busyLookup = Object.assign(new Error('API rate limit exceeded'), { status: 429 });
    const ensure = vi.fn(async () => 'dl-1');
    const save = vi.fn(async (_id: string, slot: string) => {
      if (slot === 'lunch') throw busySave;
    });
    ensure.mockImplementation(async () => {
      if (save.mock.calls.length > 0) throw busyLookup;
      return 'dl-1';
    });

    await flushMealSaveQueue(USER_A, ensure, save);
    for (const item of getPendingMealSaves(USER_A)) {
      expect(item.status).toBe('pending');
      expect(item.rejectReason).toBeUndefined();
      expect(item.attempts).toBe(1);
    }

    ensure.mockResolvedValue('dl-1');
    save.mockResolvedValue(undefined);
    const next = await flushMealSaveQueue(USER_A, ensure, save);
    expect(next.remaining).toBe(0);
    expect(save).toHaveBeenCalledWith('dl-1', 'dinner', sampleInput);
  });

  it('flushes a persisted item from an older build that has no status field', async () => {
    localStorage.setItem(
      `fac-meal-offline-queue-v1:${USER_A}`,
      JSON.stringify([
        {
          id: 'legacy-1',
          userId: USER_A,
          date: DATE,
          slot: 'lunch',
          input: sampleInput,
          enqueuedAt: '2026-11-01T00:00:00Z',
          lastError: 'Meal save failed (save_meal): TypeError: Failed to fetch',
          attempts: 2,
        },
      ]),
    );
    const save = vi.fn().mockResolvedValue(undefined);
    const result = await flushMealSaveQueue(USER_A, vi.fn().mockResolvedValue('dl-1'), save);
    expect(save).toHaveBeenCalledWith('dl-1', 'lunch', sampleInput);
    expect(result.remaining).toBe(0);
  });
});
