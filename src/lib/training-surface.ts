/**
 * Local training math for the session scorecard, records, muscle balance,
 * mesocycle preview, calendar marks, and CSV export. No network. Cues are
 * original short form notes, not copied from another app.
 */
import { WEEKDAYS } from './workout-mappers';

export type LogType = 'weight_reps' | 'reps' | 'duration' | 'reps_duration';
export type SetKind = 'working' | 'warmup';
export type PlanFocus = 'bulking' | 'maintaining' | 'cutting' | 'sport';
export type PlanLevel = 'beginner' | 'intermediate' | 'advanced';

export interface ScoredSet {
  reps: number;
  weight: number;
  completed: boolean;
  rir?: number | null;
  setType?: SetKind;
  durationSeconds?: number | null;
}

export interface ScoredExercise {
  id: string;
  name: string;
  muscleGroup: string;
  sets: ScoredSet[];
}

export interface SessionScorecard {
  exerciseCount: number;
  completedSets: number;
  volumeLb: number;
  elapsedSeconds: number | null;
  restSeconds: number | null;
  liftingSeconds: number | null;
  recordsBroken: string[];
}

export interface StrengthPoint {
  date: string;
  e1rm: number;
  weight: number;
  reps: number;
}

export interface MuscleCount {
  muscle: string;
  sets: number;
}

export interface MovementBalance {
  push: number;
  pull: number;
  legs: number;
  other: number;
}

export interface PlanSetDraft {
  setIndex: number;
  setType: SetKind;
  reps: number | null;
  weight: number | null;
  durationSeconds: number | null;
  restSeconds: number | null;
}

export interface PlanExerciseDraft {
  exerciseId: string;
  name: string;
  muscleGroup: string;
  equipment: string;
  logType: LogType;
  restSeconds: number;
  supersetGroup: number | null;
  notes: string;
  sets: PlanSetDraft[];
}

export interface PlanDayDraft {
  weekIndex: number;
  dayIndex: number;
  weekday: string | null;
  name: string;
  restDay: boolean;
  exercises: PlanExerciseDraft[];
}

/** One exercise slot whose working sets should change next week. */
export interface WeekChange {
  dayIndex: number;
  dayName: string;
  exerciseId: string;
  /** Which copy of the exercise on that day, starting at 0. */
  occurrence: number;
  name: string;
  from: string;
  to: string;
  reason: string;
  /** New targets by working-set position; null leaves that set as it is. */
  targets: (SetTarget | null)[];
}

export interface WeekPreview {
  changes: WeekChange[];
  /** Next week has no exercises yet, so applying copies this week first. */
  copiesWeek: boolean;
  /** Exercises with a suggestion that next week does not contain. */
  missing: string[];
}

export interface SetTarget {
  reps: number | null;
  weight: number | null;
}

/** The part of a workout history entry the preview needs. */
export interface LoggedSession {
  date: string;
  exercises: { exercise: { id: string }; logType?: LogType; sets: ScoredSet[] }[];
}

const E1RM_REP_CAP = 12;

/** Epley estimate. Reps above 12 are ignored so a high-rep set does not invent a max. */
export function estimateE1rm(weight: number, reps: number): number | null {
  if (weight <= 0 || reps < 1 || reps > E1RM_REP_CAP) return null;
  return Math.round(weight * (1 + reps / 30) * 10) / 10;
}

export function bestE1rm(sets: ScoredSet[]): number | null {
  let best: number | null = null;
  for (const set of sets) {
    if (!set.completed || set.setType === 'warmup') continue;
    const value = estimateE1rm(set.weight, set.reps);
    if (value !== null && (best === null || value > best)) best = value;
  }
  return best;
}

export interface LiftComparison {
  /** Lifts with a comparable working set in both weeks. */
  compared: number;
  weaker: number;
}

/** A best set must fall below this share of last week's to count as weaker; less is daily variation. */
const WEAKER_BELOW = 0.95;
/** With this many reps left, a set was easy on purpose and does not show strength. */
const EASY_RIR = 4;

