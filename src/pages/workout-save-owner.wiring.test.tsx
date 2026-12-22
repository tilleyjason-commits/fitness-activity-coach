import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import trainingPageSource from './TrainingPage.tsx?raw';
import { createEmptyWeeklyRoutines, getTodayWeekday } from '~/lib/workout-mappers';
import type { WeeklyRoutines } from '~/lib/types';
import PlansPage from '~/pages/PlansPage';
import RoutinesPage from '~/pages/RoutinesPage';

const AUTH_VALUE = {
  user: { id: 'user-abc' },
  session: null,
  loading: false,
  signIn: async () => null,
  signUp: async () => null,
  signOut: async () => {},
};
vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

const repo = {
  getWeeklyRoutines: vi.fn(),
  getWorkoutHistory: vi.fn(),
  saveRoutine: vi.fn(),
  saveWorkoutState: vi.fn(),
};
vi.mock('~/lib/workout-repo', () => ({
  getWeeklyRoutines: (...args: unknown[]) => repo.getWeeklyRoutines(...args),
  getWorkoutHistory: (...args: unknown[]) => repo.getWorkoutHistory(...args),
  saveRoutine: (...args: unknown[]) => repo.saveRoutine(...args),
  saveWorkoutState: (...args: unknown[]) => repo.saveWorkoutState(...args),
}));

vi.mock('~/lib/plan-repo', async (importActual) => ({
  ...(await importActual<typeof import('~/lib/plan-repo')>()),
  listPlans: vi.fn().mockResolvedValue([]),
  listCustomExercises: vi.fn().mockResolvedValue([]),
  getPlan: vi.fn(),
  savePlan: vi.fn(),
  setActivePlan: vi.fn(),
  saveCustomExercise: vi.fn(),
}));

function routinesWithTodayExercise(): WeeklyRoutines {
  const routines = createEmptyWeeklyRoutines();
  const day = getTodayWeekday();
  routines[day] = {
    day,
    name: 'Push',
    exercises: [
      {
        exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
        targetSets: 1,
        targetReps: 8,
        targetWeight: 100,
      },
    ],
    cardioExercises: [],
  };
  return routines;
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayExercise());
  repo.getWorkoutHistory.mockResolvedValue([]);
  repo.saveRoutine.mockResolvedValue(undefined);
  repo.saveWorkoutState.mockResolvedValue(undefined);
});

describe('PlansPage and RoutinesPage workout save owner wiring', () => {
  it('PlansPage starts the day through the signed-in account', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <PlansPage />
      </MemoryRouter>,
    );
    await user.type(await screen.findByLabelText('Exercise library'), 'bench press');
    await user.click(screen.getAllByRole('button', { name: /bench press/i })[0]);
    await user.click(screen.getByRole('button', { name: 'Start this day' }));
    await user.click(await screen.findByRole('button', { name: 'Start without saving' }));
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    expect(repo.saveWorkoutState.mock.calls[0]?.[0]).toBe('user-abc');
    expect(repo.saveWorkoutState.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ date: expect.any(String) }));
  });

  it('RoutinesPage starts a workout through the signed-in account', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <RoutinesPage />
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Start Workout from Routine' }));
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    expect(repo.saveWorkoutState.mock.calls[0]?.[0]).toBe('user-abc');
    expect(repo.saveWorkoutState.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        exercises: [expect.objectContaining({ exercise: expect.objectContaining({ id: 'bench-press' }) })],
      }),
    );
  });

  it('the finish fallback binds the initiating account instead of the raw saver', () => {
    const fallback = trainingPageSource.match(/autosaveRef\.current\?\.flush\(\) \?\? ([^\n]+)/)?.[1] ?? '';
    expect(fallback).toContain('saveWorkoutState(user.id,');
    expect(fallback).not.toMatch(/saveWorkoutWithOfflineQueue\([^)]*saveWorkoutState\)/);
  });
});
