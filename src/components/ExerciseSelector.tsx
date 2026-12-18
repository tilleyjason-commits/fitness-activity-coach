import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, History, Minus, Plus } from 'lucide-react';
import { useFocusTrap } from '~/hooks/useFocusTrap';
import {
  EXERCISES,
  EXERCISE_EQUIPMENT,
  SELECTOR_GROUPS,
  getSelectorItems,
  isCardioGroup,
} from '~/lib/fittrack-exercises';
import { exerciseCue, substituteExercises } from '~/lib/training-surface';
import type { CardioEquipment, Exercise, ExerciseEquipment } from '~/lib/types';

export interface ExerciseInitialTargets {
  sets?: number;
  reps?: number;
  weight?: number;
  rir?: number | null;
  fromHistory?: boolean;
}

interface ExerciseSelectorProps {
  onAdd: (
    exercise: Exercise,
    sets: number,
    reps: number,
    weight: number,
    rir?: number | null,
  ) => void;
  onAddCardio: (equipment: CardioEquipment, durationMinutes: number, distanceMiles: number) => void;
  title?: string;
  addLabel?: string;
  /** IDs already in the workout/routine — shown with a check + "Already added". */
  addedIds?: string[];
  /**
   * When false the result list flows in the page scroll instead of an inner
   * scroll region — mid-workout the nested scroll area is a touch trap.
   */
  scrollableList?: boolean;
  /** Show a target RIR stepper in the configure screen (active workouts only). */
  showRir?: boolean;
  /** Optional lookup to pre-populate the configure screen (e.g. from last session). */
  getInitialTargets?: (exercise: Exercise) => ExerciseInitialTargets | null;
}

interface StepperProps {
  label: string;
  display: string;
  decreaseLabel?: string;
  increaseLabel?: string;
  headerAction?: React.ReactNode;
  onDecrement: () => void;
  onIncrement: () => void;
}

const DEFAULT_SETS = 3;
const DEFAULT_REPS = 10;
const DEFAULT_WEIGHT = 50;
const DEFAULT_RIR = 2;
const MAX_RIR = 10;
const DEFAULT_DURATION_MINUTES = 30;
const DEFAULT_DISTANCE_MILES = 0;

function isStrengthExercise(item: Exercise | CardioEquipment): item is Exercise {
  return 'muscleGroup' in item;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function parseWeight(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(999, Math.max(0, parsed));
}

function stepRir(current: number | null, delta: number): number {
  if (current === null) return DEFAULT_RIR;
  return Math.min(MAX_RIR, Math.max(0, current + delta));
}

function Stepper({
  label,
  display,
  decreaseLabel,
  increaseLabel,
  headerAction,
  onDecrement,
  onIncrement,
}: StepperProps) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="label mb-0 text-xs">{label}</span>
        {headerAction}
      </div>
      <div className="flex items-center justify-between rounded-xl border border-slate-300 bg-white dark:border-slate-600 dark:bg-slate-900">
        <button
          type="button"
          onClick={onDecrement}
          aria-label={decreaseLabel ?? `Decrease ${label.toLowerCase()}`}
          className="flex min-h-11 min-w-11 items-center justify-center text-slate-500 transition-colors hover:text-emerald-500 dark:text-slate-400"
        >
          <Minus className="h-4 w-4" aria-hidden />
        </button>
        <span className="text-sm font-semibold tabular-nums">{display}</span>
        <button
          type="button"
          onClick={onIncrement}
          aria-label={increaseLabel ?? `Increase ${label.toLowerCase()}`}
          className="flex min-h-11 min-w-11 items-center justify-center text-slate-500 transition-colors hover:text-emerald-500 dark:text-slate-400"
        >
          <Plus className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}

