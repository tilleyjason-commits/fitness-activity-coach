import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { format } from 'date-fns';
import { MemoryRouter } from 'react-router-dom';
import TrainingPage from '~/pages/TrainingPage';
import { createEmptyWeeklyRoutines } from '~/lib/workout-mappers';
import { enqueueWorkoutSave } from '~/lib/workout-offline-queue';
import type { WorkoutState } from '~/lib/types';

const today = format(new Date(), 'yyyy-MM-dd');

const authState: { user: { id: string } } = { user: { id: 'user-abc' } };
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

const repo = {
  getActiveWorkout: vi.fn(),
  getWorkoutSession: vi.fn(),
  getWorkoutHistory: vi.fn(),
  getWeeklyRoutines: vi.fn(),
  getRestTimerDefaultSeconds: vi.fn(),
  hasCompletedWorkout: vi.fn(),
  saveWorkoutState: vi.fn(),
  saveRoutine: vi.fn(),
  saveRestTimerDefaultSeconds: vi.fn(),
  completeWorkout: vi.fn(),
};
vi.mock('~/lib/workout-repo', () => ({
  getActiveWorkout: (...args: unknown[]) => repo.getActiveWorkout(...args),
  getWorkoutSession: (...args: unknown[]) => repo.getWorkoutSession(...args),
  getWorkoutHistory: (...args: unknown[]) => repo.getWorkoutHistory(...args),
  getWeeklyRoutines: (...args: unknown[]) => repo.getWeeklyRoutines(...args),
  getRestTimerDefaultSeconds: (...args: unknown[]) => repo.getRestTimerDefaultSeconds(...args),
  hasCompletedWorkout: (...args: unknown[]) => repo.hasCompletedWorkout(...args),
  saveWorkoutState: (...args: unknown[]) => repo.saveWorkoutState(...args),
  saveRoutine: (...args: unknown[]) => repo.saveRoutine(...args),
  saveRestTimerDefaultSeconds: (...args: unknown[]) => repo.saveRestTimerDefaultSeconds(...args),
  completeWorkout: (...args: unknown[]) => repo.completeWorkout(...args),
}));

vi.mock('~/lib/plan-repo', () => ({
  recordOverloadDecision: vi.fn(),
}));

vi.mock('~/lib/db', () => ({
  getPreferredUnits: vi.fn().mockResolvedValue('us'),
}));

function workout(date: string): WorkoutState {
  return {
    date,
    exercises: [
      {
        exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
        targetSets: 1,
        targetReps: 8,
        targetWeight: 100,
        sets: [{ reps: 8, weight: 100, rir: null, completed: false }],
      },
    ],
    cardioExercises: [],
  };
}

function renderTraining() {
  return render(
    <MemoryRouter initialEntries={['/training']}>
      <TrainingPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  authState.user = { id: 'user-abc' };
  repo.getActiveWorkout.mockResolvedValue(workout(today));
  repo.getWorkoutSession.mockResolvedValue(null);
  repo.getWorkoutHistory.mockResolvedValue([]);
  repo.getWeeklyRoutines.mockResolvedValue(createEmptyWeeklyRoutines());
  repo.getRestTimerDefaultSeconds.mockResolvedValue(90);
  repo.hasCompletedWorkout.mockResolvedValue(false);
  repo.saveWorkoutState.mockResolvedValue(undefined);
  repo.saveRoutine.mockResolvedValue(undefined);
  repo.completeWorkout.mockResolvedValue(undefined);
});

