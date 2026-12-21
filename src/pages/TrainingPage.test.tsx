import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { format } from 'date-fns';
import { MemoryRouter } from 'react-router-dom';
import TrainingPage from '~/pages/TrainingPage';
import RoutinesPage from '~/pages/RoutinesPage';
import { createEmptyWeeklyRoutines, getTodayWeekday, TRAINING_DAYS } from '~/lib/workout-mappers';
import { getPendingWorkoutSaves } from '~/lib/workout-offline-queue';
import { readWorkoutDraft } from '~/lib/workout-draft';
import type { WeeklyRoutines, Weekday, WorkoutHistoryEntry, WorkoutState } from '~/lib/types';

// Stable identity: TrainingPage keys effects on `user`, so the mock must not
// return a fresh object per render (that would loop the load effect forever).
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
  getActiveWorkout: vi.fn(),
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
  getActiveWorkout: (...a: unknown[]) => repo.getActiveWorkout(...a),
  getWorkoutHistory: (...a: unknown[]) => repo.getWorkoutHistory(...a),
  getWeeklyRoutines: (...a: unknown[]) => repo.getWeeklyRoutines(...a),
  getRestTimerDefaultSeconds: (...a: unknown[]) => repo.getRestTimerDefaultSeconds(...a),
  hasCompletedWorkout: (...a: unknown[]) => repo.hasCompletedWorkout(...a),
  saveWorkoutState: (...a: unknown[]) => repo.saveWorkoutState(...a),
  saveRoutine: (...a: unknown[]) => repo.saveRoutine(...a),
  saveRestTimerDefaultSeconds: (...a: unknown[]) => repo.saveRestTimerDefaultSeconds(...a),
  completeWorkout: (...a: unknown[]) => repo.completeWorkout(...a),
}));

const overloadMock = vi.hoisted(() => ({ recordOverloadDecision: vi.fn() }));
vi.mock('~/lib/plan-repo', () => ({
  recordOverloadDecision: overloadMock.recordOverloadDecision,
}));

const dbMock = vi.hoisted(() => ({ getPreferredUnits: vi.fn() }));
vi.mock('~/lib/db', () => ({
  getPreferredUnits: (...a: unknown[]) => dbMock.getPreferredUnits(...a),
}));

function routinesWithTodayPreset(): WeeklyRoutines {
  const weekly = createEmptyWeeklyRoutines();
  const today = getTodayWeekday();
  weekly[today] = {
    day: today,
    name: 'Push Day',
    exercises: [
      {
        exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
        targetSets: 3,
        targetReps: 8,
        targetWeight: 185,
      },
    ],
    cardioExercises: [],
  };
  return weekly;
}

function renderTraining(path = '/training', strict = false) {
  const page = (
    <MemoryRouter
      initialEntries={[path]}
    >
      <TrainingPage />
    </MemoryRouter>
  );
  return render(strict ? <StrictMode>{page}</StrictMode> : page);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  repo.getActiveWorkout.mockResolvedValue(null);
  repo.getWorkoutHistory.mockResolvedValue([]);
  repo.getWeeklyRoutines.mockResolvedValue(createEmptyWeeklyRoutines());
  repo.getRestTimerDefaultSeconds.mockResolvedValue(90);
  repo.hasCompletedWorkout.mockResolvedValue(false);
  repo.saveWorkoutState.mockResolvedValue(undefined);
  repo.saveRoutine.mockResolvedValue(undefined);
  repo.completeWorkout.mockResolvedValue(undefined);
  overloadMock.recordOverloadDecision.mockResolvedValue(undefined);
  dbMock.getPreferredUnits.mockResolvedValue('us');
});

