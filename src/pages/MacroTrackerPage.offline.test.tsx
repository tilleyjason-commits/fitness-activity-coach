import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { format, subDays } from 'date-fns';
import MacroTrackerPage from '~/pages/MacroTrackerPage';
import {
  clearMealSaveQueue,
  enqueueMealSave,
  getPendingMealSaves,
  type QueuedMealInput,
} from '~/lib/meal-offline-queue';
import { clearDailyLogSaveQueue, enqueueDailyLogSave } from '~/lib/daily-log-offline-queue';
import type { DailyLog, MealFood, MealLog } from '~/lib/types';

/**
 * End-to-end offline meal logging tests using the real useDailyLog hook and
 * the real meal-offline-queue (localStorage) against mocked db.ts boundaries.
 */

const USER = 'user-offline-1';
const TODAY = format(new Date(), 'yyyy-MM-dd');

const authState: { user: { id: string; email: string } | null } = {
  user: { id: USER, email: 'offline@example.com' },
};

const db = {
  getDailyLog: vi.fn(),
  upsertDailyLog: vi.fn(),
  getMealLogs: vi.fn(),
  getMealFoods: vi.fn(),
  getRecentMeals: vi.fn(),
  getProfile: vi.fn(),
  saveMeal: vi.fn(),
  deleteMeal: vi.fn(),
  calculateMacros: vi.fn(),
  calculatePhotoMacros: vi.fn(),
};

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({
    user: authState.user,
    session: null,
    loading: false,
    signIn: async () => null,
    signUp: async () => null,
    signOut: async () => {},
  }),
}));

vi.mock('~/lib/db', () => ({
  getDailyLog: (...a: unknown[]) => db.getDailyLog(...a),
  upsertDailyLog: (...a: unknown[]) => db.upsertDailyLog(...a),
  getMealLogs: (...a: unknown[]) => db.getMealLogs(...a),
  getMealFoods: (...a: unknown[]) => db.getMealFoods(...a),
  getRecentMeals: (...a: unknown[]) => db.getRecentMeals(...a),
  getProfile: (...a: unknown[]) => db.getProfile(...a),
  saveMeal: (...a: unknown[]) => db.saveMeal(...a),
  deleteMeal: (...a: unknown[]) => db.deleteMeal(...a),
  calculateMacros: (...a: unknown[]) => db.calculateMacros(...a),
  calculatePhotoMacros: (...a: unknown[]) => db.calculatePhotoMacros(...a),
}));

const DAILY_LOG: DailyLog = {
  id: 'dl-today',
  user_id: USER,
  log_date: TODAY,
  day_of_week: format(new Date(), 'EEEE'),
  created_at: `${TODAY}T00:00:00Z`,
} as DailyLog;

const SAMPLE_SNACK: QueuedMealInput = {
  rawInput: 'Protein bar',
  mealTime: '15:00',
  foods: [
    {
      food_name: 'Protein bar',
      quantity: 1,
      unit: 'bar',
      calories: 200,
      protein_g: 20,
      carbs_g: 22,
      fat_g: 6,
      confidence: null,
    },
  ],
};

function makeServerMealLog(slot: MealLog['meal_slot'], input: QueuedMealInput): MealLog {
  return {
    id: `srv-${slot}`,
    daily_log_id: DAILY_LOG.id,
    meal_slot: slot,
    meal_time: input.mealTime,
    raw_input: input.rawInput || null,
    total_calories: input.foods.reduce((s, f) => s + f.calories, 0),
    total_protein_g: input.foods.reduce((s, f) => s + f.protein_g, 0),
    total_carbs_g: input.foods.reduce((s, f) => s + f.carbs_g, 0),
    total_fat_g: input.foods.reduce((s, f) => s + f.fat_g, 0),
    created_at: `${TODAY}T12:00:00Z`,
  };
}

function makeServerMealFoods(mealLogId: string, input: QueuedMealInput): MealFood[] {
  return input.foods.map((f, idx) => ({
    id: `srv-food-${idx}`,
    meal_log_id: mealLogId,
    food_name: f.food_name,
    quantity: f.quantity,
    unit: f.unit,
    calories: f.calories,
    protein_g: f.protein_g,
    carbs_g: f.carbs_g,
    fat_g: f.fat_g,
    confidence: f.confidence,
    created_at: `${TODAY}T12:00:00Z`,
  }));
}

