import { useState } from 'react';
import { ChevronDown, ChevronUp, Loader2, RefreshCw, RotateCcw } from 'lucide-react';
import type { WorkoutHistoryEntry } from '~/lib/types';
import type { UnitSystem } from '~/lib/units';
import { describeLoggedSets, summarizeLoggedExercise } from '~/lib/workout-mappers';

interface WorkoutHistoryProps {
  history: WorkoutHistoryEntry[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  /** Cap the list (e.g. for the dashboard preview); omit to show everything. */
  limit?: number;
  /** Optional handler to reload a prior workout as today's active workout. */
  onReload?: (entry: WorkoutHistoryEntry) => void;
  /** Preferred display unit system; canonical storage is lb. Defaults to 'us'. */
  units?: UnitSystem;
}

export function formatHistoryDate(date: string) {
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

/** Past completed workouts, newest first; tap an entry to expand its exercises. */
export function WorkoutHistory({
  history,
  loading,
  error,
  onRetry,
  limit,
  onReload,
  units = 'us',
}: WorkoutHistoryProps) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());

  function toggleExpanded(id: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  if (loading) {
    return (
      <div className="flex justify-center py-10">
        <Loader2 className="h-6 w-6 animate-spin text-emerald-500" aria-label="Loading history" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="card text-center">
        <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="mx-auto flex items-center gap-2 rounded-xl bg-slate-200 px-4 py-2 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
        >
          <RefreshCw className="h-4 w-4" />
          Retry
        </button>
      </div>
    );
  }

  if (history.length === 0) {
    return (
      <div className="card py-8 text-center">
        <p className="text-sm text-slate-500 dark:text-slate-400">
          No workouts logged yet. Complete your first workout to see it here.
        </p>
      </div>
    );
  }

  const entries = limit ? history.slice(0, limit) : history;

  return (
    <div className="space-y-3">
      {entries.map((entry) => {
        const expanded = expandedIds.has(entry.id);
        const totalExercises = entry.exercises.length + entry.cardioExercises.length;

        return (
          <article key={entry.id} className="card">
            <button
              type="button"
              onClick={() => toggleExpanded(entry.id)}
              aria-expanded={expanded}
              className="flex w-full items-center justify-between gap-2 text-left"
            >
              <div>
                <h3 className="text-sm font-semibold">{formatHistoryDate(entry.date)}</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {entry.completedSets}/{entry.totalSets} sets completed
                  {entry.totalCardioMinutes > 0 && ` · ${entry.totalCardioMinutes} min cardio`}
                  {entry.totalCardioMiles > 0 && ` · ${entry.totalCardioMiles} mi`}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2 text-slate-500 dark:text-slate-400">
                <span className="text-xs">
                  {totalExercises} exercise{totalExercises === 1 ? '' : 's'}
                </span>
                {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
              </div>
            </button>

            {expanded && (
              <div className="mt-3 border-t border-slate-200 pt-3 dark:border-slate-700/60">
              <ul className="space-y-2.5">
                {entry.exercises.map((workoutExercise, wi) => {
                  const summary = summarizeLoggedExercise(workoutExercise, units);
                  const loggedSets = describeLoggedSets(workoutExercise, units);
                  return (
                    <li
                      key={`${entry.id}-${workoutExercise.exercise.id}-${wi}`}
                      className="text-sm"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-medium">{workoutExercise.exercise.name}</span>
                        <span className="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                          {summary}
                        </span>
                      </div>
                      {loggedSets.length > 0 && (
                        <ul className="mt-1 space-y-0.5 pl-2 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                          {loggedSets.map((item, setIdx) => (
                            <li key={setIdx} className="flex items-baseline gap-1.5">
                              <span className={item.isWarmup ? 'font-medium text-amber-600 dark:text-amber-400' : 'font-medium'}>
                                {item.label}:
                              </span>
                              <span>{item.detail}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
                {entry.cardioExercises.map((cardioExercise, ci) => (
                  <li
                    key={`${entry.id}-${cardioExercise.equipment.id}-${ci}`}
                    className="flex items-baseline justify-between gap-2 text-sm"
                  >
                    <span className="font-medium">{cardioExercise.equipment.name}</span>
                    <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
                      {cardioExercise.durationMinutes} min
                      {(cardioExercise.distanceMiles ?? 0) > 0 &&
                        ` · ${cardioExercise.distanceMiles} mi`}
                      {' · '}
                      {cardioExercise.equipment.category}
                    </span>
                  </li>
                ))}
              </ul>
              {onReload && (
                <button
                  type="button"
                  onClick={() => onReload(entry)}
                  aria-label={`Reload workout from ${formatHistoryDate(entry.date)}`}
                  className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-800"
                >
                  <RotateCcw className="h-4 w-4" aria-hidden />
                  Reload workout
                </button>
              )}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
