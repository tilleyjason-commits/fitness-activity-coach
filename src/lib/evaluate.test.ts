import { describe, expect, it, vi } from 'vitest';
import {
  buildContext,
  computeAreaScores,
  computeWeeklyDerived,
  EMPTY_WEEKLY,
  getAllRules,
  isInapplicableSkip,
  isWeeklyDependentRule,
  sleepHours,
  weeksSinceDeload,
  weeklyPriorityMessage,
  checkTrigger,
  evaluateDay,
  evaluateRule,
  getRuleById,
  isCaffeineBeforeCutoff,
  referencedFields,
  reconcileWeekRecommendations,
  runExpression,
  type Rule,
} from './evaluate';
import type { DailyLog, Profile, Recommendation } from './types';

// These regression tests cover the rule engine's public pure behavior. They do
// not execute untrusted rule text; rules are bundled application assets.
describe('evaluate rule helpers', () => {
  it('supports the documented AND/OR/NOT expression DSL', () => {
    expect(runExpression('protein >= 195 AND NOT skipped', { protein: 200, skipped: false })).toBe(true);
  });

  it('supports ternary and abs helpers used by message templates', () => {
    expect(runExpression("daily_calories > 2650 ? 'high' : 'low'", { daily_calories: 2800 })).toBe('high');
    expect(runExpression('abs(weekly_weight_change)', { weekly_weight_change: -1.5, abs: Math.abs })).toBe(1.5);
  });

  it('extracts referenced fields without treating string contents as identifiers', () => {
    expect(referencedFields("bedtime >= '21:30' AND bedtime <= '22:30'"))
      .toEqual(['bedtime']);
  });

  it('uses an injectable caffeine cutoff rather than a hardcoded time', () => {
    expect(isCaffeineBeforeCutoff('14:30:00', '15:00')).toBe(true);
    expect(isCaffeineBeforeCutoff('15:00:00', '15:00')).toBe(false);
  });

  it('treats missing caffeine time as not scorable', () => {
    expect(isCaffeineBeforeCutoff(null, '15:00')).toBe(false);
  });
});

describe('checkTrigger path rewriting', () => {
  it('evaluates bare log.field comparisons against the flat context', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(checkTrigger('log.training_done == true', { training_done: true })).toBe(true);
    expect(checkTrigger('log.training_done == true', { training_done: false })).toBe(false);
    expect(checkTrigger('log.daily_protein_g > 100', { daily_protein_g: 150 })).toBe(true);
    expect(checkTrigger('log.daily_fat_g > 0', { daily_fat_g: 0 })).toBe(false);
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('still supports nested pseudo-paths and .exists checks', () => {
    expect(checkTrigger('log.training.completed == true', { training_done: true })).toBe(true);
    expect(checkTrigger('log.sleep.bedtime.exists', { bedtime: '22:00' })).toBe(true);
    expect(checkTrigger('log.nutrition.exists', { nutrition_logged: true })).toBe(true);
  });
});

describe('evaluateRule with malformed or unsupported rules', () => {
  const baseRule: Rule = {
    id: 'test_rule',
    domain: 'test',
    description: 'Test rule description',
    trigger: 'log.day.complete',
    evaluate: 'protein >= 195',
    pass: 'ok',
    fail: 'not ok',
    severity: 'medium',
  };

  it('reports a rule with malformed expression syntax as skipped, not failed or thrown', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const rule = { ...baseRule, evaluate: 'protein >= AND OR ((' };
    const result = evaluateRule(rule, { protein: 200 });
    expect(result.status).toBe('skipped');
    expect(result.message).toBe(rule.description);
    consoleError.mockRestore();
  });

  it('skips a rule whose referenced fields are not logged yet instead of failing it', () => {
    const result = evaluateRule(baseRule, { protein: null });
    expect(result.status).toBe('skipped');
    expect(result.message).toBe(baseRule.description);
  });

  it('still passes and fails well-formed rules against logged fields', () => {
    expect(evaluateRule(baseRule, { protein: 200 }).status).toBe('pass');
    expect(evaluateRule(baseRule, { protein: 100 }).status).toBe('fail');
  });
});

function minimalLog(overrides: Partial<DailyLog> = {}): DailyLog {
  return {
    id: 'd1',
    user_id: 'u1',
    log_date: '2026-08-04',
    day_of_week: 'Tuesday',
    training_done: true,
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
    created_at: '2026-08-04T00:00:00Z',
    ...overrides,
  };
}

