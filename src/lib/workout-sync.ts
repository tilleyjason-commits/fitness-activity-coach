/**
 * Which copy of a workout is which.
 *
 * Every workout carries a client-chosen `sessionId`. For each one this device
 * remembers the last version it exchanged with the server and a hash of that
 * content (the "base"). Comparing base, local copy and server copy tells apart
 * "only this device changed", "only the other device changed" and "both did".
 * Only the last case is put to the user; nothing is overwritten before they
 * choose.
 */
import type { SetRecord, WorkoutState } from './types';

const DEVICE_ID_KEY = 'fac-device-id-v1';
const SYNC_BASE_PREFIX = 'fac-workout-sync-v1:';
const MAX_REMEMBERED_SESSIONS = 8;

export interface SyncBase {
  version: number;
  hash: string;
}

/** A workout as read from the server, with the row's sync columns. */
export interface CloudWorkout extends WorkoutState {
  cloud?: {
    version: number;
    lastWriter: string | null;
    status: 'active' | 'completed';
    updatedAt: string;
  };
}

/**
 * - conflict: another device saved a different version, or another workout is
 *   already in progress for the date
 * - finished: this workout is already completed on the server
 * - gone: this workout was replaced or removed elsewhere
 */
export type ConflictKind = 'conflict' | 'finished' | 'gone';

export interface WorkoutConflict {
  kind: ConflictKind;
  local: WorkoutState;
  remote: CloudWorkout | null;
}

const CONFLICT_MESSAGES: Record<ConflictKind, string> = {
  conflict: 'This workout was changed on another device. Choose which version to keep.',
  finished: 'This workout is already finished.',
  gone: 'This workout was removed on another device.',
};

/**
 * The server kept its copy. `take-remote` means this device has nothing the
 * server copy lacks, so it can follow it silently; `ask` needs the user.
 */
export class WorkoutConflictError extends Error {
  readonly conflict: WorkoutConflict;
  readonly resolution: 'ask' | 'take-remote';

  constructor(conflict: WorkoutConflict, resolution: 'ask' | 'take-remote') {
    super(CONFLICT_MESSAGES[conflict.kind]);
    this.name = 'WorkoutConflictError';
    this.conflict = conflict;
    this.resolution = resolution;
  }
}

/** True when the refused snapshot holds nothing worth keeping or replaying. */
export function isSupersededSave(error: unknown): boolean {
  return error instanceof WorkoutConflictError && error.resolution === 'take-remote';
}

export function newSessionId(): string {
  return crypto.randomUUID();
}

export function withSessionId(workout: WorkoutState): WorkoutState {
  return workout.sessionId ? workout : { ...workout, sessionId: newSessionId() };
}

export function stripCloud(workout: CloudWorkout): WorkoutState {
  const state = { ...workout };
  delete state.cloud;
  return state;
}

let memoryDeviceId: string | null = null;

/** Random id for this browser profile. Identifies a writer, not a person. */
export function getDeviceId(): string {
  try {
    const stored = localStorage.getItem(DEVICE_ID_KEY);
    if (stored) return stored;
    const created = memoryDeviceId ?? newSessionId();
    memoryDeviceId = created;
    localStorage.setItem(DEVICE_ID_KEY, created);
    return created;
  } catch {
    memoryDeviceId ??= newSessionId();
    return memoryDeviceId;
  }
}

/* ------------------------------------------------------------------ */
/* Last version exchanged with the server                              */
/* ------------------------------------------------------------------ */

type BaseEntry = [sessionId: string, base: SyncBase];

// Storage can be full or blocked, so this tab also remembers in memory.
const memoryBases = new Map<string, SyncBase>();

function readStoredBases(userId: string): BaseEntry[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(`${SYNC_BASE_PREFIX}${userId}`) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is BaseEntry =>
        Array.isArray(entry) &&
        typeof entry[0] === 'string' &&
        typeof (entry[1] as SyncBase | null)?.version === 'number' &&
        typeof (entry[1] as SyncBase | null)?.hash === 'string',
    );
  } catch {
    return [];
  }
}

