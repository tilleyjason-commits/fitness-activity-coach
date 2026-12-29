import { describe, expect, it } from 'vitest';
import {
  computeAreaScores,
  computeWeeklyDerived,
  evaluateDay,
  firstScoredDay,
  isInapplicableSkip,
  weeklyPriorityMessage,
  type WeekScoring,
} from './evaluate';
import { bucketWeeks } from './trends';
import type { DailyLog, Profile } from './types';

/**
 * Advice must rest on what the user planned and on days that are over.
 * The week under test runs Monday 2026-12-14 to Sunday 2026-12-20.
 */
const MON = '2026-12-14';
const TUE = '2026-12-15';
const WED = '2026-12-16';
const THU = '2026-12-17';
const FRI = '2026-12-18';
const SAT = '2026-12-19';
const SUN = '2026-12-20';
const NEXT_MON = '2026-12-21';
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ROUTINE_DAYS = new Set(['Monday', 'Tuesday', 'Thursday', 'Friday']);

function log(date: string, overrides: Partial<DailyLog> = {}): DailyLog {
  return {
    id: `log-${date}`,
    user_id: 'u1',
    log_date: date,
    day_of_week: DAY_NAMES[new Date(`${date}T12:00:00Z`).getUTCDay()],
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
    created_at: `${date}T12:00:00Z`,
    ...overrides,
  };
}

const trained = (date: string) => log(date, { training_done: true });

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: 'u1',
    user_id: 'u1',
    age: 40,
    height_cm: 180,
    weight_lb: 200,
    bodyfat_pct: null,
    goal_bodyfat_pct: null,
    goal_weight_lb: 185,
    training_years: 5,
    training_time: '09:00',
    coaching_flags: [],
    ...overrides,
  };
}

function scoring(today: string, overrides: Partial<WeekScoring> = {}): WeekScoring {
  return { firstDay: MON, today, trainingDays: ROUTINE_DAYS, activeSupplementSlugs: new Set(), ...overrides };
}

const week = (logs: DailyLog[], s: WeekScoring, p: Profile | null = null, prev: DailyLog[] = []) =>
  computeWeeklyDerived(logs, [], prev, null, p, s);
const area = (logs: DailyLog[], key: string, s: WeekScoring, p: Profile | null = null) =>
  computeAreaScores(logs, p, s).find((a) => a.key === key);
const rule = (
  day: DailyLog,
  id: string,
  today: string,
  p: Profile | null = profile(),
  weekly?: ReturnType<typeof week>,
) => evaluateDay(day, weekly, p, today).find((r) => r.rule.id === id)!;

