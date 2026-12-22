import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Dashboard from '~/pages/Dashboard';
import WeeklySummary from '~/pages/WeeklySummary';
import { createEmptyWeeklyRoutines } from '~/lib/workout-mappers';
import type { RuleResult } from '~/lib/evaluate';
import type { DailyLog, Recommendation, Weekday } from '~/lib/types';

/** Both coach pages on a Tuesday morning: Monday is over, today has only breakfast. */
const MON = '2026-12-21';
const TUE = '2026-12-22';

const AUTH = { user: { id: 'user-1' }, session: null, loading: false };
vi.mock('~/context/AuthContext', () => ({ useAuth: () => AUTH }));

const PROFILE = {
  profile: { id: 'user-1', user_id: 'user-1', weight_lb: 200, goal_weight_lb: 185, coaching_flags: [] },
  loaded: true,
};
vi.mock('~/context/ProfileContext', () => ({ useProfile: () => PROFILE }));

const SUPPLEMENTS = { supplements: [], loading: false, error: null as string | null };
vi.mock('~/hooks/useSupplements', () => ({ useSupplements: () => SUPPLEMENTS }));

const today = vi.hoisted(() => ({ log: null as unknown }));
vi.mock('~/hooks/useDailyLog', () => ({
  useDailyLog: () => ({ log: today.log, loading: false, saving: false, error: null, save: vi.fn(), reload: vi.fn() }),
}));

const db = vi.hoisted(() => ({
  dismissLiveRecommendation: vi.fn(),
  dismissRecommendation: vi.fn(),
  getExerciseLogs: vi.fn(),
  getLogsBetween: vi.fn(),
  getRecentWeighIns: vi.fn(),
  getRecommendationsBetween: vi.fn(),
  reconcileInapplicableRecommendations: vi.fn(),
  syncRecommendations: vi.fn(),
  upsertWeeklySummary: vi.fn(),
}));
vi.mock('~/lib/db', () => db);

const repo = vi.hoisted(() => ({
  getActiveWorkout: vi.fn(),
  getCompletedWorkoutsBetween: vi.fn(),
  getWeeklyRoutines: vi.fn(),
  hasCompletedWorkout: vi.fn(),
}));
vi.mock('~/lib/workout-repo', () => repo);

function log(date: string, overrides: Partial<DailyLog> = {}): DailyLog {
  return {
    id: `log-${date}`,
    user_id: 'user-1',
    log_date: date,
    day_of_week: date === MON ? 'Monday' : 'Tuesday',
    training_done: false,
    daily_calories: null,
    daily_protein_g: null,
    daily_fat_g: null,
    sleep_quality: null,
    weekly_weight_lb: null,
    weekly_waist_inches: null,
    candy_cravings_today: 0,
    last_caffeine_time: null,
    caffeine_mg: null,
    bedtime: null,
    waketime: null,
    last_screen_time: null,
    pre_gym_snack_time: null,
    post_gym_meal_time: null,
    last_deload_date: null,
    created_at: `${date}T12:00:00Z`,
    ...overrides,
  } as DailyLog;
}

function routinesOn(...days: Weekday[]) {
  const weekly = createEmptyWeeklyRoutines();
  for (const day of days) {
    weekly[day].exercises = [
      { exercise: { id: 'row', name: 'Row', muscleGroup: 'Back' }, targetSets: 3, targetReps: 8, targetWeight: 50 },
    ];
  }
  return weekly;
}

const breakfast = { daily_calories: 400, daily_protein_g: 30, daily_fat_g: 10 };
const goodDay = { daily_calories: 2280, daily_protein_g: 200, daily_fat_g: 60 };

function setWeek(logs: DailyLog[]) {
  db.getLogsBetween.mockImplementation(async (_user: string, start: string, end: string) =>
    logs.filter((l) => l.log_date >= start && l.log_date <= end),
  );
}

