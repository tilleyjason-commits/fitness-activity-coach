import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { format } from 'date-fns';
import MacroTrackerPage from '~/pages/MacroTrackerPage';
import { enqueueMealSave, getPendingMealSaves } from '~/lib/meal-offline-queue';
import type { DailyLog, MealFood, MealLog } from '~/lib/types';

/**
 * MacroTrackerPage renders one card per canonical slot and sums whatever rows
 * the repository returns. Repository functions and the daily-log hook are
 * mocked at the boundary — no Supabase client, no network.
 */

const getMealLogsMock = vi.fn();
const getMealFoodsMock = vi.fn();
const getRecentMealsMock = vi.fn();
const deleteMealMock = vi.fn();

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'user-1', email: 't@t.com' }, loading: false }),
}));

vi.mock('~/lib/db', () => ({
  getMealLogs: (...args: unknown[]) => getMealLogsMock(...args),
  getMealFoods: (...args: unknown[]) => getMealFoodsMock(...args),
  getProfile: () => Promise.resolve(null),
  getRecentMeals: () => getRecentMealsMock(),
  saveMeal: vi.fn(),
  deleteMeal: (...args: unknown[]) => deleteMealMock(...args),
  calculateMacros: vi.fn(),
  calculatePhotoMacros: vi.fn(),
}));

// The page only trusts a daily log that is the signed-in user's row for the
// selected date (today on first render).
const dailyLog = {
  id: 'dl-1',
  user_id: 'user-1',
  log_date: format(new Date(), 'yyyy-MM-dd'),
} as DailyLog;

vi.mock('~/hooks/useDailyLog', () => ({
  useDailyLog: () => ({
    log: dailyLog,
    loading: false,
    saving: false,
    error: null,
    save: vi.fn(),
    reload: vi.fn(),
  }),
}));

const APPROVED_LABEL_ORDER = [
  'Breakfast',
  'Pre-Workout Snack',
  'Lunch',
  'Post-Gym Meal',
  'Snack',
  'Dinner',
  'Bedtime Snack',
];

function mealLog(id: string, slot: string, cal: number, p: number, c: number, f: number): MealLog {
  return {
    id,
    daily_log_id: 'dl-1',
    meal_slot: slot,
    meal_time: null,
    raw_input: null,
    total_calories: cal,
    total_protein_g: p,
    total_carbs_g: c,
    total_fat_g: f,
    created_at: '2026-01-01T00:00:00Z',
  } as MealLog;
}

function mealFood(id: string, mealLogId: string, name: string, cal: number): MealFood {
  return {
    id,
    meal_log_id: mealLogId,
    food_name: name,
    quantity: 1,
    unit: null,
    calories: cal,
    protein_g: 0,
    carbs_g: 0,
    fat_g: 0,
    confidence: 'high',
    created_at: '2026-01-01T00:00:00Z',
  };
}

async function mealCardRegions() {
  // Wait for the async meal load to settle, then collect the slot cards
  // (the Daily total bar is also a region — exclude it).
  await screen.findByRole('region', { name: 'Daily total' });
  return screen
    .getAllByRole('region')
    .filter((el) => el.getAttribute('aria-label') !== 'Daily total');
}

