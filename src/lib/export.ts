import { getProfile } from '~/lib/db';
import { mapPlanRows, type BodyMeasurement, type TrainingPlan } from '~/lib/plan-repo';
import { supabase } from '~/lib/supabase';
import { toCsv } from '~/lib/training-surface';
import {
  mapRoutineRowsToWeeklyRoutines,
  mapWorkoutToHistoryEntry,
  WEEKDAYS,
} from '~/lib/workout-mappers';
import type {
  DailyLog,
  ExerciseLog,
  MealFood,
  MealLog,
  Profile,
  Recommendation,
  RoutineItemRow,
  RoutineRow,
  SupplementLogRow,
  UserSupplement,
  WeeklyRoutines,
  WeeklySummary,
  WorkoutCardioRow,
  WorkoutExerciseRow,
  WorkoutHistoryEntry,
  WorkoutRow,
  WorkoutSetRow,
} from '~/lib/types';

export interface ExportUserSettings {
  preferred_units: string | null;
  default_rest_timer_seconds: number | null;
  theme: string | null;
  updated_at?: string | null;
}

export interface ExportProgressPhoto {
  taken_on: string;
  caption: string;
  storage_path: string;
}

export interface ExportCustomExercise {
  name: string;
  muscle_group: string;
  equipment: string;
  log_type: string;
  cue: string;
}

export interface ExportOverloadDecision {
  exercise_id: string;
  workout_date: string;
  decision: string;
  suggested_reps: number | null;
  suggested_weight: number | null;
}

export interface PersonalExportData {
  profile: Profile | null;
  userSettings: ExportUserSettings | null;
  workouts: WorkoutHistoryEntry[];
  dailyLogs: DailyLog[];
  mealLogs: MealLog[];
  mealFoods: MealFood[];
  supplements: UserSupplement[];
  supplementLogs: SupplementLogRow[];
  plans: TrainingPlan[];
  routines: WeeklyRoutines;
  measurements: BodyMeasurement[];
  photos: ExportProgressPhoto[];
  exerciseLogs: ExerciseLog[];
  customExercises: ExportCustomExercise[];
  overloadDecisions: ExportOverloadDecision[];
  recommendations: Recommendation[];
  weeklySummaries: WeeklySummary[];
}

function section(name: string, headers: string[], rows: unknown[][]): string {
  return `${name}\n${toCsv(headers, rows)}`;
}

/**
 * Formats every personal dataset as blank-line-separated, individually headed
 * RFC-4180 CSV sections with spreadsheet formula neutralization. Keeps a
 * single offline `.csv` download with readable columns per dataset and zero
 * third-party dependencies.
 */