const show = (page: JSX.Element) => render(<MemoryRouter>{page}</MemoryRouter>);
const saved = () => db.upsertWeeklySummary.mock.calls.at(-1)?.[0] as Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 22, 8, 0) });
  vi.clearAllMocks();
  SUPPLEMENTS.error = null;
  today.log = null;
  db.getExerciseLogs.mockResolvedValue([]);
  db.getRecentWeighIns.mockResolvedValue([]);
  db.getRecommendationsBetween.mockResolvedValue([]);
  db.reconcileInapplicableRecommendations.mockResolvedValue(undefined);
  db.syncRecommendations.mockResolvedValue([]);
  db.upsertWeeklySummary.mockResolvedValue(undefined);
  repo.getActiveWorkout.mockResolvedValue(null);
  repo.getCompletedWorkoutsBetween.mockResolvedValue([]);
  repo.hasCompletedWorkout.mockResolvedValue(false);
  repo.getWeeklyRoutines.mockResolvedValue(routinesOn('Monday', 'Tuesday', 'Thursday', 'Friday'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Progress', () => {
  it('scores the finished day only, against the routine', async () => {
    setWeek([log(MON, { ...goodDay, training_done: true }), log(TUE, breakfast)]);
    show(<WeeklySummary />);
    await waitFor(() => expect(db.upsertWeeklySummary).toHaveBeenCalled());
    expect(saved()).toMatchObject({
      training_compliance_pct: 100,
      calories_avg: 2280,
      protein_avg_g: 200,
      compliance_pct: 100,
      weakest_area: 'on_track',
    });
    expect(await screen.findByText('No open recommendations this week.')).toBeInTheDocument();
  });

  it('names the missed routine day', async () => {
    setWeek([log(MON, goodDay)]);
    show(<WeeklySummary />);
    expect(await screen.findByText(/Training MISSED on Monday/)).toBeInTheDocument();
    expect(screen.getByText(/Missed workouts this week: 1\./)).toBeInTheDocument();
  });

  it('does not call Monday missed when it is a day off', async () => {
    repo.getWeeklyRoutines.mockResolvedValue(routinesOn('Wednesday'));
    setWeek([log(MON, goodDay)]);
    show(<WeeklySummary />);
    expect(await screen.findByText('No open recommendations this week.')).toBeInTheDocument();
  });

  it('asks to retry when the routine cannot be loaded, and saves no score', async () => {
    repo.getWeeklyRoutines.mockRejectedValue(new Error('routine offline'));
    setWeek([log(MON, goodDay)]);
    show(<WeeklySummary />);
    expect(await screen.findByRole('alert')).toHaveTextContent('routine offline');
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(db.upsertWeeklySummary).not.toHaveBeenCalled();
  });

  it('saves no score while the supplement list is unknown', async () => {
    SUPPLEMENTS.error = 'offline';
    setWeek([log(MON, { ...goodDay, training_done: true })]);
    show(<WeeklySummary />);
    await screen.findByRole('region', { name: 'Compliance by domain' });
    expect(db.upsertWeeklySummary).not.toHaveBeenCalled();
  });
});

