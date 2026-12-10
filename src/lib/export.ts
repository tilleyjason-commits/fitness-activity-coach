import { getLogsBetween } from '~/lib/db';
import { listMeasurements } from '~/lib/plan-repo';
import { toCsv } from '~/lib/training-surface';
import { getWorkoutHistory } from '~/lib/workout-repo';

/** Builds and triggers a single CSV download of workouts, daily logs, and body measurements. */
export async function downloadTrainingCsv(userId: string): Promise<void> {
  const [history, logs, measurements] = await Promise.all([
    getWorkoutHistory(userId),
    getLogsBetween(userId, '2000-01-01', '2100-01-01'),
    listMeasurements(),
  ]);
  const workoutCsv = toCsv(
    ['date', 'exercise', 'set', 'reps', 'weight_lb', 'rir', 'completed'],
    history.flatMap((entry) =>
      entry.exercises.flatMap((exercise) =>
        exercise.sets.map((set, index) => [
          entry.date,
          exercise.exercise.name,
          index + 1,
          set.reps,
          set.weight,
          set.rir,
          set.completed,
        ]),
      ),
    ),
  );
  const logCsv = toCsv(
    ['date', 'weight_lb', 'waist_in', 'notes'],
    logs.map((log) => [log.log_date, log.weekly_weight_lb, log.weekly_waist_inches, log.notes]),
  );
  const bodyCsv = toCsv(
    ['date', 'chest_in', 'arm_in', 'thigh_in', 'hip_in', 'neck_in', 'calf_in', 'notes'],
    measurements.map((row) => [
      row.measuredOn,
      row.chestIn,
      row.armIn,
      row.thighIn,
      row.hipIn,
      row.neckIn,
      row.calfIn,
      row.notes,
    ]),
  );
  const blob = new Blob([`workouts\n${workoutCsv}\n\ndaily_logs\n${logCsv}\n\nmeasurements\n${bodyCsv}\n`], {
    type: 'text/csv',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'fitness-coach-export.csv';
  link.click();
  URL.revokeObjectURL(url);
}