describe('Training page tab navigation', () => {
  it('waits for the newest StrictMode load before accepting user action', async () => {
    const user = userEvent.setup();
    let resolveNewestLoad!: (value: null) => void;
    repo.getActiveWorkout
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(() => new Promise<null>((resolve) => { resolveNewestLoad = resolve; }));

    renderTraining('/training', true);
    await waitFor(() => expect(repo.getActiveWorkout).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('Loading workout')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start Blank Workout' })).not.toBeInTheDocument();

    await act(async () => {
      resolveNewestLoad(null);
    });
    await user.click(await screen.findByRole('button', { name: 'Start Blank Workout' }));

    expect(await screen.findByRole('region', { name: 'Add Exercise' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Start Blank Workout' })).not.toBeInTheDocument();
  });

  it('opens with the Workout tab selected by default', async () => {
    renderTraining();
    const workoutTab = await screen.findByRole('button', { name: 'Workout' });
    expect(workoutTab).toHaveAttribute('aria-pressed', 'true');
  });

  it('opens with History selected when navigated with ?tab=history (Routines "History" tab)', async () => {
    renderTraining('/training?tab=history');
    const historyTab = await screen.findByRole('button', { name: 'History' });
    expect(historyTab).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Workout' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });
});

describe('Routines page History tab link', () => {
  it('links to /training with the History tab preselected', async () => {
    render(
      <MemoryRouter
        initialEntries={['/routines']}
      >
        <RoutinesPage />
      </MemoryRouter>,
    );
    const historyLink = await screen.findByRole('link', { name: 'History' });
    expect(historyLink).toHaveAttribute('href', expect.stringContaining('tab=history'));
  });
});

describe('active-workout operate layout', () => {
  function activeWorkout() {
    return {
      date: '2026-07-22',
      exercises: [
        {
          exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 2,
          targetReps: 8,
          targetWeight: 185,
          sets: [
            { reps: 8, weight: 185, rir: 2, completed: true },
            { reps: 8, weight: 185, rir: null, completed: false },
          ],
        },
      ],
      cardioExercises: [],
    };
  }

  it('titles the root page "Workout"', async () => {
    renderTraining();
    expect(await screen.findByRole('heading', { level: 1, name: 'Workout' })).toBeInTheDocument();
  });

  it('orders a sticky progress header before the tracker, with add-exercise collapsed below', async () => {
    repo.getActiveWorkout.mockResolvedValue(activeWorkout());
    renderTraining();

    const progress = await screen.findByRole('region', { name: 'Session progress' });
    expect(progress.className).toMatch(/sticky/);

    const trackerCard = screen.getByText('Bench Press');
    const addRow = screen.getByRole('button', { name: /add exercise/i });

    // DOM order: progress → tracker → collapsed add-exercise row.
    expect(progress.compareDocumentPosition(trackerCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(trackerCard.compareDocumentPosition(addRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The full selector stays collapsed until asked for.
    expect(screen.queryByRole('region', { name: 'Add Exercise' })).not.toBeInTheDocument();
  });

  it('expands the exercise selector from the collapsed add-exercise row', async () => {
    const user = userEvent.setup();
    repo.getActiveWorkout.mockResolvedValue(activeWorkout());
    renderTraining();

    await user.click(await screen.findByRole('button', { name: /add exercise/i }));
    expect(screen.getByRole('region', { name: 'Add Exercise' })).toBeVisible();
  });

  it('keeps the selector visible when the workout has no items yet', async () => {
    const user = userEvent.setup();
    renderTraining();

    await user.click(await screen.findByRole('button', { name: 'Start Blank Workout' }));
    expect(await screen.findByRole('region', { name: 'Add Exercise' })).toBeVisible();
  });
});

describe('completed-routine same-day behavior', () => {
  it('does not silently auto-populate a new workout when today already has a completed one', async () => {
    repo.hasCompletedWorkout.mockResolvedValue(true);
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    renderTraining();

    // The completed message is shown instead of a freshly populated workout.
    expect(await screen.findByText(/completed/i)).toBeInTheDocument();
    expect(screen.queryByText('Bench Press')).not.toBeInTheDocument();

    // Repeating is offered only as an explicit action.
    expect(screen.getByRole('button', { name: /repeat/i })).toBeInTheDocument();
  });

  it('still auto-populates from the routine on a fresh day with no completed workout', async () => {
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
  });
});

describe('mobile remount / window-switch restore', () => {
  it('restores a logged set from the local draft after the page remounts', async () => {
    const user = userEvent.setup();
    localStorage.clear();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    const first = renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    expect(screen.getByText(/1\/3 sets/i)).toBeInTheDocument();

    // Mobile Safari / PWA token refresh remounts TrainingPage before the
    // debounced cloud save lands. The draft must still restore the set.
    repo.getActiveWorkout.mockResolvedValue({
      date: new Date().toISOString().slice(0, 10),
      exercises: [
        {
          exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 3,
          targetReps: 8,
          targetWeight: 185,
          sets: [
            { reps: 8, weight: 185, rir: null, completed: false },
            { reps: 8, weight: 185, rir: null, completed: false },
            { reps: 8, weight: 185, rir: null, completed: false },
          ],
        },
      ],
      cardioExercises: [],
    });

    first.unmount();
    renderTraining();

    expect(await screen.findByText(/1\/3 sets/i)).toBeInTheDocument();
  });

  it('keeps the rest timer visible after the page remounts', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    const first = renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    expect(screen.getByRole('dialog', { name: 'Rest timer' })).toBeInTheDocument();

    first.unmount();
    renderTraining();

    expect(await screen.findByRole('dialog', { name: 'Rest timer' })).toBeInTheDocument();
  });
});

describe('routine target carry-forward after a completed set', () => {
  it('persists the completed set as that slot on today\'s routine', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));

    await waitFor(() => expect(repo.saveRoutine).toHaveBeenCalled());
    const saved = repo.saveRoutine.mock.calls.at(-1)?.[0] as {
      exercises: Array<{ exercise: { id: string }; setTargets?: Array<{ reps: number; weight: number }> }>;
    };
    expect(saved.exercises[0].exercise.id).toBe('bench-press');
    expect(saved.exercises[0].setTargets?.[0]).toEqual({ reps: 8, weight: 185 });
  });

  it('keeps set 1 when set 2 is completed later', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    await user.click(await screen.findByRole('button', { name: /complete set 2/i }));

    await waitFor(() => {
      const saved = repo.saveRoutine.mock.calls.at(-1)?.[0] as {
        exercises: Array<{ setTargets?: Array<{ reps: number; weight: number }> }>;
      };
      expect(saved.exercises[0].setTargets).toEqual([
        { reps: 8, weight: 185 },
        { reps: 8, weight: 185 },
        { reps: 8, weight: 185 },
      ]);
    });
  });

  it('does not rewrite the routine when a logged exercise is not on the preset', async () => {
    const user = userEvent.setup();
    renderTraining();
    await user.click(await screen.findByRole('button', { name: 'Start Blank Workout' }));
    expect(await screen.findByRole('region', { name: 'Add Exercise' })).toBeVisible();
    expect(repo.saveRoutine).not.toHaveBeenCalled();
  });
});

describe('previous-session prefill', () => {
  it('preserves an RIR edit made before delayed history resolves', async () => {
    const user = userEvent.setup();
    let resolveHistory!: (value: ReturnType<typeof lastSession>[]) => void;
    repo.getWorkoutHistory.mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }));
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    renderTraining();
    await screen.findByText('Bench Press');
    await user.click(screen.getByLabelText('Increase RIR for set 1'));
    await user.click(screen.getByLabelText('Increase RIR for set 1'));
    expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();
    await act(async () => { resolveHistory([lastSession()]); });
    expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();
  });

  it('preserves restored uncompleted draft edits when its marker is absent', async () => {
    const draft = lastSession();
    draft.date = format(new Date(), 'yyyy-MM-dd');
    draft.exercises[0].sets = [
      { reps: 6, weight: 150, rir: 4, completed: false },
      { reps: 6, weight: 150, rir: 4, completed: false },
    ];
    localStorage.setItem('fac-workout-draft-v1:user-abc', JSON.stringify(draft));
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();
    await screen.findByText('Bench Press');
    expect(screen.getAllByText('6 × 150 lb')).toHaveLength(2);
    expect(screen.getByLabelText('Set 1 RIR 4')).toBeInTheDocument();
  });
  it('preserves an uncompleted cloud workout without a local marker', async () => {
    const cloud = lastSession();
    cloud.date = format(new Date(), 'yyyy-MM-dd');
    cloud.exercises[0].sets = [{ reps: 6, weight: 150, rir: 4, completed: false }];
    repo.getActiveWorkout.mockResolvedValue(cloud);
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();
    expect(await screen.findByText('6 × 150 lb')).toBeInTheDocument();
    expect(screen.getByLabelText('Set 1 RIR 4')).toBeInTheDocument();
  });

  it('still prefills an untouched auto-saved routine after leaving and reopening', async () => {
    repo.getWorkoutHistory.mockImplementationOnce(() => new Promise(() => {}));
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    const first = renderTraining();
    await screen.findByText('Bench Press');
    expect(screen.getAllByText('8 × 185 lb')).toHaveLength(3);
    first.unmount();
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();
    expect(await screen.findByText('9 × 195 lb')).toBeInTheDocument();
  });

  it('protects an edited pending seed after reopening even if its marker is lost', async () => {
    const user = userEvent.setup();
    repo.getWorkoutHistory.mockImplementationOnce(() => new Promise(() => {}));
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    const first = renderTraining();
    await screen.findByText('Bench Press');
    await user.click(screen.getByLabelText('Increase RIR for set 1'));
    await user.click(screen.getByLabelText('Increase RIR for set 1'));
    first.unmount();
    localStorage.removeItem(`fac-prefilled-v1:user-abc:${format(new Date(), 'yyyy-MM-dd')}`);
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();
    expect(await screen.findByLabelText('Set 1 RIR 3')).toBeInTheDocument();
    expect(screen.getAllByText('8 × 185 lb')).toHaveLength(3);
  });

  it('still fills an untouched routine when history arrives late', async () => {
    let resolveHistory!: (value: ReturnType<typeof lastSession>[]) => void;
    repo.getWorkoutHistory.mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }));
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    renderTraining();
    await screen.findByText('Bench Press');
    expect(screen.getAllByText('8 × 185 lb')).toHaveLength(3);
    await act(async () => { resolveHistory([lastSession()]); });
    expect(screen.getByText('9 × 195 lb')).toBeInTheDocument();
    expect(screen.getByText('7 × 200 lb')).toBeInTheDocument();
  });

  it('preserves early RIR edits when localStorage writes fail', async () => {
    const user = userEvent.setup();
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    try {
      let resolveHistory!: (value: ReturnType<typeof lastSession>[]) => void;
      repo.getWorkoutHistory.mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }));
      repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
      renderTraining();
      await screen.findByText('Bench Press');
      await user.click(screen.getByLabelText('Increase RIR for set 1'));
      await user.click(screen.getByLabelText('Increase RIR for set 1'));
      await act(async () => { resolveHistory([lastSession()]); });
      expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();
    } finally {
      storage.mockRestore();
    }
  });

  function lastSession() {
    return {
      id: 'h1',
      loggedAt: '2020-01-06T12:00:00Z',
      totalSets: 2,
      completedSets: 2,
      totalCardioMinutes: 0,
      totalCardioMiles: 0,
      date: '2020-01-06',
      cardioExercises: [],
      exercises: [
        {
          exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 2,
          targetReps: 8,
          targetWeight: 185,
          sets: [
            { reps: 9, weight: 195, rir: 2, completed: true },
            { reps: 7, weight: 200, rir: 1, completed: true },
          ],
        },
      ],
    };
  }

  it('fills the seeded routine sets with last session reps, weight and RIR', async () => {
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();

    expect(await screen.findByText('9 \u00d7 195 lb')).toBeInTheDocument();
    expect(screen.getByText('7 \u00d7 200 lb')).toBeInTheDocument();
    expect(screen.getByLabelText('Set 1 RIR 2')).toBeInTheDocument();
    expect(screen.getByLabelText('Set 2 RIR 1')).toBeInTheDocument();
    // Third routine set has no counterpart last time: keeps the routine target, no RIR.
    expect(screen.getByText('8 \u00d7 185 lb')).toBeInTheDocument();
    expect(screen.getByLabelText('Set 3 RIR not set')).toBeInTheDocument();
  });

  it('does not re-apply over edits after a remount', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    const first = renderTraining();
    await screen.findByText('9 \u00d7 195 lb');

    await user.click(screen.getByLabelText('Increase RIR for set 1'));
    expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();
    first.unmount();

    repo.getActiveWorkout.mockResolvedValue(null);
    renderTraining();
    expect(await screen.findByLabelText('Set 1 RIR 3')).toBeInTheDocument();
  });

  it('does not record a finish decision from the previous workout', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();
    await screen.findByText('Bench Press');

    await user.click(screen.getByRole('button', { name: /finish workout/i }));
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(overloadMock.recordOverloadDecision).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole('button', { name: 'Workout' }));
    await user.click(await screen.findByRole('button', { name: /repeat today's routine/i }));
    await screen.findByText('Bench Press');
    await user.click(screen.getByRole('button', { name: /finish workout/i }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /finish workout/i })).not.toBeInTheDocument();
    });
    expect(repo.completeWorkout).toHaveBeenCalledTimes(2);
    expect(overloadMock.recordOverloadDecision).toHaveBeenCalledTimes(1);
  });

  it('shows which finish decision is selected', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();
    await screen.findByText('Bench Press');

    await user.click(screen.getByRole('button', { name: /finish workout/i }));
    const accept = screen.getByRole('button', { name: 'Accept' });
    const skip = screen.getByRole('button', { name: 'Skip' });
    expect(accept).toHaveAttribute('aria-pressed', 'false');
    expect(skip).toHaveAttribute('aria-pressed', 'false');

    await user.click(accept);
    expect(accept).toHaveAttribute('aria-pressed', 'true');
    expect(skip).toHaveAttribute('aria-pressed', 'false');

    await user.click(skip);
    expect(accept).toHaveAttribute('aria-pressed', 'false');
    expect(skip).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps a finish decision when the sheet is closed and reopened', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([lastSession()]);
    renderTraining();
    await screen.findByText('Bench Press');

    await user.click(screen.getByRole('button', { name: /finish workout/i }));
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Keep going' }));
    await user.click(screen.getByRole('button', { name: /finish workout/i }));

    expect(screen.getByRole('button', { name: 'Accept' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => expect(overloadMock.recordOverloadDecision).toHaveBeenCalledTimes(1));
    expect(overloadMock.recordOverloadDecision).toHaveBeenCalledWith(
      expect.objectContaining({ exerciseId: 'bench-press', decision: 'accept' }),
    );
  });
});

