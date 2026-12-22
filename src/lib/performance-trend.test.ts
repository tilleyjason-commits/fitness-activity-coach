import { describe, expect, it } from 'vitest';
import { compareLifts, type LoggedSession } from './training-surface';
import { computeWeeklyDerived, EMPTY_WEEKLY, evaluateDay, isInapplicableSkip } from './evaluate';
import type { DailyLog, Profile } from './types';

/** "Performance is dropping" must mean weaker lifts, not fewer reps with more weight. */
const MONDAY = '2026-12-14';
const LAST_WEEK = '2026-12-08';
const THIS_WEEK = '2026-12-15';

type Lift = [weight: number, reps: number, rir?: number | null, setType?: 'working' | 'warmup'];

function session(date: string, lifts: Record<string, Lift[]>, logType?: LoggedSession['exercises'][number]['logType']): LoggedSession {
  return {
    date,
    exercises: Object.entries(lifts).map(([id, sets]) => ({
      exercise: { id },
      ...(logType ? { logType } : {}),
      sets: sets.map(([weight, reps, rir = null, setType = 'working']) => ({
        weight, reps, rir, setType, completed: true,
      })),
    })),
  };
}

const compare = (before: Lift[], now: Lift[]) =>
  compareLifts([session(LAST_WEEK, { row: before }), session(THIS_WEEK, { row: now })], MONDAY);
const HELD = { compared: 1, weaker: 0 };
const WEAKER = { compared: 1, weaker: 1 };
const SKIPPED = { compared: 0, weaker: 0 };

describe('compareLifts', () => {
  it.each<[string, Lift[], Lift[], typeof HELD]>([
    ['heavier for fewer reps is not a drop', [[100, 10, 1]], [[200, 8, 1]], HELD],
    ['a little heavier for fewer reps is not a drop', [[100, 10, 1]], [[110, 7, 1]], HELD],
    ['heavier but far fewer reps is a drop', [[100, 10, 1]], [[105, 3, 1]], WEAKER],
    ['same weight for far fewer reps is a drop', [[100, 10, 1]], [[100, 7, 1]], WEAKER],
    ['lighter for the same reps is a drop', [[100, 10, 1]], [[90, 10, 1]], WEAKER],
    ['one rep fewer is normal variation', [[100, 10, 1]], [[100, 9, 1]], HELD],
    ['lighter for many more reps is not a drop', [[100, 8, 1]], [[90, 13, 1]], HELD],
    ['heavier from a high-rep set cannot be judged a drop', [[50, 25, 1]], [[60, 12, 1]], HELD],
    ['fewer reps left in reserve by choice is not a drop', [[100, 10, 0]], [[100, 7, 3]], HELD],
    ['more reps at the same weight is never a drop', [[100, 10, 4]], [[100, 11, 0]], HELD],
    ['a clearly easy set says nothing about strength', [[100, 10, 1]], [[60, 10, 5]], SKIPPED],
    ['an easy set is skipped when last week has no reserve logged', [[100, 10, null]], [[60, 10, 5]], SKIPPED],
    ['an easy set is skipped beside one without reserve', [[100, 10, 1]], [[60, 10, 5], [50, 10, null]], SKIPPED],
    ['an easy set does not hide a hard set that dropped', [[120, 10, 1]], [[100, 8, 1], [90, 10, 4]], WEAKER],
    ['an easy set that matches last week shows strength', [[100, 10, 1]], [[100, 10, 4], [80, 8, 1]], HELD],
    ['three reps in reserve is still a real set', [[100, 10, 0]], [[80, 10, 3]], WEAKER],
    ['without reserve on both sides only weight and reps count', [[100, 10, 3]], [[100, 9, null]], HELD],
    ['the best set counts, not the average', [[100, 10, 1]], [[100, 10, 1], [70, 8, 1]], HELD],
    ['a lighter back-off set last week does not hide a drop', [[100, 10, 1], [60, 10, 1]], [[100, 7, 1]], WEAKER],
    ['bodyweight sets are left out', [[0, 12, 1]], [[0, 5, 1]], SKIPPED],
    ['a warm-up is not the best set', [[100, 12, null, 'warmup'], [100, 5, 1]], [[100, 5, 1]], HELD],
    ['a warm-up alone is nothing to compare', [[100, 5, 1]], [[60, 10, null, 'warmup']], SKIPPED],
  ])('%s', (_name, before, now, expected) => {
    expect(compare(before, now)).toEqual(expected);
  });

  it('compares only lifts done in both weeks, across all their sessions', () => {
    const result = compareLifts(
      [
        session(LAST_WEEK, { row: [[100, 10, 1]], curl: [[30, 10, 1]] }),
        session('2026-12-14', { row: [[100, 10, 1]], press: [[80, 8, 1]] }),
        session('2026-12-18', { row: [[100, 5, 1]] }),
      ],
      MONDAY,
    );
    expect(result).toEqual(HELD);
  });

  it.each(['reps', 'duration', 'reps_duration'] as const)('leaves out %s exercises, even with a stored weight', (logType) => {
    expect(
      compareLifts(
        [session(LAST_WEEK, { dip: [[50, 10, 1]] }, logType), session(THIS_WEEK, { dip: [[50, 5, 1]] }, logType)],
        MONDAY,
      ),
    ).toEqual(SKIPPED);
  });

  it('ignores unfinished sets', () => {
    const open = session(THIS_WEEK, { row: [[100, 5, 1]] });
    open.exercises[0].sets[0].completed = false;
    expect(compareLifts([session(LAST_WEEK, { row: [[100, 10, 1]] }), open], MONDAY)).toEqual(SKIPPED);
  });
});

