import { describe, expect, it } from 'vitest';
import { fillWeightsFromHistory } from './workout-mappers';
import type { WorkoutExercise, WorkoutHistoryEntry, WorkoutState } from './types';

type SetTuple = [reps: number, weight: number, setType?: 'working' | 'warmup', completed?: boolean];

function lift(id: string, sets: SetTuple[], overrides: Partial<WorkoutExercise> = {}): WorkoutExercise {
  return {
    exercise: { id, name: id, muscleGroup: 'Chest' },
    targetSets: sets.length,
    targetReps: sets[0][0],
    targetWeight: sets[0][1],
    logType: 'weight_reps',
    sets: sets.map(([reps, weight, setType = 'working', completed = false]) => ({ reps, weight, rir: null, completed, setType })),
    ...overrides,
  };
}

const done = (sets: SetTuple[]): SetTuple[] => sets.map(([reps, weight, type]) => [reps, weight, type, true]);

function past(date: string, ...exercises: WorkoutExercise[]): WorkoutHistoryEntry {
  return {
    id: date,
    date,
    loggedAt: `${date}T12:00:00Z`,
    exercises: exercises.map((item) => ({ ...item, sets: item.sets.map((set) => ({ ...set, rir: 1 })) })),
    cardioExercises: [],
    totalSets: 0,
    completedSets: 0,
    totalCardioMinutes: 0,
    totalCardioMiles: 0,
  };
}

const workout = (...exercises: WorkoutExercise[]): WorkoutState => ({ date: '2026-12-21', exercises, cardioExercises: [] });
const sets = (state: WorkoutState, index = 0) => state.exercises[index].sets.map((set) => [set.reps, set.weight]);

describe('fillWeightsFromHistory', () => {
  it('fills missing weights set by set and keeps the planned reps', () => {
    const history = [past('2026-12-14', lift('bench', done([[5, 45, 'warmup'], [10, 100], [9, 110], [7, 120]])))];
    const next = fillWeightsFromHistory(workout(lift('bench', [[12, 0], [10, 0], [8, 0]])), history);
    expect(sets(next)).toEqual([[12, 100], [10, 110], [8, 120]]);
    expect(next.exercises[0].targetWeight).toBe(100);
    expect(next.exercises[0].sets.every((set) => set.rir === null && !set.completed)).toBe(true);
  });

  it('keeps weights the plan sets and leaves warm-ups alone', () => {
    const history = [past('2026-12-14', lift('bench', done([[8, 150], [8, 155]])))];
    const planned = lift('bench', [[5, 0, 'warmup'], [8, 185], [8, 0]], { targetWeight: 185 });
    const next = fillWeightsFromHistory(workout(planned), history);
    expect(sets(next)).toEqual([[5, 0], [8, 185], [8, 155]]);
    expect(next.exercises[0].targetWeight).toBe(185);
  });

  it('does not borrow a weight for a set that was not done last time', () => {
    const history = [past('2026-12-14', lift('bench', done([[8, 100]])))];
    expect(sets(fillWeightsFromHistory(workout(lift('bench', [[8, 0], [8, 0]])), history))).toEqual([[8, 100], [8, 0]]);
  });

  it('uses the newest earlier session and matches repeated copies', () => {
    const history = [
      past('2026-12-21', lift('bench', done([[8, 999]]))),
      past('2026-12-18', lift('bench', done([[5, 200]])), lift('bench', done([[12, 95]]))),
      past('2026-12-11', lift('bench', done([[5, 180]]))),
    ];
    const next = fillWeightsFromHistory(workout(lift('bench', [[5, 0]]), lift('bench', [[12, 0]])), history);
    expect([sets(next, 0), sets(next, 1)]).toEqual([[[5, 200]], [[12, 95]]]);
  });

  it('returns the same workout when there is nothing to fill', () => {
    const history = [past('2026-12-14', lift('bench', done([[8, 0]])), lift('plank', done([[8, 20]])))];
    const untouched = workout(lift('bench', [[8, 0]]), lift('row', [[8, 0]]), lift('plank', [[8, 0]], { logType: 'duration' }));
    expect(fillWeightsFromHistory(untouched, history)).toBe(untouched);
  });
});
