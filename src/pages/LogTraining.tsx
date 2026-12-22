import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { format, parseISO } from 'date-fns';
import { Loader2, Plus, Trash2 } from 'lucide-react';
import { useDailyLog } from '~/hooks/useDailyLog';
import { useAuth } from '~/context/AuthContext';
import { useProfile } from '~/context/ProfileContext';
import { getExerciseLogs, replaceExerciseLogs } from '~/lib/db';
import { getWeeklyRoutines, hasCompletedWorkout } from '~/lib/workout-repo';
import { createEmptyWeeklyRoutines, WEEKDAYS } from '~/lib/workout-mappers';
import { friendlyErrorMessage, logTechnicalError } from '~/lib/user-errors';
import type {
  DailyLog,
  DailyRoutine,
  ExerciseLog,
  ExerciseLogInsert,
  Weekday,
  WeeklyRoutines,
} from '~/lib/types';
import { PageHeader } from '~/components/PageHeader';
import { ToggleRow } from '~/components/ToggleRow';

interface ExerciseEntry {
  name: string;
  targetSets: number | null;
  targetReps: string | null;
  sets: string;
  reps: string;
  weight: string;
  rir: string;
  /** Row comes from the selected routine (fixed name) rather than saved/custom. */
  fromRoutine: boolean;
}

const CUSTOM_SESSION = '__custom__';
// Same 0-10 range as live logging, so a saved average always has an option.
const RIR_OPTIONS = Array.from({ length: 11 }, (_, rir) => String(rir));

function toStr(value: number | null): string {
  return value === null ? '' : String(value);
}

function toNum(value: string): number | null {
  return value.trim() === '' ? null : Number(value);
}

function routineLabel(routine: DailyRoutine): string {
  const trimmed = routine.name.trim();
  return trimmed ? `${routine.day} — ${trimmed}` : routine.day;
}

function routineSessionValue(routine: DailyRoutine): string {
  return routine.name.trim() || routine.day;
}

function entriesFromSaved(savedExercises: ExerciseLog[]): ExerciseEntry[] {
  return savedExercises.map((saved) => ({
    name: saved.exercise_name,
    targetSets: saved.target_sets,
    targetReps: saved.target_reps,
    sets: toStr(saved.sets_completed),
    reps: toStr(saved.reps_completed),
    weight: toStr(saved.weight_lb),
    rir: toStr(saved.rir),
    fromRoutine: false,
  }));
}

/**
 * Routine rows (prefilled from a saved row of the same name), followed by
 * every saved exercise the routine does not list. Save replaces the day's
 * exercise_logs with what this grid holds, so a saved row left out here
 * would be deleted.
 */
function entriesFromRoutine(routine: DailyRoutine, savedExercises: ExerciseLog[]): ExerciseEntry[] {
  const remaining = [...savedExercises];
  const routineEntries = routine.exercises.map((item): ExerciseEntry => {
    const index = remaining.findIndex(
      (e) => e.exercise_name.toLowerCase() === item.exercise.name.toLowerCase(),
    );
    const saved = index >= 0 ? remaining.splice(index, 1)[0] : undefined;
    return {
      name: item.exercise.name,
      targetSets: item.targetSets,
      targetReps: String(item.targetReps),
      sets: saved ? toStr(saved.sets_completed) : '',
      reps: saved ? toStr(saved.reps_completed) : '',
      weight: saved ? toStr(saved.weight_lb) : '',
      rir: saved ? toStr(saved.rir) : '',
      fromRoutine: true,
    };
  });
  return [...routineEntries, ...entriesFromSaved(remaining)];
}

interface SavedExercisesState {
  logId: string | null;
  rows: ExerciseLog[];
  /** 'unknown': the day's daily_logs row itself is not known for this date. */
  status: 'unknown' | 'loading' | 'loaded' | 'failed';
}

