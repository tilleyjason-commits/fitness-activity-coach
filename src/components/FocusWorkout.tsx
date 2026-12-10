import { useEffect, useState } from 'react';
import { exerciseSlotKey, pastSetForSlot, type PastSet } from '~/lib/workout-mappers';
import type { WorkoutExercise } from '~/lib/types';
import { logTypeLabel } from '~/lib/training-surface';

interface FocusWorkoutProps {
  exercises: WorkoutExercise[];
  index: number;
  onIndex: (index: number) => void;
  onLogSet: (exerciseIndex: number, setIndex: number, reps: number, weight: number, rir: number | null) => void;
  onNote: (exerciseIndex: number, note: string) => void;
  /** Prior working sets per exercise copy (`exerciseSlotKey`). */
  pastBySlot: Record<string, PastSet[]>;
}

/** One exercise on screen with inline reps/weight/RIR controls. */
export function FocusWorkout({
  exercises,
  index,
  onIndex,
  onLogSet,
  onNote,
  pastBySlot,
}: FocusWorkoutProps) {
  const current = exercises[index];
  const nextOpen = current ? current.sets.findIndex((set) => !set.completed) : -1;
  const setIndex = current ? (nextOpen === -1 ? current.sets.length - 1 : nextOpen) : -1;
  const set = current && setIndex >= 0 ? current.sets[setIndex] : undefined;

  const [reps, setReps] = useState(set?.reps ?? 10);
  const [weight, setWeight] = useState(set?.weight ?? 0);
  const [rir, setRir] = useState<string>(set?.rir == null ? '' : String(set.rir));

  useEffect(() => {
    if (!set) return;
    setReps(set.reps);
    setWeight(set.weight);
    setRir(set.rir == null ? '' : String(set.rir));
  }, [index, setIndex, set]);

  if (!current) {
    return <p className="text-sm text-slate-500 dark:text-slate-400">Add an exercise to use focus mode.</p>;
  }

  // Duplicate copies get their own prior session; the ordinal is the count of
  // earlier copies in the workout, not the raw exercise index.
  const occurrence = exercises.slice(0, index).filter((we) => we.exercise.id === current.exercise.id).length;
  const past = pastBySlot[exerciseSlotKey(current.exercise.id, occurrence)] ?? null;
  // Warm-ups have no working-set reference; working sets compare in order.
  const pastSet = pastSetForSlot(past, current.sets, setIndex);

  const parsedRir = rir.trim() === '' ? null : Math.min(10, Math.max(0, Number(rir)));

  return (
    <section className="card" aria-label="Current exercise">
      <div className="mb-3 flex items-center justify-between gap-2">
        <button
          type="button"
          className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
          onClick={() => onIndex(Math.max(0, index - 1))}
          disabled={index === 0}
        >
          Previous
        </button>
        <p className="text-xs font-medium tabular-nums text-slate-500 dark:text-slate-400">
          {index + 1} / {exercises.length}
        </p>
        <button
          type="button"
          className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
          onClick={() => onIndex(Math.min(exercises.length - 1, index + 1))}
          disabled={index === exercises.length - 1}
        >
          Next
        </button>
      </div>
      <h2 className="text-xl font-bold">{current.exercise.name}</h2>
      <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
        {current.exercise.muscleGroup}
        {current.logType ? ` · ${logTypeLabel(current.logType)}` : ''}
        {current.supersetGroup ? ` · Superset ${current.supersetGroup}` : ''}
        {current.restSeconds ? ` · ${current.restSeconds}s rest` : ''}
      </p>
      {pastSet && (
        <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
          Last time: {pastSet.reps} × {pastSet.weight} lb
          {pastSet.rir !== null ? ` · RIR ${pastSet.rir}` : ''}
        </p>
      )}
      {set && (
        <div className="mt-4 space-y-3">
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label htmlFor="focus-reps" className="label text-xs">
                Reps
              </label>
              <input
                id="focus-reps"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                value={reps}
                onChange={(e) => setReps(Math.min(100, Math.max(0, Number(e.target.value) || 0)))}
                className="field px-2.5 py-2 text-sm tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="focus-weight" className="label text-xs">
                Weight (lb)
              </label>
              <input
                id="focus-weight"
                type="number"
                inputMode="decimal"
                min={0}
                max={999}
                value={weight}
                onChange={(e) => setWeight(Math.min(999, Math.max(0, Number(e.target.value) || 0)))}
                className="field px-2.5 py-2 text-sm tabular-nums"
              />
            </div>
            <div>
              <label htmlFor="focus-rir" className="label text-xs">
                RIR
              </label>
              <input
                id="focus-rir"
                type="number"
                inputMode="numeric"
                min={0}
                max={10}
                placeholder="—"
                value={rir}
                onChange={(e) => setRir(e.target.value)}
                className="field px-2.5 py-2 text-sm tabular-nums"
              />
            </div>
          </div>
          <button
            type="button"
            className="btn-primary"
            onClick={() =>
              onLogSet(
                index,
                setIndex,
                reps,
                weight,
                parsedRir !== null && Number.isFinite(parsedRir) ? parsedRir : null,
              )
            }
          >
            Complete set {setIndex + 1}
          </button>
        </div>
      )}
      <label className="mt-4 block text-sm font-semibold" htmlFor="focus-note">
        Note
      </label>
      <textarea
        id="focus-note"
        className="field mt-1 min-h-20"
        value={current.notes ?? ''}
        onChange={(event) => onNote(index, event.target.value)}
        maxLength={500}
      />
    </section>
  );
}