describe('training days come from the weekly routine', () => {
  it('a Monday weigh-in has missed nothing', () => {
    const logs = [log(MON, { weekly_weight_lb: 200 })];
    const weekly = week(logs, scoring(MON));
    expect(weekly.missed_sessions).toBe(0);
    expect(area(logs, 'training', scoring(MON))).toMatchObject({ passed: 0, total: 0, pct: null });
    expect(rule(logs[0], 'training_compliance', MON, null, weekly).status).toBe('skipped');
  });

  it('counts only routine days that are over', () => {
    // Thursday: Monday trained, Tuesday skipped, today still open, Friday ahead.
    const logs = [trained(MON), log(TUE), log(THU)];
    expect(week(logs, scoring(THU)).missed_sessions).toBe(1);
    expect(area(logs, 'training', scoring(THU))).toMatchObject({ passed: 1, total: 2 });
  });

  it('counts a skipped routine day that has no log at all', () => {
    const logs = [trained(MON)];
    expect(week(logs, scoring(NEXT_MON)).missed_sessions).toBe(3);
    expect(area(logs, 'training', scoring(NEXT_MON))).toMatchObject({ passed: 1, total: 4, pct: 25 });
  });

  it('never calls a day off missed', () => {
    const logs = [trained(MON), trained(TUE), log(WED), trained(THU), trained(FRI), log(SAT)];
    const weekly = week(logs, scoring(SUN));
    expect(weekly.missed_sessions).toBe(0);
    expect(rule(logs[2], 'training_compliance', SUN, null, weekly).status).toBe('skipped');
    expect(area(logs, 'training', scoring(SUN))).toMatchObject({ passed: 4, total: 4 });
  });

  it('credits today once today is trained', () => {
    expect(area([trained(MON)], 'training', scoring(MON))).toMatchObject({ passed: 1, total: 1 });
  });

  it('a workout on a day off makes up for a missed one', () => {
    const logs = [trained(MON), trained(TUE), trained(WED), trained(THU), log(FRI)];
    const weekly = week(logs, scoring(SUN));
    expect(weekly.missed_sessions).toBe(0);
    expect(area(logs, 'training', scoring(SUN))).toMatchObject({ passed: 4, total: 4 });
    expect(rule(logs[4], 'training_compliance', SUN, null, weekly).status).toBe('skipped');
  });

  it('one workout on a day off makes up for one missed day, not two', () => {
    const logs = [log(MON), log(TUE), trained(WED), trained(THU), trained(FRI)];
    const weekly = week(logs, scoring(SUN));
    expect(weekly.missed_sessions).toBe(1);
    const statuses = [logs[0], logs[1]].map((l) => rule(l, 'training_compliance', SUN, null, weekly).status);
    expect(statuses).toEqual(['skipped', 'fail']); // The oldest missed day is made up first.
  });

  it('extra workouts never push the score past full', () => {
    const logs = [MON, TUE, WED, THU, FRI, SAT].map(trained);
    expect(area(logs, 'training', scoring(SUN))).toMatchObject({ passed: 4, total: 4 });
  });

  it('a workout on another routine day is not a make-up', () => {
    const logs = [log(MON), trained(TUE)];
    expect(week(logs, scoring(TUE)).missed_sessions).toBe(1);
  });

  it('still reports a missed routine day', () => {
    const logs = [log(MON), log(TUE)];
    const weekly = week(logs, scoring(TUE));
    const result = rule(logs[0], 'training_compliance', TUE, null, weekly);
    expect(result.status).toBe('fail');
    expect(result.message).toContain('Monday');
    expect(weekly.weakest_area).toBe('training');
    expect(weeklyPriorityMessage(weekly)).toMatch(/missed workouts this week: 1\b/i);
  });

  it.each([
    ['unknown', null],
    ['empty', new Set<string>()],
  ])('scores no training when the routine is %s', (_label, trainingDays) => {
    const logs = [log(MON), log(TUE)];
    const s = scoring(SUN, { trainingDays });
    const weekly = week(logs, s);
    expect(area(logs, 'training', s)?.pct).toBeNull();
    expect(weeklyPriorityMessage(weekly)).toBeNull();
    expect(rule(logs[0], 'training_compliance', SUN, null, weekly).status).toBe('skipped');
  });

  it('starts at the first log when the week before is empty, else on Monday', () => {
    const logs = [log(FRI), log(THU)];
    expect(firstScoredDay(MON, logs, [])).toBe(THU);
    expect(firstScoredDay(MON, logs, [log('2026-12-10')])).toBe(MON);
    expect(firstScoredDay(MON, [], [])).toBe(MON);
  });

  it('does not count days before the first scored day', () => {
    expect(week([trained(THU)], scoring(FRI, { firstDay: THU })).missed_sessions).toBe(0);
  });
});