function liftedSetsById(sessions: LoggedSession[]): Map<string, ScoredSet[]> {
  const byId = new Map<string, ScoredSet[]>();
  for (const { exercise, logType, sets } of sessions.flatMap((session) => session.exercises)) {
    if ((logType ?? 'weight_reps') !== 'weight_reps') continue;
    const lifted = sets.filter(
      (set) => set.completed && set.setType !== 'warmup' && set.weight > 0 && set.reps > 0,
    );
    if (lifted.length > 0) byId.set(exercise.id, [...(byId.get(exercise.id) ?? []), ...lifted]);
  }
  return byId;
}

/**
 * Best set of each lift from `weekStart` on, against its best set before that.
 * Weight, reps and reps in reserve count together, so more weight for fewer
 * reps is not a drop.
 */
export function compareLifts(sessions: LoggedSession[], weekStart: string): LiftComparison {
  const before = liftedSetsById(sessions.filter((session) => session.date < weekStart));
  const now = liftedSetsById(sessions.filter((session) => session.date >= weekStart));
  const result: LiftComparison = { compared: 0, weaker: 0 };

  for (const [id, sets] of now) {
    const lastSets = before.get(id);
    if (!lastSets) continue;
    const useRir = [...lastSets, ...sets].every((set) => set.rir != null);
    // Epley on reps to failure. Unlike estimateE1rm it takes high-rep sets: this
    // only ranks sets of one lift and is never shown as a max.
    const score = (set: ScoredSet) => set.weight * (1 + (set.reps + (useRir ? (set.rir ?? 0) : 0)) / 30);
    const last = lastSets.reduce((a, b) => (score(b) > score(a) ? b : a));
    const held = sets.some(
      (set) =>
        score(set) >= score(last) * WEAKER_BELOW ||
        (set.weight >= last.weight && set.reps >= last.reps) ||
        // Above 12 reps the formula overrates reps, so it cannot call more weight a drop.
        (set.weight > last.weight && last.reps > E1RM_REP_CAP),
    );
    // An easy session shows no weakness. Beside easy sets, one without logged
    // reserve proves nothing either; only a set known to be hard does.
    const easy = sets.some((set) => set.rir != null && set.rir >= EASY_RIR);
    const hard = sets.some((set) => set.rir != null && set.rir < EASY_RIR);
    if (!held && easy && !hard) continue;

    result.compared += 1;
    if (!held) result.weaker += 1;
  }
  return result;
}

export function buildScorecard(
  exercises: ScoredExercise[],
  options: {
    startedAt?: string | null;
    finishedAt?: string | null;
    restSeconds?: number | null;
    priorBest?: Record<string, number>;
  } = {},
): SessionScorecard {
  const completed = exercises.flatMap((exercise) =>
    exercise.sets.filter((set) => set.completed && set.setType !== 'warmup'),
  );
  const volumeLb = completed.reduce((sum, set) => sum + set.weight * set.reps, 0);
  const prior = options.priorBest ?? {};
  const recordsBroken = exercises
    .filter((exercise) => {
      const today = bestE1rm(exercise.sets);
      const before = prior[exercise.id];
      return today !== null && before !== undefined && today > before;
    })
    .map((exercise) => exercise.name);

  let elapsedSeconds: number | null = null;
  if (options.startedAt && options.finishedAt) {
    const delta = Math.round(
      (new Date(options.finishedAt).getTime() - new Date(options.startedAt).getTime()) / 1000,
    );
    elapsedSeconds = Number.isFinite(delta) && delta >= 0 ? delta : null;
  }
  const restSeconds = options.restSeconds ?? null;
  const liftingSeconds =
    elapsedSeconds === null || restSeconds === null
      ? null
      : Math.max(0, elapsedSeconds - restSeconds);

  return {
    exerciseCount: exercises.filter((exercise) =>
      exercise.sets.some((set) => set.completed),
    ).length,
    completedSets: completed.length,
    volumeLb: Math.round(volumeLb),
    elapsedSeconds,
    restSeconds,
    liftingSeconds,
    recordsBroken,
  };
}

