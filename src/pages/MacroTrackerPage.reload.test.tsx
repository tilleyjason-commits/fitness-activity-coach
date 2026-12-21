import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCallback, useMemo, useState } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { format } from 'date-fns';
import MacroTrackerPage from '~/pages/MacroTrackerPage';
import type { DailyLog, MealFood, MealLog } from '~/lib/types';

/**
 * Background reloads (after a save, clear, flush, Retry or Discard, or the
 * daily-log hook's own re-read) for the same user and date must keep the meal
 * cards mounted: swapping the grid for skeletons unmounts every MealCard,
 * drops focus to <body> and throws away drafts being edited in other slots.
 * The skeleton is only for the first load of a user + date.
 */

const getMealLogsMock = vi.fn();
const getMealFoodsMock = vi.fn();
const deleteMealMock = vi.fn();
const getDailyLogMock = vi.fn();
const upsertDailyLogMock = vi.fn();
const saveMealMock = vi.fn();

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 't@t.com' }, loading: false }),
}));

vi.mock('~/lib/db', () => ({
  getMealLogs: (...args: unknown[]) => getMealLogsMock(...args),
  getMealFoods: (...args: unknown[]) => getMealFoodsMock(...args),
  getDailyLog: (...args: unknown[]) => getDailyLogMock(...args),
  getProfile: () => Promise.resolve(null),
  getRecentMeals: () => Promise.resolve([]),
  upsertDailyLog: (...args: unknown[]) => upsertDailyLogMock(...args),
  saveMeal: (...args: unknown[]) => saveMealMock(...args),
  deleteMeal: (...args: unknown[]) => deleteMealMock(...args),
  calculateMacros: vi.fn(),
  calculatePhotoMacros: vi.fn(),
}));

function dailyLogFor(date: string): DailyLog {
  return { id: `dl-${date}`, user_id: 'user-1', log_date: date } as DailyLog;
}

// A stateful stand-in for useDailyLog: like the real hook, a reload that is
// not silent flips `loading` until it settles (the real hook also re-reads on
// its own after flushing queued daily-log saves). Each reload waits on the
// current gate so tests can hold it open.
let reloadGate: Promise<void> = Promise.resolve();
const reloadCalls: Array<{ silent: boolean }> = [];
let hookReload: ((options?: { silent?: boolean }) => Promise<DailyLog | null>) | null = null;
// When true the date starts with no daily_logs row; the first reload after it
// is created (the first meal save) publishes the row, as the real hook does.
let startWithoutDailyLog = false;

vi.mock('~/hooks/useDailyLog', () => ({
  useDailyLog: (date: string) => {
    const [loading, setLoading] = useState(false);
    const [rowCreated, setRowCreated] = useState(false);
    const log = useMemo(
      () => (startWithoutDailyLog && !rowCreated ? null : dailyLogFor(date)),
      [date, rowCreated],
    );
    const reload = useCallback(async (options?: { silent?: boolean }) => {
      reloadCalls.push({ silent: Boolean(options?.silent) });
      if (!options?.silent) setLoading(true);
      await reloadGate;
      setLoading(false);
      if (startWithoutDailyLog && upsertDailyLogMock.mock.calls.length > 0) {
        setRowCreated(true);
        return dailyLogFor(date);
      }
      return log;
    }, [date, log]);
    hookReload = reload;
    return { log, loading, saving: false, error: null, loadError: null, pending: false, save: vi.fn(), reload };
  },
}));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const today = format(new Date(), 'yyyy-MM-dd');

function lunchLog(): MealLog {
  return {
    id: 'lunch-id',
    daily_log_id: `dl-${today}`,
    meal_slot: 'lunch',
    meal_time: null,
    raw_input: 'chicken bowl',
    total_calories: 300,
    total_protein_g: 30,
    total_carbs_g: 20,
    total_fat_g: 10,
    created_at: '2026-01-01T00:00:00Z',
  } as MealLog;
}

