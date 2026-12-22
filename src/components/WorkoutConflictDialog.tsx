import { useRef } from 'react';
import { format } from 'date-fns';
import { Loader2 } from 'lucide-react';
import { useFocusTrap } from '~/hooks/useFocusTrap';
import { formatHistoryDate } from '~/components/WorkoutHistory';
import { getWorkoutTotals } from '~/lib/workout-mappers';
import type { WorkoutConflict } from '~/lib/workout-sync';
import type { WorkoutState } from '~/lib/types';

interface WorkoutConflictDialogProps {
  conflict: WorkoutConflict;
  /** Names the day when the workout is not the one on screen. */
  otherDay: boolean;
  busy: boolean;
  error: string | null;
  onKeepLocal: () => void;
  onUseRemote: () => void;
}

const COPY = {
  conflict: {
    title: 'Two versions of this workout',
    body: 'This device and another one both changed it. Choose which version to keep. The other version will be deleted.',
    keep: 'Keep this device’s',
    drop: 'Keep the other one',
  },
  finished: {
    title: 'This workout is already finished',
    body: 'It’s in your history, but this device has sets that aren’t in it.',
    keep: 'Save as a second workout',
    drop: 'Discard this device’s copy',
  },
  gone: {
    title: 'This workout was removed',
    body: 'Another device replaced or removed it. This device still has a copy with changes.',
    keep: 'Keep this copy',
    drop: 'Discard this copy',
  },
} as const;

function savedAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : ` · saved ${format(date, 'MMM d, h:mm a')}`;
}

function Version({ label, workout }: { label: string; workout: WorkoutState }) {
  const { completedSets, totalSets, totalCardioCount } = getWorkoutTotals(workout);
  const names = [
    ...workout.exercises.map((we) => {
      const done = we.sets.filter((set) => set.completed).length;
      return `${we.exercise.name} ${done}/${we.sets.length}`;
    }),
    ...workout.cardioExercises.map((ce) => `${ce.equipment.name} ${ce.durationMinutes} min`),
  ];
  return (
    <section
      aria-label={label}
      className="rounded-xl border border-slate-200 p-3 text-left dark:border-slate-700"
    >
      <h4 className="text-sm font-semibold">{label}</h4>
      <p className="text-sm tabular-nums">
        {totalSets > 0 || totalCardioCount === 0
          ? `${completedSets} of ${totalSets} sets done`
          : `${totalCardioCount} cardio`}
      </p>
      {names.length > 0 && (
        <p className="mt-1 break-words text-xs text-slate-500 dark:text-slate-400">{names.join(', ')}</p>
      )}
    </section>
  );
}

/**
 * Shown when neither copy of a workout can be dropped safely. Escape does
 * nothing on purpose: closing it without an answer would leave edits unsaved.
 */
export function WorkoutConflictDialog({
  conflict,
  otherDay,
  busy,
  error,
  onKeepLocal,
  onUseRemote,
}: WorkoutConflictDialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, true);
  const { kind, local, remote } = conflict;
  const copy = COPY[kind];
  const remoteLabel = kind === 'finished' ? 'Finished workout' : 'Other device';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-6">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="workout-conflict-title"
        aria-describedby="workout-conflict-body"
        tabIndex={-1}
        className="card max-h-[85vh] w-full max-w-sm overflow-y-auto text-center shadow-xl"
      >
        <h3 id="workout-conflict-title" className="mb-1 text-base font-bold">
          {copy.title}
        </h3>
        <p id="workout-conflict-body" className="mb-4 text-sm text-slate-500 dark:text-slate-400">
          {otherDay && `Workout from ${formatHistoryDate(local.date)}. `}
          {kind === 'finished' && !remote
            ? 'A workout for this day is already in your history. This device still has an unsaved copy.'
            : copy.body}
        </p>
        <div className="mb-4 space-y-2">
          <Version label="This device" workout={local} />
          {remote && (
            <Version
              label={`${remoteLabel}${remote.cloud ? savedAt(remote.cloud.updatedAt) : ''}`}
              workout={remote}
            />
          )}
        </div>
        {error && (
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={onKeepLocal}
            disabled={busy}
            className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {copy.keep}
          </button>
          <button
            type="button"
            onClick={onUseRemote}
            disabled={busy}
            className="min-h-11 w-full rounded-xl border border-slate-300 px-3 py-2.5 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:text-slate-200 dark:hover:bg-slate-700"
          >
            {copy.drop}
          </button>
        </div>
      </div>
    </div>
  );
}