describe('duplicate exercise occurrences', () => {
  const BENCH = { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' };

  /** Today's preset puts Bench on the plan twice: a top set and a back-off. */
  function duplicateRoutine(): WeeklyRoutines {
    const weekly = createEmptyWeeklyRoutines();
    const today = getTodayWeekday();
    weekly[today] = {
      day: today,
      name: 'Push Day',
      cardioExercises: [],
      exercises: [
        { exercise: BENCH, targetSets: 2, targetReps: 8, targetWeight: 185 },
        { exercise: BENCH, targetSets: 1, targetReps: 15, targetWeight: 135 },
      ],
    };
    return weekly;
  }

  function session(
    occurrences: Array<Array<{ reps: number; weight: number; rir: number | null; setType?: 'working' | 'warmup' }>>,
    date = '2020-01-06',
  ) {
    return {
      id: `h-${date}`,
      loggedAt: `${date}T12:00:00Z`,
      date,
      totalSets: occurrences.reduce((total, sets) => total + sets.length, 0),
      completedSets: occurrences.reduce((total, sets) => total + sets.length, 0),
      totalCardioMinutes: 0,
      totalCardioMiles: 0,
      cardioExercises: [],
      exercises: occurrences.map((sets) => ({
        exercise: BENCH,
        targetSets: sets.length,
        targetReps: sets[0].reps,
        targetWeight: sets[0].weight,
        sets: sets.map((set) => ({ ...set, completed: true })),
      })),
    };
  }

  function twoOccurrences() {
    return session([[{ reps: 5, weight: 225, rir: 1 }], [{ reps: 12, weight: 145, rir: 2 }]]);
  }

  it('prefills each routine copy from its own prior occurrence', async () => {
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    repo.getWorkoutHistory.mockResolvedValue([twoOccurrences()]);
    renderTraining();

    // First copy: top set from the first prior Bench, second set keeps its target.
    expect(await screen.findByText('5 × 225 lb')).toBeInTheDocument();
    // Second copy: the back-off numbers, not the top set repeated.
    expect(screen.getByText('12 × 145 lb')).toBeInTheDocument();
    expect(screen.queryByText('15 × 135 lb')).not.toBeInTheDocument();
    expect(screen.getByText(/Last time: 12 × 145 lb/)).toBeInTheDocument();
  });

  it('keeps a copy on its targets when the newest session lacks that occurrence', async () => {
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    repo.getWorkoutHistory.mockResolvedValue([session([[{ reps: 5, weight: 225, rir: 1 }]])]);
    renderTraining();

    expect(await screen.findByText('5 × 225 lb')).toBeInTheDocument();
    // No second Bench last time: the back-off keeps its own target and no hint.
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();
    expect(screen.getAllByText(/Last time:/)).toHaveLength(1);
  });

  it('fills the untouched copy while keeping an edit on the other', async () => {
    const user = userEvent.setup();
    let resolveHistory!: (value: ReturnType<typeof session>[]) => void;
    repo.getWorkoutHistory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    renderTraining();
    await screen.findAllByText('Bench Press');

    // Raise the back-off copy's first-set RIR before history arrives.
    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
    await act(async () => { resolveHistory([twoOccurrences()]); });

    expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();
    expect(screen.getByText('5 × 225 lb')).toBeInTheDocument();
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();
    expect(screen.queryByText('12 × 145 lb')).not.toBeInTheDocument();
  });

  it('keeps duplicate seeds eligible after a remount and protects the edited copy', async () => {
    const user = userEvent.setup();
    repo.getWorkoutHistory.mockImplementationOnce(() => new Promise(() => {}));
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    const first = renderTraining();
    await screen.findAllByText('Bench Press');
    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
    first.unmount();

    localStorage.removeItem(`fac-prefilled-v1:user-abc:${format(new Date(), 'yyyy-MM-dd')}`);
    repo.getWorkoutHistory.mockResolvedValue([twoOccurrences()]);
    renderTraining();

    expect(await screen.findByLabelText('Set 1 RIR 3')).toBeInTheDocument();
    expect(screen.getByText('5 × 225 lb')).toBeInTheDocument();
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();
  });

  it('keeps a delayed-history edit when an earlier duplicate is removed', async () => {
    const user = userEvent.setup();
    let resolveHistory!: (value: ReturnType<typeof session>[]) => void;
    repo.getWorkoutHistory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    renderTraining();
    await screen.findAllByText('Bench Press');

    // Edit the second copy (back-off) while history is still loading.
    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
    expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();

    // Removing the first copy renumbers the survivor from occurrence 1 to 0.
    await user.click(screen.getAllByLabelText('Remove Bench Press')[0]);
    expect(screen.getAllByText('Bench Press')).toHaveLength(1);
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();
    // The persisted guard moves with the survivor instead of going stale.
    const markers = JSON.parse(
      localStorage.getItem(`fac-prefilled-v1:user-abc:${format(new Date(), 'yyyy-MM-dd')}`) ?? '[]',
    ) as string[];
    expect([...markers].sort()).toEqual(['bench-press#0']);

    await act(async () => { resolveHistory([twoOccurrences()]); });

    // The survivor was edited, so its renumbered slot must stay protected.
    expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();
    expect(screen.queryByText('5 × 225 lb')).not.toBeInTheDocument();
  });

  it('preserves the survivor edit through removal when localStorage writes fail', async () => {
    const user = userEvent.setup();
    const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    try {
      let resolveHistory!: (value: ReturnType<typeof session>[]) => void;
      repo.getWorkoutHistory.mockImplementationOnce(
        () => new Promise((resolve) => { resolveHistory = resolve; }),
      );
      repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
      renderTraining();
      await screen.findAllByText('Bench Press');

      await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
      await user.click(screen.getAllByLabelText('Increase RIR for set 1')[1]);
      await user.click(screen.getAllByLabelText('Remove Bench Press')[0]);

      await act(async () => { resolveHistory([twoOccurrences()]); });

      // The in-memory guard is rebased with the slot even though the marker
      // could not be persisted.
      expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();
      expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();
      expect(screen.queryByText('5 × 225 lb')).not.toBeInTheDocument();
    } finally {
      storage.mockRestore();
    }
  });

  it('still prefills the untouched survivor when an untouched first copy is removed', async () => {
    const user = userEvent.setup();
    let resolveHistory!: (value: ReturnType<typeof session>[]) => void;
    repo.getWorkoutHistory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    renderTraining();
    await screen.findAllByText('Bench Press');

    await user.click(screen.getAllByLabelText('Remove Bench Press')[0]);
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();

    await act(async () => { resolveHistory([twoOccurrences()]); });

    // Nothing was edited, so the remaining copy is still eligible and now
    // matches the first occurrence.
    expect(await screen.findByText('5 × 225 lb')).toBeInTheDocument();
  });

  it('prefills an untouched survivor when the edited first copy is removed', async () => {
    const user = userEvent.setup();
    let resolveHistory!: (value: ReturnType<typeof session>[]) => void;
    repo.getWorkoutHistory.mockImplementationOnce(
      () => new Promise((resolve) => { resolveHistory = resolve; }),
    );
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    renderTraining();
    await screen.findAllByText('Bench Press');

    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[0]);
    await user.click(screen.getAllByLabelText('Increase RIR for set 1')[0]);
    expect(screen.getByLabelText('Set 1 RIR 3')).toBeInTheDocument();

    await user.click(screen.getAllByLabelText('Remove Bench Press')[0]);
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();

    await act(async () => { resolveHistory([twoOccurrences()]); });

    // The edit left with the removed copy; the marker must not suppress the
    // untouched copy that inherited occurrence 0.
    expect(await screen.findByText('5 × 225 lb')).toBeInTheDocument();
    expect(screen.queryByLabelText('Set 1 RIR 3')).not.toBeInTheDocument();
  });

  it('keeps an untouched survivor eligible after removal and remount', async () => {
    const user = userEvent.setup();
    repo.getWorkoutHistory.mockImplementationOnce(() => new Promise(() => {}));
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    const first = renderTraining();
    await screen.findAllByText('Bench Press');

    await user.click(screen.getAllByLabelText('Remove Bench Press')[0]);
    first.unmount();

    repo.getWorkoutHistory.mockResolvedValue([twoOccurrences()]);
    renderTraining();

    expect(await screen.findByText('5 × 225 lb')).toBeInTheDocument();
  });

  it('offers one shared finish decision from the first copy and records that suggestion', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    repo.getWorkoutHistory.mockResolvedValue([twoOccurrences()]);
    renderTraining();
    await screen.findByText('5 × 225 lb');

    await user.click(screen.getByRole('button', { name: /finish workout/i }));
    expect(screen.getByText(/Bench Press: 5 × 230/)).toBeInTheDocument();
    expect(screen.getByText(/applies to all 2 copies/i)).toBeInTheDocument();
    expect(screen.queryByText('Bench Press: 13 × 145')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Accept' })).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => expect(overloadMock.recordOverloadDecision).toHaveBeenCalledTimes(1));
    expect(overloadMock.recordOverloadDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        exerciseId: 'bench-press',
        workoutDate: format(new Date(), 'yyyy-MM-dd'),
        decision: 'accept',
        suggestedReps: 5,
        suggestedWeight: 230,
      }),
    );
  });

  it('keeps current targets when the newest session has the copy but no completed working sets', async () => {
    const newest = twoOccurrences();
    newest.exercises[1].sets = [{ reps: 12, weight: 45, rir: null, completed: true, setType: 'warmup' }];
    const older = session(
      [[{ reps: 5, weight: 205, rir: 1 }], [{ reps: 12, weight: 115, rir: 2 }]],
      '2020-01-01',
    );
    repo.getWeeklyRoutines.mockResolvedValue(duplicateRoutine());
    repo.getWorkoutHistory.mockResolvedValue([newest, older]);
    renderTraining();

    expect(await screen.findByText('5 × 225 lb')).toBeInTheDocument();
    expect(screen.getByText('15 × 135 lb')).toBeInTheDocument();
    expect(screen.queryByText('12 × 115 lb')).not.toBeInTheDocument();
    expect(screen.getAllByText(/Last time:/)).toHaveLength(1);
  });
});

