import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createAutosaveController, type AutosaveController, type AutosaveState } from '~/lib/autosave';
import { SaveStatus } from '~/components/SaveStatus';
import type { WorkoutState as WorkoutStateType } from '~/lib/types';
import { useSearchParams } from 'react-router-dom';
import { format } from 'date-fns';
import { CheckCircle2, Loader2, Play, Plus, RefreshCw } from 'lucide-react';
import { useFocusTrap } from '~/hooks/useFocusTrap';
import { useAuth } from '~/context/AuthContext';
import { PageHeader } from '~/components/PageHeader';
import { TrainingTabs } from '~/components/TrainingTabs';
import { ExerciseSelector, type ExerciseInitialTargets } from '~/components/ExerciseSelector';
import { FocusWorkout } from '~/components/FocusWorkout';
import { WorkoutTracker } from '~/components/WorkoutTracker';
import { formatHistoryDate, WorkoutHistory } from '~/components/WorkoutHistory';
import { RestTimer } from '~/components/RestTimer';
import { clearPersistedTimer, hasRunningPersistedTimer } from '~/lib/rest-timer';
import { Skeleton } from '~/components/Skeleton';
import {
  completeWorkout,
  getActiveWorkout,
  getRestTimerDefaultSeconds,
  getWeeklyRoutines,
  getWorkoutHistory,
  hasCompletedWorkout,
  saveRestTimerDefaultSeconds,
  saveRoutine,
  saveWorkoutState,
} from '~/lib/workout-repo';
import {
  flushWorkoutSaveQueue,
  getPendingWorkoutSaves,
  hasPendingWorkoutSaves,
  dequeueWorkoutSave,
  runExclusiveWorkoutDate,
  saveWorkoutWithOfflineQueue,
} from '~/lib/workout-offline-queue';
import { statusAfterOfflineFlush } from '~/lib/offline-flush-status';
import {
  chooseWorkoutToRestore,
  clearWorkoutDraft,
  isSessionInProgress,
  isWorkoutFromHistory,
  persistWorkoutDraft,
  persistWorkoutHistorySource,
  persistWorkoutSourceDay,
  readInProgressDraftDate,
  readWorkoutDraft,
  readWorkoutSourceDay,
  readPendingWorkoutPrefill,
} from '~/lib/workout-draft';
import {
  applyCompletedSetToRoutine,
  createCardioWorkoutExercise,
  createWorkoutExercise,
  createWorkoutFromHistoryEntry,
  applyPreviousSessionToWorkout,
  findLastPerformance,
  exerciseOccurrenceAt,
  exerciseSlotKey,
  exerciseSlotKeys,
  exerciseSlotRebaseAfterRemoval,
  getTodayWeekday,
  getWorkoutTotals,
  TRAINING_DAYS,
  isExercisePrefilled,
  replaceWorkoutWithRoutine,
  routineHasItems,
  setSetRir,
  suggestNextSet,
  updateSetRecord,
  type PastSet,
} from '~/lib/workout-mappers';
import {
  clearPrefilledExercises,
  markExercisesPrefilled,
  readPrefilledExerciseIds,
  replacePrefilledExercises,
} from '~/lib/previous-session-prefill';
import { recordOverloadDecision } from '~/lib/plan-repo';
import { getPreferredUnits } from '~/lib/db';
import { weightFromLb, weightUnitLabel, type UnitSystem } from '~/lib/units';
import { buildScorecard, formatClock } from '~/lib/training-surface';
import type {
  CardioEquipment,
  DailyRoutine,
  Exercise,
  Weekday,
  WeeklyRoutines,
  WorkoutHistoryEntry,
  WorkoutState,
} from '~/lib/types';

type TrainingMode = 'workout' | 'history';

type PendingReplace =
  | { kind: 'routine'; routine: DailyRoutine }
  | { kind: 'history'; entry: WorkoutHistoryEntry };

function routinesWithExercises(weekly: WeeklyRoutines | null, excludeDay?: string): DailyRoutine[] {
  if (!weekly) return [];
  return TRAINING_DAYS.map((day) => weekly[day]).filter(
    (routine) => routine.day !== excludeDay && routineHasItems(routine),
  );
}

function hasCompletedWork(workout: WorkoutState): boolean {
  const totals = getWorkoutTotals(workout);
  return totals.completedSets > 0 || totals.completedCardioCount > 0;
}

/** The workout starts at its first completed set or checked-off cardio item. */
function stampStart(workout: WorkoutState, nowIso: string): WorkoutState {
  return workout.startedAt ? workout : { ...workout, startedAt: nowIso };
}

function calendarDay(): string {
  return format(new Date(), 'yyyy-MM-dd');
}

/**
 * The current calendar date, refreshed on a timer and when the app is resumed
 * rather than on every render: a tap just after midnight must not swap the
 * page to another day underneath the user.
 */