describe('profile-relative timing rules', () => {
  const eveningProfile: Profile = {
    id: 'u1',
    user_id: 'u1',
    age: 40,
    height_cm: 180,
    weight_lb: 200,
    bodyfat_pct: 20,
    goal_bodyfat_pct: 15,
    goal_weight_lb: 185,
    training_years: 2,
    training_time: '17:00:00',
  };

  it('injects post-gym deadline from profile training time, not a Jason clock', () => {
    const ctx = buildContext(minimalLog(), undefined, eveningProfile);
    // 17:00 train → deadline 18:30 (training + 90)
    expect(ctx.post_gym_deadline).toBe('18:30');
    expect(ctx.pre_gym_target).toBe('16:15');
    expect(ctx.caffeine_cutoff).toBe('14:00');
    expect(ctx.bedtime_window_start).toBe('21:30');
    expect(ctx.bedtime_window_end).toBe('22:30');
  });

  it('passes post-gym for an evening trainee who eats by the shifted deadline', () => {
    const rule = getRuleById('meal_timing_post_gym');
    expect(rule).not.toBeNull();
    const ctx = buildContext(
      minimalLog({ training_done: true, post_gym_meal_time: '18:20:00' }),
      undefined,
      eveningProfile,
    );
    expect(evaluateRule(rule!, ctx).status).toBe('pass');
  });

  it('fails the old Jason 12:30 post-gym rule when the athlete trains at 5pm', () => {
    const rule = getRuleById('meal_timing_post_gym');
    const ctx = buildContext(
      minimalLog({ training_done: true, post_gym_meal_time: '19:00:00' }),
      undefined,
      eveningProfile,
    );
    // 19:00 is after 18:30 deadline — fail under relative rules
    expect(evaluateRule(rule!, ctx).status).toBe('fail');
    // but would have incorrectly passed under hardcoded 12:30 (string compare 19:00 > 12:30 is false for <=)
    // confirming relative path is what runs:
    expect(ctx.post_gym_deadline).not.toBe('12:30');
  });

  it('scores caffeine cutoff from context caffeine_cutoff', () => {
    const rule = getRuleById('caffeine_cutoff');
    const passCtx = buildContext(
      minimalLog({ last_caffeine_time: '13:30:00' }),
      undefined,
      eveningProfile,
    );
    const failCtx = buildContext(
      minimalLog({ last_caffeine_time: '15:00:00' }),
      undefined,
      eveningProfile,
    );
    expect(evaluateRule(rule!, passCtx).status).toBe('pass');
    expect(evaluateRule(rule!, failCtx).status).toBe('fail');
  });
});

describe('end-of-day gating and previously omitted context fields', () => {
  const logFor = (log_date: string, overrides: Partial<DailyLog> = {}) =>
    minimalLog({ log_date, ...overrides });
  const statusOf = (results: ReturnType<typeof evaluateDay>, id: string) =>
    results.find((r) => r.rule.id === id)?.status;

  it("does not score end-of-day rules on today's row", () => {
    const results = evaluateDay(logFor('2026-10-13'), undefined, null, '2026-10-13');
    expect(statusOf(results, 'evening_casein')).toBe('skipped');
    expect(statusOf(results, 'snack_3pm_critical')).toBe('skipped');
    expect(statusOf(results, 'creatine_daily')).toBe('skipped');
  });

  it('scores them once the day is over', () => {
    const optedInProfile: Profile = {
      id: 'u1',
      user_id: 'u1',
      age: 35,
      height_cm: 180,
      weight_lb: 180,
      bodyfat_pct: 20,
      goal_bodyfat_pct: 15,
      goal_weight_lb: 170,
      training_years: 2,
      training_time: '09:00',
      coaching_flags: ['habit_casein'],
    };
    const results = evaluateDay(logFor('2026-10-12'), undefined, optedInProfile, '2026-10-13');
    expect(statusOf(results, 'evening_casein')).toBe('fail');
    expect(statusOf(results, 'creatine_daily')).toBe('fail');
    const done = evaluateDay(
      logFor('2026-10-12', { casein_taken: true, creatine_taken: true }),
      undefined,
      optedInProfile,
      '2026-10-13',
    );
    expect(statusOf(done, 'evening_casein')).toBe('pass');
  });

  it('computes sleep hours across midnight and skips when unlogged', () => {
    expect(sleepHours('22:30', '06:00')).toBe(7.5);
    expect(sleepHours('01:00', '08:30')).toBe(7.5);
    expect(sleepHours(null, '06:00')).toBeNull();
    const ctx = buildContext(logFor('2026-10-12', { bedtime: '23:00', waketime: '06:30' }));
    expect(ctx.sleep_hours).toBe(7.5);
    expect(buildContext(logFor('2026-10-12')).sleep_hours).toBeNull();
  });

  it('derives weeks since deload', () => {
    expect(weeksSinceDeload('2026-09-01', '2026-10-13')).toBe(6);
    expect(weeksSinceDeload(null, '2026-10-13')).toBeNull();
  });
});

