import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadTrainingCsv } from '~/lib/export';
import { createEmptyWeeklyRoutines } from '~/lib/workout-mappers';

const fromMock = vi.fn();
vi.mock('~/lib/supabase', () => ({
  supabase: {
    from: (...a: unknown[]) => fromMock(...a),
    storage: {
      from: vi.fn(() => {
        throw new Error('Export must not call storage / createSignedUrl');
      }),
    },
  },
}));

const db = {
  getProfile: vi.fn(),
  getLogsBetween: vi.fn(),
  listSupplements: vi.fn(),
};
vi.mock('~/lib/db', () => ({
  getProfile: (...a: unknown[]) => db.getProfile(...a),
  getLogsBetween: (...a: unknown[]) => db.getLogsBetween(...a),
  listSupplements: (...a: unknown[]) => db.listSupplements(...a),
}));

const workoutRepo = {
  getWorkoutHistory: vi.fn(),
  getWeeklyRoutines: vi.fn(),
};
vi.mock('~/lib/workout-repo', () => ({
  getWorkoutHistory: (...a: unknown[]) => workoutRepo.getWorkoutHistory(...a),
  getWeeklyRoutines: (...a: unknown[]) => workoutRepo.getWeeklyRoutines(...a),
}));

const planRepo = {
  listMeasurements: vi.fn(),
  listPlans: vi.fn(),
  getPlan: vi.fn(),
};
vi.mock('~/lib/plan-repo', () => ({
  listMeasurements: (...a: unknown[]) => planRepo.listMeasurements(...a),
  listPlans: (...a: unknown[]) => planRepo.listPlans(...a),
  getPlan: (...a: unknown[]) => planRepo.getPlan(...a),
}));

function queryBuilder(result: { data?: unknown; error?: { message: string } | null }) {
  const b: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'order', 'maybeSingle']) {
    b[m] = vi.fn(() => b);
  }
  b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve({ data: null, error: null, ...result }).then(resolve, reject);
  return b;
}

