import { supabase } from './supabase';
import {
  mapActiveWorkoutToState,
  mapRoutineItems,
  mapRoutineRowsToWeeklyRoutines,
  mapWorkoutToHistoryEntry,
  type LoadedWorkoutData,
} from './workout-mappers';
import {
  getDeviceId,
  getSyncBase,
  hasWorkMissingFrom,
  setSyncBase,
  withSessionId,
  workoutContentHash,
  WorkoutConflictError,
  type CloudWorkout,
  type ConflictKind,
} from './workout-sync';
import type {
  DailyRoutine,
  WeeklyRoutines,
  WorkoutCardioRow,
  WorkoutExerciseRow,
  WorkoutHistoryEntry,
  WorkoutRow,
  WorkoutSetRow,
  WorkoutState,
} from './types';

/**
 * Direct Supabase CRUD for the merged FitTrack tables, following the db.ts
 * pattern (all row casts live here; errors surface as plain Error).
 */

const WORKOUT_COLUMNS = 'id, user_id, workout_date, status, started_at, created_at, updated_at';
const SYNC_COLUMNS = `${WORKOUT_COLUMNS}, version, last_writer, auto_seeded`;
const EXERCISE_COLUMNS =
  'id, workout_id, exercise_id, exercise_name, muscle_group, target_sets, target_reps, target_weight, sort_order, log_type, notes, rest_seconds, superset_group';
const SET_COLUMNS =
  'id, workout_exercise_id, set_number, reps, weight, rir, completed, completed_at, set_type, duration_seconds';
const CARDIO_COLUMNS =
  'id, workout_id, equipment_id, equipment_name, equipment_category, duration_minutes, distance_miles, sort_order';

interface NestedWorkoutRow extends WorkoutRow {
  workout_exercises: (WorkoutExerciseRow & { workout_sets: WorkoutSetRow[] })[];
  workout_cardio: WorkoutCardioRow[];
}

/**
 * Read in one request: a save replaces every child row, so separate requests
 * could pair one version's exercises with another version's (missing) sets.
 */
function selectWholeWorkout(userId: string) {
  return supabase
    .from('workouts')
    .select(
      `${SYNC_COLUMNS}, workout_exercises(${EXERCISE_COLUMNS}, workout_sets(${SET_COLUMNS})), workout_cardio(${CARDIO_COLUMNS})`,
    )
    .eq('user_id', userId);
}

type HistoryRow = LoadedWorkoutData['workout'] & {
  workout_exercises: (LoadedWorkoutData['exercises'][number] & { workout_sets: LoadedWorkoutData['sets'] })[];
  workout_cardio: LoadedWorkoutData['cardio'];
};

function flattenWorkout(row: HistoryRow): LoadedWorkoutData {
  const exercises = [...row.workout_exercises].sort((a, b) => a.sort_order - b.sort_order);
  return {
    workout: row,
    exercises,
    sets: exercises.flatMap((exercise) => exercise.workout_sets),
    cardio: row.workout_cardio,
  };
}

function mapNestedWorkout(row: NestedWorkoutRow): CloudWorkout {
  return {
    ...mapActiveWorkoutToState(flattenWorkout(row)),
    sessionId: row.id,
    ...(row.auto_seeded ? { autoSeeded: true } : {}),
    cloud: {
      version: row.version ?? 1,
      lastWriter: row.last_writer ?? null,
      status: row.status,
      updatedAt: row.updated_at,
    },
  };
}

/** Today's (or any date's) active workout, or null when none has been started. */
export async function getActiveWorkout(userId: string, date: string): Promise<CloudWorkout | null> {
  const { data, error } = await selectWholeWorkout(userId)
    .eq('workout_date', date)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(1);
  if (error) throw new Error(error.message);
  const row = ((data ?? []) as unknown as NestedWorkoutRow[])[0];
  return row ? mapNestedWorkout(row) : null;
}

/** One workout by id, whether it is active or completed. Null when it is gone. */
export async function getWorkoutSession(
  userId: string,
  sessionId: string,
  accessToken?: string,
): Promise<CloudWorkout | null> {
  let query = selectWholeWorkout(userId).eq('id', sessionId).limit(1);
  if (accessToken) query = query.setHeader('Authorization', `Bearer ${accessToken}`);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  const row = ((data ?? []) as unknown as NestedWorkoutRow[])[0];
  return row ? mapNestedWorkout(row) : null;
}

