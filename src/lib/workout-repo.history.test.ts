import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkoutHistory } from './workout-repo';

type Row = Record<string, unknown> & { id: string };
type Workout = Row & { workout_date: string; workout_exercises: (Row & { workout_sets: Row[] })[]; workout_cardio: Row[] };

const REST_CAP = 1000;
const api = vi.hoisted(() => ({
  workouts: [] as unknown[],
  requests: [] as { table: string; ids: number }[],
  failFrom: null as number | null,
  afterRequest: null as null | (() => void),
}));

/** Like the hosted API: filters, orders and ranges apply, and every list stops at 1000 rows. */
function capped(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, REST_CAP).map(capped);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capped(item)]));
  }
  return value;
}

vi.mock('./supabase', () => ({
  supabase: {
    from: (table: string) => {
      const workouts = api.workouts as Workout[];
      const exercises = workouts.flatMap((w) => w.workout_exercises.map((e) => ({ ...e, workout_id: w.id })));
      let rows: Row[] = ({
        workouts,
        workout_exercises: exercises,
        workout_sets: exercises.flatMap((e) => e.workout_sets.map((s) => ({ ...s, workout_exercise_id: e.id }))),
        workout_cardio: workouts.flatMap((w) => w.workout_cardio.map((c) => ({ ...c, workout_id: w.id }))),
      } as Record<string, Row[]>)[table];
      const orders: { column: string; up: boolean }[] = [];
      const request = { table, ids: 0 };
      let from = 0;
      let to = Infinity;
      const query = {
        select: () => query,
        eq: (column: string, value: unknown) => {
          rows = rows.filter((row) => row[column] === value);
          return query;
        },
        in: (column: string, ids: unknown[]) => {
          request.ids = ids.length;
          const wanted = new Set(ids);
          rows = rows.filter((row) => wanted.has(row[column]));
          return query;
        },
        order: (column: string, options?: { ascending?: boolean }) => {
          orders.push({ column, up: options?.ascending ?? true });
          return query;
        },
        range: (first: number, last: number) => {
          from = first;
          to = last + 1;
          return query;
        },
        then: (resolve: (value: unknown) => unknown) => {
          api.requests.push(request);
          if (api.failFrom !== null && from >= api.failFrom) {
            return Promise.resolve({ data: null, error: { message: 'page failed' } }).then(resolve);
          }
          const sorted = [...rows].sort((a, b) => {
            for (const { column, up } of orders) {
              const [x, y] = [a[column] as string | number, b[column] as string | number];
              if (x !== y) return x < y === up ? -1 : 1;
            }
            return 0;
          });
          const data = capped(sorted.slice(from, to));
          const hook = api.afterRequest;
          api.afterRequest = null;
          hook?.();
          return Promise.resolve({ data, error: null }).then(resolve);
        },
      };
      return query;
    },
  },
}));

const day = (n: number) => new Date(Date.UTC(2020, 0, 1 + n)).toISOString().slice(0, 10);

function workout(n: number, exercises = 1, sets = 1, overrides: Partial<Workout> = {}): Workout {
  const id = `w${String(n).padStart(5, '0')}`;
  return {
    id,
    user_id: 'user-1',
    workout_date: day(n),
    status: 'completed',
    started_at: null,
    created_at: `${day(n)}T12:00:00Z`,
    updated_at: `${day(n)}T13:00:00Z`,
    workout_cardio: [],
    // Children arrive in no particular order.
    workout_exercises: Array.from({ length: exercises }, (_, e) => ({
      id: `${id}e${e}`,
      exercise_id: `x${e}`,
      exercise_name: `Lift ${e}`,
      muscle_group: 'Back',
      target_sets: sets,
      target_reps: 8,
      target_weight: 100,
      sort_order: e,
      workout_sets: Array.from({ length: sets }, (_, s) => ({
        id: `${id}e${e}s${s}`,
        workout_exercise_id: `${id}e${e}`,
        set_number: s + 1,
        reps: 8,
        weight: 100 + s,
        rir: 2,
        completed: true,
        set_type: 'working',
      })).reverse(),
    })).reverse(),
    ...overrides,
  };
}
const many = (count: number, exercises = 1, sets = 1) =>
  Array.from({ length: count }, (_, n) => workout(n, exercises, sets));