describe('supplements and habits score only for people who use them, on days that are over', () => {
  it('leaves creatine out unless it is active', () => {
    const logs = [log(MON)];
    expect(area(logs, 'creatine', scoring(TUE))).toBeUndefined();
    expect(area(logs, 'creatine', scoring(TUE, { activeSupplementSlugs: null }))).toBeUndefined();
    expect(
      area(logs, 'creatine', scoring(TUE, { activeSupplementSlugs: new Set(['creatine']) })),
    ).toMatchObject({ passed: 0, total: 1 });
  });

  it('a Sunday weigh-in alone is not 0% compliance', () => {
    const logs = [log(SUN, { weekly_weight_lb: 200 })];
    const weekly = week(logs, scoring(SUN, { firstDay: SUN }));
    expect(weekly.weekly_compliance_pct).toBeNull();
    expect(weekly.weakest_area).toBeNull();
    expect(rule(logs[0], 'weekly_compliance_summary', SUN, null, weekly).status).toBe('skipped');
  });

  it('today counts for a habit only once it is done', () => {
    const p = profile({ coaching_flags: ['habit_casein', 'habit_snack_3pm'] });
    const s = scoring(MON, { activeSupplementSlugs: new Set(['creatine']) });
    for (const key of ['casein', '3pm_snack', 'creatine']) {
      expect(area([log(MON)], key, s, p)).toMatchObject({ passed: 0, total: 0 });
    }
    const done = log(MON, { casein_taken: true, snack_3pm_logged: true, creatine_taken: true });
    for (const key of ['casein', '3pm_snack', 'creatine']) {
      expect(area([done], key, s, p)).toMatchObject({ passed: 1, total: 1 });
    }
  });
});

describe('a partly logged day', () => {
  const breakfast = { daily_calories: 400, daily_protein_g: 30, daily_fat_g: 10 };
  const LOW_RULES = ['calories_daily_range', 'protein_daily_target', 'fat_minimum_floor'];

  it.each(LOW_RULES)('does not warn that today is too low: %s', (id) => {
    expect(rule(log(MON, breakfast), id, MON).status).toBe('skipped');
  });

  it.each(LOW_RULES)('warns once the day is over: %s', (id) => {
    expect(rule(log(MON, breakfast), id, TUE).status).toBe('fail');
  });

  it('still says today when calories are already over', () => {
    const result = rule(log(MON, { daily_calories: 4000 }), 'calories_daily_range', MON);
    expect(result.status).toBe('fail');
    expect(result.message).toMatch(/above your range/i);
  });

  it('passes today as soon as the target is met, so old warnings clear', () => {
    const full = log(MON, { daily_calories: 2280, daily_protein_g: 200, daily_fat_g: 60 });
    for (const id of LOW_RULES) expect(rule(full, id, MON).status).toBe('pass');
  });

  it('treats a total cleared today as missing, so its old warning is resolved', () => {
    const cleared = rule(log(MON, { daily_calories: 1800 }), 'protein_daily_target', MON);
    expect(cleared.skipReason).toBe('missing_input');
    expect(isInapplicableSkip(cleared)).toBe(true);
  });

  it('claims no calorie deficit it never measured', () => {
    const { message } = rule(log(MON, breakfast), 'calories_daily_range', TUE);
    expect(message).toMatch(/below your range/i);
    expect(message).not.toMatch(/deficit|muscle loss/i);
  });

  it('does not lower the weekly protein score', () => {
    const logs = [log(MON, { daily_protein_g: 200 }), log(TUE, breakfast)];
    expect(area(logs, 'protein', scoring(TUE), profile())).toMatchObject({ passed: 1, total: 1 });
    expect(area(logs, 'protein', scoring(WED), profile())).toMatchObject({ passed: 1, total: 2 });
  });

  it('does not lower the weekly averages', () => {
    const logs = [log(MON, { daily_calories: 2400, daily_protein_g: 200 }), log(TUE, breakfast)];
    const today = bucketWeeks(logs, [], TUE, 4)[3];
    expect([today.caloriesAvg, today.proteinAvg, today.daysLogged]).toEqual([2400, 200, 2]);
    expect(bucketWeeks(logs, [], WED, 4)[3].caloriesAvg).toBe(1400);
  });
});

