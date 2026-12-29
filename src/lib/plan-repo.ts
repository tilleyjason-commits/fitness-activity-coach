import { supabase } from './supabase';
import { clearPendingAccountDeletion, markPendingAccountDeletion } from './account-device-data';
import { lookupAccount } from './pending-account-deletion';
import { encodeProgressPhoto, PHOTO_MAX_SOURCE_BYTES } from './progress-photo';
import type { PlanDayDraft, PlanFocus, PlanLevel } from './training-surface';

export interface PlanSummary {
  id: string;
  name: string;
  focus: PlanFocus;
  level: PlanLevel;
  description: string;
  weekCount: number;
  currentWeek: number;
  active: boolean;
  /** Server version of this copy; null when unknown, and then a save asks first. */
  updatedAt: string | null;
}

export interface TrainingPlan extends PlanSummary {
  days: PlanDayDraft[];
}

export interface CustomExercise {
  id: string;
  name: string;
  muscleGroup: string;
  equipment: string;
  logType: 'weight_reps' | 'reps' | 'duration' | 'reps_duration';
  cue: string;
}

export interface BodyMeasurement {
  id: string;
  measuredOn: string;
  chestIn: number | null;
  armIn: number | null;
  thighIn: number | null;
  hipIn: number | null;
  neckIn: number | null;
  calfIn: number | null;
  notes: string;
}

export interface ProgressPhoto {
  id: string;
  takenOn: string;
  storagePath: string;
  caption: string;
  url: string | null;
}

function asPlan(row: Record<string, unknown>): PlanSummary {
  return {
    id: String(row.id),
    name: String(row.name),
    focus: row.focus as PlanFocus,
    level: row.level as PlanLevel,
    description: String(row.description ?? ''),
    weekCount: Number(row.week_count),
    currentWeek: Number(row.current_week),
    active: Boolean(row.active),
    updatedAt: (row.updated_at as string | null | undefined) ?? null,
  };
}

const PLAN_COLUMNS = 'id, name, focus, level, description, week_count, current_week, active, updated_at';

export async function listPlans(userId: string): Promise<PlanSummary[]> {
  const { data, error } = await supabase
    .from('training_plans')
    .select(PLAN_COLUMNS)
    .eq('user_id', userId)
    .order('updated_at', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => asPlan(row as Record<string, unknown>));
}

/**
 * Read in one request, so the plan is a single consistent version. Separate
 * reads of each table stop at 1000 rows, and saving replaces everything: the
 * sets past the limit would be deleted. Nested lists are limited per parent.
 */
export async function getPlan(planId: string): Promise<TrainingPlan> {
  const { data, error } = await supabase
    .from('training_plans')
    .select(`${PLAN_COLUMNS}, plan_days(
      id, week_index, day_index, weekday, name, rest_day,
      plan_exercises(
        id, exercise_id, exercise_name, muscle_group, equipment, log_type, rest_seconds, superset_group, notes, sort_order,
        plan_sets(set_index, set_type, reps, weight, duration_seconds, rest_seconds)
      )
    )`)
    .eq('id', planId)
    .single();
  if (error) throw new Error(error.message);
  type Row = Record<string, unknown>;
  const by = (...keys: string[]) => (a: Row, b: Row) =>
    keys.reduce((order, key) => order || Number(a[key]) - Number(b[key]), 0);
  const plan = data as unknown as Row;
  const days = [...(plan.plan_days as Row[])].sort(by('week_index', 'day_index'));
  const exercises = days.flatMap((day) =>
    [...(day.plan_exercises as Row[])].sort(by('sort_order')).map((item): Row => ({ ...item, plan_day_id: day.id })));
  const sets = exercises.flatMap((exercise) =>
    [...(exercise.plan_sets as Row[])].sort(by('set_index')).map((set): Row => ({ ...set, plan_exercise_id: exercise.id })));
  return mapPlanRows(plan, days, exercises, sets);
}

/**
 * Pure mapper from training_plans / plan_days / plan_exercises / plan_sets
 * rows to one TrainingPlan. Rows for other plans are ignored, so callers can
 * pass every row they read in bulk (the CSV export does).
 */