function chicken(): MealFood {
  return {
    id: 'f-1',
    meal_log_id: 'lunch-id',
    food_name: 'Chicken',
    quantity: 1,
    unit: null,
    calories: 300,
    protein_g: 0,
    carbs_g: 0,
    fat_g: 0,
    confidence: 'high',
    created_at: '2026-01-01T00:00:00Z',
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/macros']}>
      <MacroTrackerPage />
    </MemoryRouter>,
  );
}

const skeleton = () => screen.queryByRole('status', { name: 'Loading meals' });

/** Records whether the skeleton grid is ever inserted, even briefly. */
function watchForSkeleton() {
  let seen = false;
  const scan = (records: MutationRecord[]) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (
          node instanceof Element &&
          (node.matches('[aria-label="Loading meals"]') ||
            node.querySelector('[aria-label="Loading meals"]'))
        ) {
          seen = true;
        }
      }
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document.body, { childList: true, subtree: true });
  return {
    seen: () => {
      scan(observer.takeRecords());
      return seen;
    },
    stop: () => observer.disconnect(),
  };
}

async function renderWithLunch() {
  const user = userEvent.setup();
  renderPage();
  const lunchCard = await screen.findByRole('region', { name: 'Lunch' });
  await within(lunchCard).findByText(/Chicken/);
  return { user, lunchCard };
}