export function buildPersonalDataCsv(data: PersonalExportData): string {
  const dateByDailyLogId = new Map(data.dailyLogs.map((log) => [log.id, log.log_date]));
  const suppById = new Map(data.supplements.map((s) => [s.id, s]));
  const exerciseNameById = new Map(
    data.workouts.flatMap((entry) => entry.exercises.map(({ exercise }) => [exercise.id, exercise.name] as const)),
  );
  const foodsByMealId = new Map<string, MealFood[]>();
  for (const food of data.mealFoods) {
    const list = foodsByMealId.get(food.meal_log_id) ?? [];
    list.push(food);
    foodsByMealId.set(food.meal_log_id, list);
  }

  const sections: string[] = [
    section(
      'profile',
      [
        'age',
        'height_cm',
        'weight_lb',
        'bodyfat_pct',
        'goal_weight_lb',
        'goal_bodyfat_pct',
        'training_years',
        'training_time',
        'coaching_flags',
      ],
      data.profile
        ? [
            [
              data.profile.age,
              data.profile.height_cm,
              data.profile.weight_lb,
              data.profile.bodyfat_pct,
              data.profile.goal_weight_lb,
              data.profile.goal_bodyfat_pct,
              data.profile.training_years,
              data.profile.training_time,
              (data.profile.coaching_flags ?? []).join(';'),
            ],
          ]
        : [],
    ),
    section(
      'user_settings',
      ['preferred_units', 'default_rest_timer_seconds', 'theme', 'updated_at'],
      data.userSettings
        ? [
            [
              data.userSettings.preferred_units,
              data.userSettings.default_rest_timer_seconds,
              data.userSettings.theme,
              data.userSettings.updated_at ?? null,
            ],
          ]
        : [],
    ),
    section(
      'workouts',
      ['date', 'exercise', 'muscle_group', 'set', 'set_type', 'reps', 'weight_lb', 'rir', 'duration_seconds', 'completed'],
      data.workouts.flatMap((entry) =>
        entry.exercises.flatMap((exercise) =>
          exercise.sets.map((set, index) => [
            entry.date,
            exercise.exercise.name,
            exercise.exercise.muscleGroup,
            index + 1,
            set.setType ?? 'working',
            set.reps,
            set.weight,
            set.rir,
            set.durationSeconds ?? null,
            set.completed,
          ]),
        ),
      ),
    ),
    section(
      'workout_cardio',
      ['date', 'equipment', 'category', 'duration_minutes', 'distance_miles'],
      data.workouts.flatMap((entry) =>
        entry.cardioExercises.map((cardio) => [
          entry.date,
          cardio.equipment.name,
          cardio.equipment.category,
          cardio.durationMinutes,
          cardio.distanceMiles,
        ]),
      ),
    ),
    section(
      'daily_logs',
      [
        'date',
        'day_of_week',
        'training_done',
        'training_session_type',
        'compound_rir',
        'isolation_rir',
        'double_progression_followed',
        'barbell_squat_done',
        'barbell_ohp_done',
        'daily_calories',
        'daily_protein_g',
        'daily_carbs_g',
        'daily_fat_g',
        'pre_gym_snack_time',
        'post_gym_meal_time',
        'snack_3pm_logged',
        'casein_taken',
        'dinner_logged',
        'dinner_plates',
        'dinner_protein_first',
        'candy_cravings_today',
        'creatine_taken',
        'beta_alanine_taken',
        'omega3_taken',
        'vitamin_d_taken',
        'magnesium_taken',
        'caffeine_mg',
        'last_caffeine_time',
        'caffeine_cutoff_respected',
        'bedtime',
        'waketime',
        'last_screen_time',
        'early_wake',
        'sleep_quality',
        'energy_score',
        'stress_score',
        'hunger_score',
        'meals_count',
        'compound_rest_sec',
        'isolation_rest_sec',
        'session_minutes',
        'full_rom_followed',
        'last_deload_date',
        'weight_lb',
        'waist_in',
        'notes',
      ],
      data.dailyLogs.map((log) => [
        log.log_date,
        log.day_of_week,
        log.training_done,
        log.training_session_type,
        log.compound_rir,
        log.isolation_rir,
        log.double_progression_followed,
        log.barbell_squat_done,
        log.barbell_ohp_done,
        log.daily_calories,
        log.daily_protein_g,
        log.daily_carbs_g,
        log.daily_fat_g,
        log.pre_gym_snack_time,
        log.post_gym_meal_time,
        log.snack_3pm_logged,
        log.casein_taken,
        log.dinner_logged,
        log.dinner_plates,
        log.dinner_protein_first,
        log.candy_cravings_today,
        log.creatine_taken,
        log.beta_alanine_taken,
        log.omega3_taken,
        log.vitamin_d_taken,
        log.magnesium_taken,
        log.caffeine_mg,
        log.last_caffeine_time,
        log.caffeine_cutoff_respected,
        log.bedtime,
        log.waketime,
        log.last_screen_time,
        log.early_wake,
        log.sleep_quality,
        log.energy_score,
        log.stress_score,
        log.hunger_score,
        log.meals_count,
        log.compound_rest_sec,
        log.isolation_rest_sec,
        log.session_minutes,
        log.full_rom_followed,
        log.last_deload_date,
        log.weekly_weight_lb,
        log.weekly_waist_inches,
        log.notes,
      ]),
    ),
    section(
      'meals',
      [
        'date',
        'meal_slot',
        'meal_time',
        'raw_input',
        'meal_calories',
        'meal_protein_g',
        'meal_carbs_g',
        'meal_fat_g',
        'food_name',
        'quantity',
        'unit',
        'food_calories',
        'food_protein_g',
        'food_carbs_g',
        'food_fat_g',
        'confidence',
      ],
      data.mealLogs.flatMap((meal) => {
        const logDate = dateByDailyLogId.get(meal.daily_log_id) ?? '';
        const foods = foodsByMealId.get(meal.id) ?? [];
        if (foods.length === 0) {
          return [
            [
              logDate,
              meal.meal_slot,
              meal.meal_time,
              meal.raw_input,
              meal.total_calories,
              meal.total_protein_g,
              meal.total_carbs_g,
              meal.total_fat_g,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
            ],
          ];
        }
        return foods.map((food) => [
          logDate,
          meal.meal_slot,
          meal.meal_time,
          meal.raw_input,
          meal.total_calories,
          meal.total_protein_g,
          meal.total_carbs_g,
          meal.total_fat_g,
          food.food_name,
          food.quantity,
          food.unit,
          food.calories,
          food.protein_g,
          food.carbs_g,
          food.fat_g,
          food.confidence,
        ]);
      }),
    ),
    section(
      'supplements',
      ['name', 'slug', 'dose_amount', 'dose_unit', 'instructions', 'active', 'sort_order'],
      data.supplements.map((s) => [
        s.name,
        s.slug,
        s.dose_amount,
        s.dose_unit,
        s.instructions,
        s.active,
        s.sort_order,
      ]),
    ),
    section(
      'supplement_logs',
      ['date', 'supplement_name', 'supplement_slug', 'logged_at'],
      data.supplementLogs.map((row) => {
        const supp = suppById.get(row.supplement_id);
        return [row.log_date, supp?.name ?? row.supplement_id, supp?.slug ?? null, row.created_at];
      }),
    ),
    section(
      'training_plans',
      [
        'plan_name',
        'focus',
        'level',
        'description',
        'week_count',
        'current_week',
        'active',
        'week_index',
        'day_index',
        'weekday',
        'day_name',
        'rest_day',
        'exercise_name',
        'muscle_group',
        'equipment',
        'log_type',
        'rest_seconds',
        'superset_group',
        'notes',
        'set_index',
        'set_type',
        'reps',
        'weight_lb',
        'duration_seconds',
        'set_rest_seconds',
      ],
      data.plans.flatMap((plan) => {
        if (plan.days.length === 0) {
          return [
            [
              plan.name,
              plan.focus,
              plan.level,
              plan.description,
              plan.weekCount,
              plan.currentWeek,
              plan.active,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
            ],
          ];
        }
        return plan.days.flatMap((day) => {
          if (day.exercises.length === 0) {
            return [
              [
                plan.name,
                plan.focus,
                plan.level,
                plan.description,
                plan.weekCount,
                plan.currentWeek,
                plan.active,
                day.weekIndex,
                day.dayIndex,
                day.weekday,
                day.name,
                day.restDay,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
                null,
              ],
            ];
          }
          return day.exercises.flatMap((ex) => {
            if (ex.sets.length === 0) {
              return [
                [
                  plan.name,
                  plan.focus,
                  plan.level,
                  plan.description,
                  plan.weekCount,
                  plan.currentWeek,
                  plan.active,
                  day.weekIndex,
                  day.dayIndex,
                  day.weekday,
                  day.name,
                  day.restDay,
                  ex.name,
                  ex.muscleGroup,
                  ex.equipment,
                  ex.logType,
                  ex.restSeconds,
                  ex.supersetGroup,
                  ex.notes,
                  null,
                  null,
                  null,
                  null,
                  null,
                  null,
                ],
              ];
            }
            return ex.sets.map((set) => [
              plan.name,
              plan.focus,
              plan.level,
              plan.description,
              plan.weekCount,
              plan.currentWeek,
              plan.active,
              day.weekIndex,
              day.dayIndex,
              day.weekday,
              day.name,
              day.restDay,
              ex.name,
              ex.muscleGroup,
              ex.equipment,
              ex.logType,
              ex.restSeconds,
              ex.supersetGroup,
              ex.notes,
              set.setIndex,
              set.setType,
              set.reps,
              set.weight,
              set.durationSeconds,
              set.restSeconds,
            ]);
          });
        });
      }),
    ),
    section(
      'weekly_routines',
      [
        'day_of_week',
        'routine_name',
        'item_type',
        'name',
        'muscle_group',
        'target_sets',
        'target_reps',
        'target_weight_lb',
        'set_targets',
        'duration_minutes',
        'distance_miles',
      ],
      WEEKDAYS.flatMap((day) => {
        const routine = data.routines[day];
        if (!routine) return [];
        const strengthRows = routine.exercises.map((item) => [
          day,
          routine.name,
          'strength',
          item.exercise.name,
          item.exercise.muscleGroup,
          item.targetSets,
          item.targetReps,
          item.targetWeight,
          item.setTargets?.length
            ? item.setTargets.map((s) => `${s.reps}x${s.weight}`).join('; ')
            : null,
          null,
          null,
        ]);
        const cardioRows = routine.cardioExercises.map((item) => [
          day,
          routine.name,
          'cardio',
          item.equipment.name,
          item.equipment.category,
          null,
          null,
          null,
          null,
          item.durationMinutes,
          item.distanceMiles,
        ]);
        return [...strengthRows, ...cardioRows];
      }),
    ),
    section(
      'measurements',
      ['date', 'chest_in', 'arm_in', 'thigh_in', 'hip_in', 'neck_in', 'calf_in', 'notes'],
      data.measurements.map((row) => [
        row.measuredOn,
        row.chestIn,
        row.armIn,
        row.thighIn,
        row.hipIn,
        row.neckIn,
        row.calfIn,
        row.notes,
      ]),
    ),
    section(
      'progress_photos',
      ['date', 'caption', 'storage_path'],
      data.photos.map((photo) => [photo.taken_on, photo.caption, photo.storage_path]),
    ),
    section(
      'exercise_logs',
      ['date', 'exercise', 'sets_completed', 'target_sets', 'reps_completed', 'target_reps', 'weight_lb', 'rir', 'notes'],
      data.exerciseLogs
        .map((row) => ({ row, date: dateByDailyLogId.get(row.daily_log_id) ?? '' }))
        .sort((a, b) => a.date.localeCompare(b.date))
        .map(({ row, date }) => [
          date,
          row.exercise_name,
          row.sets_completed,
          row.target_sets,
          row.reps_completed,
          row.target_reps,
          row.weight_lb,
          row.rir,
          row.notes,
        ]),
    ),
    section(
      'custom_exercises',
      ['name', 'muscle_group', 'equipment', 'log_type', 'cue'],
      data.customExercises.map((row) => [row.name, row.muscle_group, row.equipment, row.log_type, row.cue]),
    ),
    section(
      'overload_decisions',
      ['date', 'exercise', 'exercise_id', 'decision', 'suggested_reps', 'suggested_weight_lb'],
      data.overloadDecisions.map((row) => [
        row.workout_date,
        exerciseNameById.get(row.exercise_id) ?? null,
        row.exercise_id,
        row.decision,
        row.suggested_reps,
        row.suggested_weight,
      ]),
    ),
    section(
      'recommendations',
      ['date', 'rule', 'severity', 'message', 'passed', 'dismissed'],
      data.recommendations.map((row) => [
        row.log_date,
        row.rule_id,
        row.severity,
        row.message,
        row.passed,
        row.dismissed,
      ]),
    ),
    section(
      'weekly_summaries',
      [
        'week_start',
        'training_compliance_pct',
        'protein_avg_g',
        'calories_avg',
        'casein_compliance_pct',
        'snack_3pm_compliance_pct',
        'caffeine_cutoff_pct',
        'sleep_quality_avg',
        'candy_cravings_total',
        'weight_change_lb',
        'waist_change_inches',
        'compliance_pct',
        'weakest_area',
      ],
      data.weeklySummaries.map((row) => [
        row.week_start,
        row.training_compliance_pct,
        row.protein_avg_g,
        row.calories_avg,
        row.casein_compliance_pct,
        row.snack_3pm_compliance_pct,
        row.caffeine_cutoff_pct,
        row.sleep_quality_avg,
        row.candy_cravings_total,
        row.weight_change_lb,
        row.waist_change_inches,
        row.compliance_pct,
        row.weakest_area,
      ]),
    ),
  ];

  return `${sections.join('\n\n')}\n`;
}

