import {
  persistWorkoutHistorySource,
  persistWorkoutSourceDay,
  readWorkoutDraft,
  replaceWorkoutDraft,
} from './workout-draft';
import { saveWorkoutAheadOfQueue } from './workout-offline-queue';
import { saveWorkoutState } from './workout-repo';
import {
  hasCompletedWork,
  newSessionId,
  WorkoutConflictError,
  type CloudWorkout,
} from './workout-sync';
import type { Weekday, WorkoutState } from './types';

/** Starting would discard logged work; the user has to confirm it first. */
export class WorkoutInProgressError extends Error {
  readonly current: CloudWorkout;

  constructor(current: CloudWorkout) {
    super('A workout with logged sets is already in progress.');
    this.name = 'WorkoutInProgressError';
    this.current = current;
  }
}

/** Throws WorkoutInProgressError when this device has logged sets for the date. */
export function assertNoLoggedWork(userId: string, date: string): void {
  const draft = readWorkoutDraft(userId, date);
  if (draft && hasCompletedWork(draft)) throw new WorkoutInProgressError(draft);
}

/**
 * Start a workout from outside the workout page (Plans, Routines).
 *
 * Throws WorkoutInProgressError when this device or the server has a workout
 * with logged sets for the date. Pass that error's `current` as `agreedToReplace`
 * once the user agrees. The local draft is replaced too: the workout page
 * prefers it, and would otherwise bring the old workout back.
 *
 * `routineDay` is the weekly routine the workout came from. Logged sets update
 * that routine's targets; null (a plan day) updates none of them.
 */
export async function startWorkoutSession(
  userId: string,
  workout: WorkoutState,
  routineDay: Weekday | null,
  agreedToReplace?: CloudWorkout,
): Promise<void> {
  // A workout never changes days. After midnight the answer no longer applies:
  // reusing its id would be refused, and today may have its own workout.
  const replacing = agreedToReplace?.date === workout.date ? agreedToReplace : undefined;
  if (!replacing) assertNoLoggedWork(userId, workout.date);
  const draft = readWorkoutDraft(userId, workout.date);

  const save = (workoutToStart: WorkoutState, replaces?: CloudWorkout) =>
    saveWorkoutAheadOfQueue(userId, workoutToStart, (snapshot) =>
      snapshot === workoutToStart && replaces
        ? saveWorkoutState(userId, snapshot, replaces)
        : saveWorkoutState(userId, snapshot));
  let next: WorkoutState = {
    ...workout,
    sessionId: (replacing ?? draft)?.sessionId ?? newSessionId(),
  };
  try {
    await save(next, replacing);
  } catch (error) {
    if (!(error instanceof WorkoutConflictError)) throw error;
    const { kind, remote } = error.conflict;
    if (kind === 'conflict' && remote) {
      if (hasCompletedWork(remote)) throw new WorkoutInProgressError(remote);
      next = { ...next, sessionId: remote.sessionId };
      await save(next, remote);
    } else {
      // The workout being replaced was finished or removed elsewhere.
      next = { ...next, sessionId: newSessionId() };
      await save(next);
    }
  }
  replaceWorkoutDraft(userId, next);
  if (routineDay) persistWorkoutSourceDay(userId, next.date, routineDay);
  else persistWorkoutHistorySource(userId, next.date);
}