describe('MacroTrackerPage background reloads keep cards mounted', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Drop any queued *Once values a failed test left behind.
    getMealLogsMock.mockReset();
    getMealFoodsMock.mockReset();
    localStorage.clear();
    reloadGate = Promise.resolve();
    reloadCalls.length = 0;
    hookReload = null;
    startWithoutDailyLog = false;
    deleteMealMock.mockResolvedValue(undefined);
    getDailyLogMock.mockResolvedValue(null);
    upsertDailyLogMock.mockImplementation((row: { log_date: string }) =>
      Promise.resolve(dailyLogFor(row.log_date)),
    );
    saveMealMock.mockResolvedValue(undefined);
  });

  it('keeps cards mounted when the first meal save creates the day\'s daily log', async () => {
    startWithoutDailyLog = true;
    localStorage.setItem(
      'fac-meal-favorites-v1:user-1',
      JSON.stringify([
        {
          id: 'fav-1',
          slot: 'lunch',
          label: 'Chicken bowl',
          mealTime: '12:30',
          foods: [
            {
              food_name: 'Chicken',
              quantity: 1,
              unit: null,
              calories: 300,
              protein_g: 30,
              carbs_g: 0,
              fat_g: 5,
              confidence: 'high',
            },
          ],
          createdAt: '2026-12-20T00:00:00Z',
        },
      ]),
    );
    // Every meals read waits until the test releases it, so a loading state
    // set by any of them stays on screen long enough to be observed.
    const mealsRead = deferred<MealLog[]>();
    getMealLogsMock.mockImplementation(() => mealsRead.promise);
    getMealFoodsMock.mockResolvedValue([chicken()]);
    const user = userEvent.setup();
    renderPage();

    await user.click(await screen.findByRole('button', { name: /^Add Dinner/i }));
    const dinnerCard = screen.getByRole('region', { name: 'Dinner' });
    await user.type(within(dinnerCard).getByLabelText('Dinner description'), 'pasta');

    const lunchCard = screen.getByRole('region', { name: 'Lunch' });
    const watcher = watchForSkeleton();
    await user.click(within(lunchCard).getByRole('button', { name: 'Chicken bowl' }));
    await waitFor(() => expect(saveMealMock).toHaveBeenCalled());
    await waitFor(() => expect(getMealLogsMock).toHaveBeenCalledWith(`dl-${today}`));

    // The new row's first meals read is in flight: no skeleton, nothing remounts.
    expect(skeleton()).toBeNull();
    expect(screen.getByRole('region', { name: 'Dinner' })).toBe(dinnerCard);

    await act(async () => {
      mealsRead.resolve([lunchLog()]);
      await mealsRead.promise;
    });
    expect(await within(screen.getByRole('region', { name: 'Lunch' })).findByText(/Chicken/)).toBeInTheDocument();
    expect(watcher.seen()).toBe(false);
    watcher.stop();
    expect(screen.getByRole('region', { name: 'Dinner' })).toBe(dinnerCard);
    expect(within(dinnerCard).getByLabelText('Dinner description')).toHaveValue('pasta');
  });

  it('moves focus to "Add Lunch" after a successful Clear while the reload is still in flight', async () => {
    const mealsReload = deferred<MealLog[]>();
    getMealLogsMock.mockResolvedValueOnce([lunchLog()]).mockReturnValueOnce(mealsReload.promise);
    getMealFoodsMock.mockResolvedValueOnce([chicken()]).mockResolvedValue([]);
    const { user, lunchCard } = await renderWithLunch();
    const gate = deferred();
    reloadGate = gate.promise;
    const watcher = watchForSkeleton();

    await user.click(within(lunchCard).getByRole('button', { name: /^clear$/i }));
    await user.click(within(lunchCard).getByRole('button', { name: /^clear meal$/i }));
    await waitFor(() => expect(deleteMealMock).toHaveBeenCalledWith(`dl-${today}`, 'lunch'));

    // Reload still pending: the cards stay on screen, no skeleton grid.
    expect(skeleton()).toBeNull();
    expect(screen.getByRole('region', { name: 'Lunch' })).toBe(lunchCard);
    expect(document.activeElement).not.toBe(document.body);

    await act(async () => {
      mealsReload.resolve([]);
      gate.resolve();
      await gate.promise;
    });

    const addLunch = await screen.findByRole('button', { name: /^Add Lunch/i });
    await waitFor(() => expect(document.activeElement).toBe(addLunch));
    expect(watcher.seen()).toBe(false);
    watcher.stop();
  });

  it('keeps a draft typed in another slot through the reload after a Clear', async () => {
    const mealsReload = deferred<MealLog[]>();
    getMealLogsMock.mockResolvedValueOnce([lunchLog()]).mockReturnValueOnce(mealsReload.promise);
    getMealFoodsMock.mockResolvedValueOnce([chicken()]).mockResolvedValue([]);
    const { user, lunchCard } = await renderWithLunch();

    // Start a dinner draft before clearing lunch.
    await user.click(screen.getByRole('button', { name: /^Add Dinner/i }));
    const dinnerCard = screen.getByRole('region', { name: 'Dinner' });
    await user.type(within(dinnerCard).getByLabelText('Dinner description'), 'salmon and rice');
    reloadGate = deferred().promise;

    await user.click(within(lunchCard).getByRole('button', { name: /^clear$/i }));
    await user.click(within(lunchCard).getByRole('button', { name: /^clear meal$/i }));
    await waitFor(() => expect(deleteMealMock).toHaveBeenCalled());

    await act(async () => {
      mealsReload.resolve([]);
      await mealsReload.promise;
    });
    await screen.findByRole('button', { name: /^Add Lunch/i });

    const dinnerNow = screen.getByRole('region', { name: 'Dinner' });
    expect(dinnerNow).toBe(dinnerCard);
    expect(within(dinnerNow).getByLabelText('Dinner description')).toHaveValue('salmon and rice');
  });

  it('keeps an in-progress edit when the daily-log hook re-reads the same date on its own', async () => {
    getMealLogsMock.mockResolvedValue([lunchLog()]);
    getMealFoodsMock.mockResolvedValue([chicken()]);
    const { user, lunchCard } = await renderWithLunch();

    await user.click(within(lunchCard).getByRole('button', { name: /^edit$/i }));
    const description = within(lunchCard).getByLabelText('Lunch description');
    await user.clear(description);
    await user.type(description, 'chicken bowl, extra rice');
    description.focus();

    const gate = deferred();
    reloadGate = gate.promise;
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = hookReload!();
    });

    // While the hook is loading, nothing unmounts and focus stays put.
    expect(skeleton()).toBeNull();
    expect(screen.getByRole('region', { name: 'Lunch' })).toBe(lunchCard);
    expect(document.activeElement).toBe(description);

    await act(async () => {
      gate.resolve();
      await pending;
    });
    expect(screen.getByRole('region', { name: 'Lunch' })).toBe(lunchCard);
    expect(within(lunchCard).getByLabelText('Lunch description')).toHaveValue('chicken bowl, extra rice');
  });

  it('keeps cards mounted when Retry reloads the same date after a failed background read', async () => {
    getMealLogsMock
      .mockResolvedValueOnce([lunchLog()])
      .mockRejectedValueOnce(new Error('Failed to fetch'));
    getMealFoodsMock.mockResolvedValueOnce([chicken()]).mockResolvedValue([]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { user, lunchCard } = await renderWithLunch();

    // Clear succeeds, but the follow-up read fails: Retry is offered.
    await user.click(within(lunchCard).getByRole('button', { name: /^clear$/i }));
    await user.click(within(lunchCard).getByRole('button', { name: /^clear meal$/i }));
    const retry = await screen.findByRole('button', { name: /^retry$/i });

    await user.click(screen.getByRole('button', { name: /^Add Dinner/i }));
    const dinnerCard = screen.getByRole('region', { name: 'Dinner' });
    await user.type(within(dinnerCard).getByLabelText('Dinner description'), 'tofu');

    const gate = deferred();
    const mealsReload = deferred<MealLog[]>();
    reloadGate = gate.promise;
    getMealLogsMock.mockReturnValueOnce(mealsReload.promise);
    await user.click(retry);
    expect(reloadCalls.at(-1)).toEqual({ silent: false });
    expect(skeleton()).toBeNull();

    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    // Meals read (not silent) still in flight.
    expect(getMealLogsMock).toHaveBeenCalledTimes(3);
    expect(skeleton()).toBeNull();
    await act(async () => {
      mealsReload.resolve([]);
      await mealsReload.promise;
    });

    expect(screen.getByRole('region', { name: 'Dinner' })).toBe(dinnerCard);
    expect(within(dinnerCard).getByLabelText('Dinner description')).toHaveValue('tofu');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('still shows the skeleton while retrying a failed first load', async () => {
    getMealLogsMock.mockRejectedValueOnce(new Error('Failed to fetch'));
    getMealFoodsMock.mockResolvedValue([]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    renderPage();
    const retry = await screen.findByRole('button', { name: /^retry$/i });

    const mealsReload = deferred<MealLog[]>();
    getMealLogsMock.mockReturnValueOnce(mealsReload.promise);
    await user.click(retry);
    expect(skeleton()).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Lunch' })).toBeNull();

    getMealFoodsMock.mockResolvedValueOnce([chicken()]);
    await act(async () => {
      mealsReload.resolve([lunchLog()]);
      await mealsReload.promise;
    });
    const lunchCard = await screen.findByRole('region', { name: 'Lunch' });
    expect(within(lunchCard).getByText(/Chicken/)).toBeInTheDocument();
    expect(skeleton()).toBeNull();
  });

  it('still shows the skeleton for the first load of a newly selected date', async () => {
    getMealLogsMock.mockResolvedValueOnce([lunchLog()]);
    getMealFoodsMock.mockResolvedValueOnce([chicken()]).mockResolvedValue([]);
    const { user } = await renderWithLunch();

    const otherDay = deferred<MealLog[]>();
    getMealLogsMock.mockReturnValueOnce(otherDay.promise);
    await user.click(screen.getByRole('button', { name: 'Previous day' }));

    // The previous day's meals never show under the new date.
    expect(skeleton()).toBeInTheDocument();
    expect(screen.queryByText(/Chicken/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Lunch' })).toBeNull();

    await act(async () => {
      otherDay.resolve([]);
      await otherDay.promise;
    });
    expect(await screen.findByRole('button', { name: /^Add Lunch/i })).toBeInTheDocument();
    expect(screen.queryByText(/Chicken/)).toBeNull();
    expect(skeleton()).toBeNull();
  });

  it('shows the skeleton again when returning to a date after another date was loaded', async () => {
    getMealLogsMock.mockResolvedValueOnce([lunchLog()]).mockResolvedValueOnce([]);
    getMealFoodsMock.mockResolvedValueOnce([chicken()]).mockResolvedValue([]);
    const { user } = await renderWithLunch();
    await user.click(screen.getByRole('button', { name: 'Previous day' }));
    await screen.findByRole('button', { name: /^Add Lunch/i });

    const backToToday = deferred<MealLog[]>();
    getMealLogsMock.mockReturnValueOnce(backToToday.promise);
    await user.click(screen.getByRole('button', { name: 'Next day' }));
    expect(skeleton()).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Lunch' })).toBeNull();

    getMealFoodsMock.mockResolvedValueOnce([chicken()]);
    await act(async () => {
      backToToday.resolve([lunchLog()]);
      await backToToday.promise;
    });
    expect(await screen.findByText(/Chicken/)).toBeInTheDocument();
  });

  describe('a failed background reload while a saved meal is being edited', () => {
    async function editLunchThenFailReload() {
      getMealLogsMock
        .mockResolvedValueOnce([lunchLog()])
        .mockRejectedValueOnce(new Error('Failed to fetch'));
      getMealFoodsMock.mockResolvedValueOnce([chicken()]).mockResolvedValue([chicken()]);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { user, lunchCard } = await renderWithLunch();
      await user.click(within(lunchCard).getByRole('button', { name: /^edit$/i }));
      const description = within(lunchCard).getByLabelText('Lunch description');
      await user.clear(description);
      await user.type(description, 'chicken bowl, extra rice');
      // Saving another slot re-reads the day's meals, and that read fails.
      await user.click(screen.getByRole('button', { name: /^Add Dinner/i }));
      const dinner = screen.getByRole('region', { name: 'Dinner' });
      await user.click(within(dinner).getByRole('button', { name: /add food manually/i }));
      await user.type(within(dinner).getByLabelText('Food name'), 'Tofu');
      await user.click(within(dinner).getByRole('button', { name: 'Save' }));
      const retry = await screen.findByRole('button', { name: /^retry$/i });
      return { user, lunchCard, retry };
    }

    it('keeps the edit, and still keeps it after Retry brings the meal back', async () => {
      const { user, lunchCard, retry } = await editLunchThenFailReload();
      expect(within(lunchCard).getByLabelText('Lunch description')).toHaveValue('chicken bowl, extra rice');

      getMealLogsMock.mockResolvedValue([lunchLog()]);
      await user.click(retry);
      await waitFor(() => expect(screen.queryByRole('button', { name: /^retry$/i })).toBeNull());
      expect(within(lunchCard).getByLabelText('Lunch description')).toHaveValue('chicken bowl, extra rice');
      expect(within(lunchCard).getByLabelText('Food name')).toHaveValue('Chicken');
    });

    it('drops the edit once a successful read shows the meal is gone', async () => {
      const { user, retry } = await editLunchThenFailReload();
      getMealLogsMock.mockResolvedValue([]);
      await user.click(retry);
      expect(await screen.findByRole('button', { name: /^Add Lunch/i })).toBeInTheDocument();
      expect(screen.queryByLabelText('Lunch description')).toBeNull();
    });

    it('Clear still asks first and deletes on the server while the meal is held', async () => {
      const { user, lunchCard } = await editLunchThenFailReload();
      getMealLogsMock.mockRejectedValue(new Error('Failed to fetch'));
      await user.click(within(lunchCard).getByRole('button', { name: 'Clear Lunch' }));
      expect(deleteMealMock).not.toHaveBeenCalled();
      await user.click(within(lunchCard).getByRole('button', { name: /^clear meal$/i }));

      await waitFor(() => expect(deleteMealMock).toHaveBeenCalledWith(`dl-${today}`, 'lunch'));
      // The follow-up read failed too, but the cleared meal must not linger.
      expect(await screen.findByRole('button', { name: /^Add Lunch/i })).toBeInTheDocument();
    });
  });
});