describe('full CSV personal data export (#23)', () => {
  let capturedBlob: Blob | null = null;
  let capturedFilename = '';

  beforeEach(() => {
    vi.clearAllMocks();
    capturedBlob = null;
    capturedFilename = '';

    vi.stubGlobal('URL', {
      createObjectURL: vi.fn((blob: Blob) => {
        capturedBlob = blob;
        return 'blob:export';
      }),
      revokeObjectURL: vi.fn(),
    });
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'a') {
        vi.spyOn(el, 'click').mockImplementation(() => {
          capturedFilename = (el as HTMLAnchorElement).download;
        });
      }
      return el;
    });

    db.getProfile.mockResolvedValue({
      id: 'u1',
      user_id: 'u1',
      age: 34,
      height_cm: 178,
      weight_lb: 175,
      bodyfat_pct: 18,
      goal_weight_lb: 168,
      goal_bodyfat_pct: 14,
      training_years: 4,
      training_time: '08:00',
      coaching_flags: ['habit_casein'],
    });
    db.getLogsBetween.mockResolvedValue([
      {
        id: 'dl-1',
        user_id: 'u1',
        log_date: '2026-12-20',
        day_of_week: 'Sunday',
        training_done: true,
        training_session_type: 'Upper',
        compound_rir: 2,
        isolation_rir: 1,
        double_progression_followed: true,
        barbell_squat_done: false,
        barbell_ohp_done: false,
        daily_calories: 2200,
        daily_protein_g: 170,
        daily_carbs_g: 230,
        daily_fat_g: 60,
        pre_gym_snack_time: '07:15',
        post_gym_meal_time: '09:15',
        snack_3pm_logged: true,
        casein_taken: true,
        dinner_logged: true,
        dinner_plates: 1,
        dinner_protein_first: true,
        candy_cravings_today: 0,
        creatine_taken: true,
        beta_alanine_taken: false,
        omega3_taken: false,
        vitamin_d_taken: false,
        magnesium_taken: false,
        caffeine_mg: 200,
        last_caffeine_time: '11:00',
        caffeine_cutoff_respected: true,
        bedtime: '22:00',
        waketime: '06:00',
        last_screen_time: '21:30',
        early_wake: false,
        sleep_quality: 4,
        energy_score: 4,
        stress_score: 2,
        hunger_score: 2,
        meals_count: 4,
        compound_rest_sec: 150,
        isolation_rest_sec: 90,
        session_minutes: 65,
        full_rom_followed: true,
        last_deload_date: null,
        weekly_weight_lb: 175,
        weekly_waist_inches: 33.5,
        notes: '=HYPERLINK("http://evil.example","note")',
        created_at: '2026-12-20T00:00:00Z',
      },
    ]);
    db.listSupplements.mockResolvedValue([
      {
        id: 'sup-1',
        user_id: 'u1',
        slug: 'creatine',
        name: '+Creatine Mono',
        dose_amount: 5,
        dose_unit: 'g',
        instructions: 'daily',
        active: true,
        sort_order: 0,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
    ]);
    workoutRepo.getWorkoutHistory.mockResolvedValue([
      {
        id: 'w1',
        date: '2026-12-20',
        loggedAt: '2026-12-20T10:00:00Z',
        totalSets: 1,
        completedSets: 1,
        totalCardioMinutes: 20,
        totalCardioMiles: 2,
        exercises: [
          {
            exercise: { id: 'bench', name: 'Bench Press', muscleGroup: 'Chest' },
            targetSets: 3,
            targetReps: 8,
            targetWeight: 185,
            sets: [{ reps: 8, weight: 185, rir: 2, completed: true, setType: 'working' }],
          },
        ],
        cardioExercises: [
          {
            equipment: { id: 'treadmill', name: 'Treadmill', category: 'Cardio', description: '' },
            durationMinutes: 20,
            distanceMiles: 2,
          },
        ],
      },
    ]);
    const routines = createEmptyWeeklyRoutines();
    routines.Monday = {
      day: 'Monday',
      name: 'Push',
      exercises: [
        {
          exercise: { id: 'bench', name: 'Bench Press', muscleGroup: 'Chest' },
          targetSets: 3,
          targetReps: 8,
          targetWeight: 185,
          setTargets: [{ reps: 8, weight: 185 }],
        },
      ],
      cardioExercises: [],
    };
    workoutRepo.getWeeklyRoutines.mockResolvedValue(routines);
    planRepo.listMeasurements.mockResolvedValue([
      {
        id: 'm1',
        measuredOn: '2026-12-20',
        chestIn: 40,
        armIn: 15,
        thighIn: 23,
        hipIn: 38,
        neckIn: 15.5,
        calfIn: 15,
        notes: '-check waist',
      },
    ]);
    planRepo.listPlans.mockResolvedValue([
      {
        id: 'p1',
        name: '4-Day Upper/Lower',
        focus: 'maintaining',
        level: 'intermediate',
        description: 'Balanced plan',
        weekCount: 4,
        currentWeek: 1,
        active: true,
      },
    ]);
    planRepo.getPlan.mockResolvedValue({
      id: 'p1',
      name: '4-Day Upper/Lower',
      focus: 'maintaining',
      level: 'intermediate',
      description: 'Balanced plan',
      weekCount: 4,
      currentWeek: 1,
      active: true,
      days: [
        {
          weekIndex: 1,
          dayIndex: 0,
          weekday: 'Monday',
          name: 'Upper 1',
          restDay: false,
          exercises: [
            {
              exerciseId: 'bench',
              name: 'Bench Press',
              muscleGroup: 'Chest',
              equipment: 'Barbell',
              logType: 'weight_reps',
              restSeconds: 120,
              supersetGroup: null,
              notes: '@pause at chest',
              sets: [
                {
                  setIndex: 1,
                  setType: 'working',
                  reps: 8,
                  weight: 185,
                  durationSeconds: null,
                  restSeconds: 120,
                },
              ],
            },
          ],
        },
      ],
    });

    fromMock.mockImplementation((table: string) => {
      switch (table) {
        case 'user_settings':
          return queryBuilder({
            data: { preferred_units: 'kg', default_rest_timer_seconds: 120, theme: 'dark-neon' },
          });
        case 'meal_logs':
          return queryBuilder({
            data: [
              {
                id: 'ml-1',
                daily_log_id: 'dl-1',
                meal_slot: 'breakfast',
                meal_time: '07:30',
                raw_input: 'eggs and oats',
                total_calories: 520,
                total_protein_g: 36,
                total_carbs_g: 50,
                total_fat_g: 18,
                created_at: '2026-12-20T07:30:00Z',
              },
            ],
          });
        case 'meal_foods':
          return queryBuilder({
            data: [
              {
                id: 'mf-1',
                meal_log_id: 'ml-1',
                food_name: 'Whole eggs',
                quantity: 3,
                unit: 'large',
                calories: 210,
                protein_g: 18,
                carbs_g: 1,
                fat_g: 15,
                confidence: 'high',
                created_at: '2026-12-20T07:30:00Z',
              },
            ],
          });
        case 'supplement_logs':
          return queryBuilder({
            data: [
              {
                id: 'sl-1',
                user_id: 'u1',
                supplement_id: 'sup-1',
                log_date: '2026-12-20',
                created_at: '2026-12-20T08:00:00Z',
              },
            ],
          });
        case 'progress_photos':
          return queryBuilder({
            data: [
              {
                taken_on: '2026-12-20',
                caption: 'Front relaxed',
                storage_path: 'u1/photo-1.jpg',
              },
            ],
          });
        default:
          return queryBuilder({ data: [] });
      }
    });
  });

  it('exports all personal datasets, keeps filename, neutralizes formulas, and omits signed URLs', async () => {
    await downloadTrainingCsv('u1');

    expect(capturedFilename).toBe('fitness-coach-export.csv');
    expect(capturedBlob).not.toBeNull();
    const csv = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error ?? new Error('read failed'));
      reader.readAsText(capturedBlob!);
    });

    // Every required dataset section is present with its data.
    expect(csv).toContain('profile\n');
    expect(csv).toContain('user_settings\n');
    expect(csv).toContain('workouts\n');
    expect(csv).toContain('workout_cardio\n');
    expect(csv).toContain('daily_logs\n');
    expect(csv).toContain('meals\n');
    expect(csv).toContain('supplements\n');
    expect(csv).toContain('supplement_logs\n');
    expect(csv).toContain('training_plans\n');
    expect(csv).toContain('weekly_routines\n');
    expect(csv).toContain('measurements\n');
    expect(csv).toContain('progress_photos\n');

    // Data from each new dataset appears.
    expect(csv).toContain('habit_casein');
    expect(csv).toContain('kg,120');
    expect(csv).toContain('Treadmill');
    expect(csv).toContain('22:00'); // sleep bedtime in daily_logs
    expect(csv).toContain('Whole eggs');
    expect(csv).toContain("'+Creatine Mono");
    expect(csv).toContain('4-Day Upper/Lower');
    expect(csv).toContain('Push');
    expect(csv).toContain('u1/photo-1.jpg');
    expect(csv).toContain('Front relaxed');

    // Formulas are neutralized with a leading single quote and RFC-4180 escaped.
    expect(csv).toContain('"\'=HYPERLINK(""http://evil.example"",""note"")"');
    expect(csv).toContain("'-check waist");
    expect(csv).toContain("'@pause at chest");
  });
});
