import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { format } from 'date-fns';
import MacroTrackerPage from '~/pages/MacroTrackerPage';
import { clearMealSaveQueue, getPendingMealSaves } from '~/lib/meal-offline-queue';
import { clearDailyLogSaveQueue } from '~/lib/daily-log-offline-queue';
import type { DailyLog } from '~/lib/types';

/**
 * Temporary server trouble (5xx, 429, an empty 502) is not a rejection: the
 * meal stays pending, says it will sync, and is retried automatically on
 * focus. A 4xx refusal stays rejected. The errors carry the HTTP status the
 * way db.ts throws them. Real useDailyLog and meal queue, mocked db.ts.
 */

const USER = 'user-temporary-1';
const TODAY = format(new Date(), 'yyyy-MM-dd');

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

const AUTH_USER = { id: USER, email: 'temporary@example.com' };

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({
    user: AUTH_USER,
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

function serverError(message: string, status: number, code?: string): Error {
  return Object.assign(new Error(message), code ? { status, code } : { status });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  clearMealSaveQueue(USER);
  clearDailyLogSaveQueue(USER);
  db.getDailyLog.mockResolvedValue(DAILY_LOG);
  db.upsertDailyLog.mockResolvedValue(DAILY_LOG);
  db.getMealLogs.mockResolvedValue([]);
  db.getMealFoods.mockResolvedValue([]);
  db.getRecentMeals.mockResolvedValue([]);
  db.getProfile.mockResolvedValue(null);
  db.saveMeal.mockResolvedValue(undefined);
  db.deleteMeal.mockResolvedValue(undefined);
});

async function saveSnackThatFails(user: ReturnType<typeof userEvent.setup>, error: Error) {
  db.saveMeal.mockRejectedValue(error);
  render(
    <MemoryRouter initialEntries={['/macros']}>
      <MacroTrackerPage />
    </MemoryRouter>,
  );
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

describe('MacroTrackerPage temporary server failures (not rejections)', () => {
  it.each([
    ['503 HTML gateway page', serverError('Meal save failed (save_meal): <html><body>503 Service Temporarily Unavailable</body></html>', 503)],
    ['429 rate limit', serverError('Meal save failed (save_meal): API rate limit exceeded', 429)],
    ['empty 502', serverError('Meal save failed (save_meal): ', 502)],
  ])('%s stays pending with will-sync copy and is retried on focus', async (_label, error) => {
    const user = userEvent.setup();
    const snack = await saveSnackThatFails(user, error);

    expect(getPendingMealSaves(USER)[0].status).not.toBe('rejected');
    const notice = await within(snack).findByRole('status');
    expect(notice).toHaveTextContent(/saved on this device/i);
    expect(notice).toHaveTextContent(/will sync automatically/i);
    expect(notice).not.toHaveTextContent(/didn.t accept|html|503|save_meal/i);
    expect(within(snack).queryByRole('button', { name: /^Discard$/ })).toBeNull();

    const calls = db.saveMeal.mock.calls.length;
    db.saveMeal.mockResolvedValue(undefined);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(db.saveMeal.mock.calls.length).toBe(calls + 1));
    expect(db.saveMeal).toHaveBeenLastCalledWith(
      DAILY_LOG.id,
      'snack',
      expect.objectContaining({ foods: [expect.objectContaining({ food_name: 'Protein bar' })] }),
      USER,
    );
    await waitFor(() => expect(getPendingMealSaves(USER)).toHaveLength(0));
  });

  it.each([
    ['400 not owned', serverError('Meal save failed (save_meal): daily log not owned by caller', 400, 'P0001')],
    ['409 conflict', serverError('Meal save failed (save_meal): duplicate key value violates unique constraint', 409, '23505')],
  ])('%s stays rejected and is not retried on focus', async (_label, error) => {
    const user = userEvent.setup();
    const snack = await saveSnackThatFails(user, error);

    expect(getPendingMealSaves(USER)[0].status).toBe('rejected');
    const notice = await within(snack).findByRole('alert');
    expect(notice).toHaveTextContent(/server didn.t accept this change/i);
    expect(notice).not.toHaveTextContent(/will sync/i);

    const calls = db.saveMeal.mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(db.saveMeal.mock.calls.length).toBe(calls);
    expect(getPendingMealSaves(USER)).toHaveLength(1);
  });
});