beforeEach(() => {
  Object.assign(api, { workouts: [], requests: [], failFrom: null, afterRequest: null });
});

describe('getWorkoutHistory', () => {
  it('keeps every set past 1000', async () => {
    api.workouts = many(40, 6, 6); // 1440 sets
    const history = await getWorkoutHistory('user-1');
    const sets = history.flatMap((entry) => entry.exercises.flatMap((exercise) => exercise.sets));
    expect(sets).toHaveLength(1440);
    expect(history.every((entry) => entry.completedSets === 36)).toBe(true);
    // The cap used to drop the last sets of every exercise.
    expect(history.at(-1)!.exercises[5].sets.map((set) => set.weight)).toEqual([100, 101, 102, 103, 104, 105]);
  });

  it('keeps every exercise past 1000', async () => {
    api.workouts = many(150, 8, 1);
    const history = await getWorkoutHistory('user-1');
    expect(history.flatMap((entry) => entry.exercises)).toHaveLength(1200);
  });

  it('never sends a list of ids, which would outgrow the address', async () => {
    api.workouts = many(40, 6, 6);
    await getWorkoutHistory('user-1');
    expect(Math.max(...api.requests.map((request) => request.ids))).toBe(0);
    expect(api.requests).toHaveLength(1);
  });

  it.each([199, 200, 201, 400, 1050])('returns all of %i workouts once, newest first', async (count) => {
    api.workouts = many(count);
    const dates = (await getWorkoutHistory('user-1')).map((entry) => entry.date);
    expect(dates).toEqual(Array.from({ length: count }, (_, n) => day(count - 1 - n)));
  });

  it('does not repeat a workout when one is finished between two pages', async () => {
    api.workouts = many(300);
    api.afterRequest = () => api.workouts.push(workout(300));
    const ids = (await getWorkoutHistory('user-1')).map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(300);
  });

  it('fails as a whole when a later page fails', async () => {
    api.workouts = many(300);
    api.failFrom = 200;
    await expect(getWorkoutHistory('user-1')).rejects.toThrow('page failed');
  });

  it('puts the later of two workouts on one day first', async () => {
    // Ids that sort the other way, so only the time can decide.
    api.workouts = [
      workout(1, 1, 1, { id: 'a-late', created_at: '2020-01-02T18:00:00Z' }),
      workout(1, 1, 1, { id: 'b-early', created_at: '2020-01-02T08:00:00Z' }),
    ].reverse();
    expect((await getWorkoutHistory('user-1')).map((entry) => entry.id)).toEqual(['a-late', 'b-early']);
  });

  it('puts exercises, sets and cardio in their saved order', async () => {
    const cardio = (id: string, sort_order: number) => ({
      id, equipment_id: id, equipment_name: id, equipment_category: 'Cardio', duration_minutes: 10, distance_miles: 1, sort_order,
    });
    api.workouts = [workout(1, 3, 3, { workout_cardio: [cardio('bike', 1), cardio('treadmill', 0)] })];
    const [entry] = await getWorkoutHistory('user-1');
    expect(entry.exercises.map((exercise) => exercise.exercise.id)).toEqual(['x0', 'x1', 'x2']);
    expect(entry.exercises[0].sets.map((set) => set.weight)).toEqual([100, 101, 102]);
    expect(entry.cardioExercises.map((item) => item.equipment.id)).toEqual(['treadmill', 'bike']);
    expect(entry).toMatchObject({ date: day(1), loggedAt: `${day(1)}T13:00:00Z`, totalSets: 9, totalCardioMinutes: 20 });
  });

  it('leaves out open workouts and other users', async () => {
    api.workouts = [workout(1), workout(2, 1, 1, { status: 'active' }), workout(3, 1, 1, { user_id: 'user-2' })];
    expect((await getWorkoutHistory('user-1')).map((entry) => entry.date)).toEqual([day(1)]);
  });

  it('is empty for a new user', async () => {
    expect(await getWorkoutHistory('user-1')).toEqual([]);
  });
});