/** Completed workouts from `startDate` to `endDate`, both included. */
export async function getCompletedWorkoutsBetween(
  userId: string,
  startDate: string,
  endDate: string,
): Promise<CloudWorkout[]> {
  const { data, error } = await selectWholeWorkout(userId)
    .eq('status', 'completed')
    .gte('workout_date', startDate)
    .lte('workout_date', endDate);
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as NestedWorkoutRow[]).map(mapNestedWorkout);
}

const HISTORY_PAGE = 200;
/** Only what a history entry shows: a long history is thousands of sets. */
const HISTORY_COLUMNS = `id, workout_date, created_at, updated_at,
  workout_exercises(id, exercise_id, exercise_name, muscle_group, target_sets, target_reps, target_weight, sort_order,
    log_type, notes, rest_seconds, superset_group,
    workout_sets(workout_exercise_id, set_number, reps, weight, rir, completed, set_type, duration_seconds)),
  workout_cardio(equipment_id, equipment_name, equipment_category, duration_minutes, distance_miles, sort_order)`;

/**
 * Completed workouts, newest first. The API returns at most 1000 rows per list
 * and cuts the rest off silently, so sets are read inside their workout, where
 * the limit applies to each exercise, and workouts are read in pages.
 *
 * Each page starts again at the last date read instead of at a row number:
 * finishing, reopening or deleting a workout meanwhile moves the row numbers.
 */
