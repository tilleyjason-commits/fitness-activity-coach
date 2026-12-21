import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import LogNutrition from '~/pages/LogNutrition';
import type { DailyLog } from '~/lib/types';

const db = {
  getDailyLog: vi.fn(),
  upsertDailyLog: vi.fn(),
  getProfile: vi.fn(),
};

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' }, loading: false }),
}));

vi.mock('~/lib/db', () => ({
  getDailyLog: (...a: unknown[]) => db.getDailyLog(...a),
  upsertDailyLog: (...a: unknown[]) => db.upsertDailyLog(...a),
  getProfile: (...a: unknown[]) => db.getProfile(...a),
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  db.getProfile.mockResolvedValue(null);
  db.getDailyLog.mockResolvedValue(null);
  db.upsertDailyLog.mockResolvedValue({ id: 'dl-1' } as DailyLog);
});

describe('LogNutrition offline / load-failure handling (Issue #6)', () => {
  it('shows a plain error with Retry instead of a blank form when loading fails offline', async () => {
    db.getDailyLog.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const user = userEvent.setup();

    render(
      <MemoryRouter initialEntries={['/log/nutrition']}>
        <LogNutrition />
      </MemoryRouter>,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toMatch(/TypeError|Failed to fetch/i);
    const retry = screen.getByRole('button', { name: /retry/i });
    // Blank form inputs must not masquerade as an unlogged day on load failure.
    expect(screen.queryByLabelText(/calories/i)).toBeNull();

    // Retry recovers when connection returns.
    db.getDailyLog.mockResolvedValueOnce({
      id: 'dl-1',
      user_id: 'u1',
      log_date: '2026-12-21',
      daily_protein_g: 175,
      daily_calories: 2200,
      daily_carbs_g: 200,
      daily_fat_g: 70,
      pre_gym_snack_time: null,
      post_gym_meal_time: null,
      snack_3pm_logged: false,
      casein_taken: false,
      dinner_logged: false,
      dinner_plates: 1,
      dinner_protein_first: false,
      candy_cravings_today: 0,
    } as DailyLog);

    await user.click(retry);
    expect(await screen.findByLabelText(/calories/i)).toHaveValue(2200);
  });

  it('characterization: renders an empty form when online and no row exists yet', async () => {
    render(
      <MemoryRouter initialEntries={['/log/nutrition']}>
        <LogNutrition />
      </MemoryRouter>,
    );
    expect(await screen.findByLabelText(/calories/i)).toHaveValue(null);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