describe('Home', () => {
  const stored = (rule_id: string, message: string): Recommendation => ({
    id: `rec-${rule_id}`,
    user_id: 'user-1',
    log_date: TUE,
    rule_id,
    message,
    severity: 'high',
    passed: false,
    dismissed: false,
    created_at: `${TUE}T12:00:00Z`,
  });
  const synced = (id: string) =>
    (db.syncRecommendations.mock.calls.at(-1)?.[2] as RuleResult[]).find((r) => r.rule.id === id);

  it('hides warnings an earlier version stored for today', async () => {
    today.log = log(TUE, breakfast);
    setWeek([log(MON, { ...goodDay, training_done: true }), log(TUE, breakfast)]);
    db.syncRecommendations.mockResolvedValue([
      stored('calories_daily_range', 'Calories too low'),
      stored('training_compliance', 'Training MISSED on Tuesday'),
    ]);
    show(<Dashboard />);
    expect(await screen.findByText(/All clear/)).toBeInTheDocument();
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('Calories too low')).not.toBeInTheDocument();
    expect(screen.queryByText(/Training MISSED/)).not.toBeInTheDocument();
  });

  it('scores training against the routine', async () => {
    today.log = log(TUE, { training_done: true });
    setWeek([log(TUE, { training_done: true })]);
    show(<Dashboard />);
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    expect(synced('training_compliance')?.status).toBe('pass');
  });

  it('scores no training without a routine, whatever the weekday', async () => {
    today.log = log(TUE, { training_done: true });
    setWeek([log(TUE, { training_done: true })]);
    repo.getWeeklyRoutines.mockResolvedValue(routinesOn());
    show(<Dashboard />);
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    expect(synced('training_compliance')?.status).toBe('skipped');
  });

  it('still shows a warning that holds today', async () => {
    today.log = log(TUE, { daily_calories: 5000 });
    setWeek([]);
    db.syncRecommendations.mockResolvedValue([stored('calories_daily_range', 'Calories at 5000')]);
    show(<Dashboard />);
    expect(await screen.findByText('Calories at 5000')).toBeInTheDocument();
    expect(synced('calories_daily_range')?.status).toBe('fail');
  });

  it('brings the card back with an error when a dismissal is not saved', async () => {
    today.log = log(TUE, { daily_calories: 5000 });
    setWeek([]);
    db.syncRecommendations.mockResolvedValue([stored('calories_daily_range', 'Calories at 5000')]);
    db.dismissRecommendation.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    show(<Dashboard />);
    await user.click(await screen.findByRole('button', { name: /dismiss recommendation/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not dismiss/i);
    expect(screen.getByText('Calories at 5000')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /dismiss recommendation/i }));
    await waitFor(() => expect(screen.queryByText('Calories at 5000')).not.toBeInTheDocument());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    consoleError.mockRestore();
  });

  it('keeps a card whose dismissal failed in its place, ahead of an equal one', async () => {
    today.log = log(TUE, { daily_calories: 5000 });
    setWeek([]);
    db.syncRecommendations.mockResolvedValue([
      stored('calories_daily_range', 'First card'),
      stored('sleep_quality_score', 'Second card'),
    ].map((rec) => ({ ...rec, id: `rec-${rec.message}`, rule_id: 'calories_daily_range' })));
    let refuse = (_error: Error) => {};
    db.dismissRecommendation.mockReturnValueOnce(new Promise((_resolve, reject) => { refuse = reject; }));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    show(<Dashboard />);
    await screen.findByText('First card');
    await user.click(screen.getByRole('button', { name: /dismiss recommendation/i }));
    expect(await screen.findByText('Second card')).toBeInTheDocument();
    refuse(new Error('offline'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not dismiss/i);
    expect(screen.getByText('First card')).toBeInTheDocument();
    expect(screen.queryByText('Second card')).not.toBeInTheDocument();
    consoleError.mockRestore();
  });

  it('does not bring back a card that was resolved while its dismissal failed', async () => {
    today.log = log(TUE, { daily_calories: 5000 });
    setWeek([]);
    db.syncRecommendations.mockResolvedValueOnce([stored('calories_daily_range', 'Calories at 5000')]).mockResolvedValue([]);
    let refuse = (_error: Error) => {};
    db.dismissRecommendation.mockReturnValueOnce(new Promise((_resolve, reject) => { refuse = reject; }));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    const view = show(<Dashboard />);
    await user.click(await screen.findByRole('button', { name: /dismiss recommendation/i }));
    const syncs = db.syncRecommendations.mock.calls.length;
    today.log = log(TUE, { daily_calories: 2280 });
    view.rerender(<MemoryRouter><Dashboard /></MemoryRouter>);
    await waitFor(() => expect(db.syncRecommendations.mock.calls.length).toBeGreaterThan(syncs));
    refuse(new Error('offline'));
    await waitFor(() => expect(consoleError).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText('Calories at 5000')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    consoleError.mockRestore();
  });

  it('keeps a stored training warning as it is when the routine cannot be loaded', async () => {
    today.log = log(TUE, breakfast);
    setWeek([]);
    repo.getWeeklyRoutines.mockRejectedValue(new Error('offline'));
    show(<Dashboard />);
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    expect(synced('training_compliance')).toBeUndefined();
    expect(synced('weekly_compliance_summary')).toBeUndefined();
  });
});

describe('performance advice on a Sunday', () => {
  const SUN = '2026-12-27';
  const LIFTS = ['row', 'press', 'curl'];
  const workout = (date: string, weight: number, reps: number) => ({
    date,
    cardioExercises: [],
    exercises: LIFTS.map((id) => ({
      exercise: { id, name: id, muscleGroup: 'Back' },
      sets: [{ weight, reps, rir: 1, completed: true, setType: 'working' }],
    })),
  });
  const sunday = log(SUN, { ...goodDay, day_of_week: 'Sunday' });

  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 11, 27, 20, 0));
    today.log = sunday;
    setWeek([sunday]);
    repo.getWeeklyRoutines.mockResolvedValue(routinesOn());
  });

  it.each([
    ['heavier for fewer reps', 110, 7, false],
    ['the same weight for far fewer reps', 100, 5, true],
  ])('Progress, %s: warns %s', async (_name, weight, reps, warns) => {
    repo.getCompletedWorkoutsBetween.mockResolvedValue([workout('2026-12-15', 100, 10), workout(MON, weight, reps)]);
    show(<WeeklySummary />);
    await waitFor(() => expect(db.upsertWeeklySummary).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByLabelText(/evaluating this week/i)).not.toBeInTheDocument());
    expect(repo.getCompletedWorkoutsBetween).toHaveBeenCalledWith('user-1', '2026-12-14', SUN);
    expect(screen.queryByText(/3 of 3 lifts were weaker/) !== null).toBe(warns);
  });

  it.each([
    ['heavier for fewer reps', 110, 7, 'pass'],
    ['the same weight for far fewer reps', 100, 5, 'fail'],
  ])('Home, %s: %s', async (_name, weight, reps, status) => {
    repo.getCompletedWorkoutsBetween.mockResolvedValue([workout('2026-12-15', 100, 10), workout(MON, weight, reps)]);
    show(<Dashboard />);
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    const results = db.syncRecommendations.mock.calls.at(-1)?.[2] as RuleResult[];
    expect(results.find((r) => r.rule.id === 'performance_trend_weekly')?.status).toBe(status);
  });
});