export function getSyncBase(userId: string, sessionId: string): SyncBase | null {
  const stored = readStoredBases(userId).find(([id]) => id === sessionId)?.[1] ?? null;
  const remembered = memoryBases.get(`${userId}:${sessionId}`) ?? null;
  if (!stored || !remembered) return stored ?? remembered;
  return stored.version > remembered.version ? stored : remembered;
}

export function setSyncBase(userId: string, sessionId: string, base: SyncBase): void {
  memoryBases.set(`${userId}:${sessionId}`, base);
  try {
    const entries = readStoredBases(userId).filter(([id]) => id !== sessionId);
    entries.push([sessionId, base]);
    localStorage.setItem(
      `${SYNC_BASE_PREFIX}${userId}`,
      JSON.stringify(entries.slice(-MAX_REMEMBERED_SESSIONS)),
    );
  } catch {
    // Memory still covers this tab; at worst a later load asks unnecessarily.
  }
}

/** Remember a server copy as the version this device now builds on. */
export function adoptCloudBase(userId: string, workout: CloudWorkout): void {
  if (!workout.sessionId || !workout.cloud) return;
  setSyncBase(userId, workout.sessionId, {
    version: workout.cloud.version,
    hash: workoutContentHash(workout),
  });
}

/* ------------------------------------------------------------------ */
/* Content comparison                                                  */
/* ------------------------------------------------------------------ */

function round(value: number | null | undefined): number {
  return Math.round((value ?? 0) * 1000) / 1000;
}

function setKey(set: SetRecord): unknown[] {
  return [
    set.reps,
    round(set.weight),
    set.rir ?? null,
    set.setType || 'working',
    set.durationSeconds ?? null,
  ];
}

/**
 * Hash of what the server stores for an active workout, with its defaults
 * filled in, so a copy compares equal after a round trip. Checked-off cardio
 * and the start time are not stored for an active workout and are left out.
 */
export function workoutContentHash(workout: WorkoutState): string {
  const text = JSON.stringify([
    workout.exercises.map((we) => [
      we.exercise.id,
      we.targetSets,
      we.targetReps,
      round(we.targetWeight),
      we.logType || 'weight_reps',
      we.notes || '',
      we.restSeconds ?? null,
      we.supersetGroup ?? null,
      we.sets.map((set) => [...setKey(set), set.completed]),
    ]),
    workout.cardioExercises.map((ce) => [ce.equipment.id, ce.durationMinutes, round(ce.distanceMiles)]),
  ]);
  // cyrb53: 53-bit, non-cryptographic; only ever compares copies of one workout.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function completedWorkKeys(workout: WorkoutState, countUnchecked: boolean): string[] {
  return [
    ...workout.exercises.flatMap((we) =>
      we.sets.filter((set) => set.completed).map((set) => JSON.stringify([we.exercise.id, ...setKey(set)])),
    ),
    ...workout.cardioExercises
      .filter((ce) => countUnchecked || ce.completed === true)
      .map((ce) => JSON.stringify([ce.equipment.id, ce.durationMinutes, round(ce.distanceMiles)])),
  ];
}

export function hasCompletedWork(workout: WorkoutState): boolean {
  return completedWorkKeys(workout, false).length > 0;
}

/** True when `local` has finished sets or cardio that a completed copy lacks. */
export function hasWorkMissingFrom(local: WorkoutState, finished: WorkoutState | null): boolean {
  // A completed row only ever stores the cardio that was checked off.
  const available = finished ? completedWorkKeys(finished, true) : [];
  return completedWorkKeys(local, false).some((key) => {
    const index = available.indexOf(key);
    if (index === -1) return true;
    available.splice(index, 1);
    return false;
  });
}

function hasItems(workout: WorkoutState | null): workout is WorkoutState {
  return Boolean(workout && (workout.exercises.length > 0 || workout.cardioExercises.length > 0));
}

/* ------------------------------------------------------------------ */
/* Restore decision                                                    */
/* ------------------------------------------------------------------ */

