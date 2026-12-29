import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Dashboard from '~/pages/Dashboard';
import { createEmptyWeeklyRoutines, getTodayWeekday } from '~/lib/workout-mappers';
import type { DailyLog, WeeklyRoutines } from '~/lib/types';

/**
 * Home is the Monitor surface: one glance answers "what's today's session?"
 * (Today's Workout card), the compliance row uses protocol-neutral labels and
 * links to each logging surface, and the greeting is personal, not generic.
 */

const AUTH_VALUE = {
  user: { id: 'user-1', user_metadata: { full_name: 'Jason Tilley' } },
  session: null,
  loading: false,
  signIn: async () => null,
  signUp: async () => null,
  signOut: async () => {},
};
vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

const dailyLogState: { log: DailyLog | null; loading: boolean } = { log: null, loading: false };
vi.mock('~/hooks/useDailyLog', () => ({
  useDailyLog: () => ({
    log: dailyLogState.log,
    loading: dailyLogState.loading,
    saving: false,
    error: null,
    save: vi.fn(),
    reload: vi.fn(),
  }),
}));

// Stable reference: a fresh [] on every call would re-fire Dashboard's
// recommendation effect (dependency on `supplements`) on every render.
const NO_SUPPLEMENTS: never[] = [];
vi.mock('~/hooks/useSupplements', () => ({
  useSupplements: () => ({
    supplements: NO_SUPPLEMENTS,
    loading: false,
    error: null,
    add: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    reload: vi.fn(),
  }),
}));

const db = {
  getProfile: vi.fn(),
  getRecentWeighIns: vi.fn(),
  syncRecommendations: vi.fn(),
  reconcileInapplicableRecommendations: vi.fn(),
  dismissRecommendation: vi.fn(),
  getLogsBetween: vi.fn().mockResolvedValue([]),
  getExerciseLogs: vi.fn().mockResolvedValue([]),
};
vi.mock('~/lib/db', () => ({
  getProfile: (...a: unknown[]) => db.getProfile(...a),
  getRecentWeighIns: (...a: unknown[]) => db.getRecentWeighIns(...a),
  syncRecommendations: (...a: unknown[]) => db.syncRecommendations(...a),
  reconcileInapplicableRecommendations: (...a: unknown[]) =>
    db.reconcileInapplicableRecommendations(...a),
  dismissRecommendation: (...a: unknown[]) => db.dismissRecommendation(...a),
  getLogsBetween: (...a: unknown[]) => db.getLogsBetween(...a),
  getExerciseLogs: (...a: unknown[]) => db.getExerciseLogs(...a),
}));

const repo = {
  getActiveWorkout: vi.fn(),
  getWeeklyRoutines: vi.fn(),
  hasCompletedWorkout: vi.fn(),
};
vi.mock('~/lib/workout-repo', () => ({
  getCompletedWorkoutsBetween: () => Promise.resolve([]),
  getActiveWorkout: (...a: unknown[]) => repo.getActiveWorkout(...a),
  getWeeklyRoutines: (...a: unknown[]) => repo.getWeeklyRoutines(...a),
  hasCompletedWorkout: (...a: unknown[]) => repo.hasCompletedWorkout(...a),
}));

function routinesWithToday(): WeeklyRoutines {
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
      {
        exercise: { id: 'lat-pulldown', name: 'Lat Pulldown', muscleGroup: 'Back' },
        targetSets: 3,
        targetReps: 10,
        targetWeight: 120,
      },
    ],
    cardioExercises: [],
  };
  return weekly;
}

function renderDashboard() {
  return render(
    <MemoryRouter
      initialEntries={['/']}
    >
      <Dashboard />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  dailyLogState.log = null;
  dailyLogState.loading = false;
  db.getProfile.mockResolvedValue(null);
  db.getRecentWeighIns.mockResolvedValue([]);
  db.syncRecommendations.mockResolvedValue([]);
  db.reconcileInapplicableRecommendations.mockResolvedValue(undefined);
  db.getLogsBetween.mockResolvedValue([]);
  db.getExerciseLogs.mockResolvedValue([]);
  repo.getActiveWorkout.mockResolvedValue(null);
  repo.getWeeklyRoutines.mockResolvedValue(createEmptyWeeklyRoutines());
  repo.hasCompletedWorkout.mockResolvedValue(false);
});

describe('greeting', () => {
  it('greets with the first name from the auth profile', async () => {
    renderDashboard();
    expect(
      await screen.findByRole('heading', { level: 1, name: /good (morning|afternoon|evening), Jason/i }),
    ).toBeInTheDocument();
  });

  it('adds a coach line derived from today’s training state — no fake metrics', async () => {
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithToday());
    renderDashboard();
    expect(await screen.findByText(/Push Day is on the plan today/i)).toBeInTheDocument();
  });
});