export function mapPlanRows(
  plan: Record<string, unknown>,
  days: Record<string, unknown>[],
  exercises: Record<string, unknown>[],
  sets: Record<string, unknown>[],
): TrainingPlan {
  return {
    ...asPlan(plan),
    days: days
      .filter((day) => day.plan_id === undefined || day.plan_id === plan.id)
      .map((day) => ({
      weekIndex: day.week_index as number,
      dayIndex: day.day_index as number,
      weekday: (day.weekday as string | null) ?? null,
      name: String(day.name ?? ''),
      restDay: Boolean(day.rest_day),
      exercises: exercises
        .filter((exercise) => exercise.plan_day_id === day.id)
        .map((exercise) => ({
          exerciseId: String(exercise.exercise_id),
          name: String(exercise.exercise_name),
          muscleGroup: String(exercise.muscle_group),
          equipment: String(exercise.equipment ?? 'Other'),
          logType: exercise.log_type as CustomExercise['logType'],
          restSeconds: Number(exercise.rest_seconds ?? 90),
          supersetGroup: (exercise.superset_group as number | null) ?? null,
          notes: String(exercise.notes ?? ''),
          sets: sets
            .filter((set) => set.plan_exercise_id === exercise.id)
            .map((set) => ({
              setIndex: Number(set.set_index),
              setType: (set.set_type as 'working' | 'warmup') ?? 'working',
              reps: set.reps as number | null,
              weight: set.weight as number | null,
              durationSeconds: set.duration_seconds as number | null,
              restSeconds: set.rest_seconds as number | null,
            })),
        })),
    })),
  };
}

/** The plan was saved or activated elsewhere after this copy was opened. */
export class PlanChangedError extends Error {
  constructor() {
    super('This plan changed since you opened it.');
    this.name = 'PlanChangedError';
  }
}

/**
 * Replace the stored plan with this one and return its id. Throws
 * PlanChangedError when the stored plan is newer, unless `overwrite` is set.
 * Whether the plan is active always stays as it is on the server.
 */
export async function savePlan(plan: TrainingPlan, { overwrite = false } = {}): Promise<string> {
  let active = false;
  if (plan.id) {
    const { data: current, error: readError } = await supabase
      .from('training_plans')
      .select('active, updated_at')
      .eq('id', plan.id)
      .single();
    if (readError) throw new Error(readError.message);
    if (!overwrite && current.updated_at !== plan.updatedAt) throw new PlanChangedError();
    active = Boolean(current.active);
  }
  const { data, error } = await supabase.rpc('save_training_plan', {
    p_plan: {
      id: plan.id || null,
      name: plan.name,
      focus: plan.focus,
      level: plan.level,
      description: plan.description,
      week_count: plan.weekCount,
      current_week: plan.currentWeek,
      active,
      days: plan.days.map((day) => ({
        week_index: day.weekIndex,
        day_index: day.dayIndex,
        weekday: day.weekday,
        name: day.name,
        rest_day: day.restDay,
        sort_order: day.dayIndex,
        exercises: day.exercises.map((exercise, index) => ({
          exercise_id: exercise.exerciseId,
          exercise_name: exercise.name,
          muscle_group: exercise.muscleGroup,
          equipment: exercise.equipment,
          log_type: exercise.logType,
          rest_seconds: exercise.restSeconds,
          superset_group: exercise.supersetGroup,
          notes: exercise.notes,
          sort_order: index,
          sets: exercise.sets.map((set) => ({
            set_index: set.setIndex,
            set_type: set.setType,
            reps: set.reps,
            weight: set.weight,
            duration_seconds: set.durationSeconds,
            rest_seconds: set.restSeconds,
          })),
        })),
      })),
    },
  });
  if (error) throw new Error(error.message);
  return String(data);
}

export async function setActivePlan(planId: string | null): Promise<void> {
  const { error } = await supabase.rpc('set_active_plan', { p_id: planId });
  if (error) throw new Error(error.message);
}

export async function listCustomExercises(userId: string): Promise<CustomExercise[]> {
  const { data, error } = await supabase
    .from('custom_exercises')
    .select('id, name, muscle_group, equipment, log_type, cue')
    .eq('user_id', userId)
    .order('name');
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    muscleGroup: String(row.muscle_group),
    equipment: String(row.equipment),
    logType: row.log_type as CustomExercise['logType'],
    cue: String(row.cue ?? ''),
  }));
}

