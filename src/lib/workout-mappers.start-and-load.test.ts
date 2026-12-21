import { describe, expect, it } from 'vitest';
import type { WorkoutSetRow } from '~/lib/types';
import {
  describeLoggedSets,
  mapActiveWorkoutToState,
  summarizeLoggedExercise,
  type LoadedWorkoutData,
} from '~/lib/workout-mappers';

// Production rows: save_workout never writes workout_sets.completed_at, and
// an active workouts row has started_at NULL until completeWorkout runs.
function activeRow(sets: WorkoutSetRow[]): LoadedWorkoutData {
  return {
    workout: {
      id: 'w-1',
      user_id: 'u-1',
      workout_date: '2026-12-21',
      status: 'active',
      started_at: null,
      created_at: '2026-12-21T10:05:00.000Z',
      updated_at: '2026-12-21T10:15:00.000Z',
    },
    exercises: [
      {
        id: 'we-1',
        workout_id: 'w-1',
        exercise_id: 'bench',
        exercise_name: 'Bench Press',
        muscle_group: 'Chest',
        target_sets: 2,
        target_reps: 8,
        target_weight: 185,
        sort_order: 0,
      },
    ],
    sets,
    cardio: [],
  };
}

function setRow(setNumber: number, completed: boolean): WorkoutSetRow {
  return {
    id: `ws-${setNumber}`,
    workout_exercise_id: 'we-1',
    set_number: setNumber,
    reps: 8,
    weight: 185,
    rir: 2,
    completed,
    completed_at: null,
  };
}

describe('mapActiveWorkoutToState start time (cloud restore)', () => {
  it('falls back to the workouts row created_at when the workout has completed sets', () => {
    const state = mapActiveWorkoutToState(activeRow([setRow(1, true), setRow(2, false)]));
    expect(state.startedAt).toBe('2026-12-21T10:05:00.000Z');
  });

  it('leaves startedAt unset when nothing is completed (the row is created at page open)', () => {
    const state = mapActiveWorkoutToState(activeRow([setRow(1, false), setRow(2, false)]));
    expect(state.startedAt).toBeUndefined();
  });
});

describe('formatSetLoad via describeLoggedSets / summarizeLoggedExercise', () => {
  const base = {
    exercise: { id: 'pushup', name: 'Push-up', muscleGroup: 'Chest' },
    targetSets: 1,
    targetReps: 10,
    targetWeight: 0,
  };

  it('omits the weight for bodyweight (reps) log types', () => {
    const lines = describeLoggedSets({
      ...base,
      logType: 'reps',
      sets: [{ reps: 10, weight: 0, rir: null, completed: true }],
    });
    expect(lines[0].detail).toBe('10 reps');
  });

  it('omits the weight when the logged weight is 0', () => {
    const summary = summarizeLoggedExercise({
      ...base,
      sets: [{ reps: 12, weight: 0, rir: null, completed: true }],
    });
    expect(summary).toBe('1 set · best 12 reps');
    expect(summary).not.toMatch(/× 0/);
  });

  it('still shows the weight for loaded sets', () => {
    const lines = describeLoggedSets({
      ...base,
      sets: [{ reps: 8, weight: 135, rir: null, completed: true }],
    });
    expect(lines[0].detail).toBe('8 × 135 lb');
  });
});