describe('MacroTrackerPage slot rendering', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    getRecentMealsMock.mockResolvedValue([]);
    getMealLogsMock.mockResolvedValue([]);
    getMealFoodsMock.mockResolvedValue([]);
  });

  it('favorites a saved meal with no description using its saved food names', async () => {
    getMealLogsMock.mockResolvedValue([mealLog('lunch-id', 'lunch', 300, 30, 20, 10)]);
    getMealFoodsMock.mockResolvedValue([
      mealFood('f-1', 'lunch-id', 'Rice', 100),
      mealFood('f-2', 'lunch-id', 'Chicken', 200),
    ]);
    const user = userEvent.setup();
    render(<MemoryRouter><MacroTrackerPage /></MemoryRouter>);
    await user.click(await screen.findByRole('button', { name: 'Save as favorite' }));
    expect(screen.getByRole('button', { name: 'Remove from favorites' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/saved on this device only/i)).toBeVisible();
    expect(localStorage.getItem('fac-meal-favorites-v1:user-1')).toContain('Chicken + Rice');
    await user.click(screen.getByRole('button', { name: 'Remove from favorites' }));
    expect(screen.getByRole('button', { name: 'Save as favorite' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('notes that quick-add meal favorites are saved on this device only', async () => {
    localStorage.setItem(
      'fac-meal-favorites-v1:user-1',
      JSON.stringify([
        {
          id: 'fav-1',
          slot: 'lunch',
          label: 'Chicken + Rice',
          mealTime: '12:30',
          foods: [
            {
              food_name: 'Chicken',
              quantity: 1,
              unit: null,
              calories: 200,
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
    render(<MemoryRouter><MacroTrackerPage /></MemoryRouter>);
    const lunch = await screen.findByRole('region', { name: 'Lunch' });
    expect(within(lunch).getByRole('button', { name: 'Chicken + Rice' })).toBeVisible();
    expect(within(lunch).getByText(/saved on this device only/i)).toBeVisible();
  });

  it('shows a recent meal with no description using its saved food names', async () => {
    getRecentMealsMock.mockResolvedValue([{
      log: mealLog('prior-lunch', 'lunch', 300, 30, 20, 10),
      foods: [mealFood('f-1', 'prior-lunch', 'Chicken', 200), mealFood('f-2', 'prior-lunch', 'Rice', 100)],
    }]);
    render(<MemoryRouter><MacroTrackerPage /></MemoryRouter>);
    const lunch = await screen.findByRole('region', { name: 'Lunch' });
    expect(await within(lunch).findByRole('button', { name: 'Chicken + Rice' })).toBeVisible();
  });

  it('renders seven meal cards in the exact approved DOM order', async () => {
    render(
      <MemoryRouter
        initialEntries={['/macros']}
      >
        <MacroTrackerPage />
      </MemoryRouter>,
    );

    const cards = await mealCardRegions();
    expect(cards.map((el) => el.getAttribute('aria-label'))).toEqual(APPROVED_LABEL_ORDER);
  });

  it('maps saved rows for both new slots onto the correct cards', async () => {
    getMealLogsMock.mockResolvedValue([
      mealLog('m-pre', 'pre_workout_snack', 105, 1, 27, 0),
      mealLog('m-bed', 'bedtime_snack', 120, 24, 3, 1),
    ]);
    getMealFoodsMock.mockResolvedValue([
      mealFood('f-1', 'm-pre', 'Banana', 105),
      mealFood('f-2', 'm-bed', 'Casein shake', 120),
    ]);

    render(
      <MemoryRouter
        initialEntries={['/macros']}
      >
        <MacroTrackerPage />
      </MemoryRouter>,
    );
    await mealCardRegions();

    const preCard = screen.getByRole('region', { name: 'Pre-Workout Snack' });
    expect(within(preCard).getByText(/Banana/)).toBeInTheDocument();
    expect(within(preCard).getByText(/105 cal · P 1g · C 27g · F 0g/)).toBeInTheDocument();

    const bedCard = screen.getByRole('region', { name: 'Bedtime Snack' });
    expect(within(bedCard).getByText(/Casein shake/)).toBeInTheDocument();
    expect(within(bedCard).getByText(/120 cal · P 24g · C 3g · F 1g/)).toBeInTheDocument();

    // The rows land only on their own cards.
    const lunchCard = screen.getByRole('region', { name: 'Lunch' });
    expect(within(lunchCard).queryByText(/Banana|Casein shake/)).toBeNull();
  });

  it('includes both new rows in the daily totals', async () => {
    getMealLogsMock.mockResolvedValue([
      mealLog('m-pre', 'pre_workout_snack', 105, 1, 27, 0),
      mealLog('m-bed', 'bedtime_snack', 120, 24, 3, 1),
    ]);

    render(
      <MemoryRouter
        initialEntries={['/macros']}
      >
        <MacroTrackerPage />
      </MemoryRouter>,
    );
    const summary = await screen.findByRole('region', { name: 'Daily total' });

    expect(within(summary).getByText('225')).toBeInTheDocument();
    expect(within(summary).getByText('25g')).toBeInTheDocument();
    expect(within(summary).getByText('30g')).toBeInTheDocument();
    expect(within(summary).getByText('1g')).toBeInTheDocument();
  });

  it('renders all seven independent empty cards when old data lacks the new slots', async () => {
    getMealLogsMock.mockResolvedValue([mealLog('m-old', 'breakfast', 400, 30, 40, 10)]);
    getMealFoodsMock.mockResolvedValue([mealFood('f-old', 'm-old', 'Oatmeal', 400)]);

    render(
      <MemoryRouter
        initialEntries={['/macros']}
      >
        <MacroTrackerPage />
      </MemoryRouter>,
    );

    const cards = await mealCardRegions();
    expect(cards.map((el) => el.getAttribute('aria-label'))).toEqual(APPROVED_LABEL_ORDER);

    // New slots stay empty and interactive (compact rows expand to the editor).
    for (const name of ['Pre-Workout Snack', 'Bedtime Snack']) {
      const card = screen.getByRole('region', { name });
      expect(
        within(card).getByRole('button', { name: new RegExp(`^Add ${name}\\b`) }),
      ).toBeInTheDocument();
    }
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks for confirmation before clearing a saved meal and dequeues any queued offline save only after confirm', async () => {
    const today = format(new Date(), 'yyyy-MM-dd');
    getMealLogsMock.mockResolvedValue([mealLog('lunch-id', 'lunch', 300, 30, 20, 10)]);
    getMealFoodsMock.mockResolvedValue([mealFood('f-1', 'lunch-id', 'Chicken', 300)]);
    deleteMealMock.mockResolvedValue(undefined);

    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/macros']}>
        <MacroTrackerPage />
      </MemoryRouter>,
    );

    const lunchCard = await screen.findByRole('region', { name: 'Lunch' });
    // Queue a pending offline edit after initial mount (simulates dropping offline mid-session).
    enqueueMealSave('user-1', today, 'lunch', {
      rawInput: 'queued lunch',
      mealTime: '12:30',
      foods: [],
    });

    await user.click(within(lunchCard).getByRole('button', { name: /^clear$/i }));

    expect(deleteMealMock).not.toHaveBeenCalled();
    expect(getPendingMealSaves('user-1')).toHaveLength(1);

    // Cancel keeps both the saved meal and the queued offline entry intact.
    const confirm = within(lunchCard).getByRole('alertdialog', { name: /clear lunch\?/i });
    await user.click(within(confirm).getByRole('button', { name: /^cancel$/i }));
    expect(deleteMealMock).not.toHaveBeenCalled();
    expect(getPendingMealSaves('user-1')).toHaveLength(1);

    // Confirming clears the meal and dequeues the offline save for that slot.
    await user.click(within(lunchCard).getByRole('button', { name: /^clear$/i }));
    const confirmAgain = within(lunchCard).getByRole('alertdialog', { name: /clear lunch\?/i });
    await user.click(within(confirmAgain).getByRole('button', { name: /^clear meal$/i }));

    expect(deleteMealMock).toHaveBeenCalledWith('dl-1', 'lunch');
    expect(getPendingMealSaves('user-1')).toHaveLength(0);
  });
});
