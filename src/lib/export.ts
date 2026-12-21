import { getLogsBetween, getProfile, listSupplements } from '~/lib/db';
import {
  getPlan,
  listMeasurements,
  listPlans,
  type BodyMeasurement,
  type TrainingPlan,
} from '~/lib/plan-repo';
import { supabase } from '~/lib/supabase';
import { toCsv } from '~/lib/training-surface';
import { WEEKDAYS } from '~/lib/workout-mappers';
import { getWeeklyRoutines, getWorkoutHistory } from '~/lib/workout-repo';
import type {
  DailyLog,
  MealFood,
  MealLog,
  Profile,
  SupplementLogRow,
  UserSupplement,
  WeeklyRoutines,
  WorkoutHistoryEntry,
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
  ];

  return `${sections.join('\n\n')}\n`;
}

/** Reads every user-owned dataset through the signed-in user's RLS policies (no signed URLs or photo bytes). */
export async function fetchPersonalExportData(userId: string): Promise<PersonalExportData> {
  const [
    profile,
    settingsRes,
    workouts,
    dailyLogs,
    mealLogsRes,
    mealFoodsRes,
    supplements,
    suppLogsRes,
    planSummaries,
    routines,
    measurements,
    photosRes,
  ] = await Promise.all([
    getProfile(userId),
    supabase
      .from('user_settings')
      .select('preferred_units, default_rest_timer_seconds, theme, updated_at')
      .eq('user_id', userId)
      .maybeSingle(),
    getWorkoutHistory(userId),
    getLogsBetween(userId, '2000-01-01', '2100-01-01'),
    supabase.from('meal_logs').select('*').order('created_at', { ascending: true }),
    supabase.from('meal_foods').select('*').order('created_at', { ascending: true }),
    listSupplements(userId),
    supabase
      .from('supplement_logs')
      .select('*')
      .eq('user_id', userId)
      .order('log_date', { ascending: true }),
    listPlans(),
    getWeeklyRoutines(userId),
    listMeasurements(),
    supabase
      .from('progress_photos')
      .select('taken_on, caption, storage_path')
      .eq('user_id', userId)
      .order('taken_on', { ascending: false }),
  ]);

  if (settingsRes.error) throw new Error(settingsRes.error.message);
  if (mealLogsRes.error) throw new Error(mealLogsRes.error.message);
  if (mealFoodsRes.error) throw new Error(mealFoodsRes.error.message);
  if (suppLogsRes.error) throw new Error(suppLogsRes.error.message);
  if (photosRes.error) throw new Error(photosRes.error.message);

  const plans = await Promise.all(planSummaries.map((plan) => getPlan(plan.id)));

  return {
    profile,
    userSettings: (settingsRes.data as ExportUserSettings | null) ?? null,
    workouts,
    dailyLogs,
    mealLogs: (mealLogsRes.data ?? []) as MealLog[],
    mealFoods: (mealFoodsRes.data ?? []) as MealFood[],
    supplements,
    supplementLogs: (suppLogsRes.data ?? []) as SupplementLogRow[],
    plans,
    routines,
    measurements,
    photos: (photosRes.data ?? []) as ExportProgressPhoto[],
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
  URL.revokeObjectURL(url);
}