/** Oldest first, from sessions given newest first (two can share a date). */
export function strengthHistory(
  sessions: { date: string; exercises: ScoredExercise[] }[],
  exerciseId: string,
): StrengthPoint[] {
  const points: StrengthPoint[] = [];
  for (const session of [...sessions].reverse()) {
    const match = session.exercises.find((exercise) => exercise.id === exerciseId);
    if (!match) continue;
    const e1rm = bestE1rm(match.sets);
    const bestSet = match.sets
      .filter((set) => set.completed && set.setType !== 'warmup' && set.weight > 0)
      .sort((a, b) => b.weight - a.weight || b.reps - a.reps)[0];
    if (e1rm === null || !bestSet) continue;
    points.push({ date: session.date, e1rm, weight: bestSet.weight, reps: bestSet.reps });
  }
  return points.sort((a, b) => a.date.localeCompare(b.date));
}

function armRole(name: string): 'push' | 'pull' | 'other' {
  const lower = name.toLowerCase();
  if (/tricep|pushdown|dip|extension|skull/.test(lower)) return 'push';
  if (/curl|bicep|chin/.test(lower)) return 'pull';
  return 'other';
}

export function muscleBalance(exercises: ScoredExercise[]): {
  byMuscle: MuscleCount[];
  movement: MovementBalance;
} {
  const counts = new Map<string, number>();
  const movement: MovementBalance = { push: 0, pull: 0, legs: 0, other: 0 };
  for (const exercise of exercises) {
    const sets = exercise.sets.filter((set) => set.completed && set.setType !== 'warmup').length;
    if (sets === 0) continue;
    counts.set(exercise.muscleGroup, (counts.get(exercise.muscleGroup) ?? 0) + sets);
    const group = exercise.muscleGroup.toLowerCase();
    if (group === 'chest' || group === 'shoulders') movement.push += sets;
    else if (group === 'back') movement.pull += sets;
    else if (group === 'legs' || group === 'glutes') movement.legs += sets;
    else if (group === 'arms') {
      const role = armRole(exercise.name);
      movement[role] += sets;
    } else movement.other += sets;
  }
  return {
    byMuscle: [...counts.entries()]
      .map(([muscle, sets]) => ({ muscle, sets }))
      .sort((a, b) => b.sets - a.sets || a.muscle.localeCompare(b.muscle)),
    movement,
  };
}

export function estimateSessionMinutes(day: PlanDayDraft): number {
  if (day.restDay) return 0;
  const seconds = day.exercises.reduce((sum, exercise) => {
    const work = exercise.sets.length * 40;
    const rest = exercise.sets.length * exercise.restSeconds;
    return sum + work + rest;
  }, 0);
  return Math.max(1, Math.round(seconds / 60));
}

function roundToFive(value: number): number {
  return Math.max(0, Math.round(value / 5) * 5);
}

function isWorking(set: { setType?: SetKind }): boolean {
  return set.setType !== 'warmup';
}

function describeSets(sets: PlanSetDraft[]): string {
  const working = sets.filter(isWorking);
  if (working.length === 0) return 'no working sets';
  const first = working[0];
  if (first.durationSeconds && !first.reps) return `${working.length} × ${first.durationSeconds}s`;
  const list = (values: number[]) => (new Set(values).size === 1 ? String(values[0]) : values.join('/'));
  const weights = working.map((set) => set.weight ?? 0);
  const load = weights.some((weight) => weight > 0) ? ` @ ${list(weights)} lb` : ', no weight set';
  return `${working.length} × ${list(working.map((set) => set.reps ?? 0))}${load}`;
}

/**
 * New targets for one exercise, judged set by set so uneven sets keep their
 * shape. Null means hold. A set without a planned weight builds on the weight
 * that was lifted. More reps or load need every planned set done in full.
 */