export async function getWorkoutHistory(userId: string): Promise<WorkoutHistoryEntry[]> {
  const rows = new Map<string, HistoryRow>();
  let lastDate: string | null = null;
  for (;;) {
    let query = supabase
      .from('workouts')
      .select(HISTORY_COLUMNS)
      .eq('user_id', userId)
      .eq('status', 'completed');
    if (lastDate) query = query.lte('workout_date', lastDate);
    const { data, error } = await query
      .order('workout_date', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(HISTORY_PAGE);
    if (error) throw new Error(error.message);
    const page = (data ?? []) as unknown as HistoryRow[];
    for (const row of page) rows.set(row.id, row);
    if (page.length < HISTORY_PAGE) break;
    const pageEnd = page[page.length - 1].workout_date;
    if (pageEnd === lastDate) throw new Error(`Too many workouts on ${pageEnd} to load your history`);
    lastDate = pageEnd;
  }
  return [...rows.values()].map((row) => mapWorkoutToHistoryEntry(flattenWorkout(row)));
}

export interface SessionFinish {
  startedAt?: string | null;
  restSeconds?: number | null;
  exertion?: number | null;
  note?: string | null;
}

interface SyncOutcome {
  outcome: 'saved' | ConflictKind;
  version?: number;
  session_id?: string;
}

function workoutPayload(workout: WorkoutState) {
  return {
    p_workout_date: workout.date,
    p_exercises: workout.exercises.map((we) => {
      const row: Record<string, unknown> = {
        exercise_id: we.exercise.id,
        exercise_name: we.exercise.name,
        muscle_group: we.exercise.muscleGroup,
        target_sets: we.targetSets,
        target_reps: we.targetReps,
        target_weight: we.targetWeight,
        sets: we.sets.map((set, setIdx) => {
          const setRow: Record<string, unknown> = {
            set_number: setIdx + 1,
            reps: set.reps,
            weight: set.weight,
            rir: set.rir,
            completed: set.completed,
          };
          if (set.setType) setRow.set_type = set.setType;
          if (set.durationSeconds != null) setRow.duration_seconds = set.durationSeconds;
          return setRow;
        }),
      };
      if (we.logType) row.log_type = we.logType;
      if (we.notes) row.notes = we.notes;
      if (we.restSeconds != null) row.rest_seconds = we.restSeconds;
      if (we.supersetGroup != null) row.superset_group = we.supersetGroup;
      return row;
    }),
    p_cardio: workout.cardioExercises.map((ce) => ({
      equipment_id: ce.equipment.id,
      equipment_name: ce.equipment.name,
      equipment_category: ce.equipment.category,
      duration_minutes: ce.durationMinutes,
      distance_miles: ce.distanceMiles,
    })),
    p_auto_seeded: workout.autoSeeded === true,
  };
}

const MAX_SYNC_ATTEMPTS = 3;

/**
 * Write one workout through the transactional sync_workout RPC (migration 029).
 * The server refuses a save built on an outdated version, never changes a
 * completed workout, and derives ownership from auth.uid() on the bearer token
 * — this client does not send a user id.
 *
 * `expectedOwnerId` is the account that initiated the snapshot. The current
 * Supabase session is read for this request only. A missing or different
 * session fails closed before any RPC. The captured access token is pinned on
 * each RPC builder with setHeader so a later shared-client session cannot
 * replace it. There is deliberately NO client-side delete-then-insert fallback.
 *
 * A refusal is settled here when only one side really changed. Otherwise it
 * throws WorkoutConflictError and nothing has been written.
 */
async function syncWorkout(
  expectedOwnerId: string,
  snapshot: WorkoutState,
  finish: SessionFinish | null,
  replaces?: CloudWorkout,
): Promise<void> {
  if (!expectedOwnerId) {
    throw new Error('Workout save refused: expected owner is required');
  }
  const workout = withSessionId(snapshot);
  const sessionId = workout.sessionId as string;
  // Read before anything is awaited: if the user switches to another copy in
  // the meantime, this older snapshot must not inherit that copy's version.
  // `replaces` is not remembered until the save succeeds, so a failed or
  // abandoned replacement asks again.
  let base = replaces?.cloud
    ? { version: replaces.cloud.version, hash: workoutContentHash(replaces) }
    : getSyncBase(expectedOwnerId, sessionId);
  const accessToken = await accessTokenForOwner(expectedOwnerId);
  const localHash = workoutContentHash(workout);
  const payload = workoutPayload(workout);

  for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt += 1) {
    const { data, error } = await supabase
      .rpc('sync_workout', {
        ...payload,
        p_session_id: sessionId,
        p_base_version: base?.version ?? null,
        p_writer: getDeviceId(),
        p_finish: finish && {
          started_at: finish.startedAt ?? null,
          rest_seconds: finish.restSeconds ?? null,
          exertion: finish.exertion ?? null,
          session_note: finish.note ?? null,
        },
      })
      .setHeader('Authorization', `Bearer ${accessToken}`);
    if (error) throw new Error(`Workout save failed (sync_workout): ${error.message}`);

    const result = data as SyncOutcome | null;
    if (result?.outcome === 'saved') {
      setSyncBase(expectedOwnerId, sessionId, { version: result.version ?? 1, hash: localHash });
      return;
    }
    if (!result?.outcome) throw new Error('Workout save failed (sync_workout): unexpected reply');

    const kind = result.outcome;
    const remote = result.session_id ? await getWorkoutSession(expectedOwnerId, result.session_id, accessToken) : null;
    const refuse = (resolution: 'ask' | 'take-remote') =>
      new WorkoutConflictError({ kind, local: workout, remote }, resolution);
    const clean = workout.autoSeeded === true || (base !== null && base.hash === localHash);

    if (kind === 'gone') throw refuse(clean ? 'take-remote' : 'ask');
    if (kind === 'finished') {
      const nothingNew = workout.autoSeeded === true || !hasWorkMissingFrom(workout, remote);
      throw refuse(nothingNew ? 'take-remote' : 'ask');
    }
    // It was finished or replaced between the refusal and this read: ask again.
    if (!remote?.cloud || remote.cloud.status !== 'active') continue;
    if (remote.sessionId === sessionId) {
      const remoteHash = workoutContentHash(remote);
      if (remoteHash === localHash || (base && remoteHash === base.hash)) {
        // The other device re-saved content this one already knows.
        base = { version: remote.cloud.version, hash: remoteHash };
        const settled = remoteHash === localHash && !finish;
        if (settled || !replaces) setSyncBase(expectedOwnerId, sessionId, base);
        if (settled) return;
        continue;
      }
    }
    throw refuse(clean ? 'take-remote' : 'ask');
  }
  throw new Error('Workout save failed (sync_workout): the workout kept changing');
}

/**
 * Persist the full active-workout state. See syncWorkout for the guarantees.
 * `replaces` is the server copy the user agreed to overwrite.
 */