export type RestorePlan =
  | { use: 'none' }
  | { use: 'cloud'; workout: CloudWorkout }
  /** `rebase`: the server copy to record as this device's base first. */
  | { use: 'draft'; workout: WorkoutState; clean: boolean; rebase: CloudWorkout | null }
  | { use: 'ask'; workout: WorkoutState; conflict: WorkoutConflict };

/**
 * Pick the workout to show when the page opens.
 *
 * `own` is the draft's own server row, looked up by id when it is not the
 * active one (null when it does not exist). `unanswered` means the user was
 * already asked about this draft and has not chosen yet.
 */
export function planRestore(input: {
  cloud: CloudWorkout | null;
  draft: WorkoutState | null;
  own: CloudWorkout | null;
  base: SyncBase | null;
  deviceId: string;
  completedToday: boolean;
  unanswered?: boolean;
}): RestorePlan {
  const { cloud, draft, own, base, deviceId, completedToday, unanswered = false } = input;
  const keepDraft = (workout: WorkoutState, clean = false, rebase: CloudWorkout | null = null): RestorePlan =>
    ({ use: 'draft', workout, clean, rebase });
  const withoutDraft: RestorePlan = cloud ? { use: 'cloud', workout: cloud } : { use: 'none' };

  if (!hasItems(draft)) {
    // An empty "started blank" draft must not hide a saved workout.
    if (cloud || completedToday || !draft) return withoutDraft;
    return keepDraft(withSessionId(draft));
  }

  const ask = (kind: ConflictKind, remote: CloudWorkout | null): RestorePlan =>
    ({ use: 'ask', workout: draft, conflict: { kind, local: draft, remote } });
  const localHash = workoutContentHash(draft);
  const clean = base !== null && localHash === base.hash;

  if (!draft.sessionId) {
    // Draft from an app version without ids: it wrote this same row.
    if (!cloud) {
      const kept = withSessionId(draft);
      if (!completedToday) return keepDraft(kept);
      // It cannot be told apart from an old copy of the finished workout.
      if (!hasCompletedWork(draft)) return withoutDraft;
      return { use: 'ask', workout: kept, conflict: { kind: 'finished', local: kept, remote: null } };
    }
    if (cloud.cloud?.lastWriter && workoutContentHash(cloud) !== localHash) {
      const adopted = withSessionId(draft);
      return { use: 'ask', workout: adopted, conflict: { kind: 'conflict', local: adopted, remote: cloud } };
    }
    return keepDraft(withSessionId({ ...draft, sessionId: cloud.sessionId }), false, cloud);
  }

  if (cloud && (!cloud.sessionId || cloud.sessionId === draft.sessionId)) {
    if (!cloud.cloud) return keepDraft(draft);
    const { version, lastWriter } = cloud.cloud;
    if (base && version <= base.version) return keepDraft(draft, clean);
    // This device's own save landed but the reply was lost. An unedited draft
    // is then the older one: storage stopped accepting updates.
    if (lastWriter === deviceId) return clean ? withoutDraft : keepDraft(draft);
    const remoteHash = workoutContentHash(cloud);
    if (remoteHash === localHash) return keepDraft(draft, true, cloud);
    if (base && remoteHash === base.hash) return keepDraft(draft, false, cloud);
    return clean ? withoutDraft : ask('conflict', cloud);
  }

  if (own?.cloud?.status === 'completed') {
    return hasWorkMissingFrom(draft, own) ? ask('finished', own) : withoutDraft;
  }
  if (own) return keepDraft(draft);

  if (cloud) {
    if (draft.autoSeeded) return withoutDraft;
    // The server replaces an untouched auto-loaded routine without asking.
    if (cloud.autoSeeded) return keepDraft(draft);
    if (clean || workoutContentHash(cloud) === localHash) return withoutDraft;
    return ask('conflict', cloud);
  }
  if (base) return clean || draft.autoSeeded ? withoutDraft : ask('gone', null);
  // Otherwise a repeat of the day; not when it began as the finished one's rival.
  if (unanswered && completedToday) return ask('finished', null);
  return draft.autoSeeded && completedToday ? withoutDraft : keepDraft(draft);
}