/** Browse exercises by muscle group (plus cardio equipment) and configure targets in a full-screen step. */
export function ExerciseSelector({
  onAdd,
  onAddCardio,
  title = 'Add Exercise',
  addLabel = 'Add to Workout',
  addedIds = [],
  scrollableList = true,
  showRir = false,
  getInitialTargets,
}: ExerciseSelectorProps) {
  const [group, setGroup] = useState<string>(SELECTOR_GROUPS[0]);
  const [query, setQuery] = useState('');
  const [equipment, setEquipment] = useState<ExerciseEquipment | ''>('');
  const [selected, setSelected] = useState<Exercise | CardioEquipment | null>(null);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [sets, setSets] = useState(DEFAULT_SETS);
  const [reps, setReps] = useState(DEFAULT_REPS);
  const [weightInput, setWeightInput] = useState(String(DEFAULT_WEIGHT));
  const [rir, setRir] = useState<number | null>(DEFAULT_RIR);
  const [prefilledFromHistory, setPrefilledFromHistory] = useState(false);
  const [durationMinutes, setDurationMinutes] = useState(DEFAULT_DURATION_MINUTES);
  const [distanceMiles, setDistanceMiles] = useState(DEFAULT_DISTANCE_MILES);

  const modalRef = useRef<HTMLDivElement>(null);
  const closeConfigure = useCallback(() => setSelected(null), []);
  useFocusTrap(modalRef, selected !== null, closeConfigure);

  useEffect(() => {
    if (!selected) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [selected]);

  const cardioMode = isCardioGroup(group);
  const queryReady = query.trim().length >= 2;
  const equipmentReady = equipment !== '';
  // Empty-until-filter: avoid dumping the full commercial catalog on first paint.
  const listUnlocked = cardioMode || queryReady || equipmentReady || group !== SELECTOR_GROUPS[0];
  const items = listUnlocked ? getSelectorItems(group, { query, equipment }) : [];
  const selectedAlreadyAdded = selected !== null && addedIds.includes(selected.id);
  const selectedIsStrength = selected !== null && isStrengthExercise(selected);
  const weightValue = parseWeight(weightInput);

  function openConfigure(item: Exercise | CardioEquipment) {
    setSelected(item);
    setDetailsExpanded(false);
    if (isStrengthExercise(item)) {
      const initial = getInitialTargets?.(item) ?? null;
      setSets(clampInt(initial?.sets ?? DEFAULT_SETS, 1, 20));
      setReps(clampInt(initial?.reps ?? DEFAULT_REPS, 1, 100));
      setWeightInput(String(parseWeight(String(initial?.weight ?? DEFAULT_WEIGHT))));
      const initialRir =
        initial && 'rir' in initial
          ? initial.rir === null || initial.rir === undefined
            ? null
            : clampInt(initial.rir, 0, MAX_RIR)
          : DEFAULT_RIR;
      setRir(initialRir);
      setPrefilledFromHistory(Boolean(initial?.fromHistory));
    } else {
      setDurationMinutes(DEFAULT_DURATION_MINUTES);
      setDistanceMiles(DEFAULT_DISTANCE_MILES);
      setPrefilledFromHistory(false);
    }
  }

  function handleAdd() {
    if (!selected) return;
    if (isStrengthExercise(selected)) {
      const weight = parseWeight(weightInput);
      if (showRir) {
        onAdd(selected, sets, reps, weight, rir);
      } else {
        onAdd(selected, sets, reps, weight);
      }
    } else {
      onAddCardio(selected, durationMinutes, distanceMiles);
    }
    setSelected(null);
  }

  const cue = selectedIsStrength ? exerciseCue(selected) : '';
  const substitutes = selectedIsStrength ? substituteExercises(selected, EXERCISES) : [];

  return (
    <section className="card" aria-label={title}>
      <h2 className="section-title">{title}</h2>

      <div className={`mb-3 grid gap-2 ${cardioMode ? '' : 'grid-cols-[minmax(0,1fr)_auto]'}`}>
        <label className="sr-only" htmlFor="exercise-search">
          Search exercises
        </label>
        <input
          id="exercise-search"
          type="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(null);
          }}
          placeholder={cardioMode ? 'Search cardio equipment' : 'Search exercises'}
          className="field px-3 py-2 text-sm"
        />
        {!cardioMode && (
          <div>
            <label className="sr-only" htmlFor="exercise-equipment">
              Equipment
            </label>
            <select
              id="exercise-equipment"
              value={equipment}
              onChange={(event) => {
                setEquipment(event.target.value as ExerciseEquipment | '');
                setSelected(null);
              }}
              className="field min-w-32 px-2 py-2 text-sm"
            >
              <option value="">All equipment</option>
              {EXERCISE_EQUIPMENT.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="mb-3 flex gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="Muscle groups">
        {SELECTOR_GROUPS.map((g) => (
          <button
            key={g}
            type="button"
            role="tab"
            aria-selected={group === g}
            onClick={() => {
              setGroup(g);
              setSelected(null);
            }}
            className={`chip shrink-0 ${group === g ? 'chip-selected' : ''}`}
          >
            {g}
          </button>
        ))}
      </div>

      {!listUnlocked ? (
        <p className="py-4 text-center text-sm text-slate-500 dark:text-slate-400">
          Search by name, pick equipment, or choose a muscle group to browse exercises.
        </p>
      ) : items.length === 0 ? (
        <p className="py-4 text-center text-sm text-slate-500 dark:text-slate-400">
          No exercises match the selected filters.
        </p>
      ) : (
        <div
          className={`space-y-1.5 ${scrollableList ? 'max-h-56 overflow-y-auto pr-1' : ''}`}
        >
          {items.map((item) => {
            const alreadyAdded = addedIds.includes(item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => openConfigure(item)}
                className="flex w-full items-center justify-between gap-2 rounded-xl border border-slate-200 px-3 py-2.5 text-left text-sm text-slate-700 transition-colors hover:border-slate-300 dark:border-slate-700 dark:text-slate-200 dark:hover:border-slate-600"
              >
                <span className="min-w-0">
                  <span className="block">{item.name}</span>
                  {isStrengthExercise(item) && (
                    <span className="block text-xs font-normal text-slate-500 dark:text-slate-400">
                      {item.equipment} · {item.muscleGroup}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {alreadyAdded && (
                    <Check className="h-4 w-4 shrink-0 text-emerald-500" aria-label="Already added" />
                  )}
                  <ChevronRight className="h-4 w-4 text-slate-400 dark:text-slate-500" aria-hidden />
                </span>
              </button>
            );
          })}
        </div>
      )}

      {selected && (
        <div className="fixed inset-0 z-50 flex flex-col bg-slate-100 dark:bg-slate-900">
          <div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="exercise-configure-title"
            tabIndex={-1}
            className="flex h-full w-full flex-col outline-none"
          >
            <header className="border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-700/60 dark:bg-slate-900/95">
              <div className="mx-auto flex w-full max-w-lg items-center gap-3 px-4 py-3">
                <button
                  type="button"
                  onClick={closeConfigure}
                  aria-label="Back to exercises"
                  className="-ml-2 flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl text-slate-600 transition-colors hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ArrowLeft className="h-5 w-5" aria-hidden />
                </button>
                <div className="min-w-0">
                  <h3 id="exercise-configure-title" className="truncate text-base font-bold">
                    {selected.name}
                  </h3>
                  <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                    {selectedIsStrength
                      ? `${selected.equipment ? `${selected.equipment} · ` : ''}${selected.muscleGroup}`
                      : selected.category}
                  </p>
                </div>
              </div>
            </header>

            <div className="flex-1 overflow-y-auto px-4 py-4">
              <div className="mx-auto w-full max-w-lg space-y-4">
                {selectedIsStrength && prefilledFromHistory && (
                  <p className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
                    <History className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    Pre-filled from your last session — adjust any target below.
                  </p>
                )}

                <div className="card space-y-4">
                  {selectedIsStrength ? (
                    <>
                      <div className="grid grid-cols-2 gap-3">
                        <Stepper
                          label="Sets"
                          display={String(sets)}
                          onDecrement={() => setSets((v) => Math.max(1, v - 1))}
                          onIncrement={() => setSets((v) => Math.min(20, v + 1))}
                        />
                        <Stepper
                          label="Reps"
                          display={String(reps)}
                          onDecrement={() => setReps((v) => Math.max(1, v - 1))}
                          onIncrement={() => setReps((v) => Math.min(100, v + 1))}
                        />
                        <div className={showRir ? '' : 'col-span-2'}>
                          <label htmlFor="selector-weight" className="label text-xs">
                            Weight (lb)
                          </label>
                          <input
                            id="selector-weight"
                            type="number"
                            inputMode="decimal"
                            step="any"
                            min={0}
                            max={999}
                            value={weightInput}
                            onChange={(e) => setWeightInput(e.target.value)}
                            onBlur={() => setWeightInput(String(parseWeight(weightInput)))}
                            className="field min-h-11 px-3 py-2 text-sm tabular-nums"
                          />
                        </div>
                        {showRir && (
                          <Stepper
                            label="RIR"
                            display={rir === null ? '—' : String(rir)}
                            decreaseLabel="Decrease RIR"
                            increaseLabel="Increase RIR"
                            headerAction={
                              rir !== null ? (
                                <button
                                  type="button"
                                  onClick={() => setRir(null)}
                                  aria-label="Clear RIR"
                                  className="text-xs font-medium text-slate-500 transition-colors hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200"
                                >
                                  Clear
                                </button>
                              ) : null
                            }
                            onDecrement={() => setRir((v) => stepRir(v, -1))}
                            onIncrement={() => setRir((v) => stepRir(v, 1))}
                          />
                        )}
                      </div>

                      <p className="border-t border-slate-200 pt-3 text-xs tabular-nums text-slate-500 dark:border-slate-700/60 dark:text-slate-400">
                        Applies to all {sets} {sets === 1 ? 'set' : 'sets'}: {reps} reps · {weightValue} lb
                        {showRir && rir !== null ? ` · RIR ${rir}` : ''}
                      </p>
                    </>
                  ) : (
                    <>
                      {selected.description && (
                        <p className="text-sm text-slate-600 dark:text-slate-300">
                          {selected.description}
                        </p>
                      )}
                      <div className="grid grid-cols-2 gap-3">
                        <Stepper
                          label="Duration"
                          display={`${durationMinutes} min`}
                          onDecrement={() => setDurationMinutes((v) => Math.max(5, v - 5))}
                          onIncrement={() => setDurationMinutes((v) => Math.min(240, v + 5))}
                        />
                        <Stepper
                          label="Miles"
                          display={`${distanceMiles} mi`}
                          onDecrement={() =>
                            setDistanceMiles((v) => Math.max(0, Number((v - 0.25).toFixed(2))))
                          }
                          onIncrement={() =>
                            setDistanceMiles((v) => Math.min(50, Number((v + 0.25).toFixed(2))))
                          }
                        />
                      </div>
                    </>
                  )}
                </div>

                {selectedIsStrength && (
                  <div className="card p-0">
                    <button
                      type="button"
                      onClick={() => setDetailsExpanded((open) => !open)}
                      aria-expanded={detailsExpanded}
                      className="flex min-h-11 w-full items-center justify-between px-4 py-3 text-left text-sm font-semibold text-slate-700 dark:text-slate-200"
                    >
                      <span>Form cue &amp; substitutes</span>
                      <ChevronDown
                        className={`h-4 w-4 text-slate-500 transition-transform dark:text-slate-400 ${
                          detailsExpanded ? 'rotate-180' : ''
                        }`}
                        aria-hidden
                      />
                    </button>
                    {detailsExpanded && (
                      <div className="space-y-3 border-t border-slate-200 px-4 py-3 dark:border-slate-700/60">
                        <p className="text-sm text-slate-700 dark:text-slate-200">{cue}</p>
                        {substitutes.length > 0 && (
                          <div>
                            <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                              If this station is taken
                            </h4>
                            <ul className="mt-1.5 space-y-1 text-sm text-slate-600 dark:text-slate-300">
                              {substitutes.map((item) => (
                                <li key={item.id}>
                                  {item.name}
                                  {item.equipment ? ` · ${item.equipment}` : ''}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            <footer
              className="border-t border-slate-200 bg-white/95 px-4 pt-3 backdrop-blur dark:border-slate-700/60 dark:bg-slate-900/95"
              style={{ paddingBottom: 'max(0.75rem, env(safe-area-inset-bottom))' }}
            >
              <div className="mx-auto w-full max-w-lg">
                {selectedAlreadyAdded ? (
                  <div className="flex items-center justify-center gap-2 rounded-xl bg-emerald-50 py-3 text-sm font-semibold text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400">
                    <Check className="h-4 w-4" aria-hidden />
                    Already added
                  </div>
                ) : (
                  <button type="button" onClick={handleAdd} className="btn-primary">
                    <Plus className="h-4 w-4" aria-hidden />
                    {addLabel}
                  </button>
                )}
              </div>
            </footer>
          </div>
        </div>
      )}
    </section>
  );
}
