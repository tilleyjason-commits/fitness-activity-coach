import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearWorkoutSaveQueue,
  dequeueWorkoutSave,
  enqueueWorkoutSave,
  flushWorkoutSaveQueue,
  getPendingWorkoutSaves,
  runExclusiveWorkoutDate,
  saveWorkoutAheadOfQueue,
  saveWorkoutWithOfflineQueue,
} from '~/lib/workout-offline-queue';
import {
  clearMealSaveQueue,
  dequeueMealSave,
  enqueueMealSave,
  flushMealSaveQueue,
  getPendingMealSaves,
  runExclusiveMealSlot,
  saveMealWithOfflineQueue,
  type QueuedMealInput,
} from '~/lib/meal-offline-queue';
import {
  clearDailyLogSaveQueue,
  enqueueDailyLogSave,
  flushDailyLogSaveQueue,
  getPendingDailyLogSaves,
  saveDailyLogWithOfflineQueue,
} from '~/lib/daily-log-offline-queue';
import type { DailyLog, WorkoutState } from '~/lib/types';

const USER = 'user-a';
const DATE = '2026-10-13';
const workout = (date: string): WorkoutState => ({ date, exercises: [], cardioExercises: [] });
const meal: QueuedMealInput = { rawInput: 'eggs', mealTime: '08:00', foods: [] };

beforeEach(() => {
  localStorage.clear();
  clearWorkoutSaveQueue(USER);
  clearMealSaveQueue(USER);
  clearDailyLogSaveQueue(USER);
});