describe('per-profile protein targets and opt-in habits (#12)', () => {
  const lightProfile = (flags: string[] = []): Profile => ({
    id: 'u1',
    user_id: 'u1',
    age: 32,
    height_cm: 175,
    weight_lb: 170,
    bodyfat_pct: 18,
    goal_bodyfat_pct: 14,
    goal_weight_lb: 165,
    training_years: 2,
    training_time: '08:00:00',
    coaching_flags: flags,
  });

  it('scores protein compliance against the profile target instead of hardcoded 195g', () => {
    // 170 lb -> target 170g, min 165g; 168g must pass!
    const logs = [minimalLog({ daily_protein_g: 168 })];
    const areas = (computeAreaScores as (l: DailyLog[], p?: Profile | null) => ReturnType<typeof computeAreaScores>)(
      logs,
      lightProfile(),
    );
    const protein = areas.find((a) => a.key === 'protein');
    expect(protein?.pct).toBe(100);
  });

  it('uses the profile protein target in weeklyPriorityMessage instead of hardcoded 200g/day', () => {
    const derived = (
      computeWeeklyDerived as (
        a: DailyLog[],
        b: never[],
        c?: DailyLog[],
        d?: never[],
        p?: Profile | null,
      ) => ReturnType<typeof computeWeeklyDerived>
    )([minimalLog({ daily_protein_g: 120 })], [], [], [], lightProfile());
    expect(derived.weakest_area).toBe('protein');
    const msg = (
      weeklyPriorityMessage as (w: ReturnType<typeof computeWeeklyDerived>, p?: Profile | null) => string | null
    )(derived, lightProfile());
    expect(msg).toContain('170g/day');
    expect(msg).not.toContain('200g/day');
  });

  it('gates casein, 3pm snack, and caffeine cutoff rules behind opt-in coaching_flags', () => {
    const pastLog = minimalLog({
      log_date: '2026-10-12',
      casein_taken: false,
      snack_3pm_logged: false,
      last_caffeine_time: '16:00',
      caffeine_mg: 200,
    });
    const withoutFlags = evaluateDay(pastLog, undefined, lightProfile([]), '2026-10-13');
    const statusOf = (res: ReturnType<typeof evaluateDay>, id: string) =>
      res.find((r) => r.rule.id === id)?.status;

    expect(statusOf(withoutFlags, 'evening_casein')).toBe('skipped');
    expect(statusOf(withoutFlags, 'snack_3pm_critical')).toBe('skipped');
    expect(statusOf(withoutFlags, 'caffeine_cutoff')).toBe('skipped');
    // The dose check is not a habit: it scores whenever a dose is logged.
    expect(statusOf(withoutFlags, 'caffeine_dose_monitor')).toBe('pass');

    const withFlags = evaluateDay(
      pastLog,
      undefined,
      lightProfile(['habit_casein', 'habit_snack_3pm', 'habit_caffeine_cutoff']),
      '2026-10-13',
    );
    expect(statusOf(withFlags, 'evening_casein')).toBe('fail');
    expect(statusOf(withFlags, 'snack_3pm_critical')).toBe('fail');
    expect(statusOf(withFlags, 'caffeine_cutoff')).toBe('fail');
    // 200 mg at 170 lb is 2.6 mg/kg: the dose is fine; the late time is caffeine_cutoff's job.
    expect(statusOf(withFlags, 'caffeine_dose_monitor')).toBe('pass');
  });

  it('warns about a >6 mg/kg caffeine dose without the cutoff habit, only when a dose is logged', () => {
    const statusOf = (res: ReturnType<typeof evaluateDay>, id: string) =>
      res.find((r) => r.rule.id === id);
    const highDose = evaluateDay(
      minimalLog({ caffeine_mg: 600, last_caffeine_time: '07:00', training_done: false }),
      undefined,
      lightProfile([]),
      '2026-08-05',
    );
    const dose = statusOf(highDose, 'caffeine_dose_monitor');
    expect(dose?.rule.requires_flag).toBeUndefined();
    expect(dose?.status).toBe('fail');
    expect(dose?.message).toMatch(/above 6 mg\/kg/i);
    expect(dose?.message).not.toMatch(/cutoff/i);

    const noDose = evaluateDay(minimalLog({ caffeine_mg: null }), undefined, lightProfile([]), '2026-08-05');
    expect(statusOf(noDose, 'caffeine_dose_monitor')?.status).toBe('skipped');

    expect(getRuleById('caffeine_cutoff')?.requires_flag).toBe('habit_caffeine_cutoff');
  });

  it('uses profile-neutral descriptions for vitamin D and casein', () => {
    expect(getRuleById('vitamin_d_daily')?.description).not.toMatch(/\d[\d,-]*\s*(IU|mcg|g)\b/i);
    expect(getRuleById('evening_casein')?.description).not.toMatch(/\d[\d,-]*\s*(IU|mcg|g)\b/i);
    expect(JSON.stringify(getAllRules())).not.toMatch(/3,000 IU|30-40g/);
  });

  it('does not mention casein, 3pm snack, or caffeine cutoff in dependent rules for non-opted-in users', () => {
    const pastLog = minimalLog({
      log_date: '2026-10-12',
      early_wake: true,
      waketime: '03:30',
      candy_cravings_today: 2,
      sleep_quality: 2,
      hunger_score: 5,
    });
    const results = evaluateDay(pastLog, undefined, lightProfile([]), '2026-10-13');
    const byId = (id: string) => results.find((r) => r.rule.id === id)!;

    expect(byId('early_morning_waking_monitor').message).not.toMatch(/casein/i);
    expect(byId('candy_cravings_monitor').message).not.toMatch(/3pm snack|snack/i);
    expect(byId('sleep_quality_score').message).not.toMatch(/casein|caffeine/i);
    expect(byId('hunger_level_daily').message).not.toMatch(/3pm snack/i);

    const noEarlyWake = evaluateDay(
      minimalLog({ log_date: '2026-10-12', early_wake: false, candy_cravings_today: 0 }),
      undefined,
      lightProfile([]),
      '2026-10-13',
    );
    expect(noEarlyWake.find((r) => r.rule.id === 'early_morning_waking_monitor')!.message).not.toMatch(
      /casein/i,
    );
    expect(noEarlyWake.find((r) => r.rule.id === 'candy_cravings_monitor')!.message).not.toMatch(
      /3pm snack/i,
    );
  });

  it('omits casein, 3pm snack, and caffeine areas from computeAreaScores unless opted in', () => {
    const logs = [minimalLog({ casein_taken: false, snack_3pm_logged: false, last_caffeine_time: '16:00' })];
    const withoutFlags = (
      computeAreaScores as (l: DailyLog[], p?: Profile | null) => ReturnType<typeof computeAreaScores>
    )(logs, lightProfile([]));
    expect(withoutFlags.map((a) => a.key)).not.toContain('casein');
    expect(withoutFlags.map((a) => a.key)).not.toContain('3pm_snack');
    expect(withoutFlags.map((a) => a.key)).not.toContain('caffeine');

    const withFlags = (
      computeAreaScores as (l: DailyLog[], p?: Profile | null) => ReturnType<typeof computeAreaScores>
    )(logs, lightProfile(['habit_casein', 'habit_snack_3pm', 'habit_caffeine_cutoff']));
    expect(withFlags.map((a) => a.key)).toContain('casein');
    expect(withFlags.map((a) => a.key)).toContain('3pm_snack');
    expect(withFlags.map((a) => a.key)).toContain('caffeine');
  });

  it('contains no hardcoded personal numbers in rules copy or evidence', () => {
    const serialized = JSON.stringify(getAllRules());
    expect(serialized).not.toMatch(/At age 47/i);
    expect(serialized).not.toMatch(/28% BF/i);
    expect(serialized).not.toMatch(/Scheduled 11am/i);
    expect(serialized).not.toMatch(/200g\/day/i);
    expect(serialized).not.toMatch(/after 2pm/i);
    expect(serialized).not.toMatch(/below 46g/i);
  });
});

