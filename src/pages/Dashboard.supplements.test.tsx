import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Dashboard from '~/pages/Dashboard';
import type { DailyLog, Recommendation, UserSupplement } from '~/lib/types';
import type { RuleResult } from '~/lib/evaluate';
import { isInapplicableSkip } from '~/lib/evaluate';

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

const useSupplementsMock = vi.fn();
vi.mock('~/hooks/useSupplements', () => ({
  useSupplements: (...a: unknown[]) => useSupplementsMock(...a),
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

// Today's-workout data is exercised in Dashboard.today.test.tsx; here it just
// needs to resolve so the page settles without touching the network.
vi.mock('~/lib/workout-repo', () => ({
  getActiveWorkout: () => Promise.resolve(null),
  getCompletedWorkoutsBetween: () => Promise.resolve([]),
  getWeeklyRoutines: () => Promise.resolve({}),
  hasCompletedWorkout: () => Promise.resolve(false),
}));

function makeLog(overrides: Partial<DailyLog> = {}): DailyLog {
  return {
    id: 'log-1',
    user_id: 'user-1',
    log_date: '2026-07-20',
    day_of_week: 'Saturday',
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
    bedtime: '22:00',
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
    full_rom_followed: false,
    last_deload_date: null,
    weekly_weight_lb: null,
    weekly_waist_inches: null,
    notes: null,
    created_at: '2026-07-20T00:00:00Z',
    ...overrides,
  };
}

function makeSupplement(overrides: Partial<UserSupplement> = {}): UserSupplement {
  return {
    id: 'supp-1',
    user_id: 'user-1',
    slug: 'creatine',
    name: 'Creatine',
    dose_amount: null,
    dose_unit: null,
    instructions: null,
    active: true,
    sort_order: 0,
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
    ...overrides,
  };
}

let listState: {
  supplements: UserSupplement[];
  loading: boolean;
  error: string | null;
  add: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
};

function renderDashboard() {
  return render(
    <MemoryRouter
      initialEntries={['/']}
    >
      <Dashboard />
    </MemoryRouter>,
  );
}

function syncedRuleIds(): string[] {
  const results = db.syncRecommendations.mock.calls[0][2] as RuleResult[];
  return results.map((r) => r.rule.id);
}

const BUILT_IN_RULE_IDS = [
  'creatine_daily',
  'vitamin_d_daily',
  'magnesium_glycinate_bed',
  'omega3_fish_oil',
  'beta_alanine_compliance',
];

const originalConsoleError = console.error.bind(console);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation((message, ...args) => {
    if (typeof message === 'string' && message.startsWith('Trigger clause "')) return;
    originalConsoleError(message, ...args);
  });
  dailyLogState.log = makeLog();
  dailyLogState.loading = false;
  db.getProfile.mockResolvedValue(null);
  db.getRecentWeighIns.mockResolvedValue([]);
  db.syncRecommendations.mockResolvedValue([]);
  db.reconcileInapplicableRecommendations.mockResolvedValue(undefined);
  db.getLogsBetween.mockResolvedValue([]);
  db.getExerciseLogs.mockResolvedValue([]);
  listState = {
    supplements: [makeSupplement()],
    loading: false,
    error: null,
    add: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    reload: vi.fn(),
  };
  useSupplementsMock.mockImplementation(() => listState);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('logging shortcuts from Home', () => {
  it('routes the macro hero to the canonical meal tracker', () => {
    renderDashboard();
    expect(screen.getByRole('link', { name: /today's macros/i })).toHaveAttribute(
      'href',
      expect.stringContaining('/macros'),
    );
  });

  it('keeps each compliance item a shortcut to its own logging surface', async () => {
    renderDashboard();

    expect(await screen.findByRole('link', { name: /^Creatine:/ })).toHaveAttribute(
      'href',
      expect.stringContaining('/log/supplements'),
    );
    expect(screen.getByRole('link', { name: /^Sleep:/ })).toHaveAttribute(
      'href',
      expect.stringContaining('/log/sleep'),
    );
    // Backfill and the weekly weigh-in stay in the Log hub, off Home.
    expect(screen.queryByRole('link', { name: /Log Nutrition/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Log Weight/i })).not.toBeInTheDocument();
  });
});

describe('conditional Creatine compliance dot', () => {
  it('shows the Creatine dot when canonical creatine is active', async () => {
    renderDashboard();
    expect(await screen.findByRole('img', { name: /^Creatine:/ })).toBeInTheDocument();
  });

  it('hides the Creatine dot when creatine is deactivated, keeping the others', async () => {
    listState.supplements = [makeSupplement({ active: false })];
    renderDashboard();

    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    expect(screen.queryByRole('img', { name: /^Creatine:/ })).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: /^Train:/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /^Sleep:/ })).toBeInTheDocument();
  });

  it('renders the other compliance dots without Creatine while the list loads', () => {
    listState.loading = true;
    renderDashboard();

    expect(screen.getByRole('img', { name: /^Train:/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /^Protein:/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /^Sleep:/ })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /^Creatine:/ })).not.toBeInTheDocument();
  });

  it('falls back to showing Creatine if the supplement list fails to load', async () => {
    listState.supplements = [];
    listState.error = 'relation missing';
    renderDashboard();

    expect(await screen.findByRole('img', { name: /^Creatine:/ })).toBeInTheDocument();
  });
});