/** Hosted PostgREST caps every response at 1000 rows and truncates silently. */
export const EXPORT_PAGE_SIZE = 1000;
/** Keep `.in()` filters short enough for a URL; each chunk is paged too. */
const IN_FILTER_CHUNK = 100;

interface PageResponse {
  data: unknown[] | null;
  error: { message: string } | null;
}

/**
 * Read every row of a query, one `.range(from, from + 999)` page at a time,
 * until a short page comes back. `page` must apply a deterministic order that
 * ends on a unique key (id) so rows never shift between pages.
 */
export async function fetchAllPages<T>(
  page: (from: number, to: number) => PromiseLike<PageResponse>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += EXPORT_PAGE_SIZE) {
    const { data, error } = await page(from, from + EXPORT_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < EXPORT_PAGE_SIZE) return rows;
  }
}

/** fetchAllPages for child rows filtered by parent ids, chunking the id list. */
async function fetchAllPagesIn<T>(
  ids: string[],
  page: (chunk: string[], from: number, to: number) => PromiseLike<PageResponse>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += IN_FILTER_CHUNK) {
    const chunk = ids.slice(i, i + IN_FILTER_CHUNK);
    rows.push(...(await fetchAllPages<T>((from, to) => page(chunk, from, to))));
  }
  return rows;
}

