import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LogNutrition from '~/pages/LogNutrition';
import LogTraining from '~/pages/LogTraining';
import { createEmptyWeeklyRoutines } from '~/lib/workout-mappers';
import type { Weekday } from '~/lib/types';
import { format } from 'date-fns';

const useDailyLogMock = vi.fn();
vi.mock('~/hooks/useDailyLog', () => ({
  useDailyLog: (date: string) => useDailyLogMock(date),
}));
const AUTH_VALUE = { user: { id: 'u1' } };
vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));
const getProfileMock = vi.fn();
const getExerciseLogsMock = vi.fn();
const replaceExerciseLogsMock = vi.fn();
vi.mock('~/lib/db', () => ({
  getProfile: (...args: unknown[]) => getProfileMock(...args),
  getExerciseLogs: (...args: unknown[]) => getExerciseLogsMock(...args),
  replaceExerciseLogs: (...args: unknown[]) => replaceExerciseLogsMock(...args),
}));
const hasCompletedWorkoutMock = vi.fn();
const getWeeklyRoutinesMock = vi.fn();
vi.mock('~/lib/workout-repo', () => ({
  hasCompletedWorkout: (...args: unknown[]) => hasCompletedWorkoutMock(...args),
  getWeeklyRoutines: (...args: unknown[]) => getWeeklyRoutinesMock(...args),
}));

const today = format(new Date(), 'yyyy-MM-dd');
const emptyHook = { log: null, loading: false, saving: false, error: null, save: vi.fn(), reload: vi.fn() };

beforeEach(() => {
  vi.clearAllMocks();
  useDailyLogMock.mockReturnValue(emptyHook);
  getProfileMock.mockResolvedValue(null);
  getExerciseLogsMock.mockResolvedValue([]);
  replaceExerciseLogsMock.mockResolvedValue(undefined);
  hasCompletedWorkoutMock.mockResolvedValue(false);
  getWeeklyRoutinesMock.mockResolvedValue(createEmptyWeeklyRoutines());
});

describe('daily totals & timing page (past days)', () => {
  it('edits the date in ?date= instead of always editing today', () => {
    render(
      <MemoryRouter initialEntries={['/log/nutrition?date=2026-10-01']}>
        <LogNutrition />
      </MemoryRouter>,
    );
    expect(useDailyLogMock).toHaveBeenCalledWith('2026-10-01');
    expect(screen.getByLabelText('Date')).toHaveValue('2026-10-01');
    expect(screen.getByRole('heading', { name: /daily totals & timing/i })).toBeInTheDocument();
  });

  it('ignores a future or malformed date and falls back to today', () => {
    render(
      <MemoryRouter initialEntries={['/log/nutrition?date=2999-01-01']}>
        <LogNutrition />
      </MemoryRouter>,
    );
    expect(useDailyLogMock).toHaveBeenCalledWith(today);
    expect(screen.getByLabelText('Date')).toHaveValue(today);
  });

  it('states plainly that logging a meal recalculates daily totals (#13)', () => {
    render(
      <MemoryRouter initialEntries={['/log/nutrition']}>
        <LogNutrition />
      </MemoryRouter>,
    );
    expect(screen.getByText(/logging a meal recalculates these totals/i)).toBeInTheDocument();
  });
});

