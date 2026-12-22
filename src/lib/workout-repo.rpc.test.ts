import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DailyRoutine, WorkoutState } from '~/lib/types';

/**
 * Replacement writes (workout + routine aggregates) must go through the
 * transactional RPCs (migrations 011 and 029). The client:
 *   - sends no user id (the RPC derives ownership from auth.uid()),
 *   - performs NO client-side delete-then-insert (no destructive fallback),
 *   - surfaces RPC failures as visible, retryable errors.
 */

const rpcMock = vi.fn();
const fromMock = vi.fn();
const getSessionMock = vi.fn();
const setHeaderMock = vi.fn();

function rpcResult(result: { data: unknown; error: { message: string } | null }) {
  const builder = {
    setHeader(...args: unknown[]) {
      setHeaderMock(...args);
      return builder;
    },
    then(
      onFulfilled?: (value: typeof result) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) {
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

vi.mock('~/lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => rpcMock(...args),
    from: (...args: unknown[]) => fromMock(...args),
    auth: {
      getSession: () => getSessionMock(),
    },
  },
  isSupabaseConfigured: true,
}));

const WORKOUT: WorkoutState = {
  date: '2026-07-20',
  exercises: [
    {
      exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
      targetSets: 2,
      targetReps: 8,
      targetWeight: 185,
      sets: [
        { reps: 8, weight: 185, rir: 2, completed: true },
        { reps: 6, weight: 185, rir: 1, completed: false },
      ],
    },
  ],
  cardioExercises: [
    {
      equipment: { id: 'treadmill', name: 'Treadmill', category: 'Machine', description: '' },
      durationMinutes: 20,
      distanceMiles: 1.5,
    },
  ],
};

const ROUTINE: DailyRoutine = {
  day: 'Monday',
  name: 'Push Day',
  exercises: [
    {
      exercise: { id: 'ohp', name: 'Overhead Press', muscleGroup: 'Shoulders' },
      targetSets: 3,
      targetReps: 8,
      targetWeight: 95,
    },
  ],
  cardioExercises: [
    {
      equipment: { id: 'bike', name: 'Stationary Bike', category: 'Machine', description: '' },
      durationMinutes: 15,
      distanceMiles: 3,
    },
  ],
};

describe('saveWorkoutState via sync_workout RPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionMock.mockResolvedValue({
      data: { session: { user: { id: 'owner-a' }, access_token: 'synthetic-access-token' } },
      error: null,
    });
    rpcMock.mockImplementation(() => rpcResult({ data: { outcome: 'saved', version: 1 }, error: null }));
  });

  it('maps the workout state onto the RPC payload without any client-supplied user id', async () => {
    const { saveWorkoutState } = await import('~/lib/workout-repo');
    await saveWorkoutState('owner-a', WORKOUT);

    expect(rpcMock).toHaveBeenCalledTimes(1);
    const [fn, payload] = rpcMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(fn).toBe('sync_workout');
    expect(payload.p_workout_date).toBe('2026-07-20');

    const exercises = payload.p_exercises as Record<string, unknown>[];
    expect(exercises).toHaveLength(1);
    expect(exercises[0]).toMatchObject({
      exercise_id: 'bench-press',
      exercise_name: 'Bench Press',
      muscle_group: 'Chest',
      target_sets: 2,
      target_reps: 8,
      target_weight: 185,
    });
    const sets = exercises[0].sets as Record<string, unknown>[];
    expect(sets).toEqual([
      { set_number: 1, reps: 8, weight: 185, rir: 2, completed: true },
      { set_number: 2, reps: 6, weight: 185, rir: 1, completed: false },
    ]);

    const cardio = payload.p_cardio as Record<string, unknown>[];
    expect(cardio[0]).toMatchObject({
      equipment_id: 'treadmill',
      equipment_name: 'Treadmill',
      equipment_category: 'Machine',
      duration_minutes: 20,
      distance_miles: 1.5,
    });

    // Ownership comes from auth.uid() on the server, never the client.
    expect(JSON.stringify(payload)).not.toMatch(/user_?id/i);
    expect(setHeaderMock).toHaveBeenCalledWith('Authorization', 'Bearer synthetic-access-token');
    // No destructive client-side fallback.
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('strips local-only startedAt and cardio completed fields from the sync_workout RPC payload', async () => {
    const { saveWorkoutState } = await import('~/lib/workout-repo');
    await saveWorkoutState('owner-a', {
      ...WORKOUT,
      startedAt: '2026-07-20T09:00:00.000Z',
      cardioExercises: [{ ...WORKOUT.cardioExercises[0], completed: true }],
    });

    const [, payload] = rpcMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).not.toHaveProperty('startedAt');
    expect(payload).not.toHaveProperty('started_at');
    const cardio = payload.p_cardio as Record<string, unknown>[];
    expect(cardio[0]).not.toHaveProperty('completed');
  });

  it('throws a visible error and performs no table writes when the RPC fails', async () => {
    const { saveWorkoutState } = await import('~/lib/workout-repo');
    rpcMock.mockImplementation(() =>
      rpcResult({
        data: null,
        error: { message: 'function sync_workout() does not exist' },
      }),
    );

    await expect(saveWorkoutState('owner-a', WORKOUT)).rejects.toThrow(/sync_workout/);
    expect(fromMock).not.toHaveBeenCalled();
  });
});