function renderMacros() {
  return render(
    <MemoryRouter initialEntries={['/macros']}>
      <MacroTrackerPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  clearMealSaveQueue(USER);
  clearDailyLogSaveQueue(USER);
  authState.user = { id: USER, email: 'offline@example.com' };
  db.getDailyLog.mockResolvedValue(DAILY_LOG);
  db.upsertDailyLog.mockResolvedValue(DAILY_LOG);
  db.getMealLogs.mockResolvedValue([]);
  db.getMealFoods.mockResolvedValue([]);
  db.getRecentMeals.mockResolvedValue([]);
  db.getProfile.mockResolvedValue(null);
  db.saveMeal.mockResolvedValue(undefined);
  db.deleteMeal.mockResolvedValue(undefined);
});

describe('MacroTrackerPage offline resilience (Issue #6)', () => {
  it('Case A: opened offline shows a plain error with Retry, overlays queued meals, and queues manual saves', async () => {
    enqueueMealSave(USER, TODAY, 'breakfast', {
      rawInput: 'Oats',
      mealTime: '08:00',
      foods: [
        {
          food_name: 'Oatmeal',
          quantity: 1,
          unit: 'bowl',
          calories: 300,
          protein_g: 10,
          carbs_g: 50,
          fat_g: 6,
          confidence: null,
        },
      ],
    });
    db.getDailyLog.mockRejectedValue(new TypeError('Failed to fetch'));
    db.upsertDailyLog.mockRejectedValue(new TypeError('Failed to fetch'));
    db.saveMeal.mockRejectedValue(new Error('Meal save failed (save_meal): TypeError: Failed to fetch'));

    const user = userEvent.setup();
    renderMacros();

    // Plain load error with Retry (no raw TypeError, not stuck on loading skeleton).
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toMatch(/TypeError|Failed to fetch|save_meal/i);
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();

    // Pre-existing locally queued breakfast is overlaid right away even when server load failed.
    const breakfast = screen.getByRole('region', { name: 'Breakfast' });
    expect(within(breakfast).getByText(/Oatmeal/)).toBeInTheDocument();

    // Saving a manual food into Snack while offline queues it and shows plain offline status.
    const snack = screen.getByRole('region', { name: 'Snack' });
    await user.click(within(snack).getByRole('button', { name: /^Add Snack\b/ }));
    await user.click(within(snack).getByRole('button', { name: /add food manually/i }));
    await user.type(within(snack).getByLabelText('Food name'), 'Protein bar (offline)');
    await user.type(within(snack).getByLabelText(/^Cal$/), '200');
    await user.type(within(snack).getByLabelText(/^P \(g\)$/), '20');
    await user.click(within(snack).getByRole('button', { name: /^Save$/ }));

    await waitFor(() => {
      expect(getPendingMealSaves(USER).some((item) => item.slot === 'snack')).toBe(true);
    });
    expect(within(snack).getByText(/Protein bar \(offline\)/)).toBeInTheDocument();
    expect(within(snack).getByRole('status')).toHaveTextContent(/saved on this device.*will sync/i);
    expect(within(snack).queryByRole('alert')).toBeNull();
  });

  it('Case B: saving offline after loading online shows plain will-sync status and flushes on online event without reload', async () => {
    const user = userEvent.setup();
    renderMacros();
    const snack = await screen.findByRole('region', { name: 'Snack' });

    // Connection drops after page loaded online.
    db.saveMeal.mockRejectedValueOnce(new Error('Meal save failed (save_meal): TypeError: Failed to fetch'));

    await user.click(within(snack).getByRole('button', { name: /^Add Snack\b/ }));
    await user.click(within(snack).getByRole('button', { name: /add food manually/i }));
    await user.type(within(snack).getByLabelText('Food name'), 'Protein bar');
    await user.type(within(snack).getByLabelText(/^Cal$/), '200');
    await user.type(within(snack).getByLabelText(/^P \(g\)$/), '20');
    await user.click(within(snack).getByRole('button', { name: /^Save$/ }));

    // Queued with plain status, NOT raw RPC/TypeError failure copy.
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(1));
    expect(within(snack).getByText(/Protein bar/)).toBeInTheDocument();
    expect(within(snack).getByRole('status')).toHaveTextContent(/saved on this device.*will sync/i);
    expect(screen.queryByText(/save_meal|TypeError|Failed to fetch/i)).toBeNull();

    // Connection returns — server now accepts the save and returns the saved meal on reload.
    const serverRow = makeServerMealLog('snack', SAMPLE_SNACK);
    const serverFoods = makeServerMealFoods(serverRow.id, SAMPLE_SNACK);
    db.saveMeal.mockResolvedValueOnce(undefined);
    db.getMealLogs.mockResolvedValue([serverRow]);
    db.getMealFoods.mockResolvedValue(serverFoods);

    act(() => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
    await waitFor(() => {
      expect(within(snack).queryByText(/saved on this device/i)).toBeNull();
    });
    expect(within(snack).getByText(/1 bar Protein bar/)).toBeInTheDocument();
  });

  it('Case B reload race: stale pre-flush server read cannot wipe a newly flushed meal', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK);
    const serverRow = makeServerMealLog('snack', SAMPLE_SNACK);
    const serverFoods = makeServerMealFoods(serverRow.id, SAMPLE_SNACK);

    let resolveStaleRead!: (logs: MealLog[]) => void;
    let mealReads = 0;
    db.getMealLogs.mockImplementation(() => {
      mealReads += 1;
      if (mealReads === 1) {
        return new Promise<MealLog[]>((resolve) => {
          resolveStaleRead = resolve;
        });
      }
      return Promise.resolve([serverRow]);
    });
    db.getMealFoods.mockImplementation((ids: string[]) =>
      Promise.resolve(ids.includes(serverRow.id) ? serverFoods : []),
    );

    renderMacros();

    // Wait for the mount flush to complete and post-flush read to land.
    await waitFor(() => expect(db.saveMeal).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
    const snack = await screen.findByRole('region', { name: 'Snack' });
    expect(await within(snack).findByText(/1 bar Protein bar/)).toBeInTheDocument();

    // Now the stale pre-flush read resolves with [] — it MUST NOT paint over the meal.
    await act(async () => {
      resolveStaleRead([]);
      await Promise.resolve();
    });

    expect(within(snack).getByText(/1 bar Protein bar/)).toBeInTheDocument();
  });

  it('Sync now button makes a new save attempt from a queued failure and clears pending notice on success', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'TypeError: Failed to fetch');
    // Initial mount flush fails so the slot stays queued with Sync now.
    db.saveMeal.mockRejectedValueOnce(new Error('Meal save failed (save_meal): TypeError: Failed to fetch'));

    const user = userEvent.setup();
    renderMacros();

    const snack = await screen.findByRole('region', { name: 'Snack' });
    await waitFor(() => expect(db.saveMeal).toHaveBeenCalledTimes(1));
    expect(within(snack).getByRole('status')).toHaveTextContent(/saved on this device/i);

    const serverRow = makeServerMealLog('snack', SAMPLE_SNACK);
    const serverFoods = makeServerMealFoods(serverRow.id, SAMPLE_SNACK);
    db.saveMeal.mockResolvedValueOnce(undefined);
    db.getMealLogs.mockResolvedValue([serverRow]);
    db.getMealFoods.mockResolvedValue(serverFoods);

    const callsBefore = db.saveMeal.mock.calls.length;
    await user.click(within(snack).getByRole('button', { name: /sync now/i }));

    await waitFor(() => expect(db.saveMeal.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
    await waitFor(() => {
      expect(within(snack).queryByText(/saved on this device/i)).toBeNull();
    });
  });

  it('flushes queued meals on window focus without reload', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'offline');
    // Mount flush fails; later window focus retries and succeeds.
    db.saveMeal.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(undefined);
    const serverRow = makeServerMealLog('snack', SAMPLE_SNACK);
    const serverFoods = makeServerMealFoods(serverRow.id, SAMPLE_SNACK);

    renderMacros();
    await waitFor(() => expect(db.saveMeal).toHaveBeenCalledTimes(1));
    expect(getPendingMealSaves(USER)).toHaveLength(1);

    db.getMealLogs.mockResolvedValue([serverRow]);
    db.getMealFoods.mockResolvedValue(serverFoods);

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(db.saveMeal).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
  });

  it('clearing a locally queued-only meal (server known empty) dequeues it without calling deleteMeal', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'offline');
    // The page loaded fine (no snack on the server); only the replay is failing.
    db.saveMeal.mockRejectedValue(new TypeError('Failed to fetch'));

    const user = userEvent.setup();
    renderMacros();

    await waitFor(() => expect(db.saveMeal).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Snack' })).getByRole('button', { name: /^Clear$/ }),
      ).toBeInTheDocument(),
    );
    const snack = screen.getByRole('region', { name: 'Snack' });
    await user.click(within(snack).getByRole('button', { name: /^Clear$/ }));
    await user.click(within(snack).getByRole('button', { name: /^Clear meal$/ }));

    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
    expect(db.deleteMeal).not.toHaveBeenCalled();
    expect(within(snack).getByRole('button', { name: /^Add Snack\b/ })).toBeInTheDocument();
  });

  it('clearing a queued meal after a failed load still attempts the server delete and keeps it on failure', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'offline');
    db.getDailyLog.mockRejectedValue(new TypeError('Failed to fetch'));
    db.saveMeal.mockRejectedValue(new TypeError('Failed to fetch'));

    const user = userEvent.setup();
    renderMacros();

    const snack = await screen.findByRole('region', { name: 'Snack' });
    await user.click(within(snack).getByRole('button', { name: /^Clear$/ }));
    await user.click(within(snack).getByRole('button', { name: /^Clear meal$/ }));

    // Server state is unknown, so Clear can't assume the queued copy is the
    // only one: it tries the server, fails offline, and keeps the item.
    expect(await within(snack).findByRole('alert')).toHaveTextContent(/offline|reconnect/i);
    expect(getPendingMealSaves(USER)).toHaveLength(1);
  });

  it('does not apply user A\'s in-flight flush result after switching to user B', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'offline');
    let releaseFlush!: () => void;
    db.saveMeal.mockImplementation(
      () => new Promise<void>((resolve) => { releaseFlush = resolve; }),
    );
    const view = renderMacros();
    await waitFor(() => expect(db.saveMeal).toHaveBeenCalledTimes(1));

    authState.user = { id: 'user-other', email: 'other@example.com' };
    db.getDailyLog.mockResolvedValue({ ...DAILY_LOG, id: 'dl-other', user_id: 'user-other' });
    db.getMealLogs.mockResolvedValue([]);
    db.getMealFoods.mockResolvedValue([]);
    view.rerender(
      <MemoryRouter initialEntries={['/macros']}>
        <MacroTrackerPage />
      </MemoryRouter>,
    );

    const snack = await screen.findByRole('region', { name: 'Snack' });
    await act(async () => {
      releaseFlush();
      await Promise.resolve();
    });

    // User B never sees User A's queued snack.
    expect(within(snack).queryByText(/Protein bar/)).toBeNull();
  });

  it('clearing a queued meal while its flush is in flight waits and deletes it from the server', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'offline');
    let releaseFlush!: () => void;
    db.saveMeal.mockImplementation(
      () => new Promise<void>((resolve) => { releaseFlush = resolve; }),
    );
    renderMacros();

    const snack = await screen.findByRole('region', { name: 'Snack' });
    await waitFor(() => expect(db.saveMeal).toHaveBeenCalledTimes(1));

    // User clicks Clear synchronously while the mount flush is truly in flight.
    fireEvent.click(within(snack).getByRole('button', { name: /^Clear$/ }));
    fireEvent.click(within(snack).getByRole('button', { name: /^Clear meal$/ }));
    await Promise.resolve();
    expect(db.deleteMeal).not.toHaveBeenCalled();

    // Flush succeeds on server, then Clear acquires the lock and sees the item
    // is no longer queued-only -> must delete on server!
    await act(async () => {
      releaseFlush();
      await Promise.resolve();
    });

    await waitFor(() => expect(db.deleteMeal).toHaveBeenCalledWith(DAILY_LOG.id, 'snack'));
    expect(getPendingMealSaves(USER)).toEqual([]);
  });
});