describe('missed-session page', () => {
  it('warns when a live workout already exists for the date', async () => {
    hasCompletedWorkoutMock.mockResolvedValue(true);
    render(
      <MemoryRouter initialEntries={['/log/training']}>
        <LogTraining />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('status')).toHaveTextContent(/already logged live/i);
    expect(screen.getByRole('link', { name: /open the workout tab/i })).toHaveAttribute(
      'href',
      '/training',
    );
    expect(hasCompletedWorkoutMock).toHaveBeenCalledWith('u1', today);
  });

  it('shows no warning for a date without a live workout', async () => {
    render(
      <MemoryRouter initialEntries={['/log/training']}>
        <LogTraining />
      </MemoryRouter>,
    );
    await screen.findByRole('heading', { name: /add a missed session/i });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('uses the user weekly routine instead of hardcoded Upper A/Lower A and omits knee/shoulder risk labels without flags (#12c)', async () => {
    const routines = createEmptyWeeklyRoutines();
    const todayDay = format(new Date(), 'EEEE') as keyof typeof routines;
    routines[todayDay] = {
      day: todayDay,
      name: 'Leg Strength',
      exercises: [
        {
          exercise: { id: 'barbell-squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
          targetSets: 4,
          targetReps: 6,
          targetWeight: 225,
        },
      ],
      cardioExercises: [],
    };
    getWeeklyRoutinesMock.mockResolvedValue(routines);
    getProfileMock.mockResolvedValue({
      id: 'u1',
      user_id: 'u1',
      age: 30,
      height_cm: 178,
      weight_lb: 175,
      bodyfat_pct: 15,
      goal_bodyfat_pct: 12,
      goal_weight_lb: 170,
      training_years: 3,
      training_time: '08:00',
      coaching_flags: [],
    });

    render(
      <MemoryRouter initialEntries={['/log/training']}>
        <LogTraining />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Barbell Back Squat')).toBeInTheDocument();
    expect(screen.queryByText('DB Bench Press')).not.toBeInTheDocument();
    expect(screen.queryByText(/knee risk/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/shoulder risk/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/not in the program/i)).not.toBeInTheDocument();
  });

  it('shows knee and shoulder risk labels only when knee_limited / shoulder_limited are enabled (#12c)', async () => {
    getProfileMock.mockResolvedValue({
      id: 'u1',
      user_id: 'u1',
      age: 45,
      height_cm: 180,
      weight_lb: 200,
      bodyfat_pct: 20,
      goal_bodyfat_pct: 15,
      goal_weight_lb: 185,
      training_years: 2,
      training_time: '11:00',
      coaching_flags: ['knee_limited', 'shoulder_limited'],
    });

    render(
      <MemoryRouter initialEntries={['/log/training']}>
        <LogTraining />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/knee risk/i)).toBeInTheDocument();
    expect(screen.getByText(/shoulder risk/i)).toBeInTheDocument();
  });

  it('falls back to a free-text session name when the user has no weekly routines (#12c)', async () => {
    render(
      <MemoryRouter initialEntries={['/log/training']}>
        <LogTraining />
      </MemoryRouter>,
    );

    await screen.findByRole('heading', { name: /add a missed session/i });
    expect(screen.queryByText('Upper A')).not.toBeInTheDocument();
    expect(screen.getByLabelText(/^session$/i)).toBeInstanceOf(HTMLInputElement);
  });

  it('keeps double_progression_followed setter and saves user routine session name', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const user = userEvent.setup();
    const saveMock = vi.fn().mockResolvedValue({ id: 'dl-saved' });
    useDailyLogMock.mockReturnValue({ ...emptyHook, save: saveMock });

    const routines = createEmptyWeeklyRoutines();
    const todayDay = format(new Date(), 'EEEE') as keyof typeof routines;
    routines[todayDay] = {
      day: todayDay,
      name: 'Leg Strength',
      exercises: [
        {
          exercise: { id: 'barbell-squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
          targetSets: 4,
          targetReps: 6,
          targetWeight: 225,
        },
      ],
      cardioExercises: [],
    };
    getWeeklyRoutinesMock.mockResolvedValue(routines);

    render(
      <MemoryRouter initialEntries={['/log/training']}>
        <LogTraining />
      </MemoryRouter>,
    );

    await screen.findByText('Barbell Back Squat');
    await user.click(screen.getByRole('switch', { name: /double progression followed/i }));
    await user.click(screen.getByRole('button', { name: /save training/i }));

    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        training_done: true,
        training_session_type: 'Leg Strength',
        double_progression_followed: true,
      }),
    );
  });
});