describe('the weekly performance advice', () => {
  const sunday = {
    id: 'log', user_id: 'u1', log_date: '2026-12-20', day_of_week: 'Sunday', training_done: false,
    daily_calories: null, daily_protein_g: null, daily_fat_g: null, sleep_quality: null,
    weekly_weight_lb: null, weekly_waist_inches: null, last_caffeine_time: null, caffeine_mg: null,
    bedtime: null, waketime: null, last_screen_time: null, pre_gym_snack_time: null,
    post_gym_meal_time: null, last_deload_date: null,
  } as unknown as DailyLog;
  const profile = (goal: number) => ({ weight_lb: 200, goal_weight_lb: goal }) as Profile;
  const advice = (compared: number, weaker: number, goal = 210) =>
    evaluateDay(
      sunday,
      computeWeeklyDerived([sunday], [], [], { compared, weaker }),
      profile(goal),
      '2026-12-21',
    ).find((r) => r.rule.id === 'performance_trend_weekly')!;

  it('warns when at least half of three or more lifts are weaker', () => {
    const result = advice(4, 2);
    expect(result.status).toBe('fail');
    expect(result.message).toContain('2 of 4 lifts');
    expect(result.message).not.toMatch(/[{}]|2 weeks|all lifts/);
    expect(advice(3, 2).status).toBe('fail');
  });

  it('stays quiet when most lifts held', () => {
    expect(advice(4, 1).status).toBe('pass');
    expect(advice(8, 3).status).toBe('pass');
  });

  it('does not judge fewer than three lifts, and does not clear a stored warning', () => {
    const result = advice(2, 2);
    expect(result.status).toBe('skipped');
    expect(isInapplicableSkip(result)).toBe(false);
  });

  it('mentions the deficit only to people losing weight', () => {
    expect(advice(4, 4, 185).message).toMatch(/deficit/);
    expect(advice(4, 4, 210).message).not.toMatch(/deficit|cal\b/);
  });

  it('is not scored without a comparison', () => {
    expect(computeWeeklyDerived([sunday], []).weekly_performance_trend).toBeNull();
    expect(EMPTY_WEEKLY).toMatchObject({ lifts_compared: null, lifts_weaker: null });
  });

  it('does not tell everyone they are in a deficit when compounds are too close to failure', () => {
    const message = (goal: number) =>
      evaluateDay({ ...sunday, training_done: true, compound_rir: 0 }, undefined, profile(goal), '2026-12-21')
        .find((r) => r.rule.id === 'rir_compliance_compounds')!.message;
    expect(message(185)).toMatch(/in a deficit/i);
    expect(message(210)).not.toMatch(/deficit|[{}]/i);
  });
});