describe("Today's Workout card", () => {
  it('shows the routine name, exercise count, and a Start CTA to /training', async () => {
    repo.getWeeklyRoutines.mockResolvedValue(routinesWithToday());
    renderDashboard();

    const card = await screen.findByRole('region', { name: "Today's workout" });
    expect(within(card).getByText('Push Day')).toBeInTheDocument();
    expect(within(card).getByText(/2 exercises/i)).toBeInTheDocument();
    const cta = within(card).getByRole('link', { name: /start/i });
    expect(cta).toHaveAttribute('href', '/training');
  });

  it('shows resume state with set progress when a workout is in flight', async () => {
    repo.getActiveWorkout.mockResolvedValue({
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
    });
    renderDashboard();

    const card = await screen.findByRole('region', { name: "Today's workout" });
    expect(await within(card).findByText(/1\/2 sets/i)).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: /resume/i })).toHaveAttribute(
      'href',
      '/training',
    );
  });

  it('shows the done state after completing, still linking to the Workout tab', async () => {
    repo.hasCompletedWorkout.mockResolvedValue(true);
    renderDashboard();

    const card = await screen.findByRole('region', { name: "Today's workout" });
    expect(await within(card).findByText(/completed/i)).toBeInTheDocument();
    expect(within(card).getByRole('link')).toHaveAttribute('href', '/training');
  });

  it('says the load failed (not "no routine") and recovers on retry', async () => {
    repo.getActiveWorkout.mockRejectedValue(new Error('offline'));
    repo.getWeeklyRoutines.mockRejectedValue(new Error('offline'));
    repo.hasCompletedWorkout.mockRejectedValue(new Error('offline'));
    renderDashboard();

    const card = await screen.findByRole('region', { name: "Today's workout" });
    expect(await within(card).findByRole('alert')).toHaveTextContent(/couldn.t load/i);
    expect(within(card).queryByText(/no routine for today/i)).not.toBeInTheDocument();

    repo.getActiveWorkout.mockResolvedValue(null);
    repo.getWeeklyRoutines.mockResolvedValue(createEmptyWeeklyRoutines());
    repo.hasCompletedWorkout.mockResolvedValue(false);
    await userEvent.setup().click(within(card).getByRole('button', { name: /retry/i }));

    expect(await within(card).findByText(/no routine for today/i)).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: /workout/i })).toHaveAttribute(
      'href',
      '/training',
    );
  });

  it('wraps the workout card title without truncation and allows the row to wrap on narrow screens', async () => {
    renderDashboard();

    const card = await screen.findByRole('region', { name: "Today's workout" });
    const title = await within(card).findByText('No routine for today');
    expect(title).not.toHaveClass('truncate');
    expect(title).toHaveClass('break-words');
    expect(card).toHaveClass('min-w-0');
    expect(within(card).getByRole('link', { name: /open workout/i }).parentElement).toHaveClass(
      'flex-wrap',
    );
  });
});

describe('compliance row', () => {
  it('hides PM Protein and Snack chips unless the user opted in (#12b)', async () => {
    db.getProfile.mockResolvedValue({
      id: 'user-1',
      user_id: 'user-1',
      age: 35,
      height_cm: 180,
      weight_lb: 180,
      bodyfat_pct: 20,
      goal_bodyfat_pct: 15,
      goal_weight_lb: 170,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: [],
    });
    renderDashboard();
    await screen.findByRole('region', { name: "Today's workout" });
    expect(screen.queryByText('PM Protein')).not.toBeInTheDocument();
    expect(screen.queryByText('Snack')).not.toBeInTheDocument();
  });

  it('uses protocol-neutral labels (PM Protein, not Casein) when opted in', async () => {
    db.getProfile.mockResolvedValue({
      id: 'user-1',
      user_id: 'user-1',
      age: 35,
      height_cm: 180,
      weight_lb: 180,
      bodyfat_pct: 20,
      goal_bodyfat_pct: 15,
      goal_weight_lb: 170,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: ['habit_casein', 'habit_snack_3pm'],
    });
    renderDashboard();
    expect(await screen.findByText('PM Protein')).toBeInTheDocument();
    expect(screen.getByText('Snack')).toBeInTheDocument();
    expect(screen.queryByText('Casein')).not.toBeInTheDocument();
  });

  it('gives every compliance chip a 44px minimum tap target height', async () => {
    db.getProfile.mockResolvedValue({
      id: 'user-1',
      user_id: 'user-1',
      age: 35,
      height_cm: 180,
      weight_lb: 180,
      bodyfat_pct: 20,
      goal_bodyfat_pct: 15,
      goal_weight_lb: 170,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: ['habit_casein', 'habit_snack_3pm'],
    });
    renderDashboard();
    const row = screen.getByRole('region', { name: "Today's compliance" });
    await within(row).findByRole('link', { name: /^PM Protein:/ });
    const links = within(row).getAllByRole('link');
    expect(links.length).toBeGreaterThanOrEqual(5);
    for (const link of links) {
      expect(link).toHaveClass('min-h-11');
    }
  });

  it('links every status item to its logging surface', async () => {
    db.getProfile.mockResolvedValue({
      id: 'user-1',
      user_id: 'user-1',
      age: 35,
      height_cm: 180,
      weight_lb: 180,
      bodyfat_pct: 20,
      goal_bodyfat_pct: 15,
      goal_weight_lb: 170,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: ['habit_casein', 'habit_snack_3pm'],
    });
    renderDashboard();
    const row = screen.getByRole('region', { name: "Today's compliance" });
    expect(within(row).getByRole('link', { name: /^Train:/ })).toHaveAttribute(
      'href',
      '/training',
    );
    expect(within(row).getByRole('link', { name: /^Protein:/ })).toHaveAttribute(
      'href',
      '/macros',
    );
    expect(await within(row).findByRole('link', { name: /^PM Protein:/ })).toHaveAttribute(
      'href',
      '/log/nutrition',
    );
    expect(within(row).getByRole('link', { name: /^Snack:/ })).toHaveAttribute(
      'href',
      '/macros',
    );
    expect(within(row).getByRole('link', { name: /^Sleep:/ })).toHaveAttribute(
      'href',
      '/log/sleep',
    );
  });
});

