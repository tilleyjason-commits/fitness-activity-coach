import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getRecentMeals } from '~/lib/db';
import { listCustomExercises, listMeasurements, listPhotos, listPlans } from '~/lib/plan-repo';

type Row = Record<string, unknown>;

const tables = vi.hoisted(() => ({ rows: {} as Record<string, Record<string, unknown>[]> }));

/** Applies filters for real, as if the row policies were missing. */
vi.mock('~/lib/supabase', () => {
  const read = (row: Row, path: string) =>
    path.split('.').reduce<unknown>((value, key) => (value as Row | undefined)?.[key], row);
  const query = (rows: Row[]) => {
    const builder = {
      select: () => builder,
      order: () => builder,
      eq: (path: string, value: unknown) => query(rows.filter((row) => read(row, path) === value)),
      in: (path: string, values: unknown[]) => query(rows.filter((row) => values.includes(read(row, path)))),
      limit: (count: number) => query(rows.slice(0, count)),
      then: (resolve: (result: { data: Row[]; error: null }) => unknown) =>
        Promise.resolve({ data: rows, error: null }).then(resolve),
    };
    return builder;
  };
  return {
    isSupabaseConfigured: true,
    supabase: {
      from: (table: string) => query(tables.rows[table] ?? []),
      storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'signed' } }) }) },
    },
  };
});

beforeEach(() => {
  const mineAndTheirs = [
    { id: 'theirs', user_id: 'other' },
    { id: 'mine', user_id: 'me' },
  ];
  tables.rows = {
    training_plans: mineAndTheirs,
    custom_exercises: mineAndTheirs,
    body_measurements: mineAndTheirs,
    progress_photos: mineAndTheirs,
    meal_logs: [
      { id: 'theirs', meal_slot: 'lunch', daily_logs: { user_id: 'other' } },
      { id: 'mine', meal_slot: 'lunch', daily_logs: { user_id: 'me' } },
    ],
    meal_foods: [
      { id: 'food-theirs', meal_log_id: 'theirs' },
      { id: 'food-mine', meal_log_id: 'mine' },
    ],
  };
});

describe('list reads name their owner instead of relying on row policies alone', () => {
  it.each([
    ['plans', listPlans],
    ['custom exercises', listCustomExercises],
    ['measurements', listMeasurements],
    ['photos', listPhotos],
  ] as const)('%s', async (_name, list) => {
    const rows: { id: string }[] = await list('me');
    expect(rows.map((row) => row.id)).toEqual(['mine']);
  });

  it('recent meals, without the joined owner in the result', async () => {
    const meals = await getRecentMeals('me');
    expect(meals.map((meal) => meal.log.id)).toEqual(['mine']);
    expect(meals[0].foods.map((food) => food.id)).toEqual(['food-mine']);
    expect(meals[0].log).not.toHaveProperty('daily_logs');
  });
});
