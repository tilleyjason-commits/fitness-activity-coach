import { beforeEach, describe, expect, it, vi } from 'vitest';
import { persistWorkoutDraft, readWorkoutDraft } from './workout-draft';
import { startWorkoutSession, WorkoutInProgressError } from './workout-start';
import type { WorkoutState } from './types';
import type { CloudWorkout } from './workout-sync';

const save = vi.hoisted(() => vi.fn());
vi.mock('./workout-repo', () => ({ saveWorkoutState: save }));

const USER = 'user-1';
const YESTERDAY = '2026-12-21';
const TODAY = '2026-12-22';

function workout(date: string, name: string, completed: boolean, sessionId?: string): WorkoutState {
  return {
    date,
    sessionId,
    cardioExercises: [],
    exercises: [{
      exercise: { id: name, name, muscleGroup: 'Chest' },
      targetSets: 1,
      targetReps: 8,
      targetWeight: 100,
      sets: [{ reps: 8, weight: 100, rir: null, completed }],
    }],
  };
}
const inProgress = (date: string, sessionId: string): CloudWorkout => workout(date, 'Row', true, sessionId);

beforeEach(() => {
  localStorage.clear();
  save.mockReset().mockResolvedValue(undefined);
});

describe('startWorkoutSession after the user agreed to replace a workout', () => {
  it('replaces that workout on the same day', async () => {
    const current = inProgress(TODAY, 'running');
    await startWorkoutSession(USER, workout(TODAY, 'Bench', false), null, current);
    expect(save).toHaveBeenCalledWith(USER, expect.objectContaining({ date: TODAY, sessionId: 'running' }), current);
  });

  it('starts a separate workout when midnight passed before the answer', async () => {
    await startWorkoutSession(USER, workout(TODAY, 'Bench', false), null, inProgress(YESTERDAY, 'running'));
    expect(save).toHaveBeenCalledTimes(1);
    const [, sent, replaces] = save.mock.calls[0];
    expect(sent.date).toBe(TODAY);
    expect(sent.sessionId).toEqual(expect.any(String));
    expect(sent.sessionId).not.toBe('running');
    expect(replaces).toBeUndefined();
    expect(readWorkoutDraft(USER, TODAY)?.sessionId).toBe(sent.sessionId);
  });

  it('asks again when the new day already has logged sets', async () => {
    persistWorkoutDraft(USER, workout(TODAY, 'Squat', true, 'today'));
    await expect(
      startWorkoutSession(USER, workout(TODAY, 'Bench', false), null, inProgress(YESTERDAY, 'running')),
    ).rejects.toBeInstanceOf(WorkoutInProgressError);
    expect(save).not.toHaveBeenCalled();
  });
});
