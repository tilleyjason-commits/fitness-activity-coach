import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { addDays, format, startOfWeek } from 'date-fns';
import WeeklySummary from '~/pages/WeeklySummary';
import type { DailyLog } from '~/lib/types';

/**
 * Progress answers "is this working?" over weeks, not just the current one.
 * The trend range is deliberately separate from the week pager, so the two
 * time controls never fight.
 */

const AUTH_VALUE = {
  user: { id: 'user-1' },
  session: null,
  loading: false,
  signIn: async () => null,
  signUp: async () => null,
  signOut: async () => {},
};
vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

const db = {
  getLogsBetween: vi.fn(),
  getExerciseLogs: vi.fn(),
  getRecommendationsBetween: vi.fn(),
  getRecentWeighIns: vi.fn(),
  getProfile: vi.fn(),
  listSupplements: vi.fn(),
  upsertWeeklySummary: vi.fn(),
  dismissRecommendation: vi.fn(),
};
vi.mock('~/lib/db', () => ({
  getLogsBetween: (...a: unknown[]) => db.getLogsBetween(...a),
  getExerciseLogs: (...a: unknown[]) => db.getExerciseLogs(...a),
  getRecommendationsBetween: (...a: unknown[]) => db.getRecommendationsBetween(...a),
  getRecentWeighIns: (...a: unknown[]) => db.getRecentWeighIns(...a),
  getProfile: (...a: unknown[]) => db.getProfile(...a),
  listSupplements: (...a: unknown[]) => db.listSupplements(...a),
  upsertWeeklySummary: (...a: unknown[]) => db.upsertWeeklySummary(...a),
  dismissRecommendation: (...a: unknown[]) => db.dismissRecommendation(...a),
  dismissLiveRecommendation: vi.fn(),
}));

// The lenses lazy-load their own data; a stub proves the page mounted them.
vi.mock('~/components/ProgressSurfaces', () => {
  const Stub = ({ lens }: { lens: string }) => <p>surfaces:{lens}</p>;
  return { default: Stub, ProgressSurfaces: Stub };
});

function iso(date: Date): string {
  return format(date, 'yyyy-MM-dd');
}

const today = new Date();
const todayIso = iso(today);
const thisMonday = startOfWeek(today, { weekStartsOn: 1 });

function makeLog(overrides: Partial<DailyLog> & { log_date: string }): DailyLog {
  return {
    id: `log-${overrides.log_date}`,
    user_id: 'user-1',
    training_done: false,
    daily_calories: null,
    daily_protein_g: null,
    sleep_quality: null,
    weekly_weight_lb: null,
    weekly_waist_inches: null,
    candy_cravings_today: 0,
    ...overrides,
  } as DailyLog;
}

/** Consecutive logged days ending today, inside the current week. */
function streakLogs(days: number): DailyLog[] {
  return Array.from({ length: days }, (_, index) =>
    makeLog({ log_date: iso(addDays(today, -index)), daily_calories: 2400, daily_protein_g: 195 }),
  );
}

// The coach scores training against the weekly routine; none is set here.
vi.mock('~/lib/workout-repo', () => ({
  getCompletedWorkoutsBetween: () => Promise.resolve([]),
  getWeeklyRoutines: () => Promise.resolve({}),
}));

function renderProgress() {
  return render(
    <MemoryRouter
      initialEntries={['/weekly']}
    >
      <WeeklySummary />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getLogsBetween.mockResolvedValue([]);
  db.getExerciseLogs.mockResolvedValue([]);
  db.getRecommendationsBetween.mockResolvedValue([]);
  db.getRecentWeighIns.mockResolvedValue([]);
  db.getProfile.mockResolvedValue(null);
  db.listSupplements.mockResolvedValue([]);
  db.upsertWeeklySummary.mockResolvedValue(undefined);
});