describe('skip reasons: only genuine non-applicability may dismiss', () => {
  it('marks opted-out habit rules not_opted_in (dismissable)', () => {
    const results = evaluateDay(minimalLog({ log_date: '2026-10-12' }), undefined, null, '2026-10-13');
    const casein = results.find((r) => r.rule.id === 'evening_casein');
    expect(casein?.skipReason).toBe('not_opted_in');
    expect(casein && isInapplicableSkip(casein)).toBe(true);
  });

  it('a weekly rule on Sunday with EMPTY_WEEKLY is skipped for missing weekly input and is never dismissable', () => {
    const results = evaluateDay(minimalLog({ day_of_week: 'Sunday' }), EMPTY_WEEKLY, null, '2026-08-04');
    const volume = results.find((r) => r.rule.id === 'weekly_volume_check');
    expect(volume?.status).toBe('skipped');
    expect(volume?.skipReason).toBe('missing_input');
    expect(volume?.missingFields).toContain('weekly_sets_per_muscle');
    expect(volume && isInapplicableSkip(volume)).toBe(false);
    expect(isWeeklyDependentRule(volume!.rule)).toBe(true);
  });

  it('a cleared log input is dismissable; a trigger skip is not', () => {
    const results = evaluateDay(
      minimalLog({ daily_protein_g: null, daily_calories: 1800, day_of_week: 'Tuesday' }),
      EMPTY_WEEKLY,
      null,
      '2026-08-04',
    );
    const cleared = results.find(
      (r) => r.status === 'skipped' && r.skipReason === 'missing_input' && r.missingFields?.includes('daily_protein'),
    );
    expect(cleared && isInapplicableSkip(cleared)).toBe(true);
    const sunday = results.find((r) => r.rule.id === 'weekly_volume_check');
    expect(sunday?.skipReason).toBe('trigger');
    expect(sunday && isInapplicableSkip(sunday)).toBe(false);
    expect(isWeeklyDependentRule(getRuleById('protein_daily_target')!)).toBe(false);
  });
});