describe('home layout order', () => {
  it('leads with the macro figures, then workout, then compliance, then recommendations', async () => {
    renderDashboard();
    const hero = screen.getByRole('link', { name: /today's macros/i });
    const workoutCard = await screen.findByRole('region', { name: "Today's workout" });
    const compliance = screen.getByRole('region', { name: "Today's compliance" });
    const recs = screen.getByRole('region', { name: 'Recommendations' });

    expect(hero.compareDocumentPosition(workoutCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      workoutCard.compareDocumentPosition(compliance) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(compliance.compareDocumentPosition(recs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('macro hero', () => {
  it('shows calories and protein remaining against the day’s targets', () => {
    dailyLogState.log = {
      daily_calories: 1758,
      daily_protein_g: 139,
    } as unknown as DailyLog;
    renderDashboard();

    const hero = screen.getByRole('link', { name: /today's macros/i });
    expect(within(hero).getByText('742')).toBeInTheDocument();
    expect(within(hero).getByText('1,758 of 2,500')).toBeInTheDocument();
    expect(within(hero).getByText('61')).toBeInTheDocument();
    expect(within(hero).getByText('139 of 200')).toBeInTheDocument();
  });

  it('flips to an "over" reading once calories pass the band', () => {
    dailyLogState.log = {
      daily_calories: 2900,
      daily_protein_g: 210,
    } as unknown as DailyLog;
    renderDashboard();

    const hero = screen.getByRole('link', { name: /today's macros/i });
    expect(within(hero).getByText(/calories over/i)).toBeInTheDocument();
    expect(within(hero).getByText('400')).toBeInTheDocument();
  });

  it('labels calories above target but still inside the acceptable band consistently', () => {
    dailyLogState.log = {
      daily_calories: 2550,
      daily_protein_g: 200,
    } as unknown as DailyLog;
    renderDashboard();

    const hero = screen.getByRole('link', { name: /today's macros/i });
    expect(within(hero).getByText(/calories above target · in range/i)).toBeInTheDocument();
    const bar = within(hero).getByRole('progressbar', { name: 'Calories logged' });
    expect(bar.firstElementChild).toHaveClass('bg-emerald-500');
  });

  it('explains the 1,500 calorie minimum only to someone it applies to', async () => {
    const profile = { id: 'user-1', user_id: 'user-1', age: 30, height_cm: 163, weight_lb: 120, goal_weight_lb: 110, coaching_flags: [] };
    db.getProfile.mockResolvedValue(profile);
    const { unmount } = renderDashboard();
    expect(await screen.findByText(/1,500 is the lowest daily calorie target/i)).toBeInTheDocument();
    // Read on its own, not as part of the link's name.
    expect(screen.getByRole('link', { name: /today's macros/i })).not.toHaveAccessibleName(/lowest daily/i);
    unmount();

    db.getProfile.mockResolvedValue({ ...profile, weight_lb: 208, goal_weight_lb: 185 });
    renderDashboard();
    expect(await screen.findAllByText(/2,312/)).not.toHaveLength(0);
    expect(screen.queryByText(/lowest daily calorie target/i)).not.toBeInTheDocument();
  });

  it('shows the full target as remaining before anything is logged', () => {
    renderDashboard();

    const hero = screen.getByRole('link', { name: /today's macros/i });
    expect(hero).toHaveAttribute('href', '/macros');
    expect(within(hero).getByText('2,500')).toBeInTheDocument();
    expect(within(hero).getByText('200')).toBeInTheDocument();
  });

  it('includes visible macro labels in the link accessible name instead of overriding with aria-label', () => {
    renderDashboard();

    const hero = screen.getByRole('link', { name: /today's macros/i });
    expect(hero).not.toHaveAttribute('aria-label');
    expect(hero).toHaveAccessibleName(/Calories left/);
    expect(hero).toHaveAccessibleName(/Protein left/);
  });
});