describe('TrainingPage offline flush status', () => {
  it('does not show another date\'s queued failure on the current workout', async () => {
    enqueueWorkoutSave('user-abc', workout('2020-01-01'), 'other day offline');
    repo.saveWorkoutState.mockRejectedValue(new Error('other day down'));

    renderTraining();
    await screen.findByRole('region', { name: 'Session progress' });
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText(/Workout not saved/)).not.toBeInTheDocument();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  });

  it('does not show Saved for a flush that only wrote another date', async () => {
    enqueueWorkoutSave('user-abc', workout('2020-01-01'));
    repo.saveWorkoutState.mockResolvedValue(undefined);

    renderTraining();
    await screen.findByRole('region', { name: 'Session progress' });
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  });

  it('does not show Saved while the current workout date is still queued', async () => {
    enqueueWorkoutSave('user-abc', workout(today));
    let revision = 0;
    repo.saveWorkoutState.mockImplementation(async () => {
      revision += 1;
      enqueueWorkoutSave('user-abc', { ...workout(today), startedAt: `rev-${revision}` });
    });

    renderTraining();
    await screen.findByRole('region', { name: 'Session progress' });
    await waitFor(() => expect(repo.saveWorkoutState.mock.calls.length).toBe(32));

    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('retries a queued failure instead of ignoring Retry on an idle controller', async () => {
    enqueueWorkoutSave('user-abc', workout(today));
    repo.saveWorkoutState.mockRejectedValueOnce(new Error('offline'));
    const user = userEvent.setup();

    renderTraining();
    expect(await screen.findByRole('alert')).toHaveTextContent(/offline/);
    const callsBeforeRetry = repo.saveWorkoutState.mock.calls.length;

    await user.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(repo.saveWorkoutState.mock.calls.length).toBeGreaterThan(callsBeforeRetry));
  });

  it('does not apply a previous user\'s flush result to the current workout', async () => {
    enqueueWorkoutSave('user-abc', workout(today));
    let release: () => void = () => {};
    repo.saveWorkoutState.mockImplementation(
      () => new Promise<void>((resolve) => {
        release = () => resolve();
      }),
    );
    const view = renderTraining();
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());

    authState.user = { id: 'user-other' };
    view.rerender(
      <MemoryRouter initialEntries={['/training']}>
        <TrainingPage />
      </MemoryRouter>,
    );
    await waitFor(() => expect(repo.getActiveWorkout).toHaveBeenCalledWith('user-other', today));
    await act(async () => {
      release();
    });

    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    expect(screen.queryByText(/Workout not saved/)).not.toBeInTheDocument();
  });

  it('shows Saved when the displayed workout date finishes syncing', async () => {
    enqueueWorkoutSave('user-abc', workout(today));
    repo.saveWorkoutState.mockResolvedValue(undefined);

    renderTraining();

    expect(await screen.findByText('Saved')).toBeInTheDocument();
    expect(screen.queryByText(/Workout not saved/)).not.toBeInTheDocument();
  });
});

describe('TrainingPage workout save owner wiring', () => {
  function expectOwned(date: string) {
    expect(repo.saveWorkoutState).toHaveBeenCalled();
    for (const call of repo.saveWorkoutState.mock.calls) {
      expect(call[0]).toBe('user-abc');
      expect(call[1]).toEqual(expect.objectContaining({ date }));
    }
  }

  it('passes the signed-in account when mounting a queued replay', async () => {
    enqueueWorkoutSave('user-abc', workout(today));
    renderTraining();
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    expectOwned(today);
  });

  it('passes the signed-in account when Retry replays the queue', async () => {
    enqueueWorkoutSave('user-abc', workout(today));
    repo.saveWorkoutState.mockRejectedValueOnce(new Error('offline'));
    const user = userEvent.setup();
    renderTraining();
    expect(await screen.findByRole('alert')).toHaveTextContent(/offline/);

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(repo.saveWorkoutState.mock.calls.length).toBeGreaterThan(1));
    expectOwned(today);
  });

  it('passes the signed-in account when autosave flushes a dirty workout', async () => {
    const user = userEvent.setup();
    renderTraining();
    await screen.findByRole('region', { name: 'Session progress' });
    await user.click(screen.getByRole('button', { name: 'Increase RIR for set 1' }));
    await screen.findByLabelText('Set 1 RIR 2');

    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    expectOwned(today);
  });

  it('passes the signed-in account when finish flushes the latest snapshot', async () => {
    const user = userEvent.setup();
    renderTraining();
    await user.click(await screen.findByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    expectOwned(today);
  });
});