describe('missed-session edit keeps saved exercises (blocker: Save deletes saved exercise_logs)', () => {
  const todayDay = format(new Date(), 'EEEE') as Weekday;
  const existingLog = { id: 'dl-1', log_date: today, training_session_type: null, compound_rir: null, isolation_rir: null, double_progression_followed: null, barbell_squat_done: false, barbell_ohp_done: false };
  const savedCustom = {
    id: 'ex-1',
    daily_log_id: 'dl-1',
    exercise_name: 'Cable Fly',
    sets_completed: 3,
    target_sets: null,
    reps_completed: 12,
    target_reps: null,
    weight_lb: 40,
    rir: 2,
    notes: null,
  };

  function useExistingLog() {
    const saveMock = vi.fn().mockResolvedValue({ id: 'dl-1' });
    useDailyLogMock.mockReturnValue({ ...emptyHook, log: existingLog, save: saveMock });
    getExerciseLogsMock.mockResolvedValue([savedCustom]);
    return saveMock;
  }

  function renderPage() {
    return render(
      <MemoryRouter initialEntries={['/log/training']}>
        <LogTraining />
      </MemoryRouter>,
    );
  }

  function savedNames(): string[] {
    const inserts = replaceExerciseLogsMock.mock.calls.at(-1)?.[1] as Array<{ exercise_name: string }>;
    return inserts.map((i) => i.exercise_name);
  }

  it('a weekday strength routine picked by default keeps saved custom exercises in the save payload', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const user = userEvent.setup();
    useExistingLog();
    const routines = createEmptyWeeklyRoutines();
    routines[todayDay] = {
      day: todayDay,
      name: 'Leg Strength',
      exercises: [
        {
          exercise: { id: 'barbell-squat', name: 'Barbell Back Squat', muscleGroup: 'Legs' },
          targetSets: 4,
          targetReps: 6,
          targetWeight: 225,
        },
      ],
      cardioExercises: [],
    };
    getWeeklyRoutinesMock.mockResolvedValue(routines);

    renderPage();
    await screen.findByText('Barbell Back Squat');
    expect(await screen.findByDisplayValue('Cable Fly')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add exercise/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /save training/i }));
    await waitFor(() => expect(replaceExerciseLogsMock).toHaveBeenCalled());
    expect(replaceExerciseLogsMock.mock.calls.at(-1)?.[0]).toBe('dl-1');
    expect(savedNames()).toContain('Cable Fly');
    const fly = (replaceExerciseLogsMock.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>).find(
      (i) => i.exercise_name === 'Cable Fly',
    );
    expect(fly).toMatchObject({ sets_completed: 3, reps_completed: 12, weight_lb: 40, rir: 2 });
  });

  it('a cardio-only routine is not treated as a strength routine: saved exercises show, Add is available, and Save keeps them', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const user = userEvent.setup();
    useExistingLog();
    const routines = createEmptyWeeklyRoutines();
    routines[todayDay] = {
      day: todayDay,
      name: 'Easy Cardio',
      exercises: [],
      cardioExercises: [
        {
          equipment: { id: 'bike', name: 'Bike', category: 'cycle', description: '' },
          durationMinutes: 30,
          distanceMiles: 5,
        },
      ],
    };
    getWeeklyRoutinesMock.mockResolvedValue(routines);

    renderPage();
    expect(await screen.findByDisplayValue('Cable Fly')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add exercise/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /save training/i }));
    await waitFor(() => expect(replaceExerciseLogsMock).toHaveBeenCalled());
    expect(savedNames()).toEqual(['Cable Fly']);
  });

  it('never replaces exercises while the saved list has not loaded or failed to load', async () => {
    const { default: userEvent } = await import('@testing-library/user-event');
    const user = userEvent.setup();
    useExistingLog();
    getExerciseLogsMock.mockRejectedValue(new Error('offline'));

    renderPage();
    expect(await screen.findByText(/could not load the saved exercises/i)).toBeInTheDocument();
    const saveButton = screen.getByRole('button', { name: /save training/i });
    expect(saveButton).toBeDisabled();
    await user.click(saveButton);
    expect(replaceExerciseLogsMock).not.toHaveBeenCalled();
  });
});