export default function LogTraining() {
  const navigate = useNavigate();
  const today = format(new Date(), 'yyyy-MM-dd');
  const [date, setDate] = useState(today);
  const { log, loading, saving, error, loadError, save, reload } = useDailyLog(date);
  const { user } = useAuth();
  const { profile } = useProfile();
  const [hasLiveWorkout, setHasLiveWorkout] = useState(false);
  const [routines, setRoutines] = useState<WeeklyRoutines>(() => createEmptyWeeklyRoutines());

  const coachingFlags = profile?.coaching_flags ?? [];
  const hasKneeLimit = coachingFlags.includes('knee_limited');
  const hasShoulderLimit = coachingFlags.includes('shoulder_limited');

  // Load user's weekly routines once per signed-in user.
  useEffect(() => {
    if (!user) return;
    let active = true;
    getWeeklyRoutines(user.id)
      .then((data) => {
        if (active) setRoutines(data);
      })
      .catch(() => {
        if (active) setRoutines(createEmptyWeeklyRoutines());
      });
    return () => {
      active = false;
    };
  }, [user]);

  // A session logged live on the Workout tab already feeds the coach. Saving
  // this form for the same date would replace its exercise summary.
  useEffect(() => {
    if (!user) return;
    let active = true;
    hasCompletedWorkout(user.id, date)
      .then((v) => {
        if (active) setHasLiveWorkout(v);
      })
      .catch(() => {
        if (active) setHasLiveWorkout(false);
      });
    return () => {
      active = false;
    };
  }, [user, date]);

  // Only routines with strength exercises are offered here: this form logs
  // strength work, and a cardio-only routine would render an empty grid.
  const configuredRoutines = useMemo(
    () => WEEKDAYS.map((day) => routines[day]).filter((r) => r.exercises.length > 0),
    [routines],
  );

  const [selectedDay, setSelectedDay] = useState<Weekday | typeof CUSTOM_SESSION>(CUSTOM_SESSION);
  const [customSessionName, setCustomSessionName] = useState('');
  const [entries, setEntries] = useState<ExerciseEntry[]>([]);
  const [saved, setSaved] = useState<SavedExercisesState>({
    logId: null,
    rows: [],
    status: 'loaded',
  });
  const [savedAttempt, setSavedAttempt] = useState(0);
  const savedExercises = saved.rows;
  // The day's row must be known for THIS date: loaded, or confirmed absent.
  // After a failed read the row may still exist on the server, and a row
  // left over from another date would send its exercises into this day.
  const dailyLogKnown = !loadError && (log === null || log.log_date === date);
  // Save replaces the day's exercise_logs, so it is allowed only once every
  // saved row for this exact log is in the grid.
  const savedReady =
    dailyLogKnown && saved.status === 'loaded' && saved.logId === (log?.id ?? null);
  const [compoundRir, setCompoundRir] = useState('');
  const [isolationRir, setIsolationRir] = useState('');
  const [doubleProgression, setDoubleProgression] = useState(false);
  const [squatDone, setSquatDone] = useState(false);
  const [ohpDone, setOhpDone] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Prefill from an existing row for the selected date (or match the date's routine).
  useEffect(() => {
    if (loading) return;
    const dateWeekday = format(parseISO(date), 'EEEE') as Weekday;
    const weekdayRoutine = configuredRoutines.find((r) => r.day === dateWeekday) ?? null;
    // A failed read (or a row from another date) says nothing about this
    // date: show none of it, and keep Save off until a read succeeds.
    const logUnknown = Boolean(loadError) || (log !== null && log.log_date !== date);

    if (!log || logUnknown) {
      if (weekdayRoutine) {
        setSelectedDay(weekdayRoutine.day);
        setCustomSessionName('');
      } else {
        setSelectedDay(CUSTOM_SESSION);
        setCustomSessionName('');
      }
      setSaved({ logId: null, rows: [], status: logUnknown ? 'unknown' : 'loaded' });
      setCompoundRir('');
      setIsolationRir('');
      setDoubleProgression(false);
      setSquatDone(false);
      setOhpDone(false);
      return;
    }

    const savedType = log.training_session_type?.trim() ?? '';
    const matchingRoutine = savedType
      ? configuredRoutines.find(
          (r) =>
            routineSessionValue(r).toLowerCase() === savedType.toLowerCase() ||
            r.day.toLowerCase() === savedType.toLowerCase(),
        )
      : weekdayRoutine;

    if (matchingRoutine) {
      setSelectedDay(matchingRoutine.day);
      setCustomSessionName('');
    } else {
      setSelectedDay(CUSTOM_SESSION);
      setCustomSessionName(savedType);
    }

    setCompoundRir(toStr(log.compound_rir));
    setIsolationRir(toStr(log.isolation_rir));
    setDoubleProgression(log.double_progression_followed ?? false);
    setSquatDone(log.barbell_squat_done);
    setOhpDone(log.barbell_ohp_done);
    let active = true;
    const logId = log.id;
    setSaved({ logId, rows: [], status: 'loading' });
    getExerciseLogs([logId])
      .then((rows) => {
        if (active) setSaved({ logId, rows, status: 'loaded' });
      })
      .catch(() => {
        if (active) setSaved({ logId, rows: [], status: 'failed' });
      });
    return () => {
      active = false;
    };
  }, [log, loading, loadError, date, configuredRoutines, savedAttempt]);

  const activeRoutine =
    selectedDay === CUSTOM_SESSION
      ? null
      : (configuredRoutines.find((r) => r.day === selectedDay) ?? null);

  // Rebuild the entry grid whenever the selected routine or saved exercises change.
  useEffect(() => {
    if (activeRoutine) {
      setEntries(entriesFromRoutine(activeRoutine, savedExercises));
    } else {
      setEntries(entriesFromSaved(savedExercises));
    }
  }, [activeRoutine, savedExercises]);

  function updateEntry(index: number, field: keyof ExerciseEntry, value: string) {
    setEntries((current) =>
      current.map((entry, i) => (i === index ? { ...entry, [field]: value } : entry)),
    );
  }

  function addCustomExercise() {
    setEntries((current) => [
      ...current,
      {
        name: '',
        targetSets: null,
        targetReps: null,
        sets: '',
        reps: '',
        weight: '',
        rir: '',
        fromRoutine: false,
      },
    ]);
  }

  function removeExercise(index: number) {
    setEntries((current) => current.filter((_, i) => i !== index));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaveError(null);
    if (!savedReady) {
      setSaveError('Saved exercises for this date have not loaded yet. Try again in a moment.');
      return;
    }

    const sessionType = activeRoutine
      ? routineSessionValue(activeRoutine)
      : customSessionName.trim() || null;

    const patch: Partial<DailyLog> = {
      training_done: true,
      training_session_type: sessionType,
      compound_rir: toNum(compoundRir),
      isolation_rir: toNum(isolationRir),
      double_progression_followed: doubleProgression,
      barbell_squat_done: squatDone,
      barbell_ohp_done: ohpDone,
    };
    const saved = await save(patch);
    if (!saved) return;

    const inserts: ExerciseLogInsert[] = [];
    entries.forEach((entry) => {
      const name = entry.name.trim();
      if (!name) return;
      const hasData = [entry.sets, entry.reps, entry.weight, entry.rir].some(
        (v) => v.trim() !== '',
      );
      if (!hasData) return;
      inserts.push({
        daily_log_id: saved.id,
        exercise_name: name,
        sets_completed: toNum(entry.sets),
        target_sets: entry.targetSets,
        reps_completed: toNum(entry.reps),
        target_reps: entry.targetReps,
        weight_lb: toNum(entry.weight),
        rir: toNum(entry.rir),
        notes: null,
      });
    });

    try {
      await replaceExerciseLogs(saved.id, inserts);
      navigate('/');
    } catch (e) {
      logTechnicalError('training-exercises-save', e);
      setSaveError(friendlyErrorMessage(e, 'save'));
    }
  }

  const hasRoutines = configuredRoutines.length > 0;

  return (
    <form onSubmit={handleSubmit}>
      <PageHeader
        title="Add a Missed Session"
        subtitle="For training you did not track live"
        backTo="/log"
      />

      {hasLiveWorkout && (
        <div role="status" className="card mb-4 border-l-4 border-l-amber-500">
          <p className="text-sm text-slate-700 dark:text-slate-200">
            A workout was already logged live for this date, and the coach is scoring it. Saving
            this form replaces that day&apos;s exercise summary.{' '}
            <Link to="/training" className="font-semibold underline">
              Open the Workout tab
            </Link>
          </p>
        </div>
      )}

      <div className="mb-4 grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="date" className="label">
            Date
          </label>
          <input
            id="date"
            type="date"
            value={date}
            max={today}
            onChange={(e) => setDate(e.target.value)}
            className="field"
          />
        </div>
        <div>
          <label htmlFor="session" className="label">
            Session
          </label>
          {hasRoutines ? (
            <select
              id="session"
              value={selectedDay}
              onChange={(e) => setSelectedDay(e.target.value as Weekday | typeof CUSTOM_SESSION)}
              className="field"
            >
              {configuredRoutines.map((routine) => (
                <option key={routine.day} value={routine.day}>
                  {routineLabel(routine)}
                </option>
              ))}
              <option value={CUSTOM_SESSION}>Custom / other</option>
            </select>
          ) : (
            <input
              id="session"
              type="text"
              value={customSessionName}
              onChange={(e) => setCustomSessionName(e.target.value)}
              placeholder="e.g. Push, Full Body"
              className="field"
            />
          )}
        </div>
      </div>

      {hasRoutines && selectedDay === CUSTOM_SESSION && (
        <div className="mb-4">
          <label htmlFor="custom-session-name" className="label">
            Session name (optional)
          </label>
          <input
            id="custom-session-name"
            type="text"
            value={customSessionName}
            onChange={(e) => setCustomSessionName(e.target.value)}
            placeholder="e.g. Push, Full Body"
            className="field"
          />
        </div>
      )}

      <section className="mb-4 space-y-3" aria-label="Exercises">
        <div className="flex items-center justify-between gap-2">
          <h2 className="section-title mb-0">Exercises</h2>
          <button
            type="button"
            onClick={addCustomExercise}
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-500/10"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            Add exercise
          </button>
        </div>
        {loadError && (
          <div className="card">
            <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
              Could not load this date&apos;s training log. Saving is paused so saved exercises are
              not overwritten.
            </p>
            <button
              type="button"
              onClick={() => void reload()}
              className="min-h-11 rounded-xl bg-emerald-700 px-4 text-sm font-semibold text-white transition-colors hover:bg-emerald-800"
            >
              Retry
            </button>
          </div>
        )}
        {saved.status === 'failed' && saved.logId === (log?.id ?? null) && (
          <div className="card">
            <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
              Could not load the saved exercises for this date. Saving is paused so they are not
              overwritten.
            </p>
            <button
              type="button"
              onClick={() => setSavedAttempt((n) => n + 1)}
              className="min-h-11 rounded-xl bg-emerald-700 px-4 text-sm font-semibold text-white transition-colors hover:bg-emerald-800"
            >
              Retry
            </button>
          </div>
        )}
        {entries.length === 0 ? (
          <div className="card text-sm text-slate-500 dark:text-slate-400">
            No exercises selected. Add exercises below or save the session summary directly.
          </div>
        ) : (
          entries.map((entry, index) => (
            <div key={`${entry.fromRoutine ? 'routine' : 'custom'}-${index}`} className="card">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                {entry.fromRoutine ? (
                  <>
                    <span className="text-sm font-semibold">{entry.name}</span>
                    {entry.targetSets != null && entry.targetReps != null && (
                      <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
                        target {entry.targetSets} × {entry.targetReps}
                      </span>
                    )}
                  </>
                ) : (
                  <div className="flex w-full items-center gap-2">
                    <input
                      type="text"
                      aria-label={`Exercise ${index + 1} name`}
                      value={entry.name}
                      onChange={(e) => updateEntry(index, 'name', e.target.value)}
                      placeholder="Exercise name"
                      className="field py-1.5 text-sm"
                    />
                    <button
                      type="button"
                      aria-label={`Remove exercise ${index + 1}`}
                      onClick={() => removeExercise(index)}
                      className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-red-600 dark:text-slate-400 dark:hover:bg-slate-700"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                )}
              </div>
              <div className="grid grid-cols-4 gap-2">
                <div>
                  <label htmlFor={`sets-${index}`} className="label text-xs">
                    Sets
                  </label>
                  <input
                    id={`sets-${index}`}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={10}
                    value={entry.sets}
                    onChange={(e) => updateEntry(index, 'sets', e.target.value)}
                    className="field px-2 py-2 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor={`reps-${index}`} className="label text-xs">
                    Reps
                  </label>
                  <input
                    id={`reps-${index}`}
                    type="number"
                    inputMode="numeric"
                    min={0}
                    max={50}
                    value={entry.reps}
                    onChange={(e) => updateEntry(index, 'reps', e.target.value)}
                    className="field px-2 py-2 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor={`weight-${index}`} className="label text-xs">
                    Lb
                  </label>
                  <input
                    id={`weight-${index}`}
                    type="number"
                    inputMode="decimal"
                    min={0}
                    step="0.5"
                    value={entry.weight}
                    onChange={(e) => updateEntry(index, 'weight', e.target.value)}
                    className="field px-2 py-2 text-sm"
                  />
                </div>
                <div>
                  <label htmlFor={`rir-${index}`} className="label text-xs">
                    RIR
                  </label>
                  <select
                    id={`rir-${index}`}
                    value={entry.rir}
                    onChange={(e) => updateEntry(index, 'rir', e.target.value)}
                    className="field px-2 py-2 text-sm"
                  >
                    <option value="">—</option>
                    {RIR_OPTIONS.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          ))
        )}
      </section>

      <section className="mb-4" aria-label="Session effort">
        <h2 className="section-title">Session effort</h2>
        <div className="mb-3 grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="compound-rir" className="label">
              Compound RIR
            </label>
            <select
              id="compound-rir"
              value={compoundRir}
              onChange={(e) => setCompoundRir(e.target.value)}
              className="field"
            >
              <option value="">Not set</option>
              {RIR_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="isolation-rir" className="label">
              Isolation RIR
            </label>
            <select
              id="isolation-rir"
              value={isolationRir}
              onChange={(e) => setIsolationRir(e.target.value)}
              className="field"
            >
              <option value="">Not set</option>
              {RIR_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="space-y-3">
          <ToggleRow
            label="Double progression followed"
            description="Reps to top of range before adding weight"
            checked={doubleProgression}
            onChange={setDoubleProgression}
          />
          <ToggleRow
            label="Barbell squat done"
            description={hasKneeLimit ? 'Flagged as knee risk per your profile' : undefined}
            checked={squatDone}
            onChange={setSquatDone}
          />
          <ToggleRow
            label="Barbell OHP done"
            description={hasShoulderLimit ? 'Flagged as shoulder risk per your profile' : undefined}
            checked={ohpDone}
            onChange={setOhpDone}
          />
        </div>
      </section>

      {/* A load failure has its own message and Retry above. */}
      {((error && !loadError) || saveError) && (
        <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">
          {(loadError ? null : error) ?? saveError}
        </p>
      )}

      <button type="submit" disabled={saving || loading || !savedReady} className="btn-primary">
        {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
        Save training
      </button>
    </form>
  );
}