function useCalendarDay(): string {
  const [day, setDay] = useState(calendarDay);
  useEffect(() => {
    const sync = () => setDay(calendarDay());
    const timer = setInterval(sync, 60_000);
    window.addEventListener('focus', sync);
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', sync);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  return day;
}

function OtherDayButtons({
  routines,
  onStart,
}: {
  routines: DailyRoutine[];
  onStart: (routine: DailyRoutine) => void;
}) {
  return routines.map((routine) => (
    <button
      key={routine.day}
      type="button"
      aria-label={`Start ${routine.day}`}
      onClick={() => onStart(routine)}
      className="min-h-11 w-full rounded-xl border border-slate-300 py-2.5 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
    >
      {routine.name ? `${routine.day} · ${routine.name}` : routine.day}
    </button>
  ));
}

/** Mirrors an exercise card: title, target line, then the set rows. */
function LoadingSkeleton() {
  return (
    <div className="space-y-3" role="status" aria-live="polite" aria-label="Loading workout">
      <span className="sr-only">Loading workout</span>
      {[0, 1, 2].map((i) => (
        <div key={i} className="card">
          <div className="mb-3 flex items-start gap-2.5">
            <Skeleton className="h-6 w-6 shrink-0 rounded-full" />
            <span className="block w-full space-y-1.5">
              <Skeleton className="h-3.5 w-2/5" />
              <Skeleton className="h-3 w-3/5" />
            </span>
          </div>
          <div className="space-y-2">
            <Skeleton className="h-11 w-full rounded-xl" />
            <Skeleton className="h-11 w-full rounded-xl" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Training tab: live workout logging with history and routine kick-off. */
export default function TrainingPage() {
  const { user } = useAuth();
  const calendarToday = useCalendarDay();

  // Deep-linkable tab: /training?tab=history opens with History selected
  // (the Routines page "History" tab relies on this).
  const [searchParams] = useSearchParams();
  const [mode, setMode] = useState<TrainingMode>(() =>
    searchParams.get('tab') === 'history' ? 'history' : 'workout',
  );
  const [workout, setWorkout] = useState<WorkoutState | null>(null);
  // The day this page is working on. A started workout keeps its own date past
  // midnight, including after a reload, so it is logged and finished on the
  // day it began. Everything else follows the calendar.
  const nowMs = Date.now();
  const sessionDate = workout
    ? (isSessionInProgress(workout, nowMs) ? workout.date : null)
    : (user ? readInProgressDraftDate(user.id, nowMs) : null);
  const today = sessionDate ?? calendarToday;
  const displayedWorkoutDateRef = useRef(today);
  displayedWorkoutDateRef.current = workout?.date ?? today;
  const [completedToday, setCompletedToday] = useState(false);
  const [todayRoutine, setTodayRoutine] = useState<DailyRoutine | null>(null);
  const [weeklyRoutines, setWeeklyRoutines] = useState<WeeklyRoutines | null>(null);
  const [sourceDay, setSourceDay] = useState<Weekday | null>(null);
  const [dayPickerOpen, setDayPickerOpen] = useState(false);
  const [pendingReplace, setPendingReplace] = useState<PendingReplace | null>(null);
  const todayRoutineRef = useRef<DailyRoutine | null>(null);
  const sourceRoutineRef = useRef<DailyRoutine | null>(null);
  const suppressRoutineLearningRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [history, setHistory] = useState<WorkoutHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [restDefaultSeconds, setRestDefaultSeconds] = useState(90);
  const [units, setUnits] = useState<UnitSystem>('us');
  // Reopen the rest-timer sheet on mount if a countdown was still running
  // when the page last unloaded (app switch, phone lock) — RestTimer itself
  // restores the actual countdown from the same persisted state.
  const [showRestTimer, setShowRestTimer] = useState(() => hasRunningPersistedTimer());
  const [restTimerKey, setRestTimerKey] = useState(0);

  // Operate-mode layout: mid-session the exercise browser stays collapsed
  // behind an "Add exercise" row; it is always expanded for an empty workout.
  const [showSelector, setShowSelector] = useState(false);

  const [confirmFinish, setConfirmFinish] = useState(false);
  const [layout, setLayout] = useState<'list' | 'focus'>('list');
  const [focusIndex, setFocusIndex] = useState(0);
  const [exertion, setExertion] = useState(7);
  const [decisions, setDecisions] = useState<Record<string, 'accept' | 'skip'>>({});
  const restSecondsRef = useRef(0);
  const [finishing, setFinishing] = useState(false);
  const finishDialogRef = useRef<HTMLDivElement>(null);
  const dayPickerRef = useRef<HTMLDivElement>(null);
  const replaceDialogRef = useRef<HTMLDivElement>(null);
  const closeFinishDialog = useCallback(() => {
    if (!finishing) setConfirmFinish(false);
  }, [finishing]);
  useFocusTrap(finishDialogRef, confirmFinish && workout !== null, closeFinishDialog);
  useFocusTrap(dayPickerRef, dayPickerOpen, () => setDayPickerOpen(false));
  useFocusTrap(replaceDialogRef, pendingReplace !== null, () => setPendingReplace(null));

  // True when local workout state has edits not yet handed to the autosaver.
  const dirtyRef = useRef(false);
  // StrictMode can overlap mount loads. Only the newest request may publish
  // state, and starting a workout invalidates any request still in flight.
  const loadWorkoutRequestRef = useRef(0);
  // Keep the guard in memory too: denied/quota-limited localStorage must not
  // let late history overwrite edits during this mount.
  const prefilledExerciseIdsRef = useRef(new Set<string>());
  const pendingPrefillRef = useRef(new Map<string, string>());
  const markPrefilled = useCallback((date: string, keys: Iterable<string>) => {
    if (!user) return;
    const values = [...keys];
    for (const key of values) {
      prefilledExerciseIdsRef.current.add(`${user.id}:${date}:${key}`);
      pendingPrefillRef.current.delete(key);
      // A legacy bare-id marker covered every copy, so drop it entirely.
      const hash = key.lastIndexOf('#');
      if (hash > 0) pendingPrefillRef.current.delete(key.slice(0, hash));
    }
    markExercisesPrefilled(user.id, date, values);
  }, [user]);

  // Single-flight coalescing autosave: one save in flight, newest snapshot
  // wins, stale completions ignored (see src/lib/autosave.ts).
  const autosaveRef = useRef<AutosaveController<WorkoutStateType> | null>(null);
  const routineAutosaveRef = useRef<AutosaveController<DailyRoutine> | null>(null);
  const flushEpochRef = useRef(0);
  const [autosaveState, setAutosaveState] = useState<AutosaveState>({
    status: 'idle',
    error: null,
  });

  function publishQueuedFlush(userId: string, queuedDates: ReadonlySet<string>) {
    const date = displayedWorkoutDateRef.current;
    const pendingToday = getPendingWorkoutSaves(userId).filter((item) => item.snapshot.date === date);
    const queuedError = pendingToday.find((item) => item.lastError)?.lastError ?? null;
    const live = autosaveRef.current?.getState().status ?? null;
    if (pendingToday.length > 0 && !queuedError) {
      if (live !== 'pending' && live !== 'saving' && live !== 'error') {
        setAutosaveState({ status: 'pending', error: null });
      }
      return;
    }
    const wroteThisDate = queuedDates.has(date) && pendingToday.length === 0 && !queuedError;
    const next = statusAfterOfflineFlush(live, {
      flushed: wroteThisDate ? 1 : 0,
      lastError: queuedError,
    });
    if (next) setAutosaveState(next);
  }

  function retrySave() {
    const controller = autosaveRef.current;
    controller?.retry();
    if (!user || !controller) return;
    const userId = user.id;
    const epoch = flushEpochRef.current;
    const date = displayedWorkoutDateRef.current;
    if (!getPendingWorkoutSaves(userId).some((item) => item.snapshot.date === date)) return;
    void flushWorkoutSaveQueue(userId, (snapshot) => saveWorkoutState(userId, snapshot)).then(() => {
      if (epoch !== flushEpochRef.current || autosaveRef.current !== controller) return;
      publishQueuedFlush(userId, new Set([date]));
    });
  }

  useEffect(() => {
    if (!user) return;
    const userId = user.id;
    const epoch = ++flushEpochRef.current;
    const controller = createAutosaveController<WorkoutStateType>(
      (snapshot) => saveWorkoutWithOfflineQueue(userId, snapshot, (next) => saveWorkoutState(userId, next)),
      { debounceMs: 1200 },
    );
    // Drain any offline-queued saves from earlier sessions for this user only.
    if (hasPendingWorkoutSaves(userId)) {
      const queuedDates = new Set(
        getPendingWorkoutSaves(userId).map((item) => item.snapshot.date),
      );
      void flushWorkoutSaveQueue(userId, (snapshot) => saveWorkoutState(userId, snapshot)).then(() => {
        if (epoch !== flushEpochRef.current || autosaveRef.current !== controller) return;
        publishQueuedFlush(userId, queuedDates);
      });
    }
    autosaveRef.current = controller;
    setAutosaveState(controller.getState());
    const unsubscribe = controller.subscribe(setAutosaveState);
    const routineController = createAutosaveController<DailyRoutine>(
      async (snapshot) => {
        try {
          await saveRoutine(snapshot);
        } catch (e) {
          setSaveError(e instanceof Error ? e.message : 'Failed to save routine targets');
          throw e;
        }
      },
      { debounceMs: 400 },
    );
    routineAutosaveRef.current = routineController;
    return () => {
      flushEpochRef.current += 1;
      unsubscribe();
      controller.dispose();
      autosaveRef.current = null;
      routineController.dispose();
      routineAutosaveRef.current = null;
    };
  }, [user]);

  const loadWorkout = useCallback(async () => {
    const requestId = ++loadWorkoutRequestRef.current;
    if (!user) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [active, routines, restDefault, alreadyCompleted, preferredUnits] = await Promise.all([
        getActiveWorkout(user.id, today),
        getWeeklyRoutines(user.id),
        getRestTimerDefaultSeconds(user.id),
        hasCompletedWorkout(user.id, today),
        getPreferredUnits(user.id).catch(() => 'us' as UnitSystem),
      ]);
      if (requestId !== loadWorkoutRequestRef.current) return;
      dirtyRef.current = false;
      setRestDefaultSeconds(restDefault);
      setUnits(preferredUnits);
      setCompletedToday(alreadyCompleted);

      const routine = routines[getTodayWeekday()];
      const routinePreset = routine && routineHasItems(routine) ? routine : null;
      todayRoutineRef.current = routinePreset;
      setTodayRoutine(routinePreset);
      setWeeklyRoutines(routines);

      const draft = readWorkoutDraft(user.id, today);
      const restored = chooseWorkoutToRestore({
        cloud: active,
        draft,
        completedToday: alreadyCompleted,
      });

      if (!restored && !alreadyCompleted && routinePreset) {
        // Auto-populate the workout from today's routine preset — but never
        // after a completed workout: repeating a day is an explicit action.
        // The workout has not started yet: startedAt is stamped by the first
        // completed set or checked-off cardio item.
        const seeded: WorkoutState = replaceWorkoutWithRoutine(routinePreset, today);
        suppressRoutineLearningRef.current = false;
        setSourceDay(routinePreset.day);
        sourceRoutineRef.current = routinePreset;
        persistWorkoutSourceDay(user.id, today, routinePreset.day);
        const seededSlots = exerciseSlotKeys(seeded.exercises);
        pendingPrefillRef.current = new Map(
          seeded.exercises.map((we, index) => [seededSlots[index], JSON.stringify(we)]),
        );
        setWorkout(seeded);
        persistWorkoutDraft(user.id, seeded, pendingPrefillRef.current);
        dirtyRef.current = true;
      } else {
        // Only exact, locally tracked machine-created snapshots may still
        // prefill. Legacy drafts, cloud restores, and edited exercises win.
        const fromDraft = Boolean(draft && restored === draft);
        pendingPrefillRef.current = restored && fromDraft
          ? readPendingWorkoutPrefill(user.id, restored) : new Map();
        if (restored) {
          const pendingMarkers = new Set(pendingPrefillRef.current.keys());
          markPrefilled(restored.date, exerciseSlotKeys(restored.exercises).filter((_slot, index) =>
            !isExercisePrefilled(
              pendingMarkers,
              restored.exercises[index].exercise.id,
              exerciseOccurrenceAt(restored.exercises, index),
            )));
        }
        // Keep a stamped start from the draft. A legacy draft that has
        // completed work but no stamp may borrow the cloud fallback (row
        // created_at, only set when the cloud copy has completed sets).
        // Nothing completed means the workout has not started.
        const resolvedStartedAt = restored
          ? (restored.startedAt ?? (fromDraft && hasCompletedWork(restored) ? active?.startedAt : null) ?? null)
          : null;
        const restoredWithStart = restored
          ? ((restored.startedAt ?? null) === resolvedStartedAt ? restored : { ...restored, startedAt: resolvedStartedAt })
          : null;
        if (restoredWithStart && restoredWithStart !== restored) {
          persistWorkoutDraft(user.id, restoredWithStart, pendingPrefillRef.current);
        }
        setWorkout(restoredWithStart);
        if (restoredWithStart) {
          const fromHistory = isWorkoutFromHistory(user.id, today);
          suppressRoutineLearningRef.current = fromHistory;
          if (fromHistory) {
            setSourceDay(null);
            sourceRoutineRef.current = null;
          } else {
            const storedSource = readWorkoutSourceDay(user.id, today);
            const storedRoutine = storedSource ? routines[storedSource] : null;
            if (storedRoutine && routineHasItems(storedRoutine)) {
              setSourceDay(storedRoutine.day);
              sourceRoutineRef.current = storedRoutine;
            } else {
              setSourceDay(null);
              sourceRoutineRef.current = null;
            }
          }
        } else {
          suppressRoutineLearningRef.current = false;
          setSourceDay(null);
          sourceRoutineRef.current = null;
        }
        if (fromDraft) {
          // Local edits beat a stale cloud snapshot; schedule a catch-up save.
          dirtyRef.current = true;
        }
      }
    } catch (e) {
      if (requestId !== loadWorkoutRequestRef.current) return;
      setLoadError(e instanceof Error ? e.message : 'Failed to load workout');
    } finally {
      if (requestId === loadWorkoutRequestRef.current) setLoading(false);
    }
  }, [user, today, markPrefilled]);

  const loadHistory = useCallback(async () => {
    if (!user) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      setHistory(await getWorkoutHistory(user.id));
    } catch (e) {
      setHistoryError(e instanceof Error ? e.message : 'Failed to load history');
    } finally {
      setHistoryLoading(false);
    }
  }, [user]);

  useEffect(() => {
    void loadWorkout();
    void loadHistory();
  }, [loadWorkout, loadHistory]);

  // Every mutation marks the state dirty; the controller debounces, coalesces
  // and serializes the actual saves.
  // While Finish runs, nothing new is scheduled: a save landing after the
  // workout is completed would create another active one. A failed Finish
  // clears `finishing`, and anything still dirty is saved then.
  useEffect(() => {
    if (!user || !workout || finishing || !dirtyRef.current) return;
    persistWorkoutDraft(user.id, workout, pendingPrefillRef.current);
    dirtyRef.current = false;
    autosaveRef.current?.schedule(workout);
  }, [user, workout, finishing]);

  // Mobile window-switch / PWA backgrounding often remounts before the
  // 1.2s autosave debounce fires. Snapshot immediately and flush cloud save.
  useEffect(() => {
    if (!user) return;
    const persistNow = () => {
      if (workout) persistWorkoutDraft(user.id, workout, pendingPrefillRef.current);
      void autosaveRef.current?.flush();
      void routineAutosaveRef.current?.flush();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') persistNow();
    };
    window.addEventListener('pagehide', persistNow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', persistNow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [user, workout]);

  const mutateWorkout = useCallback((updater: (current: WorkoutState) => WorkoutState) => {
    setSaveError(null);
    dirtyRef.current = true;
    setWorkout((prev) => {
      if (!prev) return prev;
      const next = updater(prev);
      if (user) persistWorkoutDraft(user.id, next, pendingPrefillRef.current);
      return next;
    });
  }, [user]);

  function startWorkout(routine?: DailyRoutine) {
    // A new workout belongs to the current day, even when it replaces one
    // that was carried past midnight.
    const startDate = calendarDay();
    loadWorkoutRequestRef.current += 1;
    setSaveError(null);
    setShowSelector(false);
    dirtyRef.current = true;
    // A brand-new workout is eligible for the previous-session prefill again.
    prefilledExerciseIdsRef.current.clear();
    setDecisions({});
    if (user) clearPrefilledExercises(user.id, startDate);
    suppressRoutineLearningRef.current = false;
    setSourceDay(routine?.day ?? null);
    sourceRoutineRef.current = routine ?? null;
    if (user) persistWorkoutSourceDay(user.id, startDate, routine?.day ?? null);
    setDayPickerOpen(false);
    setPendingReplace(null);
    setFocusIndex(0);
    restSecondsRef.current = 0;
    // Not started until the first completed set or checked-off cardio.
    const next: WorkoutState = routine
      ? replaceWorkoutWithRoutine(routine, startDate)
      : { exercises: [], cardioExercises: [], date: startDate };
    pendingPrefillRef.current = new Map(
      exerciseSlotKeys(next.exercises).map((slot, index) => [slot, JSON.stringify(next.exercises[index])]),
    );
    if (user) persistWorkoutDraft(user.id, next, pendingPrefillRef.current);
    setWorkout(next);
  }

  function chooseOtherDay(routine: DailyRoutine) {
    const progress = workout ? getWorkoutTotals(workout) : null;
    if (progress && (progress.completedSets > 0 || progress.completedCardioCount > 0)) {
      setDayPickerOpen(false);
      setPendingReplace({ kind: 'routine', routine });
      return;
    }
    startWorkout(routine);
  }

  function reloadFromHistory(entry: WorkoutHistoryEntry) {
    const startDate = calendarDay();
    loadWorkoutRequestRef.current += 1;
    setLoading(false);
    setLoadError(null);
    setSaveError(null);
    setShowSelector(false);
    setDayPickerOpen(false);
    setPendingReplace(null);
    setFocusIndex(0);
    setDecisions({});
    setSourceDay(null);
    sourceRoutineRef.current = null;
    suppressRoutineLearningRef.current = true;
    restSecondsRef.current = 0;
    // Not started until the first completed set or checked-off cardio.
    const next: WorkoutState = createWorkoutFromHistoryEntry(entry, startDate);
    // Suppress newer-session auto-prefill for all reloaded slots so delayed
    // history or a remount never overwrites the chosen historical session.
    prefilledExerciseIdsRef.current.clear();
    pendingPrefillRef.current = new Map();
    if (user) {
      clearPrefilledExercises(user.id, startDate);
      persistWorkoutHistorySource(user.id, startDate);
    }
    markPrefilled(startDate, exerciseSlotKeys(next.exercises));
    dirtyRef.current = true;
    if (user) persistWorkoutDraft(user.id, next, pendingPrefillRef.current);
    setWorkout(next);
    setMode('workout');
  }

  function requestReloadFromHistory(entry: WorkoutHistoryEntry) {
    const progress = workout ? getWorkoutTotals(workout) : null;
    if (progress && (progress.completedSets > 0 || progress.completedCardioCount > 0)) {
      setDayPickerOpen(false);
      setPendingReplace({ kind: 'history', entry });
      return;
    }
    reloadFromHistory(entry);
  }

  const getInitialExerciseTargets = useCallback(
    (exercise: Exercise): ExerciseInitialTargets | null => {
      if (historyLoading || historyError) return null;
      const occurrence = workout
        ? workout.exercises.filter((we) => we.exercise.id === exercise.id).length
        : 0;
      const past = findLastPerformance(history, exercise.id, workout?.date ?? today, occurrence);
      if (!past || past.length === 0) return null;
      const first = past[0];
      return {
        sets: Math.min(20, Math.max(1, past.length)),
        reps: Math.min(100, Math.max(1, first.reps)),
        weight: Math.min(999, Math.max(0, first.weight)),
        rir: first.rir === null ? null : Math.min(10, Math.max(0, first.rir)),
        fromHistory: true,
      };
    },
    [history, historyLoading, historyError, today, workout],
  );

  const addExercise = useCallback(
    (exercise: Exercise, sets: number, reps: number, weight: number, rir: number | null = null) => {
      // The user just confirmed targets in the Configure screen (pre-filled
      // from last session when history was available). Treat them as
      // authoritative so neither immediate nor delayed history overwrites them.
      const created = createWorkoutExercise(exercise, sets, reps, weight, undefined, rir);
      const slotDate = workout?.date ?? today;
      const occurrence = workout
        ? workout.exercises.filter((we) => we.exercise.id === exercise.id).length
        : 0;
      const slot = exerciseSlotKey(exercise.id, occurrence);
      markPrefilled(slotDate, [slot]);
      mutateWorkout((current) => ({
        ...current,
        exercises: [...current.exercises, created],
      }));
      setShowSelector(true);
    },
    [mutateWorkout, markPrefilled, today, workout],
  );

  const addCardio = useCallback(
    (equipment: CardioEquipment, durationMinutes: number, distanceMiles: number) => {
      mutateWorkout((current) => ({
        ...current,
        cardioExercises: [
          ...current.cardioExercises,
          createCardioWorkoutExercise(equipment, durationMinutes, distanceMiles),
        ],
      }));
      setShowSelector(true);
    },
    [mutateWorkout],
  );

  const logSet = useCallback(
    (exIdx: number, setIdx: number, reps: number, weight: number, rir: number | null) => {
      const setNowIso = new Date().toISOString();
      mutateWorkout((current) =>
        stampStart(updateSetRecord(current, exIdx, setIdx, { reps, weight, rir }), setNowIso),
      );
      const exerciseId = workout?.exercises[exIdx]?.exercise.id;
      const currentRoutine = suppressRoutineLearningRef.current ? null : (sourceRoutineRef.current ?? todayRoutineRef.current);
      if (exerciseId && currentRoutine) {
        const nextRoutine = applyCompletedSetToRoutine(
          currentRoutine,
          exerciseId,
          setIdx,
          reps,
          weight,
          exIdx,
        );
        if (nextRoutine !== currentRoutine) {
          sourceRoutineRef.current = nextRoutine;
          if (nextRoutine.day === getTodayWeekday()) {
            todayRoutineRef.current = nextRoutine;
            setTodayRoutine(nextRoutine);
          } else {
            setWeeklyRoutines((current) =>
              current ? { ...current, [nextRoutine.day]: nextRoutine } : current,
            );
          }
          routineAutosaveRef.current?.schedule(nextRoutine);
        }
      }
      setShowRestTimer(true);
      restSecondsRef.current += restDefaultSeconds;
      setRestTimerKey((key) => key + 1);
    },
    [mutateWorkout, restDefaultSeconds, workout],
  );

  const changeSetRir = useCallback(
    (exIdx: number, setIdx: number, rir: number | null) => {
      const slot = workout ? exerciseSlotKeys(workout.exercises)[exIdx] : undefined;
      if (slot && workout) markPrefilled(workout.date, [slot]);
      mutateWorkout((current) => setSetRir(current, exIdx, setIdx, rir));
    },
    [mutateWorkout, workout, markPrefilled],
  );

  // Overload reference per slot, read from the history already loaded for the
  // History tab — no extra round trip. Each duplicate copy reads its own
  // occurrence so the second Bench does not inherit the first one's numbers.
  const pastBySlot = useMemo(() => {
    const map: Record<string, PastSet[]> = {};
    if (!workout) return map;
    const slots = exerciseSlotKeys(workout.exercises);
    workout.exercises.forEach((we, index) => {
      const past = findLastPerformance(
        history,
        we.exercise.id,
        today,
        exerciseOccurrenceAt(workout.exercises, index),
      );
      if (past) map[slots[index]] = past;
    });
    return map;
  }, [workout, history, today]);

  // Exercise-id view kept for the volume scorecard's prior-best reference.
  const pastByExerciseId = useMemo(() => {
    const map: Record<string, PastSet[]> = {};
    if (!workout) return map;
    exerciseSlotKeys(workout.exercises).forEach((slot, index) => {
      const past = pastBySlot[slot];
      const exerciseId = workout.exercises[index].exercise.id;
      if (past && !map[exerciseId]) map[exerciseId] = past;
    });
    return map;
  }, [workout, pastBySlot]);

  // Pre-fill a fresh routine or manual add once history is available.
  // Restored snapshots and exercises the user has edited are authoritative;
  // neither persistent nor in-memory guards depend on a completed set.
  useEffect(() => {
    // Not while Finish runs: the workout being completed is final.
    if (!user || !workout || loading || finishing || historyLoading || historyError) return;
    const done = readPrefilledExerciseIds(user.id, workout.date);
    const slots = exerciseSlotKeys(workout.exercises);
    const pending = new Set(slots.filter((slot, index) => {
      const we = workout.exercises[index];
      return !isExercisePrefilled(done, we.exercise.id, exerciseOccurrenceAt(workout.exercises, index)) &&
        !prefilledExerciseIdsRef.current.has(`${user.id}:${workout.date}:${slot}`) &&
        !prefilledExerciseIdsRef.current.has(`${user.id}:${workout.date}:${we.exercise.id}`);
    }));
    if (pending.size === 0) return;
    markPrefilled(workout.date, pending);
    const next = applyPreviousSessionToWorkout(workout, history, pending);
    if (next !== workout) mutateWorkout((current) => applyPreviousSessionToWorkout(current, history, pending));
  }, [user, workout, history, loading, finishing, historyLoading, historyError, mutateWorkout, markPrefilled]);

  const removeExercise = useCallback(
    (exIdx: number) => {
      // Removing one copy renumbers the later copies of the same exercise
      // (bench#1 -> bench#0). Move the prefill guards and machine-created
      // provenance with them, and drop the removed copy's own guard: otherwise
      // delayed history overwrites the survivor or a stale guard suppresses an
      // untouched copy that inherited occurrence 0.
      const rebase = workout ? exerciseSlotRebaseAfterRemoval(workout.exercises, exIdx) : null;
      if (rebase && user && workout) {
        const base = `${user.id}:${workout.date}:`;
        const guards = prefilledExerciseIdsRef.current;
        guards.delete(`${base}${rebase.removedSlot}`);
        for (const { from, to } of rebase.moves) {
          if (guards.delete(`${base}${from}`)) guards.add(`${base}${to}`);
        }

        pendingPrefillRef.current.delete(rebase.removedSlot);
        for (const { from, to } of rebase.moves) {
          const fingerprint = pendingPrefillRef.current.get(from);
          if (fingerprint === undefined) continue;
          pendingPrefillRef.current.delete(from);
          pendingPrefillRef.current.set(to, fingerprint);
        }

        const done = readPrefilledExerciseIds(user.id, workout.date);
        done.delete(rebase.removedSlot);
        for (const { from, to } of rebase.moves) {
          if (done.delete(from)) done.add(to);
        }
        replacePrefilledExercises(user.id, workout.date, done);
      }
      mutateWorkout((current) => ({
        ...current,
        exercises: current.exercises.filter((_, i) => i !== exIdx),
      }));
    },
    [mutateWorkout, user, workout],
  );

  const removeCardio = useCallback(
    (cardioIdx: number) => {
      mutateWorkout((current) => ({
        ...current,
        cardioExercises: current.cardioExercises.filter((_, i) => i !== cardioIdx),
      }));
    },
    [mutateWorkout],
  );

  const toggleCardio = useCallback(
    (cardioIdx: number) => {
      const nowIso = new Date().toISOString();
      mutateWorkout((current) => {
        const checking = current.cardioExercises[cardioIdx]?.completed !== true;
        const next = {
          ...current,
          cardioExercises: current.cardioExercises.map((ce, i) =>
            i === cardioIdx ? { ...ce, completed: ce.completed !== true } : ce,
          ),
        };
        return checking ? stampStart(next, nowIso) : next;
      });
    },
    [mutateWorkout],
  );

  async function handleFinishWorkout() {
    if (!user || !workout) return;
    setFinishing(true);
    setSaveError(null);
    // Only checked cardio items are written to the completed workout
    // (workout_cardio has no DB completed column). This reduced copy must
    // never go through autosave or the offline queue: save_workout replaces
    // every cardio row, so a later replay would delete unchecked cardio from
    // a workout that is still active.
    const fullWorkout = workout;
    // The row being completed is the workout's own date, not the clock's.
    const workoutDate = fullWorkout.date;
    const workoutToComplete: WorkoutState = {
      ...fullWorkout,
      cardioExercises: fullWorkout.cardioExercises.filter((ce) => ce.completed === true),
    };
    const effectiveStartedAt = fullWorkout.startedAt ?? null;
    try {
      // Drain the FULL workout first; flush() rejects on failure so we can
      // never mark an unsaved workout as completed.
      dirtyRef.current = false;
      autosaveRef.current?.schedule(fullWorkout);
      await (autosaveRef.current?.flush() ?? saveWorkoutWithOfflineQueue(user.id, fullWorkout, (snapshot) => saveWorkoutState(user.id, snapshot)));
      await routineAutosaveRef.current?.flush();
    } catch (e) {
      // The full snapshot stays with the autosaver/queue for Retry.
      setSaveError(e instanceof Error ? e.message : 'Failed to finish workout');
      setFinishing(false);
      return;
    }
    try {
      await runExclusiveWorkoutDate(user.id, workoutDate, async () => {
        await saveWorkoutState(user.id, workoutToComplete);
        await completeWorkout(user.id, workoutDate, {
          startedAt: effectiveStartedAt,
          restSeconds: restSecondsRef.current,
          exertion,
        });
        // The workout is final. Dequeue only after in-flight saves for this
        // date have settled, so a stale flush cannot recreate an active row.
        dequeueWorkoutSave(user.id, workoutDate);
      });
    } catch (e) {
      // The session stays active. The cloud copy may have lost unchecked
      // cardio, so re-save the full workout through the normal autosaver.
      // Schedule now in case the page closes; the autosave effect follows up
      // with anything that changed once `finishing` clears.
      dirtyRef.current = true;
      autosaveRef.current?.schedule(fullWorkout);
      setSaveError(e instanceof Error ? e.message : 'Failed to finish workout');
      setFinishing(false);
      return;
    }
    try {
      // overload_decisions is unique per (user, exercise, date): when both
      // copies of a duplicated exercise were accepted, keep the first copy's
      // decision instead of racing a second upsert.
      const slots = exerciseSlotKeys(workout.exercises);
      const accepted = new Map<string, { slot: string; decision: 'accept' | 'skip' }>();
      workout.exercises.forEach((we, index) => {
        const slot = slots[index];
        const decision = decisions[slot];
        if (decision && !accepted.has(we.exercise.id)) {
          accepted.set(we.exercise.id, { slot, decision });
        }
      });
      await Promise.all(
        [...accepted].map(([exerciseId, { slot, decision }]) => {
          const suggestion = suggestNextSet(pastBySlot[slot]?.[0] ?? null);
          return recordOverloadDecision({
            userId: user.id,
            exerciseId,
            workoutDate,
            decision,
            suggestedReps: suggestion?.reps ?? null,
            suggestedWeight: suggestion?.weight ?? null,
          });
        }),
      ).catch(() => undefined);
      clearWorkoutDraft(user.id);
      clearPrefilledExercises(user.id, workoutDate);
      clearPersistedTimer();
      suppressRoutineLearningRef.current = false;
      setSourceDay(null);
      sourceRoutineRef.current = null;
      setWorkout(null);
      setDecisions({});
      setCompletedToday(true);
      setConfirmFinish(false);
      setShowRestTimer(false);
      setShowSelector(false);
      setMode('history');
      // Done: a workout started while history refreshes must autosave normally.
      setFinishing(false);
      await loadHistory();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Failed to finish workout');
      setFinishing(false);
    }
  }

  function handleSaveRestDefault(seconds: number) {
    setRestDefaultSeconds(seconds);
    if (!user) return;
    saveRestTimerDefaultSeconds(user.id, seconds).catch(() => {
      // Non-critical; the in-session default still applies.
    });
  }

  const totals = workout ? getWorkoutTotals(workout) : null;
  const finishScorecard = useMemo(() => {
    if (!confirmFinish || !workout) return null;
    const priorBest = Object.fromEntries(
      Object.entries(pastByExerciseId).map(([id, sets]) => [
        id,
        Math.max(...sets.map((set) => set.weight * (1 + set.reps / 30))),
      ]),
    );
    const effectiveStartedAt = workout.startedAt ?? null;
    return buildScorecard(
      workout.exercises.map((exercise) => ({
        id: exercise.exercise.id,
        name: exercise.exercise.name,
        muscleGroup: exercise.exercise.muscleGroup,
        sets: exercise.sets,
      })),
      {
        startedAt: effectiveStartedAt,
        finishedAt: new Date().toISOString(),
        restSeconds: restSecondsRef.current,
        priorBest,
      },
    );
  }, [confirmFinish, workout, pastByExerciseId]);
  const hasItems =
    workout !== null && (workout.exercises.length > 0 || workout.cardioExercises.length > 0);

  return (
    <div>
      <PageHeader title="Workout" subtitle="Log sets as you lift" />
      <TrainingTabs active={mode} onSelect={setMode} />

      {mode === 'history' ? (
        <WorkoutHistory
          history={history}
          loading={historyLoading}
          error={historyError}
          onRetry={loadHistory}
          onReload={requestReloadFromHistory}
          units={units}
        />
      ) : loading ? (
        <LoadingSkeleton />
      ) : loadError ? (
        <div className="card text-center">
          <p role="alert" className="mb-3 text-sm text-red-600 dark:text-red-400">{loadError}</p>
          <button
            type="button"
            onClick={loadWorkout}
            className="mx-auto flex items-center gap-2 rounded-xl bg-slate-200 px-4 py-2 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
          >
            <RefreshCw className="h-4 w-4" />
            Retry
          </button>
        </div>
      ) : workout === null ? (
        <div className="space-y-4">
          <div className="card py-8 text-center">
            {completedToday ? (
              <>
                <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">
                  <CheckCircle2
                    className="mb-1 mr-1.5 inline h-4 w-4 text-emerald-500"
                    aria-hidden
                  />
                  Today&apos;s workout is completed — nice work! Repeating it is up to you.
                </p>
                <div className="flex flex-col gap-2">
                  {todayRoutine && (
                    <button
                      type="button"
                      onClick={() => startWorkout(todayRoutine)}
                      className="btn-primary"
                    >
                      <RefreshCw className="h-4 w-4" aria-hidden />
                      Repeat today&apos;s routine
                    </button>
                  )}
                  {routinesWithExercises(weeklyRoutines, getTodayWeekday()).length > 0 && (
                    <OtherDayButtons
                      routines={routinesWithExercises(weeklyRoutines, getTodayWeekday())}
                      onStart={startWorkout}
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => startWorkout()}
                    className="w-full rounded-xl border border-slate-300 py-2.5 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
                  >
                    Start Blank Workout
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">
                  No routine for today. Set one up in Routines to auto-load your workout, or start a blank one.
                </p>
                <div className="flex flex-col gap-2">
                  <OtherDayButtons
                    routines={routinesWithExercises(weeklyRoutines, getTodayWeekday())}
                    onStart={startWorkout}
                  />
                  <button type="button" onClick={() => startWorkout()} className="btn-primary">
                    <Play className="h-4 w-4" aria-hidden />
                    Start Blank Workout
                  </button>
                </div>
              </>
            )}
          </div>

          {history.length > 0 && (
            <section aria-label="Recent workouts">
              <h2 className="section-title">Recent workouts</h2>
              <WorkoutHistory
                history={history}
                loading={historyLoading}
                error={historyError}
                onRetry={loadHistory}
                limit={3}
                onReload={requestReloadFromHistory}
                units={units}
              />
            </section>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {/* Sticky operate header: session progress + save state stay visible
              while scrolling through the tracker mid-set. */}
          <section
            aria-label="Session progress"
            className="sticky top-0 z-10 -mx-4 space-y-2 bg-slate-100/95 px-4 py-2 backdrop-blur dark:bg-slate-900/95"
          >
            {totals && (totals.totalSets > 0 || totals.totalCardioCount > 0) && (
              <div className="card flex items-center justify-between py-3">
                <span className="text-sm font-semibold">
                  {totals.totalSets > 0 ? (
                    <>
                      {totals.completedSets}/{totals.totalSets} sets
                      {totals.totalCardioMinutes > 0 && ` · ${totals.totalCardioMinutes} min cardio`}
                    </>
                  ) : (
                    <>
                      {totals.completedCardioCount}/{totals.totalCardioCount} cardio
                      {totals.totalCardioMinutes > 0 && ` · ${totals.totalCardioMinutes} min cardio`}
                    </>
                  )}
                </span>
                <div
                  className="h-2 w-24 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700"
                  role="progressbar"
                  aria-valuenow={totals.totalSets > 0 ? totals.completedSets : totals.completedCardioCount}
                  aria-valuemin={0}
                  aria-valuemax={totals.totalSets > 0 ? totals.totalSets : totals.totalCardioCount}
                  aria-label={totals.totalSets > 0 ? 'Completed sets' : 'Completed cardio'}
                >
                  <div
                    className="h-full bg-emerald-500 transition-all"
                    style={{
                      width: `${
                        totals.totalSets > 0
                          ? (totals.completedSets / totals.totalSets) * 100
                          : (totals.completedCardioCount / totals.totalCardioCount) * 100
                      }%`,
                    }}
                  />
                </div>
              </div>
            )}
            <SaveStatus state={autosaveState} onRetry={retrySave} />
            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex gap-1 rounded-xl border border-slate-200 bg-white p-1 dark:border-slate-700/60 dark:bg-slate-800" role="group" aria-label="Workout view">
                <button
                  type="button"
                  className={`min-h-11 rounded-lg px-3 text-sm font-semibold transition-colors ${layout === 'list' ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'}`}
                  aria-pressed={layout === 'list'}
                  onClick={() => setLayout('list')}
                >
                  List
                </button>
                <button
                  type="button"
                  className={`min-h-11 rounded-lg px-3 text-sm font-semibold transition-colors ${layout === 'focus' ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900' : 'text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200'}`}
                  aria-pressed={layout === 'focus'}
                  onClick={() => {
                    if (workout && workout.exercises.length > 0) {
                      const currentEx = workout.exercises[focusIndex];
                      const currentDone =
                        !currentEx || (currentEx.sets.length > 0 && currentEx.sets.every((s) => s.completed));
                      if (currentDone) {
                        const firstIncomplete = workout.exercises.findIndex((ex) =>
                          ex.sets.some((s) => !s.completed),
                        );
                        if (firstIncomplete !== -1) setFocusIndex(firstIncomplete);
                      }
                    }
                    setLayout('focus');
                  }}
                >
                  Focus
                </button>
              </div>
              {routinesWithExercises(weeklyRoutines, sourceDay ?? undefined).length > 0 && (
                <button
                  type="button"
                  onClick={() => setDayPickerOpen(true)}
                  className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                >
                  Switch day
                </button>
              )}
            </div>
          </section>

          {saveError && (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {saveError}
            </p>
          )}

          {layout === 'focus' ? (
            <FocusWorkout
              exercises={workout.exercises}
              cardioExercises={workout.cardioExercises}
              index={focusIndex}
              onIndex={setFocusIndex}
              onLogSet={logSet}
              onNote={(exerciseIndex, note) => mutateWorkout((current) => ({
                ...current,
                exercises: current.exercises.map((exercise, index) => index === exerciseIndex ? { ...exercise, notes: note } : exercise),
              }))}
              onToggleCardio={toggleCardio}
              onFinish={() => setConfirmFinish(true)}
              pastBySlot={pastBySlot}
              units={units}
            />
          ) : (
          <WorkoutTracker
            exercises={workout.exercises}
            cardioExercises={workout.cardioExercises}
            onLogSet={logSet}
            onSetRir={changeSetRir}
            onRemoveExercise={removeExercise}
            onRemoveCardioExercise={removeCardio}
            onToggleCardio={toggleCardio}
            pastBySlot={pastBySlot}
            units={units}
          />
          )}

          {hasItems && !showSelector ? (
            <button
              type="button"
              onClick={() => setShowSelector(true)}
              className="card flex min-h-11 w-full items-center justify-center gap-2 py-3 text-sm font-semibold text-slate-600 transition-colors hover:border-emerald-500/50 dark:text-slate-300"
            >
              <Plus className="h-4 w-4" aria-hidden />
              Add exercise
            </button>
          ) : (
            <ExerciseSelector
              onAdd={addExercise}
              onAddCardio={addCardio}
              scrollableList={false}
              showRir
              getInitialTargets={getInitialExerciseTargets}
              addedIds={[
                ...workout.exercises.map((we) => we.exercise.id),
                ...workout.cardioExercises.map((ce) => ce.equipment.id),
              ]}
            />
          )}

          {hasItems && (
            <button
              type="button"
              onClick={() => setConfirmFinish(true)}
              disabled={finishing}
              className="btn-primary"
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden />
              Finish Workout
            </button>
          )}
        </div>
      )}

      {dayPickerOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 px-6">
          <div
            ref={dayPickerRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="switch-day-title"
            tabIndex={-1}
            className="card w-full max-w-sm text-center shadow-xl"
          >
            <h3 id="switch-day-title" className="mb-1 text-base font-bold">
              Switch day
            </h3>
            <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">
              Start another day&apos;s routine as today&apos;s workout.
            </p>
            <div className="mb-3 flex flex-col gap-2">
              <OtherDayButtons
                routines={routinesWithExercises(weeklyRoutines, sourceDay ?? undefined)}
                onStart={chooseOtherDay}
              />
            </div>
            <button
              type="button"
              onClick={() => setDayPickerOpen(false)}
              className="min-h-11 w-full rounded-xl bg-slate-200 py-2.5 text-sm font-semibold text-slate-600 dark:bg-slate-700 dark:text-slate-300"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {pendingReplace && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 px-6">
          <div
            ref={replaceDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="replace-workout-title"
            tabIndex={-1}
            className="card w-full max-w-sm text-center shadow-xl"
          >
            <h3 id="replace-workout-title" className="mb-1 text-base font-bold">
              Replace this workout?
            </h3>
            <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">
              {pendingReplace.kind === 'routine'
                ? `Logged sets will be discarded. ${pendingReplace.routine.day}'s routine will start as today's workout.`
                : `Logged sets will be discarded. Your workout from ${formatHistoryDate(pendingReplace.entry.date)} will load as today's workout.`}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setPendingReplace(null)}
                className="min-h-11 flex-1 rounded-xl bg-slate-200 py-2.5 text-sm font-semibold text-slate-600 dark:bg-slate-700 dark:text-slate-300"
              >
                Keep this workout
              </button>
              <button
                type="button"
                onClick={() => {
                  if (pendingReplace.kind === 'routine') startWorkout(pendingReplace.routine);
                  else reloadFromHistory(pendingReplace.entry);
                }}
                className="min-h-11 flex-1 rounded-xl bg-emerald-700 py-2.5 text-sm font-semibold text-white hover:bg-emerald-800"
              >
                Replace
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmFinish && workout && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 px-6">
          <div
            ref={finishDialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="finish-workout-title"
            tabIndex={-1}
            className="card max-h-[85vh] w-full max-w-sm overflow-y-auto text-center shadow-xl"
          >
            <h3 id="finish-workout-title" className="mb-1 text-base font-bold">
              Finish workout?
            </h3>
            <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">
              {totals?.completedSets ?? 0}/{totals?.totalSets ?? 0} sets completed
              {totals && totals.totalCardioMinutes > 0 && ` · ${totals.totalCardioMinutes} min cardio`}
              . It will be saved to your history and summarized into today's log.
            </p>
            <div className="mb-4 grid grid-cols-2 gap-2 text-left text-sm">
              <p className="tabular-nums">
                Volume {Math.round(weightFromLb(finishScorecard?.volumeLb ?? 0, units))} {weightUnitLabel(units)}
              </p>
              <p className="tabular-nums">
                Time {workout.startedAt ? formatClock(finishScorecard?.elapsedSeconds ?? null) : formatClock(0)}
              </p>
            </div>
            <label className="mb-3 block text-left text-sm font-semibold">
              <span>Exertion {exertion} / 10</span>
              <input className="mt-2 block w-full accent-emerald-600" type="range" min={1} max={10} value={exertion} onChange={(e) => setExertion(Number(e.target.value))} />
            </label>
            <div className="mb-4 space-y-2 text-left">
              {workout.exercises.map((exercise, index) => {
                const slot = exerciseSlotKeys(workout.exercises)[index];
                const firstCopy = workout.exercises.findIndex((item) => item.exercise.id === exercise.exercise.id);
                if (firstCopy !== index) return null;
                const suggestion = suggestNextSet(pastBySlot[slot]?.[0] ?? null);
                if (!suggestion) return null;
                const copies = workout.exercises.filter((item) => item.exercise.id === exercise.exercise.id).length;
                return (
                  <div key={slot} className="flex items-center justify-between gap-2 text-sm">
                    <span>
                      {exercise.exercise.name}: {suggestion.reps} × {suggestion.weight}
                      {copies > 1 && (
                        <span className="block text-xs text-slate-500 dark:text-slate-400">
                          From the first copy. Applies to all {copies} copies.
                        </span>
                      )}
                    </span>
                    <span className="flex gap-1">
                      <button
                        type="button"
                        aria-pressed={decisions[slot] === 'accept'}
                        className={`min-h-11 rounded-lg px-3 text-xs font-semibold transition-colors ${decisions[slot] === 'accept' ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900' : 'border border-slate-300 text-slate-600 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700'}`}
                        onClick={() => setDecisions((current) => ({ ...current, [slot]: 'accept' }))}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        aria-pressed={decisions[slot] === 'skip'}
                        className={`min-h-11 rounded-lg px-3 text-xs font-semibold transition-colors ${decisions[slot] === 'skip' ? 'bg-slate-900 text-white dark:bg-slate-200 dark:text-slate-900' : 'border border-slate-300 text-slate-600 hover:bg-slate-100 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700'}`}
                        onClick={() => setDecisions((current) => ({ ...current, [slot]: 'skip' }))}
                      >
                        Skip
                      </button>
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setConfirmFinish(false)}
                disabled={finishing}
                className="flex-1 rounded-xl bg-slate-200 py-2.5 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-300 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
              >
                Keep going
              </button>
              <button
                type="button"
                onClick={handleFinishWorkout}
                disabled={finishing}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-700 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:opacity-50"
              >
                {finishing && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
                Finish
              </button>
            </div>
          </div>
        </div>
      )}

      {showRestTimer && (
        <div
          aria-hidden="true"
          data-testid="rest-timer-spacer"
          className="box-content h-36 md:h-48"
          style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
        />
      )}

      {showRestTimer && (
        <RestTimer
          autoStartKey={restTimerKey}
          initialSeconds={restDefaultSeconds}
          onClose={() => {
            clearPersistedTimer();
            setShowRestTimer(false);
          }}
          onSaveDefault={handleSaveRestDefault}
        />
      )}
    </div>
  );
}