async function fetchAllWorkoutHistory(userId: string): Promise<WorkoutHistoryEntry[]> {
  const workouts = await fetchAllPages<WorkoutRow>((from, to) =>
    supabase
      .from('workouts')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'completed')
      .order('workout_date', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to),
  );
  if (workouts.length === 0) return [];
  const workoutIds = workouts.map((w) => w.id);
  const [exercises, cardio] = await Promise.all([
    fetchAllPagesIn<WorkoutExerciseRow>(workoutIds, (chunk, from, to) =>
      supabase
        .from('workout_exercises')
        .select('*')
        .in('workout_id', chunk)
        .order('sort_order', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPagesIn<WorkoutCardioRow>(workoutIds, (chunk, from, to) =>
      supabase
        .from('workout_cardio')
        .select('*')
        .in('workout_id', chunk)
        .order('sort_order', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ]);
  const sets = await fetchAllPagesIn<WorkoutSetRow>(
    exercises.map((e) => e.id),
    (chunk, from, to) =>
      supabase
        .from('workout_sets')
        .select('*')
        .in('workout_exercise_id', chunk)
        .order('set_number', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
  );

  return workouts.map((workout) => {
    const own = exercises.filter((e) => e.workout_id === workout.id);
    const ownIds = new Set(own.map((e) => e.id));
    return mapWorkoutToHistoryEntry({
      workout,
      exercises: own,
      sets: sets.filter((s) => ownIds.has(s.workout_exercise_id)),
      cardio: cardio.filter((c) => c.workout_id === workout.id),
    });
  });
}

async function fetchAllPlans(userId: string): Promise<TrainingPlan[]> {
  type Row = Record<string, unknown>;
  const [plans, days, exercises, sets] = await Promise.all([
    fetchAllPages<Row>((from, to) =>
      supabase
        .from('training_plans')
        .select('id, name, focus, level, description, week_count, current_week, active')
        .eq('user_id', userId)
        .order('updated_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<Row>((from, to) =>
      supabase
        .from('plan_days')
        .select('id, plan_id, week_index, day_index, weekday, name, rest_day, sort_order')
        .eq('user_id', userId)
        .order('week_index', { ascending: true })
        .order('day_index', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<Row>((from, to) =>
      supabase
        .from('plan_exercises')
        .select(
          'id, plan_day_id, exercise_id, exercise_name, muscle_group, equipment, log_type, rest_seconds, superset_group, notes, sort_order',
        )
        .eq('user_id', userId)
        .order('sort_order', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<Row>((from, to) =>
      supabase
        .from('plan_sets')
        .select('id, plan_exercise_id, set_index, set_type, reps, weight, duration_seconds, rest_seconds')
        .eq('user_id', userId)
        .order('set_index', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ]);
  return plans.map((plan) => mapPlanRows(plan, days, exercises, sets));
}

async function fetchAllRoutines(userId: string): Promise<WeeklyRoutines> {
  const routines = await fetchAllPages<RoutineRow>((from, to) =>
    supabase
      .from('routines')
      .select('id, user_id, day_of_week, name, created_at, updated_at')
      .eq('user_id', userId)
      .order('day_of_week', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to),
  );
  const items = await fetchAllPagesIn<RoutineItemRow>(
    routines.map((r) => r.id),
    (chunk, from, to) =>
      supabase
        .from('routine_items')
        .select('*')
        .in('routine_id', chunk)
        .order('sort_order', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
  );
  return mapRoutineRowsToWeeklyRoutines(routines, items);
}

async function fetchAllMeasurements(userId: string): Promise<BodyMeasurement[]> {
  const rows = await fetchAllPages<Record<string, unknown>>((from, to) =>
    supabase
      .from('body_measurements')
      .select('id, measured_on, chest_in, arm_in, thigh_in, hip_in, neck_in, calf_in, notes')
      .eq('user_id', userId)
      .order('measured_on', { ascending: false })
      .order('id', { ascending: true })
      .range(from, to),
  );
  return rows.map((row) => ({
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
 * Reads every user-owned dataset through the signed-in user's RLS policies
 * (no signed URLs or photo bytes). Every multi-row dataset is paged, so the
 * export is complete past PostgREST's 1000-row response cap.
 */
export async function fetchPersonalExportData(userId: string): Promise<PersonalExportData> {
  const [
    profile,
    settingsRes,
    workouts,
    dailyLogs,
    mealLogs,
    mealFoods,
    supplements,
    supplementLogs,
    plans,
    routines,
    measurements,
    photos,
    exerciseLogs,
    customExercises,
    overloadDecisions,
    recommendations,
    weeklySummaries,
  ] = await Promise.all([
    getProfile(userId),
    supabase
      .from('user_settings')
      .select('preferred_units, default_rest_timer_seconds, theme, updated_at')
      .eq('user_id', userId)
      .maybeSingle(),
    fetchAllWorkoutHistory(userId),
    fetchAllPages<DailyLog>((from, to) =>
      supabase
        .from('daily_logs')
        .select('*')
        .eq('user_id', userId)
        .order('log_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<MealLog>((from, to) =>
      supabase
        .from('meal_logs')
        .select('*')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<MealFood>((from, to) =>
      supabase
        .from('meal_foods')
        .select('*')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<UserSupplement>((from, to) =>
      supabase
        .from('user_supplements')
        .select('*')
        .eq('user_id', userId)
        .order('active', { ascending: false })
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<SupplementLogRow>((from, to) =>
      supabase
        .from('supplement_logs')
        .select('*')
        .eq('user_id', userId)
        .order('log_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPlans(userId),
    fetchAllRoutines(userId),
    fetchAllMeasurements(userId),
    fetchAllPages<ExportProgressPhoto>((from, to) =>
      supabase
        .from('progress_photos')
        .select('taken_on, caption, storage_path')
        .eq('user_id', userId)
        .order('taken_on', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    // No user_id column: the row policy limits it to the user's own daily logs.
    fetchAllPages<ExerciseLog>((from, to) =>
      supabase
        .from('exercise_logs')
        .select('*')
        .order('daily_log_id', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<ExportCustomExercise>((from, to) =>
      supabase
        .from('custom_exercises')
        .select('*')
        .eq('user_id', userId)
        .order('name', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<ExportOverloadDecision>((from, to) =>
      supabase
        .from('overload_decisions')
        .select('*')
        .eq('user_id', userId)
        .order('workout_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<Recommendation>((from, to) =>
      supabase
        .from('recommendations')
        .select('*')
        .eq('user_id', userId)
        .order('log_date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
    fetchAllPages<WeeklySummary>((from, to) =>
      supabase
        .from('weekly_summaries')
        .select('*')
        .eq('user_id', userId)
        .order('week_start', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
    ),
  ]);

  if (settingsRes.error) throw new Error(settingsRes.error.message);

  return {
    profile,
    userSettings: (settingsRes.data as ExportUserSettings | null) ?? null,
    workouts,
    dailyLogs,
    mealLogs,
    mealFoods,
    supplements,
    supplementLogs,
    plans,
    routines,
    measurements,
    photos,
    exerciseLogs,
    customExercises,
    overloadDecisions,
    recommendations,
    weeklySummaries,
  };
}

/** Builds and triggers a single full personal-data CSV download. */
export async function downloadTrainingCsv(userId: string): Promise<void> {
  const data = await fetchPersonalExportData(userId);
  const csv = buildPersonalDataCsv(data);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'fitness-coach-export.csv';
  link.click();
  // Revoking synchronously can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
