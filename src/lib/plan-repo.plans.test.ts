import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlan, PlanChangedError, savePlan, type TrainingPlan } from './plan-repo';

const REST_CAP = 1000;
const api = vi.hoisted(() => ({
  plan: null as null | Record<string, unknown>,
  readError: null as null | { message: string },
  rpc: vi.fn(),
}));

/** Like the hosted API: every list, nested or not, stops at 1000 rows. */
function capped(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice(0, REST_CAP).map(capped);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capped(item)]));
  }
  return value;
}

vi.mock('./supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => api.rpc(...args),
    from: (table: string) => {
      const plan = api.plan as { plan_days: { id: string; plan_exercises: { id: string; plan_sets: object[] }[] }[] } | null;
      const days = plan?.plan_days ?? [];
      const exercises = days.flatMap((day) => day.plan_exercises.map((item) => ({ ...item, plan_day_id: day.id })));
      const sets = exercises.flatMap((item) => item.plan_sets.map((set) => ({ ...set, plan_exercise_id: item.id })));
      const rows = { training_plans: plan, plan_days: days, plan_exercises: exercises, plan_sets: sets }[table];
      const result = () => ({ data: api.readError ? null : capped(rows), error: api.readError });
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        order: () => query,
        single: async () => result(),
        maybeSingle: async () => result(),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve),
      };
      return query;
    },
  },
}));

function serverPlan(weeks: number, days: number, exercises: number, sets: number) {
  return {
    id: 'p1',
    name: 'Block',
    focus: 'sport',
    level: 'advanced',
    description: '',
    week_count: weeks,
    current_week: 1,
    active: true,
    updated_at: 'v1',
    plan_days: Array.from({ length: weeks * days }, (_, d) => ({
      id: `d${d}`,
      week_index: 1 + Math.floor(d / days),
      day_index: d % days,
      weekday: null,
      name: `Day ${d}`,
      rest_day: false,
      plan_exercises: Array.from({ length: exercises }, (_, e) => ({
        id: `d${d}e${e}`,
        exercise_id: `x${e}`,
        exercise_name: `Lift ${e}`,
        muscle_group: 'Chest',
        equipment: 'Other',
        log_type: 'weight_reps',
        rest_seconds: 90,
        superset_group: null,
        notes: '',
        sort_order: e,
        plan_sets: Array.from({ length: sets }, (_, s) => ({
          set_index: s + 1,
          set_type: 'working',
          reps: 8,
          weight: 100 + s,
          duration_seconds: null,
          rest_seconds: null,
        })),
      })),
    })),
  };
}

const sent = () => api.rpc.mock.calls[0][1].p_plan as { active: boolean; days: { exercises: { sets: unknown[] }[] }[] };

beforeEach(() => {
  api.plan = serverPlan(1, 2, 2, 2);
  api.readError = null;
  api.rpc.mockReset().mockResolvedValue({ data: 'p1', error: null });
});

describe('getPlan', () => {
  it('keeps every set of a plan above the 1000-row limit through a save', async () => {
    api.plan = serverPlan(12, 5, 6, 4);
    await savePlan(await getPlan('p1'));
    const count = sent().days.flatMap((day) => day.exercises).reduce((sum, item) => sum + item.sets.length, 0);
    expect(count).toBe(1440);
  });

  it('puts days, exercises and sets in order', async () => {
    const plan = api.plan as ReturnType<typeof serverPlan>;
    plan.plan_days.reverse();
    plan.plan_days.forEach((day) => {
      day.plan_exercises.reverse();
      day.plan_exercises.forEach((item) => item.plan_sets.reverse());
    });
    const loaded = await getPlan('p1');
    expect(loaded.days.map((day) => day.dayIndex)).toEqual([0, 1]);
    expect(loaded.days[0].exercises.map((item) => item.exerciseId)).toEqual(['x0', 'x1']);
    expect(loaded.days[0].exercises[0].sets.map((set) => set.setIndex)).toEqual([1, 2]);
  });
});

describe('savePlan', () => {
  it('refuses to overwrite a plan that changed since it was opened', async () => {
    const plan = await getPlan('p1');
    api.plan = { ...api.plan, updated_at: 'v2' };
    await expect(savePlan(plan)).rejects.toBeInstanceOf(PlanChangedError);
    expect(api.rpc).not.toHaveBeenCalled();
    await savePlan(plan, { overwrite: true });
    expect(api.rpc).toHaveBeenCalledTimes(1);
  });

  it('asks rather than overwrites when the opened version is unknown', async () => {
    const plan = { ...(await getPlan('p1')), updatedAt: null };
    await expect(savePlan(plan)).rejects.toBeInstanceOf(PlanChangedError);
    expect(api.rpc).not.toHaveBeenCalled();
  });

  it('never activates or deactivates a plan as a side effect', async () => {
    const plan = await getPlan('p1');
    api.plan = { ...api.plan, active: false, updated_at: 'v2' };
    await savePlan(plan, { overwrite: true });
    expect(sent().active).toBe(false);
  });

  it('does not save when the current version cannot be read', async () => {
    const plan = await getPlan('p1');
    api.readError = { message: 'Failed to fetch' };
    await expect(savePlan(plan)).rejects.toThrow('Failed to fetch');
    expect(api.rpc).not.toHaveBeenCalled();
  });

  it('creates a new plan without a version check', async () => {
    const plan: TrainingPlan = { ...(await getPlan('p1')), id: '', active: false, updatedAt: null };
    api.readError = { message: 'must not be read' };
    await expect(savePlan(plan)).resolves.toBe('p1');
  });
});