describe('replacing a server copy', () => {
  it('does not remember the replaced version until the save succeeds', async () => {
    const { saveWorkoutState } = await import('~/lib/workout-repo');
    const { getSyncBase } = await import('~/lib/workout-sync');
    vi.clearAllMocks();
    localStorage.clear();
    getSessionMock.mockResolvedValue({
      data: { session: { user: { id: 'owner-r' }, access_token: 'synthetic-access-token' } },
      error: null,
    });
    // The same content was re-saved elsewhere, so only the version moved on.
    const row = {
      id: 's-r', user_id: 'owner-r', workout_date: '2026-07-20', status: 'active', created_at: 'x', updated_at: 'x',
      version: 3, last_writer: 'other', auto_seeded: false, workout_exercises: [], workout_cardio: [],
    };
    const query: Record<string, unknown> = {
      then: (ok: (value: unknown) => unknown) => Promise.resolve({ data: [row], error: null }).then(ok),
    };
    for (const method of ['select', 'eq', 'limit', 'setHeader']) query[method] = () => query;
    fromMock.mockReturnValue(query);
    rpcMock
      .mockImplementationOnce(() => rpcResult({ data: { outcome: 'conflict', version: 3, session_id: 's-r' }, error: null }))
      .mockImplementationOnce(() => rpcResult({ data: null, error: { message: 'Failed to fetch' } }));

    const remote = {
      date: '2026-07-20', exercises: [], cardioExercises: [], sessionId: 's-r',
      cloud: { version: 2, lastWriter: 'other', status: 'active' as const, updatedAt: 'x' },
    };
    await expect(saveWorkoutState('owner-r', { ...WORKOUT, sessionId: 's-r' }, remote)).rejects.toThrow(/fetch/);
    const versions = rpcMock.mock.calls.map((call) => (call[1] as { p_base_version: number }).p_base_version);
    expect(versions).toEqual([2, 3]);
    expect(getSyncBase('owner-r', 's-r')).toBeNull();
  });
});

describe('saveRoutine via save_routine RPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rpcMock.mockResolvedValue({ data: 'routine-uuid', error: null });
  });

  it('maps the routine onto the RPC payload (strength then cardio, ordered)', async () => {
    const { saveRoutine } = await import('~/lib/workout-repo');
    await saveRoutine(ROUTINE);

    const [fn, payload] = rpcMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(fn).toBe('save_routine');
    expect(payload.p_day_of_week).toBe('Monday');
    expect(payload.p_name).toBe('Push Day');

    const items = payload.p_items as Record<string, unknown>[];
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ item_type: 'strength', exercise_id: 'ohp', sort_order: 0 });
    expect(items[0]).not.toHaveProperty('set_targets');
    expect(items[1]).toMatchObject({ item_type: 'cardio', cardio_equipment_id: 'bike', sort_order: 1 });
    expect(items[1]).not.toHaveProperty('set_targets');

    expect(JSON.stringify(payload)).not.toMatch(/user_?id/i);
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('throws a visible error when the RPC fails instead of falling back to delete-then-insert', async () => {
    const { saveRoutine } = await import('~/lib/workout-repo');
    rpcMock.mockResolvedValue({ data: null, error: { message: 'permission denied' } });

    await expect(saveRoutine(ROUTINE)).rejects.toThrow(/permission denied/);
    expect(fromMock).not.toHaveBeenCalled();
  });
});

describe('getCompletedWorkoutsBetween', () => {
  it('reads finished workouts of the date range with their sets', async () => {
    const calls: unknown[][] = [];
    const row = {
      id: 'w1', user_id: 'user-1', workout_date: '2026-12-15', status: 'completed', started_at: null,
      created_at: '2026-12-15T12:00:00Z', updated_at: '2026-12-15T13:00:00Z', version: 1, last_writer: null,
      auto_seeded: false, workout_cardio: [],
      workout_exercises: [{
        id: 'e1', workout_id: 'w1', exercise_id: 'row', exercise_name: 'Row', muscle_group: 'Back',
        target_sets: 1, target_reps: 8, target_weight: 100, sort_order: 0, log_type: 'weight_reps',
        workout_sets: [{
          id: 's1', workout_exercise_id: 'e1', set_number: 1, reps: 8, weight: 100, rir: 2,
          completed: true, completed_at: null, set_type: 'working',
        }],
      }],
    };
    const builder: Record<string, unknown> = {
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [row], error: null }).then(resolve),
    };
    for (const name of ['select', 'eq', 'gte', 'lte']) {
      builder[name] = (...args: unknown[]) => {
        if (name !== 'select') calls.push([name, ...args]);
        return builder;
      };
    }
    fromMock.mockReturnValue(builder);
    const { getCompletedWorkoutsBetween } = await import('./workout-repo');
    const [workout] = await getCompletedWorkoutsBetween('user-1', '2026-12-08', '2026-12-20');
    expect(calls).toEqual([
      ['eq', 'user_id', 'user-1'],
      ['eq', 'status', 'completed'],
      ['gte', 'workout_date', '2026-12-08'],
      ['lte', 'workout_date', '2026-12-20'],
    ]);
    expect(workout.date).toBe('2026-12-15');
    expect(workout.exercises[0].exercise.id).toBe('row');
    expect(workout.exercises[0].sets[0]).toMatchObject({ reps: 8, weight: 100, rir: 2, completed: true });
  });
});