describe('recommendation applicability reconciliation', () => {
  it('syncs only applicable rules and reconciles the inactive built-ins away', async () => {
    // Only creatine active: the other four built-in rules are inapplicable.
    renderDashboard();

    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    const ids = syncedRuleIds();
    expect(ids).toContain('creatine_daily');
    expect(ids).toContain('caffeine_dose_monitor');
    expect(ids).toContain('protein_daily_target');
    for (const ruleId of BUILT_IN_RULE_IDS.filter((r) => r !== 'creatine_daily')) {
      expect(ids).not.toContain(ruleId);
    }

    const [userId, logDate, reconciledIds] =
      db.reconcileInapplicableRecommendations.mock.calls[0] as [string, string, string[]];
    expect(userId).toBe('user-1');
    // Dashboard reconciles the date it displays: today.
    expect(logDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(reconciledIds.sort()).toEqual(
      BUILT_IN_RULE_IDS.filter((r) => r !== 'creatine_daily').sort(),
    );
    expect(reconciledIds).not.toContain('caffeine_dose_monitor');
  });

  it('reconciles all five built-ins when none are active', async () => {
    listState.supplements = [makeSupplement({ active: false })];
    renderDashboard();

    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    const ids = syncedRuleIds();
    for (const ruleId of BUILT_IN_RULE_IDS) {
      expect(ids).not.toContain(ruleId);
    }
    const reconciledIds =
      db.reconcileInapplicableRecommendations.mock.calls[0][2] as string[];
    expect(reconciledIds.sort()).toEqual([...BUILT_IN_RULE_IDS].sort());
  });

  it('reconciles an inactive rule even when its trigger does not evaluate today', async () => {
    dailyLogState.log = makeLog({ bedtime: null });
    renderDashboard();

    await waitFor(() => expect(db.reconcileInapplicableRecommendations).toHaveBeenCalled());
    const reconciledIds =
      db.reconcileInapplicableRecommendations.mock.calls[0][2] as string[];
    expect(reconciledIds).toContain('magnesium_glycinate_bed');
  });

  it('a reactivated supplement is synced again (its rule can resurface)', async () => {
    listState.supplements = [
      makeSupplement({ id: 'supp-1', slug: 'creatine', active: true }),
      makeSupplement({ id: 'supp-2', slug: 'omega-3', name: 'Omega-3', active: true }),
    ];
    renderDashboard();

    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    const ids = syncedRuleIds();
    expect(ids).toContain('creatine_daily');
    expect(ids).toContain('omega3_fish_oil');
    const reconciledIds =
      db.reconcileInapplicableRecommendations.mock.calls[0][2] as string[];
    expect(reconciledIds.sort()).toEqual(
      ['vitamin_d_daily', 'magnesium_glycinate_bed', 'beta_alanine_compliance'].sort(),
    );
  });

  it('serializes syncs and drops a stale run after supplement applicability changes', async () => {
    let resolveFirst!: (rows: Recommendation[]) => void;
    const firstSync = new Promise<Recommendation[]>((resolve) => { resolveFirst = resolve; });
    const oldRecommendation: Recommendation = {
      id: 'old-rec', user_id: 'user-1', log_date: '2026-07-20',
      rule_id: 'creatine_daily', message: 'Stale creatine recommendation',
      severity: 'medium', passed: false, dismissed: false, created_at: '2026-07-20T00:00:00Z',
    };
    const freshRecommendation: Recommendation = {
      id: 'fresh-rec', user_id: 'user-1', log_date: '2026-07-20',
      rule_id: 'protein_daily_target', message: 'Fresh protein recommendation',
      severity: 'medium', passed: false, dismissed: false, created_at: '2026-07-20T00:00:00Z',
    };
    db.syncRecommendations
      .mockImplementationOnce(() => firstSync)
      .mockResolvedValueOnce([freshRecommendation]);

    const view = renderDashboard();
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalledTimes(1));

    listState = {
      ...listState,
      supplements: [makeSupplement({ active: false })],
    };
    view.rerender(
      <MemoryRouter
        initialEntries={['/']}
      >
        <Dashboard />
      </MemoryRouter>,
    );
    // One sync in flight per user/date: the newer run waits for the first.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(db.syncRecommendations).toHaveBeenCalledTimes(1);
    expect(db.reconcileInapplicableRecommendations).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst([oldRecommendation]);
      await firstSync;
    });

    expect(await screen.findByText('Fresh protein recommendation')).toBeInTheDocument();
    expect(db.syncRecommendations).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Stale creatine recommendation')).not.toBeInTheDocument();
  });

  it('does not sync until the supplement list settles', async () => {
    listState.loading = true;
    renderDashboard();

    expect(screen.getByText(/evaluating today's rules/i)).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(db.syncRecommendations).not.toHaveBeenCalled();
    expect(db.reconcileInapplicableRecommendations).not.toHaveBeenCalled();
  });

  it('falls back to syncing everything when the supplement list fails to load', async () => {
    listState.supplements = [];
    listState.error = 'relation missing';
    renderDashboard();

    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    expect(syncedRuleIds()).toContain('creatine_daily');
    expect(db.reconcileInapplicableRecommendations).not.toHaveBeenCalled();
  });
});