export async function saveCustomExercise(
  userId: string,
  exercise: Omit<CustomExercise, 'id'> & { id?: string },
): Promise<void> {
  const { error } = await supabase.from('custom_exercises').upsert({
    ...(exercise.id ? { id: exercise.id } : {}),
    user_id: userId,
    name: exercise.name,
    muscle_group: exercise.muscleGroup,
    equipment: exercise.equipment,
    log_type: exercise.logType,
    cue: exercise.cue,
  });
  if (error) throw new Error(error.message);
}

export async function listMeasurements(userId: string): Promise<BodyMeasurement[]> {
  const { data, error } = await supabase
    .from('body_measurements')
    .select('id, measured_on, chest_in, arm_in, thigh_in, hip_in, neck_in, calf_in, notes')
    .eq('user_id', userId)
    .order('measured_on', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => ({
    id: String(row.id),
    measuredOn: String(row.measured_on),
    chestIn: row.chest_in as number | null,
    armIn: row.arm_in as number | null,
    thighIn: row.thigh_in as number | null,
    hipIn: row.hip_in as number | null,
    neckIn: row.neck_in as number | null,
    calfIn: row.calf_in as number | null,
    notes: String(row.notes ?? ''),
  }));
}

/**
 * One row per date. Only filled-in fields are sent, so a second entry for the
 * same date adds to the first instead of blanking it.
 */
export async function saveMeasurement(
  userId: string,
  measurement: Omit<BodyMeasurement, 'id'>,
): Promise<void> {
  const filledIn = Object.fromEntries(
    Object.entries({
      chest_in: measurement.chestIn,
      arm_in: measurement.armIn,
      thigh_in: measurement.thighIn,
      hip_in: measurement.hipIn,
      neck_in: measurement.neckIn,
      calf_in: measurement.calfIn,
      notes: measurement.notes || null,
    }).filter(([, value]) => value !== null),
  );
  const { error } = await supabase
    .from('body_measurements')
    .upsert(
      { user_id: userId, measured_on: measurement.measuredOn, ...filledIn },
      { onConflict: 'user_id,measured_on' },
    );
  if (error) throw new Error(error.message);
}

export async function listPhotos(userId: string): Promise<ProgressPhoto[]> {
  const { data, error } = await supabase
    .from('progress_photos')
    .select('id, taken_on, storage_path, caption')
    .eq('user_id', userId)
    .order('taken_on', { ascending: false });
  if (error) throw new Error(error.message);
  const photos = data ?? [];
  const signed = await Promise.all(
    photos.map(async (photo) => {
      const { data: urlData } = await supabase.storage
        .from('progress-photos')
        .createSignedUrl(String(photo.storage_path), 60 * 60);
      return {
        id: String(photo.id),
        takenOn: String(photo.taken_on),
        storagePath: String(photo.storage_path),
        caption: String(photo.caption ?? ''),
        url: urlData?.signedUrl ?? null,
      };
    }),
  );
  return signed;
}

/** Keep in step with supabase/migrations/025_photo_bucket_limits.sql. */
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export { PHOTO_MAX_SOURCE_BYTES };
export const PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** Returns a user-facing message when the file must not be uploaded, else null. */
export function validatePhotoFile(file: Pick<File, 'type' | 'size'>): string | null {
  if (!(PHOTO_MIME_TYPES as readonly string[]).includes(file.type)) {
    return 'Choose a JPEG, PNG, or WebP image.';
  }
  if (file.size === 0) {
    return 'This photo has no image data.';
  }
  if (file.size > PHOTO_MAX_SOURCE_BYTES) {
    return `That photo is too large. Choose a photo smaller than ${PHOTO_MAX_SOURCE_BYTES / (1024 * 1024)} MB.`;
  }
  return null;
}

interface StorageErrorLike {
  message?: string;
  statusCode?: string | number;
  status?: number;
  code?: string;
}

function isPermissionError(error: StorageErrorLike): boolean {
  const message = (error.message ?? '').toLowerCase();
  const status = String(error.statusCode ?? error.status ?? '');
  return (
    message.includes('row-level security') ||
    message.includes('security policy') ||
    message.includes('unauthorized') ||
    message.includes('jwt') ||
    error.code === '42501' ||
    status === '401' ||
    status === '403'
  );
}

const PHOTO_SIGN_IN_AGAIN = 'Your session may have expired. Sign in again, then add the photo.';

