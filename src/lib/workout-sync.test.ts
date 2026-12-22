import { beforeEach, describe, expect, it } from 'vitest';
import {
  getSyncBase,
  hasWorkMissingFrom,
  planRestore,
  setSyncBase,
  workoutContentHash,
  type CloudWorkout,
} from '~/lib/workout-sync';
import type { WorkoutState } from '~/lib/types';

const DEVICE = 'this-device';

function workout(done: number, overrides: Partial<WorkoutState> = {}): WorkoutState {
  return {
    date: '2026-12-21',
    exercises: [
      {
        exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
        targetSets: 3,
        targetReps: 8,
        targetWeight: 185,
        sets: [0, 1, 2].map((index) => ({ reps: 8, weight: 185, rir: null, completed: index < done })),
      },
    ],
    cardioExercises: [],
    sessionId: 's1',
    ...overrides,
  };
}

function cloud(
  done: number,
  version: number,
  overrides: Partial<CloudWorkout> = {},
  meta: Partial<NonNullable<CloudWorkout['cloud']>> = {},
): CloudWorkout {
  return {
    ...workout(done),
    cloud: { version, lastWriter: 'other-device', status: 'active', updatedAt: '2026-12-21T18:00:00Z', ...meta },
    ...overrides,
  };
}

const baseOf = (state: WorkoutState, version: number) => ({ version, hash: workoutContentHash(state) });

function plan(input: Partial<Parameters<typeof planRestore>[0]>) {
  return planRestore({
    cloud: null,
    draft: null,
    own: null,
    base: null,
    deviceId: DEVICE,
    completedToday: false,
    ...input,
  });
}

beforeEach(() => localStorage.clear());

describe('workoutContentHash', () => {
  it('ignores defaults the server fills in and fields it does not store', () => {
    const local = workout(1, {
      startedAt: '2026-12-21T17:00:00Z',
      cardioExercises: [
        {
          equipment: { id: 'bike', name: 'Bike', category: 'Bike', description: 'x' },
          durationMinutes: 10,
          distanceMiles: 0,
          completed: true,
        },
      ],
    });
    const stored: WorkoutState = {
      ...local,
      startedAt: null,
      exercises: local.exercises.map((we) => ({
        ...we,
        logType: 'weight_reps',
        sets: we.sets.map((set) => ({ ...set, setType: 'working' })),
      })),
      cardioExercises: local.cardioExercises.map((ce) => ({ ...ce, completed: false })),
    };
    expect(workoutContentHash(stored)).toBe(workoutContentHash(local));
  });

  it('changes when a set is completed, edited or removed', () => {
    const hashes = [0, 1, 2].map((done) => workoutContentHash(workout(done)));
    const heavier = workout(1);
    heavier.exercises[0].sets[0].weight = 190;
    const shorter = workout(1);
    shorter.exercises[0].sets.pop();
    expect(new Set([...hashes, workoutContentHash(heavier), workoutContentHash(shorter)]).size).toBe(5);
  });
});

describe('hasWorkMissingFrom', () => {
  it('counts repeated identical sets instead of matching one twice', () => {
    expect(hasWorkMissingFrom(workout(2), workout(1))).toBe(true);
    expect(hasWorkMissingFrom(workout(2), workout(2))).toBe(false);
    expect(hasWorkMissingFrom(workout(1), workout(3))).toBe(false);
  });
});

describe('sync base storage', () => {
  it('keeps accounts apart and the newest sessions only', () => {
    for (let i = 0; i < 10; i += 1) setSyncBase('store-a', `s${i}`, { version: i, hash: 'h' });
    expect(JSON.parse(localStorage.getItem('fac-workout-sync-v1:store-a') ?? '[]')).toHaveLength(8);
    expect(getSyncBase('store-a', 's9')).toEqual({ version: 9, hash: 'h' });
    expect(getSyncBase('store-b', 's9')).toBeNull();
  });
});

