import { beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadTrainingCsv } from '~/lib/export';

/**
 * The export reads every table through the (mocked) Supabase client. The fake
 * below behaves like hosted PostgREST: eq/in filters apply, `.range()` pages,
 * and a request without `.range()` is silently capped at 1000 rows.
 */

type Row = Record<string, unknown>;
const POSTGREST_MAX_ROWS = 1000;
const tables: Record<string, Row[]> = {};
const rangeCalls: Array<{ table: string; from: number; to: number }> = [];
const inCalls: Array<{ table: string; column: string; values: unknown[] }> = [];

/** Columns that both the live project and supabase/schemas have. */
const COLUMNS: Record<string, string> = {
  exercise_logs: 'id daily_log_id exercise_name sets_completed target_sets reps_completed target_reps weight_lb rir notes',
  custom_exercises: 'id user_id name muscle_group equipment log_type cue created_at',
  overload_decisions: 'id user_id exercise_id workout_date decision suggested_reps suggested_weight created_at',
  recommendations: 'id user_id log_date rule_id message severity passed dismissed created_at',
  weekly_summaries:
    'id user_id week_start training_compliance_pct protein_avg_g calories_avg casein_compliance_pct snack_3pm_compliance_pct caffeine_cutoff_pct sleep_quality_avg candy_cravings_total weight_change_lb waist_change_inches compliance_pct weakest_area created_at',
};
const hasColumn = (table: string, column: string) => !COLUMNS[table] || COLUMNS[table].split(' ').includes(column);

function tableBuilder(table: string) {
  let unknownColumn: string | null = null;
  const filters: Array<(row: Row) => boolean> = [];
  let range: [number, number] | null = null;
  let mode: 'many' | 'maybeSingle' | 'single' = 'many';
  const b: Record<string, unknown> = {};
  const self = () => b;
  b.select = self;
  b.order = (column: string) => {
    if (!hasColumn(table, column)) unknownColumn = column;
    return b;
  };
  b.limit = self;
  b.eq = (column: string, value: unknown) => {
    if (!hasColumn(table, column)) unknownColumn = column;
    filters.push((row) => row[column] === value);
    return b;
  };
  b.in = (column: string, values: unknown[]) => {
    inCalls.push({ table, column, values: [...values] });
    filters.push((row) => values.includes(row[column]));
    return b;
  };
  b.gte = (column: string, value: string) => {
    filters.push((row) => String(row[column]) >= value);
    return b;
  };
  b.lte = (column: string, value: string) => {
    filters.push((row) => String(row[column]) <= value);
    return b;
  };
  b.range = (from: number, to: number) => {
    range = [from, to];
    rangeCalls.push({ table, from, to });
    return b;
  };
  b.maybeSingle = () => {
    mode = 'maybeSingle';
    return b;
  };
  b.single = () => {
    mode = 'single';
    return b;
  };
  b.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    if (unknownColumn) {
      const error = { message: `column ${table}.${unknownColumn} does not exist` };
      return Promise.resolve({ data: null, error }).then(resolve, reject);
    }
    const rows = (tables[table] ?? []).filter((row) => filters.every((f) => f(row)));
    let data: unknown;
    if (mode !== 'many') {
      data = rows[0] ?? null;
    } else {
      const [from, to] = range ?? [0, POSTGREST_MAX_ROWS - 1];
      data = rows.slice(from, Math.min(to + 1, from + POSTGREST_MAX_ROWS));
    }
    return Promise.resolve({ data, error: null }).then(resolve, reject);
  };
  return b;
}

vi.mock('~/lib/supabase', () => ({
  supabase: {
    from: (table: string) => tableBuilder(table),
    storage: {
      from: vi.fn(() => {
        throw new Error('Export must not call storage / createSignedUrl');
      }),
    },
  },
}));

const getProfileMock = vi.fn();
vi.mock('~/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/db')>()),
  getProfile: (...a: unknown[]) => getProfileMock(...a),
}));

function dailyLogRow(id: string, date: string, overrides: Row = {}): Row {
  return {
    id,
    user_id: 'u1',
    log_date: date,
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
    notes: null,
    created_at: `${date}T00:00:00Z`,
    ...overrides,
  };
}