/** Plain copy for a Storage upload failure; the raw text goes to the console only. */
function photoUploadErrorMessage(error: StorageErrorLike): string {
  console.error('Progress photo upload failed', error);
  const message = (error.message ?? '').toLowerCase();
  const status = String(error.statusCode ?? error.status ?? '');
  if (status === '413' || message.includes('maximum allowed size') || message.includes('too large')) {
    return 'That photo is too large to upload. Choose a smaller photo.';
  }
  if (message.includes('mime type') || status === '415') {
    return 'Choose a JPEG, PNG, or WebP image.';
  }
  if (isPermissionError(error)) return PHOTO_SIGN_IN_AGAIN;
  return 'Could not upload this photo. Check your connection and try again.';
}

/** Plain copy for a progress_photos insert failure; the raw text goes to the console only. */
function photoSaveErrorMessage(error: StorageErrorLike): string {
  console.error('Progress photo save failed', error);
  if (isPermissionError(error)) return PHOTO_SIGN_IN_AGAIN;
  return 'Could not save this photo. Check your connection and try again.';
}

export async function uploadProgressPhoto(
  userId: string,
  file: File,
  takenOn: string,
  caption: string,
): Promise<void> {
  const invalid = validatePhotoFile(file);
  if (invalid) throw new Error(invalid);
  const prepared = await encodeProgressPhoto(file, PHOTO_MAX_BYTES);
  const path = `${userId}/${crypto.randomUUID()}.jpg`;
  const { error: uploadError } = await supabase.storage.from('progress-photos').upload(path, prepared, {
    contentType: 'image/jpeg',
    upsert: false,
  });
  if (uploadError) throw new Error(photoUploadErrorMessage(uploadError as StorageErrorLike));
  const { error } = await supabase.from('progress_photos').insert({
    user_id: userId,
    taken_on: takenOn,
    storage_path: path,
    caption: caption.slice(0, 140),
  });
  if (error) {
    // Do not leave an orphaned object behind when the row insert fails.
    await supabase.storage.from('progress-photos').remove([path]);
    throw new Error(photoSaveErrorMessage(error as StorageErrorLike));
  }
}

const PHOTO_DELETE_FAILED = 'Could not delete this photo. Check your connection and try again.';

/** True only when Storage confirms that no object exists at this path. */
async function photoFileIsGone(path: string): Promise<boolean> {
  const slash = path.lastIndexOf('/');
  const name = path.slice(slash + 1);
  const { data, error } = await supabase.storage
    .from('progress-photos')
    .list(path.slice(0, Math.max(slash, 0)), { search: name });
  if (error || !data) return false;
  return !data.some((object) => object.name === name);
}

/**
 * Permanently delete a photo: the private file first, then its row. The row is
 * the only pointer to the file, so it stays until the file is confirmed gone
 * and the user can retry.
 */
export async function deleteProgressPhoto(photo: Pick<ProgressPhoto, 'id' | 'storagePath'>): Promise<void> {
  const { data, error: fileError } = await supabase.storage
    .from('progress-photos')
    .remove([photo.storagePath]);
  // Storage answers "nothing removed" without an error both when the file was
  // already gone (a retry) and when it refused, so check which one it was.
  const removed = !fileError && (data ?? []).length > 0;
  if (fileError || (!removed && !(await photoFileIsGone(photo.storagePath)))) {
    console.error('Progress photo file delete failed', fileError ?? 'file still present');
    throw new Error(PHOTO_DELETE_FAILED);
  }
  const { error } = await supabase.from('progress_photos').delete().eq('id', photo.id);
  if (error) {
    console.error('Progress photo row delete failed', error);
    throw new Error(PHOTO_DELETE_FAILED);
  }
}

export async function recordOverloadDecision(input: {
  userId: string;
  exerciseId: string;
  workoutDate: string;
  decision: 'accept' | 'skip';
  suggestedReps: number | null;
  suggestedWeight: number | null;
}): Promise<void> {
  const { error } = await supabase.from('overload_decisions').upsert(
    {
      user_id: input.userId,
      exercise_id: input.exerciseId,
      workout_date: input.workoutDate,
      decision: input.decision,
      suggested_reps: input.suggestedReps,
      suggested_weight: input.suggestedWeight,
    },
    { onConflict: 'user_id,exercise_id,workout_date' },
  );
  if (error) throw new Error(error.message);
}