describe('weight-loss advice is for people losing weight', () => {
  const before = [log('2026-12-13', { weekly_weight_lb: 200, weekly_waist_inches: 36 })];
  const sunday = (lb: number) => log(SUN, { weekly_weight_lb: lb, weekly_waist_inches: 36 });
  const advice = (id: string, goal: number | null, lb = 200) => {
    const p = profile({ goal_weight_lb: goal });
    return rule(sunday(lb), id, NEXT_MON, p, week([sunday(lb)], scoring(NEXT_MON), p, before));
  };

  it.each(['weekly_weight_change', 'waist_trend_down'])('%s: only with a goal below current weight', (id) => {
    expect(advice(id, 185).status).toBe('fail');
    expect(advice(id, 210).status).toBe('skipped');
    expect(advice(id, 200).status).toBe('skipped');
    expect(advice(id, null).status).toBe('skipped');
  });

  it.each(['weekly_weight_change', 'waist_trend_down'])('%s: never says to eat less near the 1,500 minimum', (id) => {
    const message = (weight_lb: number, goal_weight_lb: number) => {
      const p = profile({ weight_lb, goal_weight_lb });
      const sunday = (d: string) => log(d, { weekly_weight_lb: weight_lb, weekly_waist_inches: 30 });
      const w = week([sunday(SUN)], scoring(NEXT_MON), p, [sunday('2026-12-13')]);
      const result = rule(sunday(SUN), id, NEXT_MON, p, w);
      expect(result.status).toBe('fail');
      expect(result.message).not.toMatch(/[{}]/);
      return result.message;
    };
    const eatLess = /reduce 100|tighten|deficit may need/i;
    // Targets 1,500 (raised), 1,540 (100 less is under the minimum), 1,600 (100 less is allowed).
    for (const [weight, goal] of [[120, 110], [135, 125]]) {
      expect(message(weight, goal)).not.toMatch(eatLess);
      expect(message(weight, goal)).toMatch(/do not cut calories further/i);
    }
    expect(message(140, 130)).toMatch(eatLess);
    expect(message(208, 185)).toMatch(eatLess);
  });

  it('still tells a light person who loses too fast to eat more', () => {
    const p = profile({ weight_lb: 120, goal_weight_lb: 110 });
    const sunday = (d: string, lb: number) => log(d, { weekly_weight_lb: lb });
    const w = week([sunday(SUN, 118)], scoring(NEXT_MON), p, [sunday('2026-12-13', 120)]);
    const { message } = rule(sunday(SUN, 118), 'weekly_weight_change', NEXT_MON, p, w);
    expect(message).toMatch(/Too fast.*Add 150-200/);
    expect(message).not.toMatch(/further|too slow/i);
  });

  it('scores a 120 lb person against 1,500-1,650 calories and 115 g protein', () => {
    const p = profile({ weight_lb: 120, goal_weight_lb: 110 });
    const status = (id: string, values: Partial<DailyLog>) => rule(log(MON, values), id, TUE, p).status;
    expect(status('calories_daily_range', { daily_calories: 1490 })).toBe('fail');
    expect(status('calories_daily_range', { daily_calories: 1500 })).toBe('pass');
    expect(status('calories_daily_range', { daily_calories: 1650 })).toBe('pass');
    expect(status('calories_daily_range', { daily_calories: 1660 })).toBe('fail');
    expect(status('protein_daily_target', { daily_protein_g: 114 })).toBe('fail');
    expect(status('protein_daily_target', { daily_protein_g: 115 })).toBe('pass');
  });

  it('stops once a weigh-in reaches the goal, although the profile weight is older', () => {
    expect(advice('weekly_weight_change', 199, 199).status).toBe('skipped');
  });

  it.each([
    ['energy_level_daily', { energy_score: 1 }],
    ['hunger_level_daily', { hunger_score: 5 }],
    ['calories_daily_range', { daily_calories: 5000 }],
  ])('%s mentions cutting back only when losing', (id, values) => {
    const cutting = /deficit|tighten|diet break/i;
    const message = (goal: number | null) =>
      rule(log(MON, values), id, TUE, profile({ goal_weight_lb: goal })).message;
    expect(message(185)).toMatch(cutting);
    expect(message(210)).not.toMatch(cutting);
    expect(message(null)).not.toMatch(cutting);
    expect(message(210)).not.toMatch(/[{}]/);
  });
});