function progressSets(
  exercise: PlanExerciseDraft,
  logged: (ScoredSet | undefined)[],
): { targets: (SetTarget | null)[]; reason: string } | null {
  if (exercise.logType === 'duration' || exercise.logType === 'reps_duration') return null;
  const working = exercise.sets.filter(isWorking);
  const pairs = working.flatMap((target, index) => {
    const done = logged[index];
    return done ? [{ reps: target.reps ?? 0, weight: target.weight ?? 0, done }] : [];
  });
  const rirs = pairs.flatMap(({ done }) => (typeof done.rir === 'number' ? [done.rir] : []));
  if (rirs.length === 0) return null;
  const avgRir = rirs.reduce((sum, rir) => sum + rir, 0) / rirs.length;

  /** Null for sets without any load to change, such as bodyweight. */
  const loadStep = (step: (base: number) => number, reps = (planned: number) => planned) =>
    working.map((set, index): SetTarget | null => {
      const base = set.weight || (logged[index]?.weight ?? 0);
      if (exercise.logType === 'reps' || base <= 0) return null;
      return { reps: set.reps === null ? null : reps(set.reps), weight: step(base) };
    });

  // Fewer reps at more than the planned weight is not a miss.
  if (pairs.some(({ reps, weight, done }) => done.reps <= reps - 2 && !(weight > 0 && done.weight > weight))) {
    if (avgRir > 1) return null;
    return {
      targets: loadStep((base) => roundToFive(base * 0.9)),
      reason: 'Deload 10%. Reps were short and the set was at or near failure.',
    };
  }
  if (pairs.length < working.length || pairs.some(({ reps, done }) => done.reps < Math.max(reps, 1))) return null;
  // Lighter work than planned says nothing about the planned load.
  if (pairs.some(({ weight, done }) => weight > 0 && done.weight < weight)) return null;
  if (avgRir >= 3) {
    if (working.some((set) => set.reps !== null && set.reps < 12)) {
      return {
        targets: working.map((set) => ({
          reps: set.reps !== null && set.reps < 12 ? set.reps + 1 : set.reps,
          weight: set.weight,
        })),
        reason: 'Reps in reserve were high. Add a rep before adding load.',
      };
    }
    return {
      targets: loadStep((base) => base + 5, () => 8),
      reason: 'Reps are already high with reps in reserve. Add load and reset the rep target.',
    };
  }
  if (avgRir <= 1) {
    return {
      targets: loadStep((base) => base + 5),
      reason: 'Target reps were hit near failure. Add 5 lb and keep the reps.',
    };
  }
  return null;
}

/** Monday is 0, as in PlanDayDraft.dayIndex. */
function dayIndexOf(date: string): number {
  return (new Date(`${date}T00:00:00`).getDay() + 6) % 7;
}

function slotOf(day: PlanDayDraft | undefined, exerciseId: string, occurrence: number): PlanExerciseDraft | undefined {
  return day?.exercises.filter((item) => item.exerciseId === exerciseId)[occurrence];
}

function occurrenceAt(day: PlanDayDraft, index: number): number {
  const { exerciseId } = day.exercises[index];
  return day.exercises.slice(0, index).filter((item) => item.exerciseId === exerciseId).length;
}

function patchSets(sets: PlanSetDraft[], targets: (SetTarget | null)[]): PlanSetDraft[] {
  let position = -1;
  return sets.map((set) => {
    if (!isWorking(set)) return set;
    position += 1;
    const target = targets[position];
    return target ? { ...set, reps: target.reps, weight: target.weight } : set;
  });
}

/**
 * Propose next week's working-set targets from the given sessions, newest
 * first. Does not mutate the plan. The caller applies the result only after
 * confirm. Exercises that should hold are left out.
 */
