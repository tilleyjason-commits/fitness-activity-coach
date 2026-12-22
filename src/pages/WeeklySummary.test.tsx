import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { addDays, format, startOfWeek, subDays } from 'date-fns';
import WeeklySummary from '~/pages/WeeklySummary';

/**
 * Progress is a root tab: exact title, no back arrow, and a week pager so
 * "did last week's fix work?" is answerable. Paging cannot move past the
 * current week.
 */

// Stable identity: the page keys its load effect on `user`; a fresh object
// per render would loop the effect forever.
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
  dismissLiveRecommendation: vi.fn(),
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
  dismissLiveRecommendation: (...a: unknown[]) => db.dismissLiveRecommendation(...a),
}));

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

// A Wednesday: "too low" is judged only on finished days, and this week needs one.
vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 9, 14, 12, 0) });
const currentWeekStart = startOfWeek(new Date(), { weekStartsOn: 1 });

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

describe('Progress root header', () => {
  it('titles the page "Progress" with no back arrow', async () => {
    renderProgress();
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Progress' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Back' })).not.toBeInTheDocument();
  });
});

describe('week pager', () => {
  it('defaults to the current Monday–Sunday window', async () => {
    renderProgress();
    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalled());
    expect(db.getLogsBetween.mock.calls[0].slice(1)).toEqual([
      format(currentWeekStart, 'yyyy-MM-dd'),
      format(addDays(currentWeekStart, 6), 'yyyy-MM-dd'),
    ]);
  });

  it('pages to the previous week and re-queries with the shifted range', async () => {
    const user = userEvent.setup();
    renderProgress();
    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalled());

    await user.click(screen.getByRole('button', { name: /previous week/i }));

    await waitFor(() => {
      const ranges = db.getLogsBetween.mock.calls.map((c) => c[1]);
      expect(ranges).toContain(format(subDays(currentWeekStart, 7), 'yyyy-MM-dd'));
    });
  });

  it('cannot advance past the current week', async () => {
    const user = userEvent.setup();
    renderProgress();
    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalled());

    const next = screen.getByRole('button', { name: /next week/i });
    expect(next).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /previous week/i }));
    await waitFor(() => expect(next).toBeEnabled());
    await user.click(next);
    await waitFor(() => expect(next).toBeDisabled());
  });

  it('links the empty state to useful log actions', async () => {
    renderProgress();
    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalled());
    expect(await screen.findByRole('link', { name: /log a meal/i })).toHaveAttribute(
      'href',
      '/macros',
    );
    expect(screen.getByRole('link', { name: /log training/i })).toHaveAttribute(
      'href',
      '/training',
    );
  });
});

function makeLog(date: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `dl-${date}`,
    user_id: 'user-1',
    log_date: date,
    day_of_week: format(new Date(`${date}T00:00:00`), 'EEEE'),
    training_done: false,
    training_session_type: null,
    compound_rir: null,
    isolation_rir: null,
    double_progression_followed: null,
    barbell_squat_done: false,
    barbell_ohp_done: false,
    daily_calories: null,
    daily_protein_g: null,
    daily_carbs_g: null,
    daily_fat_g: null,
    pre_gym_snack_time: null,
    post_gym_meal_time: null,
    snack_3pm_logged: false,
    casein_taken: false,
    dinner_logged: false,
    dinner_plates: 1,
    dinner_protein_first: false,
    candy_cravings_today: 0,
    creatine_taken: false,
    beta_alanine_taken: false,
    omega3_taken: false,
    caffeine_mg: null,
    vitamin_d_taken: false,
    magnesium_taken: false,
    last_caffeine_time: null,
    caffeine_cutoff_respected: null,
    bedtime: null,
    waketime: null,
    last_screen_time: null,
    early_wake: false,
    sleep_quality: null,
    energy_score: null,
    stress_score: null,
    hunger_score: null,
    meals_count: null,
    compound_rest_sec: null,
    isolation_rest_sec: null,
    session_minutes: null,
    full_rom_followed: true,
    last_deload_date: null,
    weekly_weight_lb: null,
    weekly_waist_inches: null,
    notes: null,
    created_at: `${date}T00:00:00Z`,
    ...overrides,
  };
}