describe('planRestore', () => {
  it('follows the server when only the other device changed', () => {
    const draft = workout(1);
    const remote = cloud(2, 5);
    expect(plan({ cloud: remote, draft, base: baseOf(draft, 4) })).toEqual({ use: 'cloud', workout: remote });
  });

  it('keeps the draft when only this device changed', () => {
    const draft = workout(2);
    expect(plan({ cloud: cloud(1, 4), draft, base: baseOf(workout(1), 4) })).toMatchObject({
      use: 'draft', workout: draft, clean: false,
    });
    // The other device re-saved the same content, which only raised the version.
    expect(plan({ cloud: cloud(1, 6), draft, base: baseOf(workout(1), 4) })).toMatchObject({
      use: 'draft', workout: draft, clean: false, rebase: { cloud: { version: 6 } },
    });
  });

  it('asks when both changed', () => {
    const draft = workout(2);
    const remote = cloud(3, 5);
    expect(plan({ cloud: remote, draft, base: baseOf(workout(1), 4) })).toMatchObject({
      use: 'ask', conflict: { kind: 'conflict', local: draft, remote },
    });
  });

  it('does not ask about its own save whose reply was lost', () => {
    expect(
      plan({ cloud: cloud(2, 5, {}, { lastWriter: DEVICE }), draft: workout(3), base: baseOf(workout(1), 4) }),
    ).toMatchObject({ use: 'draft', clean: false });
  });

  it('prefers newer sets this device saved over a draft that storage stopped updating', () => {
    const draft = workout(1);
    const remote = cloud(3, 6, {}, { lastWriter: DEVICE });
    expect(plan({ cloud: remote, draft, base: baseOf(draft, 4) })).toEqual({ use: 'cloud', workout: remote });
  });

  it('does not bring back a workout finished elsewhere', () => {
    const own = cloud(3, 6, {}, { status: 'completed' });
    expect(plan({ draft: workout(2), own, base: baseOf(workout(1), 4), completedToday: true })).toEqual({ use: 'none' });
  });

  it('asks before dropping sets a finished workout lacks', () => {
    const own = cloud(1, 6, {}, { status: 'completed' });
    expect(plan({ draft: workout(2), own, base: baseOf(workout(1), 4), completedToday: true })).toMatchObject({
      use: 'ask', conflict: { kind: 'finished' },
    });
  });

  it('asks about an edited workout that was removed elsewhere, but drops an unedited one', () => {
    expect(plan({ draft: workout(2), base: baseOf(workout(1), 4) })).toMatchObject({
      use: 'ask', conflict: { kind: 'gone', remote: null },
    });
    expect(plan({ draft: workout(1), base: baseOf(workout(1), 4) })).toEqual({ use: 'none' });
  });

  it('never lets an untouched auto-loaded routine compete with a real workout', () => {
    const remote = cloud(1, 2, { sessionId: 's2' });
    expect(plan({ cloud: remote, draft: workout(0, { autoSeeded: true }) })).toEqual({ use: 'cloud', workout: remote });
    const seeded = cloud(0, 1, { sessionId: 's2', autoSeeded: true });
    expect(plan({ cloud: seeded, draft: workout(1) })).toMatchObject({ use: 'draft' });
  });

  it('asks when two different workouts were logged for the day', () => {
    const remote = cloud(1, 2, { sessionId: 's2' });
    expect(plan({ cloud: remote, draft: workout(2) })).toMatchObject({ use: 'ask', conflict: { kind: 'conflict', remote } });
  });

  describe('drafts from app versions without ids', () => {
    const legacy = (done: number) => workout(done, { sessionId: undefined });

    it('take over the row the old version wrote', () => {
      const remote = cloud(1, 1, {}, { lastWriter: null });
      expect(plan({ cloud: remote, draft: legacy(2) })).toMatchObject({
        use: 'draft', workout: { sessionId: 's1' }, rebase: remote,
      });
    });

    it('get an id when nothing was saved yet', () => {
      const result = plan({ draft: legacy(2) });
      expect(result).toMatchObject({ use: 'draft', workout: { sessionId: expect.any(String) } });
    });

    it('do not bring back a day that is already finished', () => {
      expect(plan({ draft: legacy(0), completedToday: true })).toEqual({ use: 'none' });
      expect(plan({ draft: legacy(2), completedToday: true })).toMatchObject({
        use: 'ask', conflict: { kind: 'finished', remote: null },
      });
    });

    it('ask when an updated device already changed the workout', () => {
      expect(plan({ cloud: cloud(3, 4), draft: legacy(2) })).toMatchObject({ use: 'ask' });
    });
  });

  it('does not let an empty started-blank draft hide a saved workout or outlive a finished one', () => {
    const empty = workout(0, { exercises: [] });
    const remote = cloud(1, 2);
    expect(plan({ cloud: remote, draft: empty })).toEqual({ use: 'cloud', workout: remote });
    expect(plan({ draft: empty, completedToday: true })).toEqual({ use: 'none' });
    expect(plan({ draft: empty })).toMatchObject({ use: 'draft', workout: empty });
  });
});
