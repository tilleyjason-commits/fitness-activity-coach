import { useEffect, useMemo, useState } from 'react';
import { addMonths, format, subMonths } from 'date-fns';
import { ChevronLeft, ChevronRight, Dumbbell } from 'lucide-react';
import { BodyProgress } from '~/components/BodyProgress';
import { SkeletonCard } from '~/components/Skeleton';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import {
  listMeasurements,
  listPhotos,
  type BodyMeasurement,
  type ProgressPhoto,
} from '~/lib/plan-repo';
import {
  buildMonthGrid,
  muscleBalance,
  strengthHistory,
  type ScoredExercise,
} from '~/lib/training-surface';
import { getWorkoutHistory } from '~/lib/workout-repo';
import type { WorkoutHistoryEntry } from '~/lib/types';

const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function scored(history: WorkoutHistoryEntry[]): { date: string; exercises: ScoredExercise[] }[] {
  return history.map((entry) => ({
    date: entry.date,
    exercises: entry.exercises.map((exercise) => ({
      id: exercise.exercise.id,
      name: exercise.exercise.name,
      muscleGroup: exercise.exercise.muscleGroup,
      sets: exercise.sets,
    })),
  }));
}

export function ProgressSurfaces({ lens }: { lens: 'calendar' | 'body' | 'strength' }) {
  const { user } = useAuth();
  const { profile } = useProfile();
  const [history, setHistory] = useState<WorkoutHistoryEntry[]>([]);
  const [measurements, setMeasurements] = useState<BodyMeasurement[]>([]);
  const [photos, setPhotos] = useState<ProgressPhoto[]>([]);
  const [selected, setSelected] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [viewMonth, setViewMonth] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!user) return;
    let active = true;
    Promise.all([getWorkoutHistory(user.id), listMeasurements(user.id), listPhotos(user.id)])
      .then(([workouts, measured, images]) => {
        if (!active) return;
        setHistory(workouts);
        setMeasurements(measured);
        setPhotos(images);
      })
      .catch((e: unknown) => {
        if (active) setError(e instanceof Error ? e.message : 'Could not load progress');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [user]);

  const month = useMemo(
    () => buildMonthGrid(viewMonth.getFullYear(), viewMonth.getMonth()),
    [viewMonth],
  );
  const workoutDates = useMemo(() => new Set(history.map((entry) => entry.date)), [history]);
  const photoDates = useMemo(() => new Set(photos.map((photo) => photo.takenOn)), [photos]);
  const measureDates = useMemo(
    () => new Set(measurements.map((row) => row.measuredOn)),
    [measurements],
  );
  const selectedWorkouts = useMemo(
    () => history.filter((entry) => entry.date === selected),
    [history, selected],
  );
  const sessions = useMemo(() => scored(history), [history]);
  const balance = useMemo(
    () => muscleBalance(sessions.flatMap((session) => session.exercises)),
    [sessions],
  );
  const names = useMemo(
    () => [
      ...new Map(
        sessions.flatMap((session) =>
          session.exercises.map((exercise) => [exercise.id, exercise.name] as const),
        ),
      ).entries(),
    ],
    [sessions],
  );

  if (loading) {
    return (
      <div className="space-y-3">
        <SkeletonCard label="Loading progress" lines={['w-1/3', 'w-full', 'w-2/3']} />
        <SkeletonCard label="Loading progress details" lines={['w-1/2', 'w-full']} />
      </div>
    );
  }
  if (error) return <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>;

  if (lens === 'calendar') {
    return (
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="card" aria-label="Training calendar">
          <div className="mb-3 flex items-center justify-between">
            <button
              type="button"
              aria-label="Previous month"
              onClick={() => setViewMonth((prev) => subMonths(prev, 1))}
              className="flex min-h-11 min-w-11 items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
            >
              <ChevronLeft className="h-5 w-5" aria-hidden />
            </button>
            <h2 className="text-sm font-semibold">{format(viewMonth, 'MMMM yyyy')}</h2>
            <button
              type="button"
              aria-label="Next month"
              onClick={() => setViewMonth((prev) => addMonths(prev, 1))}
              className="flex min-h-11 min-w-11 items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-200"
            >
              <ChevronRight className="h-5 w-5" aria-hidden />
            </button>
          </div>
          <div className="mb-1 grid grid-cols-7 text-center text-[11px] font-medium text-slate-500 dark:text-slate-400">
            {WEEKDAY_LABELS.map((day) => (
              <span key={day}>{day}</span>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-1">
            {month.map((cell) => {
              const hasWorkout = workoutDates.has(cell.date);
              const hasPhoto = photoDates.has(cell.date);
              const hasMeasure = measureDates.has(cell.date);
              const marks = [
                hasWorkout ? 'workout' : '',
                hasPhoto ? 'photo' : '',
                hasMeasure ? 'measurement' : '',
              ].filter(Boolean);
              const isSelected = selected === cell.date;
              return (
                <button
                  key={cell.date}
                  type="button"
                  onClick={() => {
                    setSelected(cell.date);
                    if (!cell.inMonth) {
                      const d = new Date(`${cell.date}T00:00:00`);
                      setViewMonth(new Date(d.getFullYear(), d.getMonth(), 1));
                    }
                  }}
                  aria-label={marks.length > 0 ? `${cell.date}: ${marks.join(', ')}` : cell.date}
                  aria-pressed={isSelected}
                  className={`flex min-h-11 flex-col items-center justify-center gap-1 rounded-lg text-xs font-medium transition-colors ${
                    cell.inMonth ? '' : 'opacity-40'
                  } ${
                    isSelected
                      ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900'
                      : 'hover:bg-slate-100 dark:hover:bg-slate-700/60'
                  }`}
                >
                  <span className="tabular-nums">{Number(cell.date.slice(-2))}</span>
                  <span className="flex h-1.5 items-center gap-0.5" aria-hidden>
                    {hasWorkout && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />}
                    {hasPhoto && <span className="h-1.5 w-1.5 rounded-full bg-sky-500" />}
                    {hasMeasure && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="mt-3 flex flex-wrap gap-3 border-t border-slate-200 pt-2.5 text-xs text-slate-500 dark:border-slate-700/60 dark:text-slate-400">
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-emerald-500" />
              Workout
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-sky-500" />
              Photo
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-amber-500" />
              Measurement
            </span>
          </div>
        </section>

        <section className="card" aria-label="Selected day">
          <h2 className="section-title">
            {format(new Date(`${selected}T00:00:00`), 'EEEE, MMM d')}
          </h2>
          {selectedWorkouts.length === 0 ? (
            <p className="text-sm text-slate-500 dark:text-slate-400">No workout logged.</p>
          ) : (
            <div className="space-y-3">
              {selectedWorkouts.map((entry) => (
                <ul key={entry.id} className="divide-y divide-slate-200 text-sm dark:divide-slate-700/60">
                  {entry.exercises.map((exercise) => (
                    <li
                      key={exercise.exercise.id}
                      className="flex items-center justify-between py-2 first:pt-0 last:pb-0"
                    >
                      <span className="font-medium">{exercise.exercise.name}</span>
                      <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">
                        {exercise.sets.filter((set) => set.completed).length} sets
                      </span>
                    </li>
                  ))}
                </ul>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  if (lens === 'body') {
    return (
      <BodyProgress
        userId={user?.id ?? ''}
        goal={profile?.goal_weight_lb ?? null}
        measurements={measurements}
        photos={photos}
        onMeasurements={setMeasurements}
        onPhotos={setPhotos}
      />
    );
  }

  const maxSets = Math.max(1, ...balance.byMuscle.map((row) => row.sets));
  const movementCards = [
    { label: 'Push', sets: balance.movement.push },
    { label: 'Pull', sets: balance.movement.pull },
    { label: 'Legs', sets: balance.movement.legs },
  ];

  return (
    <div className="space-y-4">
      <section className="card" aria-label="Movement balance">
        <h2 className="section-title">Movement balance</h2>
        <div className="grid grid-cols-3 gap-2">
          {movementCards.map((item) => (
            <div
              key={item.label}
              className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-center dark:border-slate-700/60 dark:bg-slate-900/50"
            >
              <p className="text-stat-sm font-bold tabular-nums">{item.sets}</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">{item.label} sets</p>
            </div>
          ))}
        </div>
      </section>

      <section className="card" aria-label="Strength insights">
        <h2 className="section-title">Sets by muscle</h2>
        {balance.byMuscle.length === 0 ? (
          <div className="flex items-center gap-2.5 py-2 text-sm text-slate-500 dark:text-slate-400">
            <Dumbbell className="h-4 w-4 shrink-0" aria-hidden />
            <span>Log completed workouts to see your volume distribution.</span>
          </div>
        ) : (
          <ul className="space-y-2.5">
            {balance.byMuscle.map((row) => {
              const pct = Math.round((row.sets / maxSets) * 100);
              return (
                <li key={row.muscle} className="space-y-1">
                  <div className="flex items-baseline justify-between text-sm">
                    <span className="font-medium capitalize">{row.muscle}</span>
                    <span className="text-xs font-semibold tabular-nums text-slate-500 dark:text-slate-400">
                      {row.sets} set{row.sets === 1 ? '' : 's'}
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700">
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="card" aria-label="Estimated 1RM">
        <h2 className="section-title">Estimated 1RM</h2>
        {names.length === 0 ? (
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Complete weighted sets to track estimated one-rep maxes.
          </p>
        ) : (
          <ul className="divide-y divide-slate-200 dark:divide-slate-700/60">
            {names.slice(0, 8).map(([id, name]) => {
              const points = strengthHistory(sessions, id);
              const latest = points.at(-1);
              return (
                <li
                  key={id}
                  className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                >
                  <span className="truncate text-sm font-medium">{name}</span>
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-slate-700 dark:text-slate-200">
                    {latest ? `${latest.e1rm} lb` : '—'}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

export default ProgressSurfaces;