describe('weekly summary upsert while paging (blocker: wrong-week upsert)', () => {
  const curStart = format(currentWeekStart, 'yyyy-MM-dd');
  const prevStart = format(subDays(currentWeekStart, 7), 'yyyy-MM-dd');

  function mockWeeks(prevBehavior: 'ok' | 'fail') {
    db.getLogsBetween.mockImplementation(async (_uid: string, start: string) => {
      if (start === curStart) {
        return [makeLog(curStart, { daily_protein_g: 100, candy_cravings_today: 1 })];
      }
      if (start === prevStart) {
        if (prevBehavior === 'fail' && db.getLogsBetween.mock.calls.filter((c) => c[1] === prevStart).length > 1) {
          throw new Error('offline');
        }
        return [makeLog(prevStart, { daily_protein_g: 200, candy_cravings_today: 5 })];
      }
      return [];
    });
  }

  function assertUpsertsMatchTheirWeek() {
    for (const [payload] of db.upsertWeeklySummary.mock.calls as Array<[Record<string, unknown>]>) {
      if (payload.week_start === curStart) {
        expect(payload.protein_avg_g).toBe(100);
        expect(payload.candy_cravings_total).toBe(1);
      } else if (payload.week_start === prevStart) {
        expect(payload.protein_avg_g).toBe(200);
        expect(payload.candy_cravings_total).toBe(5);
      } else {
        throw new Error(`unexpected week_start ${String(payload.week_start)}`);
      }
    }
  }

  it('never upserts one week\'s stats under another week\'s date when paging back', async () => {
    mockWeeks('ok');
    const user = userEvent.setup();
    renderProgress();
    await waitFor(() =>
      expect(db.upsertWeeklySummary).toHaveBeenCalledWith(expect.objectContaining({ week_start: curStart })),
    );

    await user.click(screen.getByRole('button', { name: /previous week/i }));
    await waitFor(() =>
      expect(db.upsertWeeklySummary).toHaveBeenCalledWith(expect.objectContaining({ week_start: prevStart })),
    );
    assertUpsertsMatchTheirWeek();
  });

  it('does not upsert the previously shown week under the new date when the new week fails to load', async () => {
    mockWeeks('fail');
    const user = userEvent.setup();
    renderProgress();
    await waitFor(() =>
      expect(db.upsertWeeklySummary).toHaveBeenCalledWith(expect.objectContaining({ week_start: curStart })),
    );

    await user.click(screen.getByRole('button', { name: /previous week/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/offline/i);
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(screen.queryByText(/nothing logged/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no open recommendations/i)).not.toBeInTheDocument();
    assertUpsertsMatchTheirWeek();
    expect(
      db.upsertWeeklySummary.mock.calls.some(([p]) => (p as { week_start: string }).week_start === prevStart),
    ).toBe(false);
  });
});

describe('dismissing on Progress persists across reloads (blocker: dismiss does not stick)', () => {
  const yesterdayIso = format(subDays(new Date(), 1), 'yyyy-MM-dd');

  interface Row {
    id: string;
    user_id: string;
    log_date: string;
    rule_id: string;
    message: string;
    severity: string;
    passed: boolean;
    dismissed: boolean;
    created_at: string;
  }

  function fakeRecommendationsTable(initial: Row[]) {
    const rows: Row[] = initial.map((r) => ({ ...r }));
    db.getRecommendationsBetween.mockImplementation(async () => rows.map((r) => ({ ...r })));
    // Mirrors the db.ts contract (covered in db.recommendations.test.ts):
    // a dismissal is stored as passed=false, dismissed=true.
    db.dismissRecommendation.mockImplementation(async (id: string) => {
      const row = rows.find((r) => r.id === id);
      if (row) Object.assign(row, { passed: false, dismissed: true });
    });
    db.dismissLiveRecommendation.mockImplementation(
      async (input: { userId: string; logDate: string; ruleId: string; message: string; severity: string }) => {
        rows.push({
          id: `row-${rows.length + 1}`,
          user_id: input.userId,
          log_date: input.logDate,
          rule_id: input.ruleId,
          message: input.message,
          severity: input.severity,
          passed: false,
          dismissed: true,
          created_at: `${input.logDate}T12:00:00Z`,
        });
      },
    );
    return rows;
  }

  // Dismiss every visible card (the protein one included), one at a time.
  async function dismissAll(user: ReturnType<typeof userEvent.setup>) {
    for (let i = 0; i < 20; i += 1) {
      const next = screen.queryAllByRole('button', { name: /dismiss recommendation/i })[0];
      if (!next) return;
      await user.click(next);
    }
  }

  it('a live (re-derived) recommendation stays hidden after dismiss + reload', async () => {
    db.getLogsBetween.mockImplementation(async (_uid: string, start: string) =>
      start === format(currentWeekStart, 'yyyy-MM-dd')
        ? [makeLog(yesterdayIso, { daily_protein_g: 62, daily_calories: 600 })]
        : [],
    );
    const rows = fakeRecommendationsTable([]);
    const user = userEvent.setup();
    const first = renderProgress();

    const message = await screen.findByText(/Protein at 62g/i);
    expect(message).toBeInTheDocument();
    await dismissAll(user);
    await waitFor(() => expect(screen.queryByText(/Protein at 62g/i)).not.toBeInTheDocument());

    await waitFor(() =>
      expect(rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            user_id: 'user-1',
            log_date: yesterdayIso,
            rule_id: 'protein_daily_target',
            passed: false,
            dismissed: true,
          }),
        ]),
      ),
    );

    first.unmount();
    renderProgress();
    await screen.findByRole('region', { name: /this week's recommendations/i });
    expect(screen.queryByText(/Protein at 62g/i)).not.toBeInTheDocument();
  });

  it('a stored row that was auto-dismissed earlier and fails again stays hidden after dismiss + reload', async () => {
    db.getLogsBetween.mockImplementation(async (_uid: string, start: string) =>
      start === format(currentWeekStart, 'yyyy-MM-dd')
        ? [makeLog(yesterdayIso, { daily_protein_g: 62, daily_calories: 600 })]
        : [],
    );
    fakeRecommendationsTable([
      {
        id: 'rec-auto',
        user_id: 'user-1',
        log_date: yesterdayIso,
        rule_id: 'protein_daily_target',
        message: 'Protein OK earlier',
        severity: 'high',
        passed: true,
        dismissed: true,
        created_at: `${yesterdayIso}T08:00:00Z`,
      },
    ]);
    const user = userEvent.setup();
    const first = renderProgress();
    await screen.findByText(/Protein at 62g/i);
    await dismissAll(user);
    await waitFor(() => expect(db.dismissRecommendation).toHaveBeenCalledWith('rec-auto'));

    first.unmount();
    renderProgress();
    await screen.findByRole('region', { name: /this week's recommendations/i });
    expect(screen.queryByText(/Protein at 62g/i)).not.toBeInTheDocument();
  });

  describe('the same rule failing on several days of a week', () => {
    const prevWeekStart = subDays(currentWeekStart, 7);
    const prevStart = format(prevWeekStart, 'yyyy-MM-dd');
    const dayA = format(addDays(prevWeekStart, 2), 'yyyy-MM-dd');
    const dayB = format(addDays(prevWeekStart, 3), 'yyyy-MM-dd');
    const dayC = format(addDays(prevWeekStart, 4), 'yyyy-MM-dd');
    const lowProtein = { daily_protein_g: 62, daily_calories: 600 };

    function weekLogs(dates: string[]) {
      db.getLogsBetween.mockImplementation(async (_uid: string, start: string) =>
        start === prevStart ? dates.map((d) => makeLog(d, lowProtein)) : [],
      );
    }

    async function openPreviousWeekSettled(user: ReturnType<typeof userEvent.setup>) {
      await user.click(await screen.findByRole('button', { name: /previous week/i }));
      await screen.findByRole('region', { name: /this week's recommendations/i });
      await waitFor(() => expect(screen.queryByLabelText(/evaluating this week/i)).not.toBeInTheDocument());
    }

    it('stays hidden after dismiss + reload when an earlier day failed the same rule', async () => {
      weekLogs([dayA, dayB]);
      const rows = fakeRecommendationsTable([]);
      const user = userEvent.setup();
      const first = renderProgress();
      await user.click(await screen.findByRole('button', { name: /previous week/i }));
      await screen.findByText(/Protein at 62g/i);
      await dismissAll(user);
      await waitFor(() => expect(screen.queryByText(/Protein at 62g/i)).not.toBeInTheDocument());
      await waitFor(() => expect(rows.some((r) => r.rule_id === 'protein_daily_target' && r.dismissed)).toBe(true));

      first.unmount();
      renderProgress();
      await openPreviousWeekSettled(user);
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.queryByText(/Protein at 62g/i)).not.toBeInTheDocument();
    });

    it('a failure on a later day than the dismissed one still shows', async () => {
      weekLogs([dayA, dayB]);
      fakeRecommendationsTable([]);
      const user = userEvent.setup();
      const first = renderProgress();
      await user.click(await screen.findByRole('button', { name: /previous week/i }));
      await screen.findByText(/Protein at 62g/i);
      await dismissAll(user);
      await waitFor(() => expect(screen.queryByText(/Protein at 62g/i)).not.toBeInTheDocument());
      await waitFor(() => expect(db.dismissLiveRecommendation).toHaveBeenCalled());

      first.unmount();
      weekLogs([dayA, dayB, dayC]);
      renderProgress();
      await openPreviousWeekSettled(user);
      expect(await screen.findByText(/Protein at 62g/i)).toBeInTheDocument();
    });
  });

  it('a dismissal that fails to save brings the card back with a plain error', async () => {
    db.getLogsBetween.mockImplementation(async (_uid: string, start: string) =>
      start === format(currentWeekStart, 'yyyy-MM-dd')
        ? [makeLog(yesterdayIso, { daily_protein_g: 62, daily_calories: 600 })]
        : [],
    );
    fakeRecommendationsTable([]);
    db.dismissLiveRecommendation.mockRejectedValue(new Error('new row violates row-level security policy'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    renderProgress();
    await screen.findByText(/Protein at 62g/i);
    const card = screen.getByText(/Protein at 62g/i).closest('.card') ?? document.body;
    const dismiss = within(card as HTMLElement).getByRole('button', { name: /dismiss recommendation/i });
    await user.click(dismiss);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not dismiss/i);
    expect(alert).not.toHaveTextContent(/row-level security/i);
    expect(await screen.findByText(/Protein at 62g/i)).toBeInTheDocument();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('Progress waits for the profile before evaluating recommendations (#12)', () => {
  it('shows no recommendation (and no empty state) computed from DEFAULT_TARGETS while the profile loads', async () => {
    const yesterdayIso = format(subDays(new Date(), 1), 'yyyy-MM-dd');
    let resolveProfile!: (p: unknown) => void;
    db.getProfile.mockReturnValue(new Promise((resolve) => { resolveProfile = resolve; }));
    db.getLogsBetween.mockImplementation(async (_uid: string, start: string) =>
      start === format(currentWeekStart, 'yyyy-MM-dd')
        ? [makeLog(yesterdayIso, { daily_protein_g: 62, daily_calories: 600 })]
        : [],
    );
    renderProgress();

    await screen.findByRole('region', { name: /this week's recommendations/i });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText(/Protein at 62g/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no open recommendations/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /this week's priority/i })).not.toBeInTheDocument();

    resolveProfile({
      id: 'user-1',
      user_id: 'user-1',
      age: 32,
      height_cm: 175,
      weight_lb: 170,
      bodyfat_pct: 18,
      goal_bodyfat_pct: 14,
      goal_weight_lb: 165,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: [],
    });
    expect(await screen.findByText(/Protein at 62g/i)).toBeInTheDocument();
  });
});

describe('live re-evaluation and profile personalization on Progress (#12, #13)', () => {
  const yesterdayIso = format(subDays(new Date(), 1), 'yyyy-MM-dd');
  const yesterdayWeekday = format(subDays(new Date(), 1), 'EEEE');

  it('re-evaluates from current daily log instead of showing a stale stored protein recommendation', async () => {
    db.getProfile.mockResolvedValue({
      id: 'user-1',
      user_id: 'user-1',
      age: 32,
      height_cm: 175,
      weight_lb: 170,
      bodyfat_pct: 18,
      goal_bodyfat_pct: 14,
      goal_weight_lb: 165,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: [],
    });
    // Current daily log was recalculated to 62g by logging a meal.
    db.getLogsBetween.mockResolvedValue([
      {
        id: 'dl-1',
        user_id: 'user-1',
        log_date: yesterdayIso,
        day_of_week: yesterdayWeekday,
        training_done: true,
        training_session_type: null,
        compound_rir: null,
        isolation_rir: null,
        double_progression_followed: null,
        barbell_squat_done: false,
        barbell_ohp_done: false,
        daily_calories: 600,
        daily_protein_g: 62,
        daily_carbs_g: 60,
        daily_fat_g: 15,
        pre_gym_snack_time: null,
        post_gym_meal_time: null,
        snack_3pm_logged: false,
        casein_taken: false,
        dinner_logged: false,
        dinner_plates: 1,
        dinner_protein_first: false,
        candy_cravings_today: 0,
        creatine_taken: false,
        beta_alanine_taken: false,
        omega3_taken: false,
        caffeine_mg: null,
        vitamin_d_taken: false,
        magnesium_taken: false,
        last_caffeine_time: null,
        caffeine_cutoff_respected: null,
        bedtime: null,
        waketime: null,
        last_screen_time: null,
        early_wake: false,
        sleep_quality: null,
        energy_score: null,
        stress_score: null,
        hunger_score: null,
        meals_count: null,
        compound_rest_sec: null,
        isolation_rest_sec: null,
        session_minutes: null,
        full_rom_followed: true,
        last_deload_date: null,
        weekly_weight_lb: null,
        weekly_waist_inches: null,
        notes: null,
        created_at: `${yesterdayIso}T00:00:00Z`,
      },
    ]);
    // Stale stored row still says 150g from an earlier Daily Totals entry.
    db.getRecommendationsBetween.mockResolvedValue([
      {
        id: 'rec-stale',
        user_id: 'user-1',
        log_date: yesterdayIso,
        rule_id: 'protein_daily_target',
        message: 'Protein at 150g — below 165g target. Try adding an extra serving at post-gym meal or dinner.',
        severity: 'high',
        passed: false,
        dismissed: false,
        created_at: `${yesterdayIso}T08:00:00Z`,
      },
    ]);

    renderProgress();

    expect(await screen.findByText(/Protein at 62g/i)).toBeInTheDocument();
    expect(screen.queryByText(/Protein at 150g/i)).not.toBeInTheDocument();
    // Top priority uses the profile's 170g target, never hardcoded 200g/day.
    const priority = await screen.findByRole('region', { name: /this week's priority/i });
    expect(priority).toHaveTextContent(/170g\/day/i);
    expect(priority).not.toHaveTextContent(/200g\/day/i);
    // Opt-in habits are omitted from summary compliance when not enabled.
    await waitFor(() => expect(db.upsertWeeklySummary).toHaveBeenCalled());
    const savedSummary = db.upsertWeeklySummary.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(savedSummary.casein_compliance_pct).toBeNull();
    expect(savedSummary.snack_3pm_compliance_pct).toBeNull();
    expect(savedSummary.caffeine_cutoff_pct).toBeNull();
  });

  it('drops a stale stored recommendation when the current daily log now passes', async () => {
    db.getProfile.mockResolvedValue({
      id: 'user-1',
      user_id: 'user-1',
      age: 32,
      height_cm: 175,
      weight_lb: 170,
      bodyfat_pct: 18,
      goal_bodyfat_pct: 14,
      goal_weight_lb: 165,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: [],
    });
    db.getLogsBetween.mockResolvedValue([
      {
        id: 'dl-1',
        user_id: 'user-1',
        log_date: yesterdayIso,
        day_of_week: yesterdayWeekday,
        training_done: false,
        training_session_type: null,
        compound_rir: null,
        isolation_rir: null,
        double_progression_followed: null,
        barbell_squat_done: false,
        barbell_ohp_done: false,
        daily_calories: 2050,
        daily_protein_g: 175,
        daily_carbs_g: 200,
        daily_fat_g: 60,
        pre_gym_snack_time: null,
        post_gym_meal_time: null,
        snack_3pm_logged: false,
        casein_taken: false,
        dinner_logged: false,
        dinner_plates: 1,
        dinner_protein_first: false,
        candy_cravings_today: 0,
        creatine_taken: false,
        beta_alanine_taken: false,
        omega3_taken: false,
        caffeine_mg: null,
        vitamin_d_taken: false,
        magnesium_taken: false,
        last_caffeine_time: null,
        caffeine_cutoff_respected: null,
        bedtime: null,
        waketime: null,
        last_screen_time: null,
        early_wake: false,
        sleep_quality: null,
        energy_score: null,
        stress_score: null,
        hunger_score: null,
        meals_count: null,
        compound_rest_sec: null,
        isolation_rest_sec: null,
        session_minutes: null,
        full_rom_followed: true,
        last_deload_date: null,
        weekly_weight_lb: null,
        weekly_waist_inches: null,
        notes: null,
        created_at: `${yesterdayIso}T00:00:00Z`,
      },
    ]);
    db.getRecommendationsBetween.mockResolvedValue([
      {
        id: 'rec-stale',
        user_id: 'user-1',
        log_date: yesterdayIso,
        rule_id: 'protein_daily_target',
        message: 'Protein at 150g — below 165g target.',
        severity: 'high',
        passed: false,
        dismissed: false,
        created_at: `${yesterdayIso}T08:00:00Z`,
      },
    ]);

    renderProgress();

    await screen.findByRole('region', { name: /this week's recommendations/i });
    expect(screen.queryByText(/Protein at 150g/i)).not.toBeInTheDocument();
  });

  it('does not surface inactive supplement rules when re-evaluating past days', async () => {
    const yesterday = format(subDays(new Date(), 1), 'yyyy-MM-dd');
    db.listSupplements.mockResolvedValue([]);
    db.getLogsBetween.mockResolvedValue([
      {
        id: 'dl-yest',
        user_id: 'user-1',
        log_date: yesterday,
        day_of_week: format(subDays(new Date(), 1), 'EEEE'),
        training_done: true,
        training_session_type: null,
        compound_rir: null,
        isolation_rir: null,
        double_progression_followed: null,
        barbell_squat_done: false,
        barbell_ohp_done: false,
        daily_calories: 2400,
        daily_protein_g: 200,
        daily_carbs_g: 250,
        daily_fat_g: 65,
        pre_gym_snack_time: null,
        post_gym_meal_time: null,
        snack_3pm_logged: false,
        casein_taken: false,
        dinner_logged: false,
        dinner_plates: 1,
        dinner_protein_first: false,
        candy_cravings_today: 0,
        creatine_taken: false,
        beta_alanine_taken: false,
        omega3_taken: false,
        caffeine_mg: null,
        vitamin_d_taken: false,
        magnesium_taken: false,
        last_caffeine_time: null,
        caffeine_cutoff_respected: null,
        bedtime: null,
        waketime: null,
        last_screen_time: null,
        early_wake: false,
        sleep_quality: null,
        energy_score: null,
        stress_score: null,
        hunger_score: null,
        meals_count: null,
        compound_rest_sec: null,
        isolation_rest_sec: null,
        session_minutes: null,
        full_rom_followed: true,
        last_deload_date: null,
        weekly_weight_lb: null,
        weekly_waist_inches: null,
        notes: null,
        created_at: `${yesterday}T00:00:00Z`,
      },
    ]);

    renderProgress();

    const section = await screen.findByRole('region', { name: /this week's recommendations/i });
    expect(section).not.toHaveTextContent(/creatine|vitamin d|beta-alanine|omega-3|casein/i);
  });
});

describe('week load failure', () => {
  it('shows the error with Retry and no empty-state copy, then recovers on Retry', async () => {
    const weekStartIso = format(currentWeekStart, 'yyyy-MM-dd');
    let failWeek = true;
    db.getLogsBetween.mockImplementation((_uid: string, start: string) =>
      start === weekStartIso && failWeek
        ? Promise.reject(new Error('week offline'))
        : Promise.resolve([]),
    );
    const user = userEvent.setup();
    renderProgress();

    expect(await screen.findByRole('alert')).toHaveTextContent('week offline');
    expect(screen.queryByText(/nothing logged/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no open recommendations/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /log a meal/i })).not.toBeInTheDocument();

    failWeek = false;
    await user.click(screen.getByRole('button', { name: /retry/i }));

    expect(await screen.findByText(/nothing logged this week yet/i)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const weekCalls = db.getLogsBetween.mock.calls.filter((call) => call[1] === weekStartIso);
    expect(weekCalls.length).toBeGreaterThanOrEqual(2);
  });
});