function dayOtherThan(excluded: Weekday[]): Weekday {
  const day = TRAINING_DAYS.find((candidate) => !excluded.includes(candidate));
  if (!day) throw new Error('no remaining weekday');
  return day;
}

function weeklyWithOtherDay(other: Weekday): WeeklyRoutines {
  const weekly = createEmptyWeeklyRoutines();
  weekly[other] = {
    day: other,
    name: 'Pull Day',
    exercises: [
      {
        exercise: { id: 'row', name: 'Seated Row', muscleGroup: 'Back' },
        targetSets: 3,
        targetReps: 10,
        targetWeight: 120,
      },
    ],
    cardioExercises: [],
  };
  return weekly;
}

describe('select another day routine', () => {
  it("starts another day's routine under today's date after today is already completed", async () => {
    const user = userEvent.setup();
    const other = dayOtherThan([getTodayWeekday()]);
    const empty = dayOtherThan([getTodayWeekday(), other]);
    repo.hasCompletedWorkout.mockResolvedValue(true);
    repo.getWeeklyRoutines.mockResolvedValue(weeklyWithOtherDay(other));
    renderTraining();

    expect(await screen.findByRole('button', { name: `Start ${other}` })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `Start ${empty}` })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: `Start ${other}` }));

    expect(await screen.findByText('Seated Row')).toBeInTheDocument();
    const draft = JSON.parse(localStorage.getItem('fac-workout-draft-v1:user-abc') ?? '{}') as {
      date?: string;
    };
    expect(draft.date).toBe(format(new Date(), 'yyyy-MM-dd'));
  });

  it("starts another day's routine before today's workout when today has no routine", async () => {
    const user = userEvent.setup();
    const other = dayOtherThan([getTodayWeekday()]);
    const empty = dayOtherThan([getTodayWeekday(), other]);
    repo.getWeeklyRoutines.mockResolvedValue(weeklyWithOtherDay(other));
    renderTraining();

    expect(await screen.findByRole('button', { name: `Start ${other}` })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: `Start ${empty}` })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: `Start ${other}` }));

    expect(await screen.findByText('Seated Row')).toBeInTheDocument();
    const draft = JSON.parse(localStorage.getItem('fac-workout-draft-v1:user-abc') ?? '{}') as {
      date?: string;
    };
    expect(draft.date).toBe(format(new Date(), 'yyyy-MM-dd'));
  });

  it('asks before replacing an open workout that already has a logged set', async () => {
    const user = userEvent.setup();
    const other = dayOtherThan([getTodayWeekday()]);
    const weekly = routinesWithTodayPreset();
    weekly[other] = weeklyWithOtherDay(other)[other];
    repo.getWeeklyRoutines.mockResolvedValue(weekly);
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    await user.click(screen.getByRole('button', { name: 'Switch day' }));
    await user.click(screen.getByRole('button', { name: `Start ${other}` }));

    expect(screen.getByRole('dialog', { name: /replace this workout/i })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep this workout' }));
    expect(screen.getByText('Bench Press')).toBeInTheDocument();
    expect(screen.queryByText('Seated Row')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Switch day' }));
    await user.click(screen.getByRole('button', { name: `Start ${other}` }));
    await user.click(screen.getByRole('button', { name: 'Replace' }));

    expect(await screen.findByText('Seated Row')).toBeInTheDocument();
    expect(screen.queryByText('Bench Press')).not.toBeInTheDocument();
    const draft = JSON.parse(localStorage.getItem('fac-workout-draft-v1:user-abc') ?? '{}') as {
      date?: string;
    };
    expect(draft.date).toBe(format(new Date(), 'yyyy-MM-dd'));
  });

  it('replaces an open workout immediately when no sets are logged', async () => {
    const user = userEvent.setup();
    const other = dayOtherThan([getTodayWeekday()]);
    const weekly = routinesWithTodayPreset();
    weekly[other] = weeklyWithOtherDay(other)[other];
    repo.getWeeklyRoutines.mockResolvedValue(weekly);
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch day' }));
    await user.click(screen.getByRole('button', { name: `Start ${other}` }));

    expect(screen.queryByRole('dialog', { name: /replace this workout/i })).not.toBeInTheDocument();
    expect(await screen.findByText('Seated Row')).toBeInTheDocument();
    expect(screen.queryByText('Bench Press')).not.toBeInTheDocument();
  });

  it("saves a logged set onto the selected day's routine, not today's", async () => {
    const user = userEvent.setup();
    const other = dayOtherThan([getTodayWeekday()]);
    const weekly = routinesWithTodayPreset();
    weekly[other] = weeklyWithOtherDay(other)[other];
    repo.getWeeklyRoutines.mockResolvedValue(weekly);
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch day' }));
    await user.click(screen.getByRole('button', { name: `Start ${other}` }));
    expect(await screen.findByText('Seated Row')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));

    await waitFor(() => expect(repo.saveRoutine).toHaveBeenCalled());
    const saved = repo.saveRoutine.mock.calls.at(-1)?.[0] as {
      day: Weekday;
      exercises: Array<{ exercise: { id: string }; setTargets?: Array<{ reps: number; weight: number }> }>;
    };
    expect(saved.day).toBe(other);
    expect(saved.exercises[0].exercise.id).toBe('row');
    expect(saved.exercises[0].setTargets?.[0]).toEqual({ reps: 10, weight: 120 });
    expect(repo.saveRoutine.mock.calls.some((call) => (call[0] as { day: Weekday }).day === getTodayWeekday())).toBe(false);
  });

  it("keeps saving logged sets to the selected day's routine after a remount", async () => {
    const user = userEvent.setup();
    const other = dayOtherThan([getTodayWeekday()]);
    const weekly = routinesWithTodayPreset();
    weekly[other] = weeklyWithOtherDay(other)[other];
    repo.getWeeklyRoutines.mockResolvedValue(weekly);
    const first = renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Switch day' }));
    await user.click(screen.getByRole('button', { name: `Start ${other}` }));
    expect(await screen.findByText('Seated Row')).toBeInTheDocument();

    first.unmount();
    repo.saveRoutine.mockClear();
    renderTraining();

    expect(await screen.findByText('Seated Row')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));

    await waitFor(() => expect(repo.saveRoutine).toHaveBeenCalled());
    expect((repo.saveRoutine.mock.calls.at(-1)?.[0] as { day: Weekday }).day).toBe(other);
  });
});