function seedBaseTables() {
  for (const key of Object.keys(tables)) delete tables[key];
  tables.user_settings = [
    { user_id: 'u1', preferred_units: 'kg', default_rest_timer_seconds: 120, theme: 'dark-neon' },
  ];
  tables.daily_logs = [
    dailyLogRow('dl-1', '2026-12-20', { notes: '=HYPERLINK("http://evil.example","note")' }),
  ];
  tables.meal_logs = [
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
  ];
  tables.meal_foods = [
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
  ];
  tables.user_supplements = [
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
  ];
  tables.supplement_logs = [
    {
      id: 'sl-1',
      user_id: 'u1',
      supplement_id: 'sup-1',
      log_date: '2026-12-20',
      created_at: '2026-12-20T08:00:00Z',
    },
  ];
  tables.workouts = [
    {
      id: 'w1',
      user_id: 'u1',
      workout_date: '2026-12-20',
      status: 'completed',
      created_at: '2026-12-20T09:00:00Z',
      updated_at: '2026-12-20T10:00:00Z',
    },
  ];
  tables.workout_exercises = [
    {
      id: 'we-1',
      workout_id: 'w1',
      exercise_id: 'bench',
      exercise_name: 'Bench Press',
      muscle_group: 'Chest',
      target_sets: 3,
      target_reps: 8,
      target_weight: 185,
      sort_order: 0,
    },
  ];
  tables.workout_sets = [
    {
      id: 'ws-1',
      workout_exercise_id: 'we-1',
      set_number: 1,
      reps: 8,
      weight: 185,
      rir: 2,
      completed: true,
      completed_at: '2026-12-20T09:10:00Z',
      set_type: 'working',
    },
  ];
  tables.workout_cardio = [
    {
      id: 'wc-1',
      workout_id: 'w1',
      equipment_id: 'treadmill',
      equipment_name: 'Treadmill',
      equipment_category: 'Cardio',
      duration_minutes: 20,
      distance_miles: 2,
      sort_order: 0,
    },
  ];
  tables.routines = [
    {
      id: 'r-mon',
      user_id: 'u1',
      day_of_week: 'Monday',
      name: 'Push',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
  ];
  tables.routine_items = [
    {
      id: 'ri-1',
      routine_id: 'r-mon',
      item_type: 'strength',
      exercise_id: 'bench',
      exercise_name: 'Bench Press',
      muscle_group: 'Chest',
      target_sets: 3,
      target_reps: 8,
      target_weight: 185,
      set_targets: [{ reps: 8, weight: 185 }],
      cardio_equipment_id: null,
      cardio_equipment_name: null,
      duration_minutes: null,
      distance_miles: null,
      sort_order: 0,
    },
  ];
  tables.body_measurements = [
    {
      id: 'm1',
      user_id: 'u1',
      measured_on: '2026-12-20',
      chest_in: 40,
      arm_in: 15,
      thigh_in: 23,
      hip_in: 38,
      neck_in: 15.5,
      calf_in: 15,
      notes: '-check waist',
    },
  ];
  tables.training_plans = [
    {
      id: 'p1',
      user_id: 'u1',
      name: '4-Day Upper/Lower',
      focus: 'maintaining',
      level: 'intermediate',
      description: 'Balanced plan',
      week_count: 4,
      current_week: 1,
      active: true,
    },
  ];
  tables.plan_days = [
    {
      id: 'pd-1',
      plan_id: 'p1',
      user_id: 'u1',
      week_index: 1,
      day_index: 0,
      weekday: 'Monday',
      name: 'Upper 1',
      rest_day: false,
      sort_order: 0,
    },
  ];
  tables.plan_exercises = [
    {
      id: 'pe-1',
      plan_day_id: 'pd-1',
      user_id: 'u1',
      exercise_id: 'bench',
      exercise_name: 'Bench Press',
      muscle_group: 'Chest',
      equipment: 'Barbell',
      log_type: 'weight_reps',
      rest_seconds: 120,
      superset_group: null,
      notes: '@pause at chest',
      sort_order: 0,
    },
  ];
  tables.plan_sets = [
    {
      id: 'ps-1',
      plan_exercise_id: 'pe-1',
      user_id: 'u1',
      set_index: 1,
      set_type: 'working',
      reps: 8,
      weight: 185,
      duration_seconds: null,
      rest_seconds: 120,
    },
  ];
  tables.progress_photos = [
    { id: 'ph-1', user_id: 'u1', taken_on: '2026-12-20', caption: 'Front relaxed', storage_path: 'u1/photo-1.jpg' },
  ];
  tables.exercise_logs = [
    {
      id: 'el-1', daily_log_id: 'dl-1', exercise_name: 'Correction row', sets_completed: 3, target_sets: 4,
      reps_completed: 9, target_reps: '8-10', weight_lb: 95.5, rir: 1, notes: '=felt easy',
    },
  ];
  tables.custom_exercises = [
    {
      id: 'ce-1', user_id: 'u1', name: 'Sled push', muscle_group: 'Legs', equipment: 'Sled', log_type: 'duration',
      cue: 'stay low', created_at: '2026-12-01T00:00:00Z',
    },
  ];
  tables.overload_decisions = [
    {
      id: 'od-1', user_id: 'u1', exercise_id: 'bench', workout_date: '2026-12-20', decision: 'accept',
      suggested_reps: 9, suggested_weight: 190, created_at: '2026-12-20T10:00:00Z',
    },
  ];
  tables.recommendations = [
    {
      id: 'rec-1', user_id: 'u1', log_date: '2026-12-20', rule_id: 'protein_daily_target', message: 'Protein at 131g',
      severity: 'high', passed: false, dismissed: true, created_at: '2026-12-20T20:00:00Z',
    },
  ];
  tables.weekly_summaries = [
    {
      id: 'wk-1', user_id: 'u1', week_start: '2026-12-14', training_compliance_pct: 80, protein_avg_g: 171.5, calories_avg: 2210,
      casein_compliance_pct: 60, snack_3pm_compliance_pct: 70, caffeine_cutoff_pct: 90, sleep_quality_avg: 3.5,
      candy_cravings_total: 2, weight_change_lb: -0.8, waist_change_inches: null, compliance_pct: 77, weakest_area: 'sleep',
      created_at: '2026-12-20T20:00:00Z',
    },
  ];
}

let capturedBlob: Blob | null = null;
let capturedFilename = '';
let revokeMock: ReturnType<typeof vi.fn>;

async function exportCsv(): Promise<string> {
  await downloadTrainingCsv('u1');
  expect(capturedBlob).not.toBeNull();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsText(capturedBlob!);
  });
}