export function previewNextWeek(
  days: PlanDayDraft[],
  currentWeek: number,
  sessions: LoggedSession[],
): WeekPreview {
  const training = days.filter((day) => day.weekIndex === currentWeek && !day.restDay);
  const nextWeek = days.filter((day) => day.weekIndex === currentWeek + 1 && !day.restDay);
  const copiesWeek = nextWeek.every((day) => day.exercises.length === 0);
  const changes: WeekChange[] = [];
  const missing: string[] = [];

  for (const day of training) {
    day.exercises.forEach((exercise, index) => {
      const { exerciseId, name } = exercise;
      const occurrence = occurrenceAt(day, index);
      const withExercise = sessions.filter((session) =>
        session.exercises.some((item) => item.exercise.id === exerciseId && item.sets.some((set) => set.completed && isWorking(set))));
      // Planned on several days, each day has its own targets, so a session
      // from another day must not judge this one.
      const plannedDays = training.filter((item) => slotOf(item, exerciseId, 0)).length;
      const session = withExercise.find((item) => dayIndexOf(item.date) === day.dayIndex)
        ?? (plannedDays === 1 ? withExercise[0] : undefined);
      const logged = session?.exercises.filter((item) => item.exercise.id === exerciseId)[occurrence];
      if (!logged) return;
      const next = progressSets(
        exercise,
        logged.sets.filter(isWorking).map((set) => (set.completed ? set : undefined)),
      );
      if (!next || next.targets.every((target) => target === null)) return;

      const current = copiesWeek
        ? exercise
        : slotOf(nextWeek.find((item) => item.dayIndex === day.dayIndex), exerciseId, occurrence);
      if (!current) {
        missing.push(name);
        return;
      }
      const patched = patchSets(current.sets, next.targets);
      const changed = patched.some(
        (set, i) => set.reps !== current.sets[i].reps || set.weight !== current.sets[i].weight,
      );
      if (!changed) return;
      changes.push({
        dayIndex: day.dayIndex,
        dayName: day.name,
        exerciseId,
        occurrence,
        name,
        from: describeSets(current.sets),
        to: describeSets(patched),
        reason: next.reason,
        targets: next.targets,
      });
    });
  }
  return { changes, copiesWeek, missing };
}

export function applyWeekPreview(days: PlanDayDraft[], currentWeek: number, preview: WeekPreview): PlanDayDraft[] {
  const nextIndex = currentWeek + 1;
  const base = preview.copiesWeek
    ? days
        .filter((day) => day.weekIndex === currentWeek)
        .reduce((result, day) => copyDay(result, day, nextIndex, day.dayIndex), days)
    : days;
  return base.map((day) => {
    if (day.weekIndex !== nextIndex) return day;
    return {
      ...day,
      exercises: day.exercises.map((exercise, index) => {
        const occurrence = occurrenceAt(day, index);
        const change = preview.changes.find(
          (item) =>
            item.dayIndex === day.dayIndex &&
            item.exerciseId === exercise.exerciseId &&
            item.occurrence === occurrence,
        );
        return change ? { ...exercise, sets: patchSets(exercise.sets, change.targets) } : exercise;
      }),
    };
  });
}

/** Put a copy of a day at the given position, replacing what was there. */
export function copyDay(days: PlanDayDraft[], from: PlanDayDraft, weekIndex: number, dayIndex: number): PlanDayDraft[] {
  const weekday = WEEKDAYS[dayIndex];
  const clone: PlanDayDraft = {
    ...from,
    weekIndex,
    dayIndex,
    weekday,
    // An unnamed day is called after its weekday.
    name: from.name === from.weekday ? weekday : from.name,
    // A rest day may still hold exercises that the next save removes.
    exercises: from.restDay ? [] : from.exercises.map((exercise) => ({
      ...exercise,
      sets: exercise.sets.map((set) => ({ ...set })),
    })),
  };
  const rest = days.filter((day) => !(day.weekIndex === weekIndex && day.dayIndex === dayIndex));
  return [...rest, clone].sort((a, b) => a.weekIndex - b.weekIndex || a.dayIndex - b.dayIndex);
}

export interface CatalogExercise {
  id: string;
  name: string;
  muscleGroup: string;
  equipment?: string;
}