describe('workout queue replay safety', () => {
  it('drops the queued snapshot for a date once a live save succeeds', async () => {
    enqueueWorkoutSave(USER, workout(DATE), 'offline');
    const save = vi.fn().mockResolvedValue(undefined);
    await saveWorkoutWithOfflineQueue(USER, workout(DATE), save);
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 0));
    // Only the live save ran; the stale snapshot was never replayed.
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('still drains other dates after a live save', async () => {
    enqueueWorkoutSave(USER, workout('2026-10-12'), 'offline');
    const save = vi.fn().mockResolvedValue(undefined);
    await saveWorkoutWithOfflineQueue(USER, workout(DATE), save);
    await new Promise((r) => setTimeout(r, 0));
    expect(save).toHaveBeenCalledTimes(2);
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });

  it('dequeueWorkoutSave removes only the matching date', () => {
    enqueueWorkoutSave(USER, workout(DATE));
    enqueueWorkoutSave(USER, workout('2026-10-12'));
    dequeueWorkoutSave(USER, DATE);
    expect(getPendingWorkoutSaves(USER).map((i) => i.snapshot.date)).toEqual(['2026-10-12']);
  });

  it('skips an item that was dequeued while an earlier item was in flight', async () => {
    enqueueWorkoutSave(USER, workout('2026-10-11'));
    enqueueWorkoutSave(USER, workout(DATE));
    const saved: string[] = [];
    const save = vi.fn(async (s: WorkoutState) => {
      saved.push(s.date);
      if (s.date === '2026-10-11') dequeueWorkoutSave(USER, DATE); // workout finished mid-flush
    });
    const result = await flushWorkoutSaveQueue(USER, save);
    expect(saved).toEqual(['2026-10-11']);
    expect(result.remaining).toBe(0);
  });

  it('keeps a failed item queued with its attempt count', async () => {
    enqueueWorkoutSave(USER, workout(DATE));
    const result = await flushWorkoutSaveQueue(USER, vi.fn().mockRejectedValue(new Error('down')));
    expect(result.remaining).toBe(1);
    expect(getPendingWorkoutSaves(USER)[0].attempts).toBe(1);
  });

  it('writes a newer snapshot queued while the first flush save is in flight', async () => {
    enqueueWorkoutSave(USER, { ...workout(DATE), startedAt: 'old' });
    const submitted: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstSave = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered = false;
    const flushPromise = flushWorkoutSaveQueue(USER, async (snapshot) => {
      submitted.push(snapshot.startedAt ?? '');
      if (submitted.length === 1) {
        entered = true;
        await firstSave;
      }
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueWorkoutSave(USER, { ...workout(DATE), startedAt: 'new' });
    releaseFirst();
    await flushPromise;

    expect(submitted.at(-1)).toBe('new');
    expect(getPendingWorkoutSaves(USER)).toEqual([]);
  });

  it('does not let an in-flight flush overwrite a newer live workout save', async () => {
    enqueueWorkoutSave(USER, { ...workout(DATE), startedAt: 'old' });
    const order: string[] = [];
    let releaseFlush: () => void = () => {};
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    let entered = false;
    const flushPromise = flushWorkoutSaveQueue(USER, async (snapshot) => {
      entered = true;
      await flushGate;
      order.push(`flush:${snapshot.startedAt}`);
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    const livePromise = saveWorkoutWithOfflineQueue(
      USER,
      { ...workout(DATE), startedAt: 'new' },
      async (snapshot) => {
        order.push(`live:${snapshot.startedAt}`);
      },
    );
    await Promise.resolve();
    releaseFlush();
    await Promise.all([flushPromise, livePromise]);

    expect(order.at(-1)).toBe('live:new');
    expect(getPendingWorkoutSaves(USER)).toEqual([]);
  });

  it('does not drop a snapshot queued during a live save until that snapshot is written', async () => {
    const submitted: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const live = saveWorkoutWithOfflineQueue(USER, { ...workout(DATE), startedAt: 'old' }, async (snapshot) => {
      submitted.push(snapshot.startedAt ?? '');
      entered = true;
      await gate;
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueWorkoutSave(USER, { ...workout(DATE), startedAt: 'new' });
    release();
    await live;

    const pending = getPendingWorkoutSaves(USER)[0]?.snapshot.startedAt;
    if (pending === 'new') {
      await flushWorkoutSaveQueue(USER, async (snapshot) => {
        submitted.push(snapshot.startedAt ?? '');
      });
    }
    expect(submitted).toContain('new');
    expect(submitted.at(-1)).toBe('new');
    expect(getPendingWorkoutSaves(USER)).toEqual([]);
  });

  it('does not replace a newer queued snapshot when the in-flight save fails', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const failing = saveWorkoutWithOfflineQueue(USER, { ...workout(DATE), startedAt: 'old' }, async () => {
      entered = true;
      await gate;
      throw new Error('stale fail');
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueWorkoutSave(USER, { ...workout(DATE), startedAt: 'new' });
    release();
    await expect(failing).rejects.toThrow(/stale fail/);
    expect(getPendingWorkoutSaves(USER).map((item) => item.snapshot.startedAt)).toEqual(['new']);
  });

  it('runs a finish dequeue only after the in-flight workout save settles', async () => {
    enqueueWorkoutSave(USER, { ...workout(DATE), startedAt: 'old' });
    const order: string[] = [];
    let releaseSave: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let entered = false;
    const flushPromise = flushWorkoutSaveQueue(USER, async () => {
      entered = true;
      await gate;
      order.push('save');
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    let finished = false;
    const finishPromise = runExclusiveWorkoutDate(USER, DATE, async () => {
      finished = true;
      order.push('finish');
      dequeueWorkoutSave(USER, DATE);
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    releaseSave();
    await Promise.all([flushPromise, finishPromise]);
    expect(order).toEqual(['save', 'finish']);
    expect(getPendingWorkoutSaves(USER)).toEqual([]);
  });

  it('does not let an in-flight flush overwrite an explicit start', async () => {
    enqueueWorkoutSave(USER, { ...workout(DATE), startedAt: 'queued' });
    const order: string[] = [];
    let releaseFlush: () => void = () => {};
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    let entered = false;
    const flushPromise = flushWorkoutSaveQueue(USER, async (snapshot) => {
      entered = true;
      await flushGate;
      order.push(`flush:${snapshot.startedAt}`);
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    const startPromise = saveWorkoutAheadOfQueue(
      USER,
      { ...workout(DATE), startedAt: 'started' },
      async (snapshot) => {
        order.push(`start:${snapshot.startedAt}`);
      },
    );
    await Promise.resolve();
    releaseFlush();
    await Promise.all([flushPromise, startPromise]);
    expect(order.at(-1)).toBe('start:started');
    expect(getPendingWorkoutSaves(USER)).toEqual([]);
  });

  it('does not queue an explicit start that fails', async () => {
    await expect(
      saveWorkoutAheadOfQueue(USER, workout(DATE), async () => {
        throw new Error('start failed');
      }),
    ).rejects.toThrow(/start failed/);
    expect(getPendingWorkoutSaves(USER)).toEqual([]);
  });
});

describe('meal queue replay safety', () => {
  it('clears the slot from the queue after a successful live save', async () => {
    enqueueMealSave(USER, DATE, 'breakfast', meal, 'offline');
    await saveMealWithOfflineQueue(USER, DATE, 'breakfast', meal, async () => 'dl', vi.fn());
    expect(getPendingMealSaves(USER)).toHaveLength(0);
  });

  it('dequeueMealSave (used when a meal is cleared) stops a later flush restoring it', async () => {
    enqueueMealSave(USER, DATE, 'lunch', meal, 'offline');
    dequeueMealSave(USER, DATE, 'lunch');
    const save = vi.fn();
    await flushMealSaveQueue(USER, async () => 'dl', save);
    expect(save).not.toHaveBeenCalled();
  });

  it('does not save a slot cleared while the daily log id was resolving', async () => {
    enqueueMealSave(USER, DATE, 'dinner', meal, 'offline');
    const save = vi.fn();
    await flushMealSaveQueue(
      USER,
      async () => {
        dequeueMealSave(USER, DATE, 'dinner');
        return 'dl';
      },
      save,
    );
    expect(save).not.toHaveBeenCalled();
  });

  it('writes a newer meal queued while the first flush save is in flight', async () => {
    enqueueMealSave(USER, DATE, 'breakfast', meal, 'offline');
    const submitted: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstSave = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered = false;
    const flushPromise = flushMealSaveQueue(
      USER,
      async () => 'dl',
      async (_dailyLogId, _slot, input) => {
        submitted.push(input.rawInput);
        if (submitted.length === 1) {
          entered = true;
          await firstSave;
        }
      },
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueMealSave(USER, DATE, 'breakfast', { ...meal, rawInput: 'oats' });
    releaseFirst();
    await flushPromise;

    expect(submitted.at(-1)).toBe('oats');
    expect(getPendingMealSaves(USER)).toEqual([]);
  });

  it('does not let an in-flight meal flush overwrite a newer live save', async () => {
    enqueueMealSave(USER, DATE, 'breakfast', meal);
    const order: string[] = [];
    let releaseFlush: () => void = () => {};
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    let entered = false;
    const flushPromise = flushMealSaveQueue(
      USER,
      async () => 'dl',
      async (_dailyLogId, _slot, input) => {
        entered = true;
        await flushGate;
        order.push(`flush:${input.rawInput}`);
      },
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    const livePromise = saveMealWithOfflineQueue(
      USER,
      DATE,
      'breakfast',
      { ...meal, rawInput: 'oats' },
      async () => 'dl',
      async (_dailyLogId, _slot, input) => {
        order.push(`live:${input.rawInput}`);
      },
    );
    await Promise.resolve();
    releaseFlush();
    await Promise.all([flushPromise, livePromise]);

    expect(order.at(-1)).toBe('live:oats');
    expect(getPendingMealSaves(USER)).toEqual([]);
  });

  it('does not drop a meal queued during a live save until that meal is written', async () => {
    const submitted: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const live = saveMealWithOfflineQueue(
      USER,
      DATE,
      'breakfast',
      meal,
      async () => 'dl',
      async (_dailyLogId, _slot, input) => {
        submitted.push(input.rawInput);
        entered = true;
        await gate;
      },
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueMealSave(USER, DATE, 'breakfast', { ...meal, rawInput: 'oats' });
    release();
    await live;

    const pending = getPendingMealSaves(USER)[0]?.input.rawInput;
    if (pending === 'oats') {
      await flushMealSaveQueue(
        USER,
        async () => 'dl',
        async (_dailyLogId, _slot, input) => {
          submitted.push(input.rawInput);
        },
      );
    }
    expect(submitted).toContain('oats');
    expect(submitted.at(-1)).toBe('oats');
    expect(getPendingMealSaves(USER)).toEqual([]);
  });

  it('does not replace a newer queued meal when the in-flight save fails', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const failing = saveMealWithOfflineQueue(
      USER,
      DATE,
      'breakfast',
      meal,
      async () => 'dl',
      async () => {
        entered = true;
        await gate;
        throw new Error('stale fail');
      },
    );
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueMealSave(USER, DATE, 'breakfast', { ...meal, rawInput: 'oats' });
    release();
    await expect(failing).rejects.toThrow(/stale fail/);
    expect(getPendingMealSaves(USER).map((item) => item.input.rawInput)).toEqual(['oats']);
  });

  it('runs a slot clear only after the in-flight meal save settles', async () => {
    enqueueMealSave(USER, DATE, 'breakfast', meal);
    const order: string[] = [];
    let releaseSave: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let entered = false;
    const flushPromise = flushMealSaveQueue(USER, async () => 'dl', async () => {
      entered = true;
      await gate;
      order.push('save');
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    let cleared = false;
    const clearPromise = runExclusiveMealSlot(USER, DATE, 'breakfast', async () => {
      cleared = true;
      order.push('clear');
      dequeueMealSave(USER, DATE, 'breakfast');
    });
    await Promise.resolve();
    expect(cleared).toBe(false);
    releaseSave();
    await Promise.all([flushPromise, clearPromise]);
    expect(order).toEqual(['save', 'clear']);
    expect(getPendingMealSaves(USER)).toEqual([]);
  });
});

describe('daily log queue replay safety', () => {
  it('removes only the fields the live save overwrote', async () => {
    enqueueDailyLogSave(USER, DATE, { sleep_quality: 2, mood: 3 } as Partial<DailyLog>, 'offline');
    const save = vi.fn().mockResolvedValue({ id: 'dl' } as DailyLog);
    await saveDailyLogWithOfflineQueue(USER, DATE, { sleep_quality: 5 } as Partial<DailyLog>, save);
    await new Promise((r) => setTimeout(r, 0));
    // The stale sleep_quality=2 never reached the server; mood=3 was still unsaved and flushed.
    const patches = save.mock.calls.map((c) => c[1]);
    expect(patches).toEqual([{ sleep_quality: 5 }, { mood: 3 }]);
    expect(getPendingDailyLogSaves(USER)).toHaveLength(0);
  });

  it('drops the queue item when the live save covers every queued field', async () => {
    enqueueDailyLogSave(USER, DATE, { sleep_quality: 2 } as Partial<DailyLog>, 'offline');
    await saveDailyLogWithOfflineQueue(
      USER,
      DATE,
      { sleep_quality: 4 } as Partial<DailyLog>,
      vi.fn().mockResolvedValue({ id: 'dl' } as DailyLog),
    );
    expect(getPendingDailyLogSaves(USER)).toHaveLength(0);
  });

  it('writes a field queued for the same day while the first save is in flight', async () => {
    enqueueDailyLogSave(USER, DATE, { notes: 'first' });
    const submitted: Partial<DailyLog>[] = [];
    let releaseFirst: () => void = () => {};
    const firstSave = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered = false;
    const flushPromise = flushDailyLogSaveQueue(USER, async (_date, patch) => {
      submitted.push({ ...patch });
      if (submitted.length === 1) {
        entered = true;
        await firstSave;
      }
      return { id: 'dl' } as DailyLog;
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueDailyLogSave(USER, DATE, { energy_score: 7 });
    releaseFirst();
    await flushPromise;

    expect(submitted).toEqual([{ notes: 'first' }, { energy_score: 7 }]);
    expect(getPendingDailyLogSaves(USER)).toEqual([]);
  });

  it('writes a later value of the same field queued while that save is in flight', async () => {
    enqueueDailyLogSave(USER, DATE, { notes: 'old' });
    const submitted: Partial<DailyLog>[] = [];
    let releaseFirst: () => void = () => {};
    const firstSave = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered = false;
    const flushPromise = flushDailyLogSaveQueue(USER, async (_date, patch) => {
      submitted.push({ ...patch });
      if (submitted.length === 1) {
        entered = true;
        await firstSave;
      }
      return { id: 'dl' } as DailyLog;
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueDailyLogSave(USER, DATE, { notes: 'new' });
    releaseFirst();
    await flushPromise;

    expect(submitted.at(-1)).toEqual({ notes: 'new' });
    expect(getPendingDailyLogSaves(USER)).toEqual([]);
  });

  it('does not let an in-flight flush ack overwrite a newer live save', async () => {
    enqueueDailyLogSave(USER, DATE, { notes: 'old' });
    const order: string[] = [];
    let releaseFlush: () => void = () => {};
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    let entered = false;
    const flushPromise = flushDailyLogSaveQueue(USER, async (_date, patch) => {
      entered = true;
      await flushGate;
      order.push(`flush:${String(patch.notes)}`);
      return { id: 'dl' } as DailyLog;
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    const livePromise = saveDailyLogWithOfflineQueue(
      USER,
      DATE,
      { notes: 'new' },
      async (_date, patch) => {
        order.push(`live:${String(patch.notes)}`);
        return { id: 'dl-live' } as DailyLog;
      },
    );
    await Promise.resolve();
    releaseFlush();
    await Promise.all([flushPromise, livePromise]);

    expect(order.at(-1)).toBe('live:new');
    expect(getPendingDailyLogSaves(USER)).toEqual([]);
  });

  it('does not requeue a failed save over a newer successful save of the same field', async () => {
    let releaseFail: () => void = () => {};
    const failGate = new Promise<void>((resolve) => {
      releaseFail = resolve;
    });
    let entered = false;
    const failing = saveDailyLogWithOfflineQueue(USER, DATE, { notes: 'old' }, async () => {
      entered = true;
      await failGate;
      throw new Error('stale fail');
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    const newer = saveDailyLogWithOfflineQueue(USER, DATE, { notes: 'new' }, async () => {
      return { id: 'dl' } as DailyLog;
    });
    await Promise.resolve();
    releaseFail();
    await expect(failing).rejects.toThrow(/stale fail/);
    await newer;

    const replayed: string[] = [];
    await flushDailyLogSaveQueue(USER, async (_date, patch) => {
      replayed.push(String(patch.notes));
      return { id: 'dl' } as DailyLog;
    });
    expect(replayed).toEqual([]);
    expect(getPendingDailyLogSaves(USER)).toEqual([]);
  });

  it('keeps a same-field edit queued during a live save until that later value is written', async () => {
    const submitted: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const live = saveDailyLogWithOfflineQueue(USER, DATE, { notes: 'old' }, async (_date, patch) => {
      submitted.push(String(patch.notes));
      entered = true;
      await gate;
      return { id: 'dl' } as DailyLog;
    });
    await vi.waitFor(() => expect(entered).toBe(true));
    enqueueDailyLogSave(USER, DATE, { notes: 'new' });
    release();
    await live;

    const pendingNotes = getPendingDailyLogSaves(USER)[0]?.patch.notes;
    if (pendingNotes === 'new') {
      await flushDailyLogSaveQueue(USER, async (_date, patch) => {
        submitted.push(String(patch.notes));
        return { id: 'dl' } as DailyLog;
      });
    }
    expect(submitted).toContain('new');
    expect(submitted.at(-1)).toBe('new');
    expect(getPendingDailyLogSaves(USER)).toEqual([]);
  });

  it('flush skips a patch fully superseded mid-flight', async () => {
    enqueueDailyLogSave(USER, '2026-10-11', { mood: 1 } as Partial<DailyLog>);
    enqueueDailyLogSave(USER, DATE, { mood: 2 } as Partial<DailyLog>);
    const save = vi.fn(async (date: string) => {
      if (date === '2026-10-11') {
        // live save for DATE lands while the older date is still flushing
        const q = getPendingDailyLogSaves(USER).filter((i) => i.date !== DATE);
        localStorage.setItem(`fac-daily-log-offline-queue-v1:${USER}`, JSON.stringify(q));
      }
      return { id: 'dl' } as DailyLog;
    });
    await flushDailyLogSaveQueue(USER, save);
    expect(save.mock.calls.map((c) => c[0])).toEqual(['2026-10-11']);
  });
});