describe('MacroTrackerPage date change after a failed read (wrong-day writes)', () => {
  const YESTERDAY = format(subDays(new Date(), 1), 'yyyy-MM-dd');
  const BREAKFAST: QueuedMealInput = {
    rawInput: 'Eggs',
    mealTime: '08:00',
    foods: [
      {
        food_name: 'Scrambled eggs',
        quantity: 3,
        unit: 'egg',
        calories: 240,
        protein_g: 18,
        carbs_g: 2,
        fat_g: 16,
        confidence: null,
      },
    ],
  };
  let offline = false;

  function setOffline(value: boolean) {
    offline = value;
    Object.defineProperty(window.navigator, 'onLine', { configurable: true, get: () => !value });
  }

  afterEach(() => {
    delete (window.navigator as unknown as { onLine?: boolean }).onLine;
  });

  function wireServer() {
    offline = false;
    const breakfastRow = makeServerMealLog('breakfast', BREAKFAST);
    const breakfastFoods = makeServerMealFoods(breakfastRow.id, BREAKFAST);
    const failFetch = () => {
      throw new TypeError('Failed to fetch');
    };
    db.getDailyLog.mockImplementation(async (_user: string, d: string) => {
      if (offline) failFetch();
      if (d === TODAY) return DAILY_LOG;
      if (d === YESTERDAY) {
        return { ...DAILY_LOG, id: 'dl-yesterday', log_date: YESTERDAY } as DailyLog;
      }
      return null;
    });
    db.getMealLogs.mockImplementation(async (id: string) => {
      if (offline) failFetch();
      return id === DAILY_LOG.id ? [breakfastRow] : [];
    });
    db.getMealFoods.mockImplementation(async (ids: string[]) => {
      if (offline) failFetch();
      return ids.includes(breakfastRow.id) ? breakfastFoods : [];
    });
    db.saveMeal.mockImplementation(async () => {
      if (offline) throw new Error('Meal save failed (save_meal): TypeError: Failed to fetch');
    });
    db.deleteMeal.mockImplementation(async () => {
      if (offline) throw new Error('Meal delete failed (delete_meal): TypeError: Failed to fetch');
    });
  }

  async function goToYesterdayOffline(
    user: ReturnType<typeof userEvent.setup>,
    beforeLeavingToday?: () => void,
  ) {
    // Re-query each time: the slot cards remount when the meal read finishes.
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Breakfast' })).getByText(/Scrambled eggs/),
      ).toBeInTheDocument(),
    );
    beforeLeavingToday?.();
    setOffline(true);
    await user.click(screen.getByRole('button', { name: 'Previous day' }));
    await screen.findByRole('alert');
  }

  it('never shows or writes yesterday\'s queued meal against today\'s daily log', async () => {
    wireServer();
    const user = userEvent.setup();
    renderMacros();
    await goToYesterdayOffline(user);

    // Today's breakfast must not appear under yesterday's header.
    const breakfast = screen.getByRole('region', { name: 'Breakfast' });
    expect(within(breakfast).queryByText(/Scrambled eggs/)).toBeNull();

    // Add a lunch for yesterday while offline: it queues for yesterday.
    const lunch = screen.getByRole('region', { name: 'Lunch' });
    await user.click(within(lunch).getByRole('button', { name: /^Add Lunch\b/ }));
    await user.click(within(lunch).getByRole('button', { name: /add food manually/i }));
    await user.type(within(lunch).getByLabelText('Food name'), 'Turkey wrap');
    await user.type(within(lunch).getByLabelText(/^Cal$/), '450');
    await user.click(within(lunch).getByRole('button', { name: /^Save$/ }));
    await waitFor(() => {
      expect(getPendingMealSaves(USER).map((item) => [item.date, item.slot])).toEqual([
        [YESTERDAY, 'lunch'],
      ]);
    });

    // Reconnect: the flush must resolve yesterday's own daily log.
    setOffline(false);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
    expect(db.saveMeal).toHaveBeenCalledWith(
      'dl-yesterday',
      'lunch',
      expect.objectContaining({ rawInput: '' }),
      USER,
    );
    for (const call of db.saveMeal.mock.calls) {
      expect(call[0]).not.toBe(DAILY_LOG.id);
    }
  });

  it('Clear on a changed date never deletes today\'s meal', async () => {
    wireServer();
    const user = userEvent.setup();
    renderMacros();
    // Yesterday's breakfast was queued on this device while offline.
    await goToYesterdayOffline(user, () =>
      enqueueMealSave(USER, YESTERDAY, 'breakfast', SAMPLE_SNACK, 'offline'),
    );

    // Yesterday's queued breakfast is on screen; server state for yesterday is unknown.
    const breakfast = screen.getByRole('region', { name: 'Breakfast' });
    expect(within(breakfast).getByText(/1 bar Protein bar/)).toBeInTheDocument();
    await user.click(within(breakfast).getByRole('button', { name: /^Clear$/ }));
    await user.click(within(breakfast).getByRole('button', { name: /^Clear meal$/ }));

    // The server delete for yesterday fails offline: clear error, item kept.
    expect(await within(breakfast).findByRole('alert')).toHaveTextContent(/offline|reconnect/i);
    expect(db.deleteMeal).not.toHaveBeenCalledWith(DAILY_LOG.id, 'breakfast');
    expect(getPendingMealSaves(USER).map((item) => [item.date, item.slot])).toEqual([
      [YESTERDAY, 'breakfast'],
    ]);
  });

  it('Retry waits for the daily-log reload before flushing queued meals', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'offline');
    db.getDailyLog.mockRejectedValue(new TypeError('Failed to fetch'));
    db.saveMeal.mockRejectedValue(new TypeError('Failed to fetch'));
    const user = userEvent.setup();
    renderMacros();
    await screen.findByRole('button', { name: /retry/i });
    await waitFor(() => expect(db.getDailyLog.mock.calls.length).toBeGreaterThanOrEqual(2));
    await act(async () => {
      await Promise.resolve();
    });

    let releaseRead!: (row: DailyLog) => void;
    db.getDailyLog.mockReset();
    db.getDailyLog
      .mockImplementationOnce(
        () => new Promise<DailyLog>((resolve) => {
          releaseRead = resolve;
        }),
      )
      .mockResolvedValue(DAILY_LOG);
    db.saveMeal.mockReset();
    db.saveMeal.mockResolvedValue(undefined);

    await user.click(screen.getByRole('button', { name: /retry/i }));
    await act(async () => {
      await Promise.resolve();
    });
    // Only the reload's read is in flight; the flush has not started.
    expect(db.getDailyLog).toHaveBeenCalledTimes(1);
    expect(db.saveMeal).not.toHaveBeenCalled();

    await act(async () => {
      releaseRead(DAILY_LOG);
    });
    await waitFor(() =>
      expect(db.saveMeal).toHaveBeenCalledWith(DAILY_LOG.id, 'snack', SAMPLE_SNACK, USER),
    );
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
  });
});