describe('reconcileWeekRecommendations: a dismissal covers the rule up to its day', () => {
  const TODAY = '2026-08-10';
  const lowProtein = { daily_protein_g: 62, daily_calories: 600 };
  const dayA = minimalLog({ id: 'dl-a', log_date: '2026-08-04', day_of_week: 'Tuesday', ...lowProtein });
  const dayB = minimalLog({ id: 'dl-b', log_date: '2026-08-05', day_of_week: 'Wednesday', ...lowProtein });
  const dayC = minimalLog({ id: 'dl-c', log_date: '2026-08-06', day_of_week: 'Thursday', ...lowProtein });

  function stored(logDate: string, passed: boolean, dismissed: boolean, id = `rec-${logDate}`): Recommendation {
    return {
      id,
      user_id: 'u1',
      log_date: logDate,
      rule_id: 'protein_daily_target',
      message: 'old',
      severity: 'high',
      passed,
      dismissed,
      created_at: `${logDate}T12:00:00Z`,
    } as Recommendation;
  }

  function proteinCards(logs: DailyLog[], recs: Recommendation[]) {
    return reconcileWeekRecommendations(logs, recs, EMPTY_WEEKLY, null, { today: TODAY }).filter(
      (r) => r.rule_id === 'protein_daily_target',
    );
  }

  it('control: the rule fails on both days and shows one card from the latest day', () => {
    const cards = proteinCards([dayA, dayB], []);
    expect(cards).toHaveLength(1);
    expect(cards[0].log_date).toBe(dayB.log_date);
  });

  it('a manual dismissal on the latest failing day also hides the earlier failing day', () => {
    expect(proteinCards([dayA, dayB], [stored(dayB.log_date, false, true)])).toEqual([]);
  });

  it('a failure on a day after the dismissed one still shows', () => {
    const cards = proteinCards([dayA, dayB, dayC], [stored(dayB.log_date, false, true)]);
    expect(cards).toHaveLength(1);
    expect(cards[0].log_date).toBe(dayC.log_date);
  });

  it('an auto-resolved row (passed and dismissed) suppresses nothing', () => {
    const latest = proteinCards([dayA, dayB], [stored(dayB.log_date, true, true)]);
    expect(latest).toHaveLength(1);
    expect(latest[0].log_date).toBe(dayB.log_date);
    const earlier = proteinCards([dayA], [stored(dayB.log_date, true, true)]);
    expect(earlier).toHaveLength(1);
    expect(earlier[0].log_date).toBe(dayA.log_date);
  });

  it.each([
    ['dismissed row first', true],
    ['dismissed row last', false],
  ])('several stored rows for one day and rule: the manual dismissal wins (%s)', (_label, dismissedFirst) => {
    const manual = stored(dayB.log_date, false, true, 'rec-dismissed');
    const active = stored(dayB.log_date, false, false, 'rec-active');
    const recs = dismissedFirst ? [manual, active] : [active, manual];
    expect(proteinCards([dayB], recs)).toEqual([]);
  });
});
