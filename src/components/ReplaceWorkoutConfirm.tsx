import { ConfirmInline } from '~/components/ConfirmInline';
import { getWorkoutTotals } from '~/lib/workout-mappers';
import type { WorkoutState } from '~/lib/types';

/** Asked before Plans or Routines starts over a workout with logged sets. */
export function ReplaceWorkoutConfirm({
  current,
  busy,
  onConfirm,
  onCancel,
}: {
  current: WorkoutState;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { completedSets, totalSets } = getWorkoutTotals(current);
  return (
    <ConfirmInline
      title="Replace the workout in progress?"
      description={`It has ${completedSets} of ${totalSets} sets logged. Starting this one discards them.`}
      confirmLabel="Replace"
      cancelLabel="Keep it"
      busy={busy}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
}