describe('MacroTrackerPage pending notices after a live save drains the queue', () => {
  it('clears another slot\'s "will sync" notice when the post-save flush syncs it', async () => {
    enqueueMealSave(USER, TODAY, 'snack', SAMPLE_SNACK, 'TypeError: Failed to fetch');
    let snackAttempts = 0;
    db.saveMeal.mockImplementation(async (_id: string, slot: string) => {
      if (slot === 'snack') {
        snackAttempts += 1;
        if (snackAttempts === 1) throw new TypeError('Failed to fetch');
      }
    });

    const user = userEvent.setup();
    renderMacros();
    await waitFor(() => expect(snackAttempts).toBe(1));
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Snack' })).getByRole('status'),
      ).toHaveTextContent(/saved on this device/i),
    );

    // A live lunch save succeeds; the drain after it syncs the queued snack.
    const lunch = screen.getByRole('region', { name: 'Lunch' });
    await user.click(within(lunch).getByRole('button', { name: /^Add Lunch\b/ }));
    await user.click(within(lunch).getByRole('button', { name: /add food manually/i }));
    await user.type(within(lunch).getByLabelText('Food name'), 'Turkey wrap');
    await user.type(within(lunch).getByLabelText(/^Cal$/), '450');
    await user.click(within(lunch).getByRole('button', { name: /^Save$/ }));

    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Snack' })).queryByText(/saved on this device/i),
      ).toBeNull(),
    );
  });
});