describe('weekly context on Home', () => {
  // Regression: Home used to evaluate rules with EMPTY_WEEKLY, so Sunday's
  // weekly-derived coaching (volume, weight trend, weakest area) never
  // reached the surface most people actually look at.
  it('loads the current and prior week of logs/exercises to derive weekly context', async () => {
    renderDashboard();

    await waitFor(() => expect(db.getLogsBetween).toHaveBeenCalledTimes(2));
    const [firstCall, secondCall] = db.getLogsBetween.mock.calls as [string, string, string][];
    expect(firstCall[0]).toBe('user-1');
    expect(secondCall[0]).toBe('user-1');
    // Two distinct, non-overlapping seven-day windows (current week, prior week).
    expect(firstCall[1]).not.toBe(secondCall[1]);

    await waitFor(() => expect(db.getExerciseLogs).toHaveBeenCalledTimes(1));
  });

  it('waits for the weekly context before syncing, then syncs once with it', async () => {
    let resolveWeek: (logs: DailyLog[]) => void = () => {};
    db.getLogsBetween.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveWeek = resolve;
      }),
    );
    renderDashboard();

    // No sync with placeholder EMPTY_WEEKLY while the week fetch is in flight.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(db.syncRecommendations).not.toHaveBeenCalled();

    await act(async () => {
      resolveWeek([makeLog({ id: 'w1', log_date: '2026-07-14', weekly_weight_lb: 180 })]);
      await Promise.resolve();
    });
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalledTimes(1));
  });

  it('weekly data resolving after the log never sends a dismissable skip for weekly rules (Sunday)', async () => {
    dailyLogState.log = makeLog({ day_of_week: 'Sunday' });
    let resolveWeek: (logs: DailyLog[]) => void = () => {};
    db.getLogsBetween.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveWeek = resolve;
      }),
    );
    renderDashboard();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(db.syncRecommendations).not.toHaveBeenCalled();

    await act(async () => {
      resolveWeek([makeLog({ id: 'w1', log_date: '2026-07-14' })]);
      await Promise.resolve();
    });
    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());

    for (const call of db.syncRecommendations.mock.calls) {
      const results = call[2] as RuleResult[];
      for (const result of results.filter(
        (r) => WEEKLY_RULE_IDS.includes(r.rule.id) && r.skipReason !== 'not_opted_in',
      )) {
        expect(isInapplicableSkip(result)).toBe(false);
      }
    }
  });

  it('when the weekly load fails, syncs today without weekly-dependent rules', async () => {
    dailyLogState.log = makeLog({ day_of_week: 'Sunday' });
    db.getLogsBetween.mockRejectedValue(new Error('offline'));
    renderDashboard();

    await waitFor(() => expect(db.syncRecommendations).toHaveBeenCalled());
    const ids = syncedRuleIds();
    expect(ids).toContain('protein_daily_target');
    for (const weeklyRuleId of WEEKLY_RULE_IDS) {
      expect(ids).not.toContain(weeklyRuleId);
    }
  });
});

const WEEKLY_RULE_IDS = [
  'weekly_volume_check',
  'face_pulls_twice_weekly',
  'weekly_weight_change',
  'waist_trend_down',
  'performance_trend_weekly',
  'weekly_compliance_summary',
  'weekly_priority',
];