const STORAGE_LIST_PAGE_SIZE = 100;
const STORAGE_REMOVE_BATCH_SIZE = 100;
const MAX_STORAGE_PAGES = 200;

class AccountDeletionError extends Error {}

async function listAllUserPhotoPaths(userId: string): Promise<string[]> {
  const bucket = supabase.storage.from('progress-photos');
  const folders = [userId];
  const paths: string[] = [];
  let pages = 0;

  while (folders.length > 0) {
    const folder = folders.shift()!;
    let offset = 0;
    while (true) {
      pages += 1;
      if (pages > MAX_STORAGE_PAGES) {
        throw new AccountDeletionError('Could not finish checking your progress photos. Please try again.');
      }
      const { data, error } = await bucket.list(folder, {
        limit: STORAGE_LIST_PAGE_SIZE,
        offset,
      });
      if (error) {
        throw new AccountDeletionError('Could not remove your progress photos. Check your connection and try again.');
      }
      const entries = data ?? [];
      for (const entry of entries) {
        if (!entry.name) continue;
        const fullPath = `${folder}/${entry.name}`;
        // Supabase Storage represents virtual subfolders with id === null and metadata === null.
        if (entry.id === null && !entry.metadata) {
          folders.push(fullPath);
        } else {
          paths.push(fullPath);
        }
      }
      if (entries.length < STORAGE_LIST_PAGE_SIZE) break;
      offset += STORAGE_LIST_PAGE_SIZE;
    }
  }

  return paths;
}

export async function deleteOwnAccount(userId?: string): Promise<void> {
  try {
    let uid = userId;
    if (!uid) {
      const { data } = await supabase.auth.getSession();
      uid = data.session?.user?.id;
    }
    if (!uid) {
      throw new AccountDeletionError('Your session expired. Please sign in again to delete your account.');
    }

    const bucket = supabase.storage.from('progress-photos');
    const paths = await listAllUserPhotoPaths(uid);
    for (let i = 0; i < paths.length; i += STORAGE_REMOVE_BATCH_SIZE) {
      const batch = paths.slice(i, i + STORAGE_REMOVE_BATCH_SIZE);
      const { error: removeError } = await bucket.remove(batch);
      if (removeError) {
        throw new AccountDeletionError('Could not remove your progress photos. Please try again.');
      }
    }

    if (paths.length > 0) {
      const { data: remaining, error: verifyError } = await bucket.list(uid, {
        limit: 1,
        offset: 0,
      });
      if (verifyError || (remaining ?? []).length > 0) {
        throw new AccountDeletionError('Some progress photos could not be removed yet. Please try again.');
      }
    }

    // Persist the intent first: if the RPC commits but its response is lost,
    // the next SIGNED_OUT or app start can still clean this device.
    markPendingAccountDeletion(uid);

    let rpcError: { code?: string | null; message?: string | null } | null = null;
    let transportFailure = false;
    try {
      const { error } = await supabase.rpc('delete_own_account');
      rpcError = error;
      // PostgREST reports fetch failures as an error with an empty code.
      transportFailure = Boolean(error) && !error?.code;
    } catch {
      transportFailure = true;
    }

    if (transportFailure) {
      const lookup = await lookupAccount();
      if (lookup.status === 'gone') return; // The deletion committed; only the response was lost.
      if (lookup.status === 'exists' && lookup.userId === uid) clearPendingAccountDeletion(uid);
      throw new AccountDeletionError('Could not delete your account right now. Check your connection and try again.');
    }

    if (rpcError) {
      clearPendingAccountDeletion(uid);
      const error = rpcError;
      if (error.message?.includes('photos_remaining')) {
        throw new AccountDeletionError('Some progress photos are still removing. Please wait a moment and try again.');
      }
      if (error.code === '28000' || error.message?.toLowerCase().includes('not authenticated')) {
        throw new AccountDeletionError('Your session expired. Please sign in again to delete your account.');
      }
      throw new AccountDeletionError('Could not delete your account right now. Check your connection and try again.');
    }
  } catch (err) {
    if (err instanceof AccountDeletionError) throw err;
    throw new Error('Could not delete your account right now. Check your connection and try again.');
  }
}