describe('reload prior workout from history', () => {
  function formatDisplayDate(date: string): string {
    return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
  }

  function historicalEntry(
    id: string,
    date: string,
    weight: number,
    reps: number,
    exerciseName = 'Bench Press',
    exerciseId = 'bench-press',
  ): WorkoutHistoryEntry {
    return {
      id,
      date,
      loggedAt: `${date}T18:00:00.000Z`,
      totalSets: 2,
      completedSets: 2,
      totalCardioMinutes: 0,
      totalCardioMiles: 0,
      exercises: [
        {
          exercise: { id: exerciseId, name: exerciseName, muscleGroup: 'Chest' },
          targetSets: 2,
          targetReps: reps,
          targetWeight: weight,
          sets: [
            { reps, weight, rir: 2, completed: true },
            { reps, weight, rir: 1, completed: true },
          ],
        },
      ],
      cardioExercises: [],
    };
  }

  it('reloads a workout from the History tab and switches to the Workout tab', async () => {
    const user = userEvent.setup();
    const older = historicalEntry('h-old', '2026-10-10', 175, 8, 'Incline Press', 'incline-press');
    repo.getWorkoutHistory.mockResolvedValue([older]);
    renderTraining('/training?tab=history');

    const dateLabel = formatDisplayDate(older.date);
    await user.click(await screen.findByRole('button', { name: new RegExp(dateLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${dateLabel}`) }));

    expect(screen.getByRole('button', { name: 'Workout' })).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('Incline Press')).toBeInTheDocument();
    expect(screen.getByText('0/2 sets')).toBeInTheDocument();
  });

  it('reloads a workout from Recent workouts when no active workout exists', async () => {
    const user = userEvent.setup();
    const older = historicalEntry('h-old', '2026-10-10', 175, 8, 'Incline Press', 'incline-press');
    repo.hasCompletedWorkout.mockResolvedValue(true);
    repo.getWorkoutHistory.mockResolvedValue([older]);
    renderTraining();

    const dateLabel = formatDisplayDate(older.date);
    await user.click(await screen.findByRole('button', { name: new RegExp(dateLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${dateLabel}`) }));

    expect(screen.getByRole('button', { name: 'Workout' })).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('Incline Press')).toBeInTheDocument();
    expect(screen.getByText('0/2 sets')).toBeInTheDocument();
  });

  it('preserves the chosen older session numbers against newer history, including across remount', async () => {
    const user = userEvent.setup();
    const newer = historicalEntry('h-new', '2026-10-20', 225, 5);
    const older = historicalEntry('h-old', '2026-10-10', 165, 10);
    repo.getWorkoutHistory.mockResolvedValue([newer, older]);
    const first = renderTraining('/training?tab=history');

    const olderLabel = formatDisplayDate(older.date);
    await user.click(await screen.findByRole('button', { name: new RegExp(olderLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${olderLabel}`) }));

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    expect(screen.getAllByText('10 × 165 lb')).toHaveLength(2);
    expect(screen.queryByText('5 × 225 lb')).not.toBeInTheDocument();

    // Remount and ensure newer history still does not overwrite the reloaded session.
    first.unmount();
    renderTraining();
    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    expect(screen.getAllByText('10 × 165 lb')).toHaveLength(2);
    expect(screen.queryByText('5 × 225 lb')).not.toBeInTheDocument();
  });

  it('replaces an open workout with 0 completed sets immediately without prompting', async () => {
    const user = userEvent.setup();
    const older = historicalEntry('h-old', '2026-10-10', 155, 12, 'Cable Fly', 'cable-fly');
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([older]);
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'History' }));

    const olderLabel = formatDisplayDate(older.date);
    await user.click(await screen.findByRole('button', { name: new RegExp(olderLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${olderLabel}`) }));

    expect(screen.queryByRole('dialog', { name: /replace this workout/i })).not.toBeInTheDocument();
    expect(await screen.findByText('Cable Fly')).toBeInTheDocument();
    expect(screen.queryByText('Bench Press')).not.toBeInTheDocument();
  });

  it('prompts before replacing an open workout with logged sets and respects Cancel/Replace', async () => {
    const user = userEvent.setup();
    const older = historicalEntry('h-old', '2026-10-10', 155, 12, 'Cable Fly', 'cable-fly');
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([older]);
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    await user.click(screen.getByRole('button', { name: 'History' }));

    const olderLabel = formatDisplayDate(older.date);
    await user.click(await screen.findByRole('button', { name: new RegExp(olderLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${olderLabel}`) }));

    const dialog = screen.getByRole('dialog', { name: /replace this workout/i });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent(olderLabel);

    await user.click(screen.getByRole('button', { name: 'Keep this workout' }));
    expect(screen.queryByRole('dialog', { name: /replace this workout/i })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Workout' }));
    expect(screen.getByText('Bench Press')).toBeInTheDocument();
    expect(screen.queryByText('Cable Fly')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'History' }));
    await user.click(await screen.findByRole('button', { name: new RegExp(olderLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${olderLabel}`) }));
    await user.click(screen.getByRole('button', { name: 'Replace' }));

    expect(await screen.findByText('Cable Fly')).toBeInTheDocument();
    expect(screen.queryByText('Bench Press')).not.toBeInTheDocument();
  });

  it("does not mutate or save today's weekly routine when logging a set after reload, even after remount", async () => {
    const user = userEvent.setup();
    const older = historicalEntry('h-old', '2026-10-10', 165, 10, 'Bench Press', 'bench-press');
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([older]);
    const first = renderTraining('/training?tab=history');

    const olderLabel = formatDisplayDate(older.date);
    await user.click(await screen.findByRole('button', { name: new RegExp(olderLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${olderLabel}`) }));

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));

    // Flush any pending routine autosave timers via pagehide and verify saveRoutine was never called.
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    expect(repo.saveRoutine).not.toHaveBeenCalled();

    // Remount and log the second set: still must not learn onto today's routine.
    first.unmount();
    repo.saveWorkoutState.mockClear();
    renderTraining();
    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /complete set 2/i }));
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    expect(repo.saveRoutine).not.toHaveBeenCalled();
  });

  it('clears prior overload decisions when reloading a workout from history', async () => {
    const user = userEvent.setup();
    const older = historicalEntry('h-old', '2026-10-10', 165, 10, 'Bench Press', 'bench-press');
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    repo.getWorkoutHistory.mockResolvedValue([older]);
    renderTraining();

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    // Open finish dialog and record an Accept decision, then cancel out.
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Keep going' }));

    // Reload from history — decisions must be cleared.
    await user.click(screen.getByRole('button', { name: 'History' }));
    const olderLabel = formatDisplayDate(older.date);
    await user.click(await screen.findByRole('button', { name: new RegExp(olderLabel) }));
    await user.click(screen.getByRole('button', { name: new RegExp(`Reload workout from ${olderLabel}`) }));

    expect(await screen.findByText('Bench Press')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    expect(screen.getByRole('button', { name: 'Accept' })).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalled());
    expect(overloadMock.recordOverloadDecision).not.toHaveBeenCalled();
  });
});

describe('exercise selector configure screen on training', () => {
  it('saves configured sets, reps, weight, and RIR and keeps the exercise list open', async () => {
    const user = userEvent.setup();
    renderTraining();

    await user.click(await screen.findByRole('button', { name: 'Start Blank Workout' }));
    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));

    const dialog = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    await user.click(within(dialog).getByRole('button', { name: 'Increase sets' }));
    await user.click(within(dialog).getByRole('button', { name: 'Decrease reps' }));
    const weightInput = within(dialog).getByLabelText('Weight (lb)');
    await user.clear(weightInput);
    await user.type(weightInput, '205');
    await user.click(within(dialog).getByRole('button', { name: 'Decrease RIR' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add to Workout' }));

    expect(screen.queryByRole('dialog', { name: 'Barbell Back Squat' })).not.toBeInTheDocument();
    // Exercise list stays open after adding so another exercise can be picked right away.
    expect(screen.getByRole('region', { name: 'Add Exercise' })).toBeVisible();
    expect(screen.getByText('0/4 sets')).toBeInTheDocument();
    expect(screen.getAllByText('9 × 205 lb')).toHaveLength(4);
    expect(screen.getAllByText('RIR 1')).toHaveLength(4);
  });

  it('pre-fills from last session in the configure dialog and keeps user edits instead of overwriting them', async () => {
    const user = userEvent.setup();
    repo.getWorkoutHistory.mockResolvedValue([
      {
        id: 'h-prev',
        date: '2026-10-10',
        loggedAt: '2026-10-10T18:00:00.000Z',
        totalSets: 2,
        completedSets: 2,
        totalCardioMinutes: 0,
        totalCardioMiles: 0,
        exercises: [
          {
            exercise: { id: 'barbell-back-squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
            targetSets: 2,
            targetReps: 8,
            targetWeight: 185,
            sets: [
              { reps: 8, weight: 185, rir: 3, completed: true },
              { reps: 8, weight: 185, rir: 2, completed: true },
            ],
          },
        ],
        cardioExercises: [],
      },
    ]);
    renderTraining();

    await user.click(await screen.findByRole('button', { name: 'Start Blank Workout' }));
    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));

    const dialog = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    expect(within(dialog).getByText(/Pre-filled from your last session/i)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Weight (lb)')).toHaveValue(185);

    const weightInput = within(dialog).getByLabelText('Weight (lb)');
    await user.clear(weightInput);
    await user.type(weightInput, '195');
    await user.click(within(dialog).getByRole('button', { name: 'Decrease RIR' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add to Workout' }));

    // Confirmed values stay intact instead of being overwritten by last session (185 / RIR 3).
    expect(screen.getAllByText('8 × 195 lb')).toHaveLength(2);
    expect(screen.getAllByText('RIR 2')).toHaveLength(2);
  });

  it('keeps user-configured targets even when delayed history arrives after adding', async () => {
    const user = userEvent.setup();
    let resolveHistory!: (entries: WorkoutHistoryEntry[]) => void;
    repo.getWorkoutHistory.mockReturnValue(
      new Promise<WorkoutHistoryEntry[]>((resolve) => {
        resolveHistory = resolve;
      }),
    );
    renderTraining();

    await user.click(await screen.findByRole('button', { name: 'Start Blank Workout' }));
    await user.type(screen.getByLabelText('Search exercises'), 'barbell back squat');
    await user.click(screen.getByRole('button', { name: /Barbell Back Squat/i }));

    const dialog = screen.getByRole('dialog', { name: 'Barbell Back Squat' });
    const weightInput = within(dialog).getByLabelText('Weight (lb)');
    await user.clear(weightInput);
    await user.type(weightInput, '215');
    await user.click(within(dialog).getByRole('button', { name: 'Increase RIR' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add to Workout' }));

    expect(screen.getAllByText('10 × 215 lb')).toHaveLength(3);
    expect(screen.getAllByText('RIR 3')).toHaveLength(3);

    // Delayed history resolves with older 175 lb / RIR 1 sets — must NOT overwrite user's choice.
    resolveHistory([
      {
        id: 'h-late',
        date: '2026-10-10',
        loggedAt: '2026-10-10T18:00:00.000Z',
        totalSets: 3,
        completedSets: 3,
        totalCardioMinutes: 0,
        totalCardioMiles: 0,
        exercises: [
          {
            exercise: { id: 'barbell-back-squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
            targetSets: 3,
            targetReps: 8,
            targetWeight: 175,
            sets: [
              { reps: 8, weight: 175, rir: 1, completed: true },
              { reps: 8, weight: 175, rir: 1, completed: true },
              { reps: 8, weight: 175, rir: 1, completed: true },
            ],
          },
        ],
        cardioExercises: [],
      },
    ]);

    await waitFor(() => {
      expect(screen.getByText(/Last time: 8 × 175 lb · RIR 1/i)).toBeInTheDocument();
    });
    expect(screen.getAllByText('10 × 215 lb')).toHaveLength(3);
    expect(screen.getAllByText('RIR 3')).toHaveLength(3);
  });
});

describe('smoke-test workout fixes (#7, #8, #9, #10, #25)', () => {
  it('#7 auto-advances on entering focus when exercise 1 is complete and never overwrites completed sets', async () => {
    const user = userEvent.setup();
    repo.getActiveWorkout.mockResolvedValue({
      date: format(new Date(), 'yyyy-MM-dd'),
      exercises: [
        {
          exercise: { id: 'squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
          targetSets: 3,
          targetReps: 10,
          targetWeight: 135,
          sets: [
            { reps: 10, weight: 135, rir: 2, completed: true },
            { reps: 8, weight: 145, rir: 2, completed: true },
            { reps: 10, weight: 135, rir: 1, completed: true },
          ],
        },
        {
          exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 2,
          targetReps: 8,
          targetWeight: 185,
          sets: [
            { reps: 8, weight: 185, rir: 2, completed: false },
            { reps: 8, weight: 185, rir: 2, completed: false },
          ],
        },
      ],
      cardioExercises: [],
    });

    renderTraining();
    await screen.findByText('Bench Press');

    await user.click(screen.getByRole('button', { name: 'Focus' }));
    // Auto-advanced past completed Squat onto Bench Press.
    expect(screen.getByRole('heading', { level: 2, name: 'Bench Press' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Complete set 1' })).toBeInTheDocument();

    // Navigating back to completed Squat shows exercise-complete state, never "Complete set 3".
    await user.click(screen.getByRole('button', { name: 'Previous' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Barbell Back Squat' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /complete set/i })).not.toBeInTheDocument();
    expect(screen.getByText(/exercise complete/i)).toBeInTheDocument();
  });

  it('#8 renders bottom scroll clearance spacer while rest timer is open in list and focus views', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
    renderTraining();

    await screen.findByText('Bench Press');
    expect(screen.queryByTestId('rest-timer-spacer')).not.toBeInTheDocument();

    // Logging a set opens the rest timer and adds clearance below Finish Workout.
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    const spacer = screen.getByTestId('rest-timer-spacer');
    const finishBtn = screen.getByRole('button', { name: 'Finish Workout' });
    expect(spacer).toBeInTheDocument();
    expect(spacer.className).toMatch(/h-36/);
    expect(finishBtn.compareDocumentPosition(spacer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Spacer remains in Focus view as well.
    await user.click(screen.getByRole('button', { name: 'Focus' }));
    expect(screen.getByTestId('rest-timer-spacer')).toBeInTheDocument();

    // Closing the rest timer removes the spacer.
    await user.click(screen.getByRole('button', { name: 'Close rest timer' }));
    expect(screen.queryByTestId('rest-timer-spacer')).not.toBeInTheDocument();
  });

  it('#9 starts the clock at the first logged set, not when the routine auto-loads', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // Local-time instants so every step stays on the same calendar day.
      const at = (h: number, m: number) => new Date(2026, 11, 21, h, m);
      vi.setSystemTime(at(8, 0));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      repo.getWeeklyRoutines.mockResolvedValue(routinesWithTodayPreset());
      const today = format(new Date(), 'yyyy-MM-dd');

      const first = renderTraining();
      await screen.findByText('Bench Press');
      // Seeding the routine at page open does not start the workout.
      expect(readWorkoutDraft('user-abc', today)?.startedAt ?? null).toBeNull();

      // 11 hours later the first set is logged: that is the start.
      vi.setSystemTime(at(19, 0));
      const firstSetIso = new Date().toISOString();
      await user.click(screen.getByRole('button', { name: /complete set 1/i }));
      expect(screen.getByText(/1\/3 sets/i)).toBeInTheDocument();
      expect(readWorkoutDraft('user-abc', today)?.startedAt).toBe(firstSetIso);

      // Reload 10 minutes later keeps the stamped start.
      first.unmount();
      vi.setSystemTime(at(19, 10));
      const second = renderTraining();
      await screen.findByText('Bench Press');

      await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
      expect(screen.getByText(/Time 10:00/)).toBeInTheDocument();
      expect(screen.queryByText(/Time 6\d\d:/)).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Finish' }));
      await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalledTimes(1));
      expect(repo.completeWorkout).toHaveBeenCalledWith(
        'user-abc',
        expect.any(String),
        expect.objectContaining({ startedAt: firstSetIso }),
      );

      // Repeating the day starts unstamped; the clock starts at its first set.
      vi.setSystemTime(at(20, 30));
      await user.click(screen.getByRole('button', { name: 'Workout' }));
      await user.click(await screen.findByRole('button', { name: /repeat today/i }));
      await screen.findByText('Bench Press');
      vi.setSystemTime(at(21, 0));
      await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
      expect(screen.getByText(/Time 0:00/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Keep going' }));

      await user.click(screen.getByRole('button', { name: /complete set 1/i }));
      vi.setSystemTime(at(21, 2));
      await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
      expect(screen.getByText(/Time 2:00/)).toBeInTheDocument();
      second.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#9 a reloaded workout starts when a cardio item is checked off', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const at = (h: number, m: number) => new Date(2026, 11, 21, h, m);
      vi.setSystemTime(at(7, 0));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      repo.getWorkoutHistory.mockResolvedValue([
        {
          id: 'h-cardio-only',
          date: '2026-12-19',
          loggedAt: '2026-12-19T18:00:00.000Z',
          totalSets: 0,
          completedSets: 0,
          totalCardioMinutes: 20,
          totalCardioMiles: 1.5,
          exercises: [],
          cardioExercises: [
            {
              equipment: { id: 'treadmill', name: 'Treadmill', category: 'Running', description: '' },
              durationMinutes: 20,
              distanceMiles: 1.5,
            },
          ],
        },
      ]);
      const today = format(new Date(), 'yyyy-MM-dd');

      renderTraining('/training?tab=history');
      await user.click(await screen.findByRole('button', { name: /dec 19, 2026/i }));
      await user.click(screen.getByRole('button', { name: /reload workout from/i }));
      const cardioBox = await screen.findByRole('checkbox', { name: /mark treadmill done/i });
      expect(readWorkoutDraft('user-abc', today)?.startedAt ?? null).toBeNull();

      vi.setSystemTime(at(10, 0));
      const checkedIso = new Date().toISOString();
      await user.click(cardioBox);
      expect(readWorkoutDraft('user-abc', today)?.startedAt).toBe(checkedIso);

      vi.setSystemTime(at(10, 25));
      await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
      expect(screen.getByText(/Time 25:00/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#9 a cloud workout with nothing completed shows no elapsed time hours later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(2026, 11, 21, 6, 0));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      repo.getActiveWorkout.mockResolvedValue({
        date: format(new Date(), 'yyyy-MM-dd'),
        exercises: [
          {
            exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
            targetSets: 1,
            targetReps: 8,
            targetWeight: 185,
            sets: [{ reps: 8, weight: 185, rir: null, completed: false }],
          },
        ],
        cardioExercises: [],
      });

      renderTraining();
      await screen.findByText('Bench Press');
      vi.setSystemTime(new Date(2026, 11, 21, 9, 0));
      await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
      expect(screen.getByText(/Time 0:00/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Finish' }));
      await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalledTimes(1));
      expect(repo.completeWorkout.mock.calls[0][2]?.startedAt ?? null).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#10 renders WorkoutHistory in kg when preferred_units is metric', async () => {
    const user = userEvent.setup();
    dbMock.getPreferredUnits.mockResolvedValue('metric');
    repo.getWorkoutHistory.mockResolvedValue([
      {
        id: 'h-metric',
        date: '2026-12-20',
        loggedAt: '2026-12-20T18:00:00.000Z',
        totalSets: 2,
        completedSets: 2,
        totalCardioMinutes: 0,
        totalCardioMiles: 0,
        cardioExercises: [],
        exercises: [
          {
            exercise: { id: 'squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
            targetSets: 2,
            targetReps: 10,
            targetWeight: 135,
            sets: [
              { reps: 10, weight: 135, rir: 2, completed: true },
              { reps: 10, weight: 155, rir: 1, completed: true },
            ],
          },
        ],
      },
    ]);

    renderTraining('/training?tab=history');
    const rowButton = await screen.findByRole('button', { name: /dec 20, 2026/i });
    await user.click(rowButton);

    expect(await screen.findByText(/2 sets · best 10 × 70\.3 kg/i)).toBeInTheDocument();
    expect(screen.queryByText(/\blb\b/)).not.toBeInTheDocument();
  });

  it('#25 reloaded cardio starts unchecked, does not count until checked, persists across remount, and only saves checked cardio on finish', async () => {
    const user = userEvent.setup();
    const historyWithCardio: WorkoutHistoryEntry = {
      id: 'h-cardio',
      date: '2026-12-19',
      loggedAt: '2026-12-19T18:00:00.000Z',
      totalSets: 2,
      completedSets: 2,
      totalCardioMinutes: 35,
      totalCardioMiles: 2.5,
      exercises: [
        {
          exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 2,
          targetReps: 8,
          targetWeight: 185,
          sets: [
            { reps: 8, weight: 185, rir: 2, completed: true },
            { reps: 8, weight: 185, rir: 1, completed: true },
          ],
        },
      ],
      cardioExercises: [
        {
          equipment: { id: 'treadmill', name: 'Treadmill', category: 'Running', description: '' },
          durationMinutes: 35,
          distanceMiles: 2.5,
        },
      ],
    };
    repo.getWorkoutHistory.mockResolvedValue([historyWithCardio]);

    const first = renderTraining('/training?tab=history');
    await user.click(await screen.findByRole('button', { name: /dec 19, 2026/i }));
    await user.click(screen.getByRole('button', { name: /reload workout from/i }));

    // Reloaded cardio must start unchecked and NOT report 35 min cardio.
    const cardioBox = await screen.findByRole('checkbox', { name: /mark treadmill done/i });
    expect(cardioBox).not.toBeChecked();
    expect(screen.queryByText(/35 min cardio/i)).not.toBeInTheDocument();

    // Finish sheet also excludes unchecked cardio; finishing saves only checked cardio (empty array).
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    expect(screen.queryByText(/35 min cardio/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Keep going' }));

    // Checking Done counts it and persists in local draft across remount.
    await user.click(cardioBox);
    expect(cardioBox).toBeChecked();
    expect(screen.getByText(/35 min cardio/i)).toBeInTheDocument();

    first.unmount();
    renderTraining();
    const restoredBox = await screen.findByRole('checkbox', { name: /mark treadmill done/i });
    expect(restoredBox).toBeChecked();
    expect(screen.getByText(/35 min cardio/i)).toBeInTheDocument();

    // Uncheck again and finish -> final saveWorkoutState before completeWorkout omits unchecked cardio.
    await user.click(restoredBox);
    expect(restoredBox).not.toBeChecked();
    repo.saveWorkoutState.mockClear();

    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalledTimes(1));

    const lastSaveCall = repo.saveWorkoutState.mock.calls.at(-1);
    expect(lastSaveCall?.[1]?.cardioExercises).toEqual([]);
  });
});

describe('finish sheet volume units', () => {
  function activeWithTwoBenchSets(): WorkoutState {
    return {
      date: format(new Date(), 'yyyy-MM-dd'),
      exercises: [
        {
          exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 2,
          targetReps: 8,
          targetWeight: 185,
          sets: [
            { reps: 8, weight: 185, rir: 2, completed: true },
            { reps: 8, weight: 185, rir: 1, completed: true },
          ],
        },
      ],
      cardioExercises: [],
    };
  }

  it('shows Volume in kg for metric users', async () => {
    const user = userEvent.setup();
    dbMock.getPreferredUnits.mockResolvedValue('metric');
    repo.getActiveWorkout.mockResolvedValue(activeWithTwoBenchSets());
    renderTraining();
    await screen.findByText('Bench Press');
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    const dialog = screen.getByRole('dialog', { name: /finish workout/i });
    // 2 × 8 × 185 lb = 2960 lb ≈ 1343 kg.
    expect(within(dialog).getByText('Volume 1343 kg')).toBeInTheDocument();
    expect(within(dialog).queryByText(/Volume .* lb/)).not.toBeInTheDocument();
  });

  it('keeps Volume in lb for US users', async () => {
    const user = userEvent.setup();
    repo.getActiveWorkout.mockResolvedValue(activeWithTwoBenchSets());
    renderTraining();
    await screen.findByText('Bench Press');
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    expect(screen.getByText('Volume 2960 lb')).toBeInTheDocument();
  });
});

describe('finish never queues the cardio-stripped snapshot', () => {
  function activeWithUncheckedCardio(): WorkoutState {
    return {
      date: format(new Date(), 'yyyy-MM-dd'),
      exercises: [
        {
          exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 1,
          targetReps: 8,
          targetWeight: 185,
          sets: [{ reps: 8, weight: 185, rir: 2, completed: true }],
        },
      ],
      cardioExercises: [
        {
          equipment: { id: 'treadmill', name: 'Treadmill', category: 'Running', description: '' },
          durationMinutes: 20,
          distanceMiles: 1.5,
          completed: false,
        },
      ],
    };
  }

  const hasTreadmill = (snapshot: WorkoutState | undefined) =>
    snapshot?.cardioExercises.some((ce) => ce.equipment.id === 'treadmill') === true;

  function expectQueueHoldsOnlyFullSnapshots() {
    const queued = getPendingWorkoutSaves('user-abc');
    for (const item of queued) expect(hasTreadmill(item.snapshot)).toBe(true);
    return queued;
  }

  it('keeps the session active and re-saves the full workout when the stripped save fails', async () => {
    const user = userEvent.setup();
    repo.getActiveWorkout.mockResolvedValue(activeWithUncheckedCardio());
    // The full-workout flush succeeds; the stripped Finish save fails (offline).
    repo.saveWorkoutState.mockImplementation(async (_userId: string, snapshot: WorkoutState) => {
      if (!hasTreadmill(snapshot)) throw new Error('Failed to fetch');
    });

    renderTraining();
    await screen.findByText('Bench Press');
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => expect(screen.getAllByText(/failed to fetch/i).length).toBeGreaterThan(0));
    expect(repo.completeWorkout).not.toHaveBeenCalled();
    // Nothing stripped reached the offline queue.
    expectQueueHoldsOnlyFullSnapshots();

    // From here on every save fails, as it would offline.
    const callsAtFailure = repo.saveWorkoutState.mock.calls.length;
    repo.saveWorkoutState.mockImplementation(async () => {
      throw new Error('Failed to fetch');
    });
    await waitFor(
      () => expect(repo.saveWorkoutState.mock.calls.length).toBeGreaterThan(callsAtFailure),
      { timeout: 3000 },
    );
    expect(hasTreadmill(repo.saveWorkoutState.mock.calls.at(-1)?.[1])).toBe(true);
    await waitFor(() => expect(getPendingWorkoutSaves('user-abc')).toHaveLength(1));
    expectQueueHoldsOnlyFullSnapshots();

    // Retry replays the full workout, never the stripped one.
    await user.click(screen.getByRole('button', { name: 'Keep going' }));
    repo.saveWorkoutState.mockClear();
    repo.saveWorkoutState.mockResolvedValue(undefined);
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
    for (const call of repo.saveWorkoutState.mock.calls) expect(hasTreadmill(call[1])).toBe(true);
    expect(screen.getByRole('checkbox', { name: /mark treadmill done/i })).not.toBeChecked();
  });

  it('restores unchecked cardio in the cloud when completeWorkout fails after the stripped save', async () => {
    const user = userEvent.setup();
    repo.getActiveWorkout.mockResolvedValue(activeWithUncheckedCardio());
    repo.completeWorkout.mockRejectedValueOnce(new Error('Workout could not be completed'));

    renderTraining();
    await screen.findByText('Bench Press');
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));

    await waitFor(() => expect(screen.getByText(/could not be completed/i)).toBeInTheDocument());
    // The stripped copy was written directly before completeWorkout ran.
    const stripped = repo.saveWorkoutState.mock.calls.filter((call) => !hasTreadmill(call[1]));
    expect(stripped).toHaveLength(1);
    expectQueueHoldsOnlyFullSnapshots();

    // The full workout is re-scheduled so the cloud regains the unchecked cardio.
    const callsAtFailure = repo.saveWorkoutState.mock.calls.length;
    await waitFor(
      () => expect(repo.saveWorkoutState.mock.calls.length).toBeGreaterThan(callsAtFailure),
      { timeout: 3000 },
    );
    expect(hasTreadmill(repo.saveWorkoutState.mock.calls.at(-1)?.[1])).toBe(true);
    expectQueueHoldsOnlyFullSnapshots();
    expect(screen.getByText('Bench Press')).toBeInTheDocument();
  });
});

describe('finish races and midnight', () => {
  const PAST_BENCH: WorkoutHistoryEntry = {
    id: 'h1',
    date: '2026-12-14',
    loggedAt: '2026-12-14T18:00:00.000Z',
    totalSets: 3,
    completedSets: 3,
    totalCardioMinutes: 0,
    totalCardioMiles: 0,
    exercises: [
      {
        exercise: { id: 'ohp', name: 'Overhead Press', muscleGroup: 'Shoulders' },
        targetSets: 3,
        targetReps: 8,
        targetWeight: 105,
        sets: [
          { reps: 7, weight: 105, rir: 1, completed: true },
          { reps: 7, weight: 105, rir: 1, completed: true },
          { reps: 7, weight: 105, rir: 1, completed: true },
        ],
      },
    ],
    cardioExercises: [],
  };

  /** Today's preset plus an untouched exercise late history could prefill. */
  function presetWithPress(): WeeklyRoutines {
    const weekly = routinesWithTodayPreset();
    weekly[getTodayWeekday()].exercises.push({
      exercise: { id: 'ohp', name: 'Overhead Press', muscleGroup: 'Shoulders' },
      targetSets: 3,
      targetReps: 8,
      targetWeight: 95,
    });
    return weekly;
  }

  /** Every weekday has its own exercise, so a day change is visible. */
  function routineEveryDay(): WeeklyRoutines {
    const weekly = createEmptyWeeklyRoutines();
    for (const day of TRAINING_DAYS) {
      weekly[day] = {
        day,
        name: `${day} plan`,
        exercises: [
          {
            exercise: { id: `lift-${day}`, name: `${day} Lift`, muscleGroup: 'Chest' },
            targetSets: 3,
            targetReps: 8,
            targetWeight: 100,
          },
        ],
        cardioExercises: [],
      };
    }
    return weekly;
  }

  function deferHistory() {
    let resolveHistory!: (entries: WorkoutHistoryEntry[]) => void;
    repo.getWorkoutHistory
      .mockImplementationOnce(() => new Promise((resolve) => { resolveHistory = resolve; }))
      .mockResolvedValue([]);
    return (entries: WorkoutHistoryEntry[]) => resolveHistory(entries);
  }

  function resumeApp() {
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }

  // 2026-12-21 is a Monday.
  const MON = (h: number, m: number) => new Date(2026, 11, 21, h, m);
  const TUE = (h: number, m: number) => new Date(2026, 11, 22, h, m);

  it('history that loads while Finish is completing never saves another workout', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(presetWithPress());
    const resolveHistory = deferHistory();
    let resolveComplete!: () => void;
    repo.completeWorkout.mockImplementation(() => new Promise<void>((resolve) => { resolveComplete = resolve; }));

    renderTraining();
    await screen.findByText('Overhead Press');
    await user.click(screen.getAllByRole('button', { name: /complete set 1/i })[0]);
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalledTimes(1));
    const savesAtCompletion = repo.saveWorkoutState.mock.calls.length;

    await act(async () => { resolveHistory([PAST_BENCH]); });
    await act(async () => { resolveComplete(); });
    // Longer than the 1.2 s autosave debounce.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });

    expect(repo.saveWorkoutState).toHaveBeenCalledTimes(savesAtCompletion);
    expect(getPendingWorkoutSaves('user-abc')).toHaveLength(0);
  });

  it('applies that late history if Finish fails and the workout stays active', async () => {
    const user = userEvent.setup();
    repo.getWeeklyRoutines.mockResolvedValue(presetWithPress());
    const resolveHistory = deferHistory();
    let rejectComplete!: (error: Error) => void;
    repo.completeWorkout.mockImplementation(() => new Promise<void>((_resolve, reject) => { rejectComplete = reject; }));

    renderTraining();
    await screen.findByText('Overhead Press');
    await user.click(screen.getAllByRole('button', { name: /complete set 1/i })[0]);
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalledTimes(1));
    await act(async () => { resolveHistory([PAST_BENCH]); });
    await act(async () => { rejectComplete(new Error('server down')); });

    await waitFor(
      () => {
        const last = repo.saveWorkoutState.mock.calls.at(-1)?.[1] as WorkoutState;
        expect(last.exercises[0].sets[0].completed).toBe(true);
        expect(last.exercises[1].sets[0].weight).toBe(105);
      },
      { timeout: 3000 },
    );
  });

  it('keeps a started workout past midnight and finishes it on the day it started', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(MON(23, 30));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      repo.getWeeklyRoutines.mockResolvedValue(routineEveryDay());
      renderTraining();
      await screen.findByText('Monday Lift');
      await user.click(screen.getByRole('button', { name: /complete set 1/i }));

      vi.setSystemTime(TUE(0, 20));
      resumeApp();
      await user.click(screen.getByRole('button', { name: /complete set 2/i }));
      expect(screen.getByText('Monday Lift')).toBeInTheDocument();
      expect(screen.getByText(/2\/3 sets/i)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
      expect(screen.getByText(/Time 50:0\d/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Finish' }));
      await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalledTimes(1));
      expect(repo.completeWorkout.mock.calls[0][1]).toBe('2026-12-21');
      for (const [, snapshot] of repo.saveWorkoutState.mock.calls as Array<[string, WorkoutState]>) {
        expect(snapshot.date).toBe('2026-12-21');
      }

      // With that workout finished, the page moves on to the new day.
      await user.click(screen.getByRole('button', { name: 'Workout' }));
      expect(await screen.findByText('Tuesday Lift')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores a workout started before midnight when the app reloads after it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(MON(23, 30));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      repo.getWeeklyRoutines.mockResolvedValue(routineEveryDay());
      const first = renderTraining();
      await screen.findByText('Monday Lift');
      await user.click(screen.getByRole('button', { name: /complete set 1/i }));
      first.unmount();

      vi.setSystemTime(TUE(0, 20));
      renderTraining();
      expect(await screen.findByText('Monday Lift')).toBeInTheDocument();
      expect(screen.getByText(/1\/3 sets/i)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
      await user.click(screen.getByRole('button', { name: 'Finish' }));
      await waitFor(() => expect(repo.completeWorkout).toHaveBeenCalledTimes(1));
      expect(repo.completeWorkout.mock.calls[0][1]).toBe('2026-12-21');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the new day once a forgotten workout is more than 12 hours old', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(MON(18, 0));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      repo.getWeeklyRoutines.mockResolvedValue(routineEveryDay());
      const first = renderTraining();
      await screen.findByText('Monday Lift');
      await user.click(screen.getByRole('button', { name: /complete set 1/i }));
      first.unmount();

      vi.setSystemTime(TUE(11, 0));
      renderTraining();
      expect(await screen.findByText('Tuesday Lift')).toBeInTheDocument();
      expect(screen.queryByText('Monday Lift')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls an untouched workout over to the new day when the app is reopened', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(MON(20, 0));
      repo.getWeeklyRoutines.mockResolvedValue(routineEveryDay());
      renderTraining();
      await screen.findByText('Monday Lift');

      vi.setSystemTime(TUE(7, 0));
      resumeApp();
      expect(await screen.findByText('Tuesday Lift')).toBeInTheDocument();
      expect(screen.queryByText('Monday Lift')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('switching day after midnight starts the chosen routine on the new date', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(MON(23, 30));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      repo.getWeeklyRoutines.mockResolvedValue(routineEveryDay());
      renderTraining();
      await screen.findByText('Monday Lift');
      await user.click(screen.getByRole('button', { name: /complete set 1/i }));

      vi.setSystemTime(TUE(0, 20));
      resumeApp();
      await user.click(screen.getByRole('button', { name: 'Switch day' }));
      await user.click(screen.getByRole('button', { name: 'Start Friday' }));
      await user.click(screen.getByRole('button', { name: 'Replace' }));

      expect(await screen.findByText('Friday Lift')).toBeInTheDocument();
      await waitFor(() => expect(readWorkoutDraft('user-abc', '2026-12-22')?.exercises[0].exercise.name).toBe('Friday Lift'));
      await user.click(await screen.findByRole('button', { name: /complete set 1/i }));
      expect(screen.getByText('Friday Lift')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