describe('trend range', () => {
  it('defaults to four weeks and queries from that Monday', async () => {
    renderProgress();

    const group = screen.getByRole('group', { name: 'Trend range' });
    expect(within(group).getByRole('button', { name: '4 weeks' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    const expectedStart = iso(addDays(thisMonday, -21));
    await waitFor(() =>
      expect(db.getLogsBetween).toHaveBeenCalledWith('user-1', expectedStart, todayIso),
    );
  });

  it('re-queries with a wider window when twelve weeks is chosen', async () => {
    const user = userEvent.setup();
    renderProgress();
    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalled());

    await user.click(screen.getByRole('button', { name: '12 weeks' }));

    const expectedStart = iso(addDays(thisMonday, -77));
    await waitFor(() =>
      expect(db.getLogsBetween).toHaveBeenCalledWith('user-1', expectedStart, todayIso),
    );
    expect(screen.getByRole('button', { name: '12 weeks' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('keeps the trend zone above the paged week detail', async () => {
    renderProgress();
    const consistency = await screen.findByRole('region', { name: 'Consistency' });
    const weekDetail = screen.getByRole('heading', { name: 'Week detail' });

    expect(
      consistency.compareDocumentPosition(weekDetail) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe('consistency', () => {
  it('reports the current streak and days logged', async () => {
    db.getLogsBetween.mockResolvedValue(streakLogs(3));
    renderProgress();

    const card = await screen.findByRole('region', { name: 'Consistency' });
    await waitFor(() => expect(card.textContent).toMatch(/3\s*days\s*Current streak/));
    expect(card.textContent).toMatch(/3\s*Days logged in 4 weeks/);
  });

  it('shows a zero streak rather than blank when nothing is logged', async () => {
    renderProgress();

    const card = await screen.findByRole('region', { name: 'Consistency' });
    expect(card.textContent).toMatch(/0\s*days\s*Current streak/);
    expect(card.textContent).toMatch(/0\s*Days logged in 4 weeks/);
  });
});

describe('trend sections', () => {
  it('stays quiet until there is something to plot', async () => {
    renderProgress();
    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalled());

    expect(screen.queryByRole('region', { name: 'Macro adherence trend' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Training volume trend' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Weight trend' })).not.toBeInTheDocument();
  });

  it('shows macro adherence once calories are logged', async () => {
    db.getLogsBetween.mockResolvedValue(streakLogs(2));
    renderProgress();

    expect(
      await screen.findByRole('region', { name: 'Macro adherence trend' }),
    ).toBeInTheDocument();
  });

  it('shows training volume once sets are completed', async () => {
    db.getLogsBetween.mockResolvedValue([
      makeLog({ log_date: todayIso, training_done: true }),
    ]);
    db.getExerciseLogs.mockResolvedValue([
      {
        id: 'ex-1',
        daily_log_id: `log-${todayIso}`,
        exercise_name: 'Leg Press',
        sets_completed: 3,
        target_sets: 3,
        reps_completed: 10,
        target_reps: '10',
        weight_lb: 180,
        rir: 2,
        notes: null,
      },
    ]);
    renderProgress();

    expect(
      await screen.findByRole('region', { name: 'Training volume trend' }),
    ).toBeInTheDocument();
  });

  it('plots weight once there are two weigh-ins in range', async () => {
    db.getLogsBetween.mockResolvedValue([
      makeLog({ log_date: iso(addDays(today, -7)), weekly_weight_lb: 208 }),
      makeLog({ log_date: todayIso, weekly_weight_lb: 206 }),
    ]);
    renderProgress();

    expect(await screen.findByRole('region', { name: 'Weight trend' })).toBeInTheDocument();
  });

  it('survives a failed trend query without breaking the week detail', async () => {
    db.getLogsBetween.mockRejectedValue(new Error('offline'));
    renderProgress();

    const card = await screen.findByRole('region', { name: 'Consistency' });
    expect(within(card).getByText(/current streak/i)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Week detail' })).toBeInTheDocument();
  });

  it('holds Week detail until the initial trend range settles so charts do not shift Compliance downward', async () => {
    let resolveRange!: (logs: DailyLog[]) => void;
    const rangePromise = new Promise<DailyLog[]>((resolve) => {
      resolveRange = resolve;
    });
    const rangeStartIso = iso(addDays(thisMonday, -21));
    const currentWeekLogs = streakLogs(2);

    db.getLogsBetween.mockImplementation((_uid: string, start: string) => {
      if (start === rangeStartIso) return rangePromise;
      return Promise.resolve(currentWeekLogs);
    });

    renderProgress();

    // Wait for the week query to finish while the trend range query is still pending.
    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('region', { name: 'Compliance by domain' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Week detail' })).not.toBeInTheDocument();

    // Once the trend range resolves, charts and Compliance mount together in one paint.
    resolveRange(currentWeekLogs);
    expect(await screen.findByRole('region', { name: 'Macro adherence trend' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Compliance by domain' })).toBeInTheDocument();
  });

  it('caps the wait: renders Week detail with a reserved trend placeholder if the range query stalls, then fills it in', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let resolveRange!: (logs: DailyLog[]) => void;
      const rangePromise = new Promise<DailyLog[]>((resolve) => {
        resolveRange = resolve;
      });
      const rangeStartIso = iso(addDays(thisMonday, -21));
      const currentWeekLogs = streakLogs(2);
      db.getLogsBetween.mockImplementation((_uid: string, start: string) => {
        if (start === rangeStartIso) return rangePromise;
        return Promise.resolve(currentWeekLogs);
      });

      renderProgress();
      await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalledTimes(3));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      // Still inside the cap: Week detail held back.
      expect(screen.queryByRole('heading', { name: 'Week detail' })).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      // Past the cap: Week detail renders under a reserved-height trend placeholder.
      const weekDetail = screen.getByRole('heading', { name: 'Week detail' });
      expect(screen.getByRole('region', { name: 'Compliance by domain' })).toBeInTheDocument();
      const placeholder = screen.getByRole('status', { name: 'Loading trends' });
      expect(placeholder.className).toMatch(/min-h-\[/);
      expect(
        placeholder.compareDocumentPosition(weekDetail) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      // When the range finally resolves, the charts replace the placeholder.
      resolveRange(currentWeekLogs);
      expect(
        await screen.findByRole('region', { name: 'Macro adherence trend' }),
      ).toBeInTheDocument();
      expect(screen.queryByRole('status', { name: 'Loading trends' })).not.toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'Consistency' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('lenses', () => {
  it('opens Calendar, Body and Insights without waiting on the trend range query', async () => {
    db.getLogsBetween.mockImplementation((_uid: string, start: string) => {
      if (start === iso(addDays(thisMonday, -21))) return new Promise<DailyLog[]>(() => {});
      return Promise.resolve([]);
    });
    const user = userEvent.setup();
    renderProgress();

    await user.click(screen.getByRole('tab', { name: 'calendar' }));
    expect(await screen.findByText('surfaces:calendar')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'body' }));
    expect(await screen.findByText('surfaces:body')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Insights' }));
    expect(await screen.findByText('surfaces:strength')).toBeInTheDocument();
  });
});