export async function saveWorkoutState(
  expectedOwnerId: string,
  workout: WorkoutState,
  replaces?: CloudWorkout,
): Promise<void> {
  await syncWorkout(expectedOwnerId, workout, null, replaces);
}

/**
 * Save the final contents and mark the workout completed in one transaction;
 * the DB trigger (migration 006) summarizes it. A workout that is already
 * completed throws a WorkoutConflictError of kind 'finished'.
 */
export async function completeWorkout(
  expectedOwnerId: string,
  workout: WorkoutState,
  session: SessionFinish = {},
  replaces?: CloudWorkout,
): Promise<void> {
  await syncWorkout(expectedOwnerId, workout, session, replaces);
}

async function accessTokenForOwner(expectedOwnerId: string): Promise<string> {
  let result: Awaited<ReturnType<typeof supabase.auth.getSession>> | undefined;
  try {
    result = await supabase.auth.getSession();
  } catch {
    throw new Error('Workout save refused: no active session');
  }
  const session = result.data.session;
  const ownerId = session?.user?.id;
  const accessToken = session?.access_token;
  if (result.error || !ownerId || !accessToken) {
    throw new Error('Workout save refused: no active session');
  }
  if (ownerId !== expectedOwnerId) {
    throw new Error('Workout save refused: active session does not match the expected owner');
  }
  return accessToken;
}

/** True when the date already has a completed workout (used to avoid silently
 *  auto-populating a second workout the same day). */
export async function hasCompletedWorkout(userId: string, date: string): Promise<boolean> {
  const { count, error } = await supabase
    .from('workouts')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('workout_date', date)
    .eq('status', 'completed');
  if (error) throw new Error(error.message);
  return (count ?? 0) > 0;
}

/* ------------------------------------------------------------------ */
/* Weekly routines                                                     */
/* ------------------------------------------------------------------ */

/** Full week of routines; days without a saved routine come back empty. */
export async function getWeeklyRoutines(userId: string): Promise<WeeklyRoutines> {
  const { data: routineData, error: routineError } = await supabase
    .from('routines')
    .select('id, user_id, day_of_week, name, created_at, updated_at')
    .eq('user_id', userId);
  if (routineError) throw new Error(routineError.message);
  const routines = routineData ?? [];
  if (routines.length === 0) return mapRoutineRowsToWeeklyRoutines([], []);

  const { data: itemData, error: itemError } = await supabase
    .from('routine_items')
    .select(
      'id, routine_id, item_type, exercise_id, exercise_name, muscle_group, target_sets, target_reps, target_weight, set_targets, cardio_equipment_id, cardio_equipment_name, duration_minutes, distance_miles, sort_order',
    )
    .in(
      'routine_id',
      routines.map((r) => r.id),
    )
    .order('sort_order', { ascending: true });
  if (itemError) throw new Error(itemError.message);

  return mapRoutineRowsToWeeklyRoutines(routines, itemData ?? []);
}

/**
 * Upsert one day's routine and replace its items through the transactional
 * save_routine RPC (migration 011). Ownership derives from auth.uid() server-
 * side; no destructive client-side fallback exists.
 */
export async function saveRoutine(routine: DailyRoutine): Promise<void> {
  const items = mapRoutineItems(routine);
  const { error } = await supabase.rpc('save_routine', {
    p_day_of_week: routine.day,
    p_name: routine.name,
    p_items: items,
  });
  if (error) throw new Error(`Routine save failed (save_routine): ${error.message}`);
}

/* ------------------------------------------------------------------ */
/* User settings (rest timer default)                                  */
/* ------------------------------------------------------------------ */

export async function getRestTimerDefaultSeconds(userId: string): Promise<number> {
  const { data, error } = await supabase
    .from('user_settings')
    .select('default_rest_timer_seconds')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as { default_rest_timer_seconds: number } | null)?.default_rest_timer_seconds ?? 90;
}

export async function saveRestTimerDefaultSeconds(userId: string, seconds: number): Promise<void> {
  const { error } = await supabase
    .from('user_settings')
    .upsert(
      { user_id: userId, default_rest_timer_seconds: seconds, updated_at: new Date().toISOString() },
      { onConflict: 'user_id' },
    );
  if (error) throw new Error(error.message);
}
