import { describe, expect, it } from 'vitest';
import {
  calorieMinimumNote,
  DEFAULT_TARGETS,
  getMealSlotTimes,
  resolveMealTiming,
  resolveTargets,
} from '~/lib/constants';
import type { Profile } from '~/lib/types';

const baseProfile = (overrides: Partial<Profile> = {}): Profile => ({
  id: 'u1',
  user_id: 'u1',
  age: 40,
  height_cm: 175,
  weight_lb: 190,
  bodyfat_pct: 22,
  goal_bodyfat_pct: 15,
  goal_weight_lb: 175,
  training_years: 3,
  training_time: '06:30:00',
  ...overrides,
});

describe('resolveTargets', () => {
  it('falls back to default athlete targets when profile is null', () => {
    expect(resolveTargets(null)).toEqual(DEFAULT_TARGETS);
  });

  it('scales calorie and protein bands from profile weight and goals', () => {
    const targets = resolveTargets(baseProfile({ weight_lb: 200, goal_weight_lb: 180 }));
    // Protein ~1.0 g/lb bodyweight, calories leaner when goal < current.
    expect(targets.proteinG).toBeGreaterThanOrEqual(180);
    expect(targets.proteinMinG).toBeLessThanOrEqual(targets.proteinG);
    expect(targets.proteinMaxG).toBeGreaterThanOrEqual(targets.proteinG);
    expect(targets.caloriesMin).toBeLessThan(targets.calories);
    expect(targets.caloriesMax).toBeGreaterThan(targets.calories);
  });

  it.each([
    // weight, goal, calories, low end of the range
    [120, 110, 1500, 1500],
    [135, 125, 1540, 1500],
    [150, 140, 1720, 1570],
    [165, 150, 1860, 1710],
    [208, 185, 2312, 2162],
    [320, 250, 3200, 3050],
  ])('gives a %i lb person aiming for %i lb %i calories', (weight_lb, goal_weight_lb, calories, low) => {
    const targets = resolveTargets(baseProfile({ weight_lb, goal_weight_lb }));
    expect(targets.calories).toBe(calories);
    expect(targets.caloriesMin).toBe(low);
    expect(targets.caloriesMax).toBe(calories + 150);
  });

  it('never sets a target or a range below 1,500 calories', () => {
    for (let weight_lb = 70; weight_lb <= 700; weight_lb += 5) {
      for (const goal_weight_lb of [null, 70, weight_lb, weight_lb + 30]) {
        const targets = resolveTargets(baseProfile({ weight_lb, goal_weight_lb }));
        expect(targets.caloriesMin).toBeGreaterThanOrEqual(1500);
        expect(targets.calories).toBeGreaterThanOrEqual(targets.caloriesMin);
      }
    }
  });

  it.each([
    [110, 1500],
    [130, 1560],
    [200, 2400],
    [260, 3120],
  ])('treats a missing or zero goal at %i lb as keeping weight', (weight_lb, calories) => {
    for (const goal_weight_lb of [null, 0, weight_lb]) {
      expect(resolveTargets(baseProfile({ weight_lb, goal_weight_lb })).calories).toBe(calories);
    }
  });

  it('adds up to 250 calories for a higher goal', () => {
    const calories = (goal_weight_lb: number) => resolveTargets(baseProfile({ weight_lb: 200, goal_weight_lb })).calories;
    expect(calories(215)).toBe(2520);
    expect(calories(260)).toBe(2650);
  });

  it('keeps the default targets without a usable weight', () => {
    for (const weight_lb of [null, 0]) {
      expect(resolveTargets(baseProfile({ weight_lb })).calories).toBe(DEFAULT_TARGETS.calories);
      expect(resolveTargets(baseProfile({ weight_lb })).proteinG).toBe(DEFAULT_TARGETS.proteinG);
    }
  });

  it('sets protein at 1 g per lb for light people and keeps the 220 g cap', () => {
    const protein = (weight_lb: number) => resolveTargets(baseProfile({ weight_lb })).proteinG;
    expect(protein(105)).toBe(105);
    expect(protein(120)).toBe(120);
    expect(protein(280)).toBe(220);
  });

  it('keeps the macros adding up to the calories at the minimum', () => {
    const t = resolveTargets(baseProfile({ weight_lb: 120, goal_weight_lb: 110 }));
    expect(Math.abs(t.proteinG * 4 + t.carbsG * 4 + t.fatG * 9 - t.calories)).toBeLessThanOrEqual(4);
  });
});

describe('calorieMinimumNote', () => {
  const note = (weight_lb: number | null, goal_weight_lb: number | null) =>
    calorieMinimumNote(baseProfile({ weight_lb, goal_weight_lb }));

  it('explains the minimum, and that loss may be slow, only when it raised the target', () => {
    expect(note(120, 110)).toMatch(/1,500/);
    expect(note(120, 110)).toMatch(/weight loss may be slow/i);
    expect(note(135, 125)).toBeNull();
    expect(note(150, 140)).toBeNull();
    expect(note(208, 185)).toBeNull();
  });

  it('does not talk about weight loss without a lower goal', () => {
    for (const goal of [null, 0, 110, 118]) {
      expect(note(110, goal)).toMatch(/1,500/);
      expect(note(110, goal)).not.toMatch(/loss/i);
    }
  });

  it('is silent when the estimate equals the minimum or the weight is unknown', () => {
    expect(note(125, 125)).toBeNull();
    // 1,499.6 rounds up to the minimum; 1,499.2 does not.
    expect(note(125.1, 124.9)).toBeNull();
    expect(note(125.2, 124.8)).toMatch(/1,500/);
    expect(note(0, 110)).toBeNull();
    expect(note(null, null)).toBeNull();
    expect(calorieMinimumNote(null)).toBeNull();
  });
});

describe('resolveMealTiming', () => {
  it('anchors pre/post gym slots to the profile training time', () => {
    const timing = resolveMealTiming(baseProfile({ training_time: '11:00:00' }));
    expect(timing.training).toBe('11:00');
    expect(timing.preGymSnack).toBe('10:15');
    expect(timing.postGymMeal).toBe('12:15');
    // Caffeine stays ~8h before default bedtime (22:00).
    expect(timing.caffeineCutoff).toBe('14:00');
  });

  it('shifts pre/post gym for evening trainees', () => {
    const timing = resolveMealTiming(baseProfile({ training_time: '17:00:00' }));
    expect(timing.training).toBe('17:00');
    expect(timing.preGymSnack).toBe('16:15');
    expect(timing.postGymMeal).toBe('18:15');
  });

  it('rebuilds meal slot hints from resolved timing', () => {
    const timing = resolveMealTiming(baseProfile({ training_time: '07:00:00' }));
    const slots = getMealSlotTimes(timing);
    expect(slots.pre_workout_snack.start).toBe(timing.preGymSnack);
    expect(slots.pre_workout_snack.hint).toContain(timing.training);
    expect(slots.post_gym.start).toBe(timing.postGymMeal);
  });
});