describe('MacroTrackerPage load error vs queued daily-log status', () => {
  it('does not show a queued daily-log sync notice as a load error with Retry', async () => {
    // A daily-totals correction for today is queued and still can't sync.
    enqueueDailyLogSave(USER, TODAY, { weekly_weight_lb: 200 }, 'TypeError: Failed to fetch');
    db.upsertDailyLog.mockRejectedValue(new TypeError('Failed to fetch'));

    renderMacros();
    await waitFor(() => expect(db.getMealLogs).toHaveBeenCalledWith(DAILY_LOG.id));
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Snack' })).toBeInTheDocument(),
    );
    await act(async () => {
      await Promise.resolve();
    });

    // The meals page loaded fine: no load-error alert or page-level Retry.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Retry$/ })).toBeNull();
  });
});

describe('MacroTrackerPage server rejections (not connectivity problems)', () => {
  const RLS_REJECTION = new Error(
    'Meal save failed (save_meal): new row violates row-level security policy for table "meal_logs"',
  );

  async function saveSnackThatServerRejects(user: ReturnType<typeof userEvent.setup>) {
    db.saveMeal.mockRejectedValue(RLS_REJECTION);
    renderMacros();
    await waitFor(() => expect(db.getMealLogs).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Snack' })).getByRole('button', { name: /^Add Snack\b/ }),
      ).toBeInTheDocument(),
    );
    const snack = screen.getByRole('region', { name: 'Snack' });
    await user.click(within(snack).getByRole('button', { name: /^Add Snack\b/ }));
    await user.click(within(snack).getByRole('button', { name: /add food manually/i }));
    await user.type(within(snack).getByLabelText('Food name'), 'Protein bar');
    await user.type(within(snack).getByLabelText(/^Cal$/), '200');
    await user.click(within(snack).getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(1));
    return snack;
  }

  it('keeps the meal on the device but says plainly the server did not accept it', async () => {
    const user = userEvent.setup();
    const snack = await saveSnackThatServerRejects(user);

    const notice = await within(snack).findByRole('alert');
    expect(notice).toHaveTextContent(/server didn.t accept this change/i);
    expect(notice).not.toHaveTextContent(/will sync|connection|offline|couldn.t reach/i);
    expect(notice).not.toHaveTextContent(/row-level|save_meal|violates/i);
    expect(within(snack).getByRole('button', { name: /^Retry$/ })).toBeInTheDocument();
    expect(within(snack).getByRole('button', { name: /^Discard$/ })).toBeInTheDocument();
    expect(within(snack).getByText(/Protein bar/)).toBeInTheDocument();
    expect(getPendingMealSaves(USER)[0].status).toBe('rejected');
  });

  it('does not auto-retry a rejected meal on focus, online or tab resume', async () => {
    const user = userEvent.setup();
    await saveSnackThatServerRejects(user);
    const calls = db.saveMeal.mock.calls.length;

    act(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(db.saveMeal.mock.calls.length).toBe(calls);
    expect(getPendingMealSaves(USER)).toHaveLength(1);
  });

  it('Retry makes a new save attempt for a rejected meal', async () => {
    const user = userEvent.setup();
    const snack = await saveSnackThatServerRejects(user);
    const calls = db.saveMeal.mock.calls.length;
    db.saveMeal.mockResolvedValue(undefined);

    await user.click(within(snack).getByRole('button', { name: /^Retry$/ }));

    await waitFor(() => expect(db.saveMeal.mock.calls.length).toBe(calls + 1));
    expect(db.saveMeal).toHaveBeenLastCalledWith(
      DAILY_LOG.id,
      'snack',
      expect.objectContaining({ foods: [expect.objectContaining({ food_name: 'Protein bar' })] }),
      USER,
    );
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
  });

  it('Discard removes the rejected item and reloads the slot from the server', async () => {
    const user = userEvent.setup();
    const snack = await saveSnackThatServerRejects(user);
    const serverRow = makeServerMealLog('snack', SAMPLE_SNACK);
    db.getMealLogs.mockResolvedValue([{ ...serverRow, raw_input: 'Server snack' }]);
    db.getMealFoods.mockResolvedValue(makeServerMealFoods(serverRow.id, SAMPLE_SNACK));
    const reads = db.getMealLogs.mock.calls.length;

    await user.click(within(snack).getByRole('button', { name: /^Discard$/ }));

    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
    await waitFor(() => expect(db.getMealLogs.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Snack' })).getByText(/Server snack/),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByText(/server didn.t accept/i)).toBeNull();
  });
});