export function exerciseCue(exercise: CatalogExercise): string {
  const name = exercise.name.toLowerCase();
  if (name.includes('squat')) return 'Brace, sit between the hips, and stand without letting the knees cave.';
  if (/deadlift|hinge|romanian/.test(name)) return 'Push the floor away and keep the load close. Stop if the lower back rounds.';
  if (name.includes('bench') || (name.includes('press') && exercise.muscleGroup === 'Chest')) {
    return 'Set the shoulders down, touch the chest, and press without bouncing.';
  }
  if (name.includes('row')) return 'Pull the elbow toward the hip and pause when the shoulder blade sets.';
  if (/pulldown|pull-up|pull up|chin/.test(name)) return 'Start from a long arm and pull the elbows down until the chest lifts.';
  if (name.includes('curl')) return 'Pin the upper arm and curl without swinging the torso.';
  if (/pushdown|extension|skull/.test(name)) return 'Lock the upper arm and straighten the elbow. Do not let the shoulder take over.';
  if (/raise|fly/.test(name)) return 'Lead with the elbow and stop at shoulder height. Keep the load light enough to own the path.';
  if (/lunge|split squat/.test(name)) return 'Take a long step, drop the back knee, and keep the front heel down.';
  if (exercise.muscleGroup === 'Legs') return 'Move through a range you can control, and keep the working foot planted.';
  if (exercise.muscleGroup === 'Back') return 'Set the shoulder blade before the arm moves, then return under control.';
  if (exercise.muscleGroup === 'Chest') return 'Keep the shoulders packed and stop short of a lockout that bothers the joint.';
  if (exercise.muscleGroup === 'Shoulders') return 'Raise only as far as the shoulder stays down. Skip the swing.';
  if (exercise.muscleGroup === 'Arms') return 'Hold the upper arm still and finish the elbow. Leave a rep in reserve.';
  return 'Use a load you can move smoothly. Stop the set if the form breaks.';
}

export function substituteExercises(exercise: CatalogExercise, catalog: CatalogExercise[], limit = 4): CatalogExercise[] {
  return catalog
    .filter(
      (item) =>
        item.id !== exercise.id &&
        item.muscleGroup === exercise.muscleGroup &&
        item.equipment !== exercise.equipment,
    )
    .slice(0, limit);
}

export function logTypeLabel(logType: LogType): string {
  if (logType === 'reps') return 'Reps';
  if (logType === 'duration') return 'Duration';
  if (logType === 'reps_duration') return 'Reps and duration';
  return 'Weight and reps';
}

export interface DayMark {
  date: string;
  hasWorkout: boolean;
  hasWeight: boolean;
  hasNotes: boolean;
  hasPhoto: boolean;
  hasMeasurement: boolean;
}

function localIsoDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function buildMonthGrid(year: number, monthIndex: number): { date: string; inMonth: boolean }[] {
  const first = new Date(year, monthIndex, 1);
  const startOffset = (first.getDay() + 6) % 7;
  const cursor = new Date(year, monthIndex, 1 - startOffset);
  const cells: { date: string; inMonth: boolean }[] = [];
  for (let i = 0; i < 42; i += 1) {
    cells.push({ date: localIsoDate(cursor), inMonth: cursor.getMonth() === monthIndex });
    cursor.setDate(cursor.getDate() + 1);
  }
  return cells;
}

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/** Prefix cells that start with spreadsheet formula triggers so Excel/Sheets treat them as text. */
export function neutralizeCsvCell(text: string): string {
  return FORMULA_PREFIX_RE.test(text) ? `'${text}` : text;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  // Real numbers stay numeric (a negative is data, not a formula); every
  // string starting with = + - @ tab or CR is still neutralized.
  const safe = typeof value === 'number' ? String(value) : neutralizeCsvCell(String(value));
  if (/[",\n\r]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  return [headers.map(csvCell).join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\n');
}

export function formatClock(seconds: number | null): string {
  if (seconds === null) return '—';
  const mins = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${mins}:${String(rest).padStart(2, '0')}`;
}
