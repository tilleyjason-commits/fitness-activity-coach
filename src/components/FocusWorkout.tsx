import { useEffect, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { describeLoggedSets, exerciseSlotKey, pastSetForSlot, type PastSet } from '~/lib/workout-mappers';
import type { CardioWorkoutExercise, WorkoutExercise } from '~/lib/types';
import { weightFromLb, weightToLb, weightUnitLabel, type UnitSystem } from '~/lib/units';
import { logTypeLabel } from '~/lib/training-surface';

interface FocusWorkoutProps {
  exercises: WorkoutExercise[];
  cardioExercises?: CardioWorkoutExercise[];
  index: number;
  onIndex: (index: number) => void;
  onLogSet: (exerciseIndex: number, setIndex: number, reps: number, weight: number, rir: number | null) => void;
  onNote: (exerciseIndex: number, note: string) => void;
  onToggleCardio?: (cardioIdx: number) => void;
  onFinish?: () => void;
  /** Prior working sets per exercise copy (`exerciseSlotKey`). */
  pastBySlot: Record<string, PastSet[]>;
  units?: UnitSystem;
}

/** One exercise on screen with inline reps/weight/RIR controls. */
export function FocusWorkout({
  exercises,
  cardioExercises = [],
  index,
  onIndex,
  onLogSet,
  onNote,
  onToggleCardio,
  onFinish,
  pastBySlot,
  units = 'us',
}: FocusWorkoutProps) {
  const safeIndex = exercises.length > 0 ? Math.min(Math.max(0, index), exercises.length - 1) : 0;
  const current = exercises[safeIndex];
  const nextOpen = current ? current.sets.findIndex((set) => !set.completed) : -1;
  const [editing, setEditing] = useState<{ key: string; setIndex: number } | null>(null);
  // An edit belongs to one exercise instance. Switching day can put another
  // exercise (or a different set count) at the same index, so drop the edit
  // whenever the slot identity changes, and honour it only for a set that
  // exists and is already completed; otherwise fall back to the next open set.
  const editKey = current ? `${safeIndex}|${current.exercise.id}|${current.sets.length}` : '';

  useEffect(() => {
    setEditing(null);
  }, [editKey]);

  const editingSetIndex =
    editing !== null && editing.key === editKey && current?.sets[editing.setIndex]?.completed === true
      ? editing.setIndex
      : null;
  const setEditingSetIndex = (setIndex: number | null) =>
    setEditing(setIndex === null ? null : { key: editKey, setIndex });

  const activeSetIndex = editingSetIndex !== null ? editingSetIndex : nextOpen;
  const activeSet = current && activeSetIndex >= 0 ? current.sets[activeSetIndex] : undefined;

  const [reps, setReps] = useState(activeSet?.reps ?? 10);
  // The weight field shows and accepts the user's units; sets store lb.
  const [weight, setWeight] = useState(weightFromLb(activeSet?.weight ?? 0, units));
  const [rir, setRir] = useState<string>(activeSet?.rir == null ? '' : String(activeSet.rir));

  useEffect(() => {
    if (!activeSet) return;
    setReps(activeSet.reps);
    setWeight(weightFromLb(activeSet.weight, units));
    setRir(activeSet.rir == null ? '' : String(activeSet.rir));
  }, [safeIndex, activeSetIndex, activeSet, units]);

  /** Typed weight in lb. An untouched field keeps the stored lb exactly, so a
   *  kg round trip (185 lb -> 83.9 kg -> 184.97 lb) never drifts. */
  const weightLb = (): number => {
    const original = activeSet?.weight ?? 0;
    if (weight === weightFromLb(original, units)) return original;
    return units === 'us' ? weight : weightToLb(weight, units);
  };
  const maxWeight = weightFromLb(999, units);

  const allCardioComplete = cardioExercises.every((ce) => ce.completed === true);

  if (!current && cardioExercises.length === 0) {
    return <p className="text-sm text-slate-500 dark:text-slate-400">Add an exercise to use focus mode.</p>;
  }

  const allSetsDone = Boolean(current && current.sets.length > 0 && nextOpen === -1);
  const nextIncompleteAfter = exercises.findIndex(
    (ex, i) => i > safeIndex && ex.sets.some((set) => !set.completed),
  );
  const nextIncompleteBefore = exercises.findIndex(
    (ex, i) => i < safeIndex && ex.sets.some((set) => !set.completed),
  );
  const nextIncompleteIndex = nextIncompleteAfter !== -1 ? nextIncompleteAfter : nextIncompleteBefore;
  const allStrengthComplete =
    exercises.length === 0 || exercises.every((ex) => ex.sets.every((set) => set.completed));
  const workoutComplete = allStrengthComplete && allCardioComplete;

  // Duplicate copies get their own prior session; the ordinal is the count of
  // earlier copies in the workout, not the raw exercise index.
  const occurrence = current
    ? exercises.slice(0, safeIndex).filter((we) => we.exercise.id === current.exercise.id).length
    : 0;
  const past = current ? (pastBySlot[exerciseSlotKey(current.exercise.id, occurrence)] ?? null) : null;
  // Warm-ups have no working-set reference; working sets compare in order.
  const pastSet = current && activeSetIndex >= 0 ? pastSetForSlot(past, current.sets, activeSetIndex) : null;

  const parsedRir = rir.trim() === '' ? null : Math.min(10, Math.max(0, Number(rir)));
  const unitLabel = weightUnitLabel(units);
  // Working sets are numbered separately from warm-ups, matching history
  // (describeLoggedSets). onLogSet still receives the raw array index.
  const setNames: string[] = [];
  if (current) {
    const warmupTotal = current.sets.filter((set) => set.setType === 'warmup').length;
    let working = 0;
    let warmups = 0;
    for (const set of current.sets) {
      if (set.setType === 'warmup') {
        warmups += 1;
        setNames.push(warmupTotal > 1 ? `warm-up ${warmups}` : 'warm-up');
      } else {
        working += 1;
        setNames.push(`set ${working}`);
      }
    }
  }
  const loggedLines = current ? describeLoggedSets(current, units) : [];
  const completedSets = current
    ? current.sets
        .map((set, setIdx) => ({ set, setIdx }))
        .filter(({ set }) => set.completed)
        .map((entry, order) => ({ ...entry, line: loggedLines[order] }))
    : [];

  return (
    <div className="space-y-3">
      {current && (
        <section className="card" aria-label="Current exercise">
          <div className="mb-3 flex items-center justify-between gap-2">
            <button
              type="button"
              className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
              onClick={() => onIndex(Math.max(0, safeIndex - 1))}
              disabled={safeIndex === 0}
            >
              Previous
            </button>
            <p className="text-xs font-medium tabular-nums text-slate-500 dark:text-slate-400">
              {safeIndex + 1} / {exercises.length}
            </p>
            <button
              type="button"
              className="min-h-11 rounded-xl border border-slate-300 px-3 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
              onClick={() => onIndex(Math.min(exercises.length - 1, safeIndex + 1))}
              disabled={safeIndex === exercises.length - 1}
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
              Last time: {pastSet.reps} × {weightFromLb(pastSet.weight, units)} {unitLabel}
              {pastSet.rir !== null ? ` · RIR ${pastSet.rir}` : ''}
            </p>
          )}

          {editingSetIndex !== null && activeSet ? (
            <div className="mt-4 space-y-3 rounded-xl border border-slate-200 p-3 dark:border-slate-700">
              <p className="text-xs font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400">
                Editing {setNames[editingSetIndex]}
              </p>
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
                    Weight ({unitLabel})
                  </label>
                  <input
                    id="focus-weight"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={maxWeight}
                    value={weight}
                    onChange={(e) => setWeight(Math.min(maxWeight, Math.max(0, Number(e.target.value) || 0)))}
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
              <div className="flex gap-2">
                <button
                  type="button"
                  className="min-h-11 flex-1 rounded-xl bg-slate-200 py-2.5 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
                  onClick={() => setEditingSetIndex(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-primary flex-1"
                  onClick={() => {
                    onLogSet(
                      safeIndex,
                      editingSetIndex,
                      reps,
                      weightLb(),
                      parsedRir !== null && Number.isFinite(parsedRir) ? parsedRir : null,
                    );
                    setEditingSetIndex(null);
                  }}
                >
                  Save {setNames[editingSetIndex]}
                </button>
              </div>
            </div>
          ) : nextOpen !== -1 && activeSet ? (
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
                    Weight ({unitLabel})
                  </label>
                  <input
                    id="focus-weight"
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={maxWeight}
                    value={weight}
                    onChange={(e) => setWeight(Math.min(maxWeight, Math.max(0, Number(e.target.value) || 0)))}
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
                    safeIndex,
                    nextOpen,
                    reps,
                    weightLb(),
                    parsedRir !== null && Number.isFinite(parsedRir) ? parsedRir : null,
                  )
                }
              >
                Complete set {nextOpen + 1}
              </button>
            </div>
          ) : allSetsDone ? (
            <div className="mt-4 space-y-3 rounded-xl border border-emerald-500/40 bg-emerald-50 p-3 dark:border-emerald-500/30 dark:bg-emerald-500/10">
              <p className="flex items-center gap-2 text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" aria-hidden />
                Exercise complete · {current.sets.length}/{current.sets.length} sets
              </p>
              {nextIncompleteIndex !== -1 ? (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => onIndex(nextIncompleteIndex)}
                >
                  Next exercise: {exercises[nextIncompleteIndex].exercise.name}
                </button>
              ) : workoutComplete ? (
                <div className="space-y-2">
                  <p className="text-sm text-slate-600 dark:text-slate-300">
                    Workout complete — all exercises finished.
                  </p>
                  {onFinish && (
                    <button type="button" className="btn-primary" onClick={onFinish}>
                      Review &amp; Finish
                    </button>
                  )}
                </div>
              ) : (
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  All strength exercises complete — check off cardio below when finished.
                </p>
              )}
            </div>
          ) : null}

          {completedSets.length > 0 && (
            <div className="mt-4 space-y-1.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                Completed sets
              </p>
              <ul className="space-y-1.5">
                {completedSets.map(({ setIdx, line }) => (
                  <li
                    key={setIdx}
                    className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-50/50 px-3 py-1.5 text-sm dark:border-emerald-500/20 dark:bg-emerald-500/5"
                  >
                    <span className="tabular-nums">
                      <span className="font-medium text-slate-500 dark:text-slate-400">
                        {line?.label}:
                      </span>{' '}
                      {line?.detail}
                    </span>
                    <button
                      type="button"
                      onClick={() => setEditingSetIndex(setIdx)}
                      aria-label={`Edit ${setNames[setIdx]}`}
                      className="min-h-11 rounded-lg px-3 text-xs font-semibold text-slate-600 transition-colors hover:bg-slate-200/70 dark:text-slate-300 dark:hover:bg-slate-700"
                    >
                      Edit
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <label className="mt-4 block text-sm font-semibold" htmlFor="focus-note">
            Note
          </label>
          <textarea
            id="focus-note"
            className="field mt-1 min-h-20"
            value={current.notes ?? ''}
            onChange={(event) => onNote(safeIndex, event.target.value)}
            maxLength={500}
          />
        </section>
      )}

      {cardioExercises.length > 0 && (
        <section className="card space-y-2" aria-label="Cardio">
          <h3 className="text-sm font-semibold">Cardio</h3>
          <ul className="space-y-2">
            {cardioExercises.map((cardioExercise, cardioIdx) => {
              const cardioDone = cardioExercise.completed === true;
              return (
                <li
                  key={`${cardioExercise.equipment.id}-${cardioIdx}`}
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${
                    cardioDone
                      ? 'border-emerald-500/50 bg-emerald-50/50 dark:border-emerald-500/40 dark:bg-emerald-500/10'
                      : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">{cardioExercise.equipment.name}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {cardioExercise.equipment.category} · {cardioExercise.durationMinutes} min
                      {(cardioExercise.distanceMiles ?? 0) > 0 && ` · ${cardioExercise.distanceMiles} mi`}
                    </p>
                  </div>
                  <label className="flex min-h-11 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2 text-xs font-semibold text-slate-600 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={cardioDone}
                      onChange={() => onToggleCardio?.(cardioIdx)}
                      aria-label={`Mark ${cardioExercise.equipment.name} done`}
                      className="h-5 w-5 rounded border-slate-300 accent-emerald-600 dark:border-slate-600"
                    />
                    <span>Done</span>
                  </label>
                </li>
              );
            })}
          </ul>
          {!current && workoutComplete && (
            <div className="space-y-2 pt-2">
              <p className="text-sm font-semibold text-emerald-700 dark:text-emerald-300">
                Workout complete — all cardio finished.
              </p>
              {onFinish && (
                <button type="button" className="btn-primary" onClick={onFinish}>
                  Review &amp; Finish
                </button>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