/** Data rows (header excluded) of one named CSV section. */
function sectionRows(csv: string, name: string): string[] {
  const block = csv.split('\n\n').find((part) => part.split('\n')[0] === name);
  if (!block) throw new Error(`missing section ${name}`);
  return block.split('\n').slice(2).filter((line) => line.length > 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  rangeCalls.length = 0;
  inCalls.length = 0;
  capturedBlob = null;
  capturedFilename = '';
  revokeMock = vi.fn();
  vi.stubGlobal('URL', {
    createObjectURL: vi.fn((blob: Blob) => {
      capturedBlob = blob;
      return 'blob:export';
    }),
    revokeObjectURL: revokeMock,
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
  getProfileMock.mockResolvedValue({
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
  seedBaseTables();
});

describe('full CSV personal data export (#23)', () => {
  it('exports all personal datasets, keeps filename, neutralizes formulas, and omits signed URLs', async () => {
    const csv = await exportCsv();

    expect(capturedFilename).toBe('fitness-coach-export.csv');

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

    // Data from each dataset appears.
    expect(csv).toContain('habit_casein');
    expect(csv).toContain('kg,120');
    expect(csv).toContain('Bench Press');
    expect(csv).toContain('Treadmill');
    expect(csv).toContain('22:00'); // sleep bedtime in daily_logs
    expect(csv).toContain('Whole eggs');
    expect(csv).toContain("'+Creatine Mono");
    expect(csv).toContain('4-Day Upper/Lower');
    expect(csv).toContain('Push');
    expect(csv).toContain('8x185');
    expect(csv).toContain('u1/photo-1.jpg');
    expect(csv).toContain('Front relaxed');

    // Formulas are neutralized with a leading single quote and RFC-4180 escaped.
    expect(csv).toContain('"\'=HYPERLINK(""http://evil.example"",""note"")"');
    expect(csv).toContain("'-check waist");
    expect(csv).toContain("'@pause at chest");
  });

  it('exports training corrections, custom exercises, overload choices, advice and weekly scores', async () => {
    const csv = await exportCsv();
    expect(sectionRows(csv, 'exercise_logs')).toEqual(["2026-12-20,Correction row,3,4,9,8-10,95.5,1,'=felt easy"]);
    expect(sectionRows(csv, 'custom_exercises')).toEqual(['Sled push,Legs,Sled,duration,stay low']);
    expect(sectionRows(csv, 'overload_decisions')).toEqual(['2026-12-20,Bench Press,bench,accept,9,190']);
    expect(sectionRows(csv, 'recommendations')).toEqual(['2026-12-20,protein_daily_target,high,Protein at 131g,false,true']);
    expect(sectionRows(csv, 'weekly_summaries')).toEqual(['2026-12-14,80,171.5,2210,60,70,90,3.5,2,-0.8,,77,sleep']);
  });

  it('uses only real columns in the added test rows', () => {
    for (const table of Object.keys(COLUMNS)) {
      expect(Object.keys(tables[table][0]).filter((column) => !hasColumn(table, column)), table).toEqual([]);
    }
  });

  it('lists training corrections by date', async () => {
    tables.daily_logs.push(dailyLogRow('dl-0', '2026-12-19'));
    tables.exercise_logs.push({ ...tables.exercise_logs[0], id: 'el-0', daily_log_id: 'dl-0', exercise_name: 'Earlier' });
    const rows = sectionRows(await exportCsv(), 'exercise_logs');
    expect(rows.map((row) => row.split(',').slice(0, 2))).toEqual([['2026-12-19', 'Earlier'], ['2026-12-20', 'Correction row']]);
  });

  it('leaves the exercise name empty when only its id is known', async () => {
    tables.overload_decisions[0].exercise_id = 'gone';
    expect(sectionRows(await exportCsv(), 'overload_decisions')).toEqual(['2026-12-20,,gone,accept,9,190']);
  });

  it('keeps negative numeric values numeric in the export', async () => {
    tables.daily_logs = [dailyLogRow('dl-1', '2026-12-20', { weekly_waist_inches: -1.5 })];
    const csv = await exportCsv();
    const [row] = sectionRows(csv, 'daily_logs');
    expect(row.split(',')).toContain('-1.5');
    expect(row).not.toContain("'-1.5");
  });

  it('defers revoking the object URL until after the download has started', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      await downloadTrainingCsv('u1');
      expect(capturedFilename).toBe('fitness-coach-export.csv');
      expect(revokeMock).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(revokeMock).toHaveBeenCalledWith('blob:export');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('export pagination past the 1000-row PostgREST cap (blocker: silent truncation)', () => {
  it('pages every dataset until a short page and exports every row', async () => {
    const N = 1000 + 7;
    const day = (i: number) => new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
    tables.daily_logs = Array.from({ length: N }, (_, i) => dailyLogRow(`dl-${i}`, day(i)));
    tables.meal_logs = [{ ...tables.meal_logs[0], daily_log_id: 'dl-0' }];
    tables.meal_foods = Array.from({ length: N }, (_, i) => ({
      ...tables.meal_foods[0],
      id: `mf-${i}`,
      food_name: `food-${i}`,
    }));
    tables.supplement_logs = Array.from({ length: N }, (_, i) => ({
      ...tables.supplement_logs[0],
      id: `sl-${i}`,
      log_date: day(i),
    }));
    tables.workout_sets = Array.from({ length: N }, (_, i) => ({
      ...tables.workout_sets[0],
      id: `ws-${i}`,
      set_number: i + 1,
    }));
    tables.workout_cardio = Array.from({ length: N }, (_, i) => ({
      ...tables.workout_cardio[0],
      id: `wc-${i}`,
      sort_order: i,
    }));
    tables.body_measurements = Array.from({ length: N }, (_, i) => ({
      ...tables.body_measurements[0],
      id: `m-${i}`,
      measured_on: day(i),
    }));
    tables.plan_sets = Array.from({ length: N }, (_, i) => ({
      ...tables.plan_sets[0],
      id: `ps-${i}`,
      set_index: i + 1,
    }));
    tables.progress_photos = Array.from({ length: N }, (_, i) => ({
      ...tables.progress_photos[0],
      id: `ph-${i}`,
      storage_path: `u1/photo-${i}.jpg`,
    }));

    const csv = await exportCsv();

    expect(sectionRows(csv, 'daily_logs')).toHaveLength(N);
    expect(sectionRows(csv, 'meals')).toHaveLength(N);
    expect(sectionRows(csv, 'supplement_logs')).toHaveLength(N);
    expect(sectionRows(csv, 'workouts')).toHaveLength(N);
    expect(sectionRows(csv, 'workout_cardio')).toHaveLength(N);
    expect(sectionRows(csv, 'measurements')).toHaveLength(N);
    expect(sectionRows(csv, 'training_plans')).toHaveLength(N);
    expect(sectionRows(csv, 'progress_photos')).toHaveLength(N);
    expect(csv).toContain(`food-${N - 1}`);
    expect(csv).toContain(`u1/photo-${N - 1}.jpg`);

    // A 1000-row first page is followed by a second, short page.
    expect(rangeCalls.filter((c) => c.table === 'daily_logs')).toEqual([
      { table: 'daily_logs', from: 0, to: 999 },
      { table: 'daily_logs', from: 1000, to: 1999 },
    ]);
  });

  it('pages the five added datasets and leaves out other users', async () => {
    const added = ['exercise_logs', 'custom_exercises', 'overload_decisions', 'recommendations', 'weekly_summaries'];
    for (const table of added) {
      const [row] = tables[table];
      tables[table] = Array.from({ length: 1007 }, (_, i) => ({ ...row, id: `${table}-${i}` }));
      // exercise_logs has no user_id: the row policy filters it through its daily log.
      if (row.user_id) tables[table].unshift({ ...row, id: 'other', user_id: 'u2' });
    }
    const csv = await exportCsv();
    for (const table of added) expect(sectionRows(csv, table), table).toHaveLength(1007);
  });

  it('reads every multi-row table with .range() so no request can be capped', async () => {
    await exportCsv();
    const paged = new Set(rangeCalls.map((c) => c.table));
    for (const table of [
      'workouts',
      'workout_exercises',
      'workout_sets',
      'workout_cardio',
      'daily_logs',
      'meal_logs',
      'meal_foods',
      'user_supplements',
      'supplement_logs',
      'training_plans',
      'plan_days',
      'plan_exercises',
      'plan_sets',
      'routines',
      'routine_items',
      'body_measurements',
      'progress_photos',
      'exercise_logs',
      'custom_exercises',
      'overload_decisions',
      'recommendations',
      'weekly_summaries',
    ]) {
      expect(paged, table).toContain(table);
    }
  });

  it('splits more than 100 parent ids into chunked .in() filters and still exports every child row', async () => {
    const W = 250;
    const day = (i: number) => new Date(Date.UTC(2021, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
    tables.workouts = Array.from({ length: W }, (_, i) => ({
      ...tables.workouts[0],
      id: `w-${i}`,
      workout_date: day(i),
    }));
    tables.workout_exercises = Array.from({ length: W }, (_, i) => ({
      ...tables.workout_exercises[0],
      id: `we-${i}`,
      workout_id: `w-${i}`,
      exercise_name: `Lift ${i}`,
    }));
    tables.workout_sets = Array.from({ length: W }, (_, i) => ({
      ...tables.workout_sets[0],
      id: `ws-${i}`,
      workout_exercise_id: `we-${i}`,
    }));
    tables.workout_cardio = Array.from({ length: W }, (_, i) => ({
      ...tables.workout_cardio[0],
      id: `wc-${i}`,
      workout_id: `w-${i}`,
    }));

    const csv = await exportCsv();

    expect(sectionRows(csv, 'workouts')).toHaveLength(W);
    expect(sectionRows(csv, 'workout_cardio')).toHaveLength(W);
    expect(csv).toContain(`Lift ${W - 1}`);
    expect(csv).toContain('Lift 0');

    for (const [table, column, parentIds] of [
      ['workout_exercises', 'workout_id', tables.workouts.map((w) => w.id)],
      ['workout_cardio', 'workout_id', tables.workouts.map((w) => w.id)],
      ['workout_sets', 'workout_exercise_id', tables.workout_exercises.map((e) => e.id)],
    ] as const) {
      const calls = inCalls.filter((c) => c.table === table);
      expect(calls.length, table).toBe(3);
      for (const call of calls) {
        expect(call.column, table).toBe(column);
        expect(call.values.length, table).toBeLessThanOrEqual(100);
      }
      const sent = calls.flatMap((c) => c.values);
      expect(new Set(sent).size, table).toBe(sent.length);
      expect([...sent].sort(), table).toEqual([...parentIds].sort());
    }
  });
});
