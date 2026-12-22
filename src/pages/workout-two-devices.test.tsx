import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { format } from 'date-fns';
import { MemoryRouter } from 'react-router-dom';
import TrainingPage from '~/pages/TrainingPage';
import RoutinesPage from '~/pages/RoutinesPage';
import { getTodayWeekday } from '~/lib/workout-mappers';
import { enqueueWorkoutSave, getPendingWorkoutSaves } from '~/lib/workout-offline-queue';
import { persistWorkoutDraft, readWorkoutDraft, readWorkoutSourceDay } from '~/lib/workout-draft';
import { setSyncBase, workoutContentHash } from '~/lib/workout-sync';
import type { WorkoutState } from '~/lib/types';

/**
 * The real page, queue, draft and repository against an in-memory server that
 * applies the sync_workout rules from migration 029 (verify_029.sql covers the
 * SQL itself). "The other device" writes to that server directly.
 */

const today = format(new Date(), 'yyyy-MM-dd');
const USER = 'user-abc';

interface Row {
  id: string;
  user_id: string;
  workout_date: string;
  status: 'active' | 'completed';
  started_at: string | null;
  created_at: string;
  updated_at: string;
  version: number;
  last_writer: string | null;
  auto_seeded: boolean;
  exercises: Record<string, unknown>[];
  cardio: Record<string, unknown>[];
}

const server = vi.hoisted(() => ({
  rows: [] as unknown[],
  routines: [] as unknown[],
  routineItems: [] as unknown[],
  /** Runs after a write is applied; throw to lose the reply. */
  afterWrite: null as null | ((payload: Record<string, unknown>) => void),
  offline: false,
  /** Holds the next write's reply until resolved. */
  hold: null as null | Promise<void>,
  /** Holds the next write before the server handles it. */
  holdBefore: null as null | Promise<void>,
  /** Writes after this many get no answer; reads keep working. */
  writesUntilFailure: Infinity,
}));
const rows = () => server.rows as Row[];
let nextId = 0;

function syncWorkout(p: Record<string, unknown>) {
  const now = new Date().toISOString();
  const apply = (row: Row) => {
    row.exercises = p.p_exercises as Row['exercises'];
    row.cardio = p.p_cardio as Row['cardio'];
    row.updated_at = now;
    if (p.p_finish) {
      row.status = 'completed';
      row.auto_seeded = false;
    }
    server.afterWrite?.(p);
    return { outcome: 'saved', version: row.version };
  };
  const row = rows().find((item) => item.id === p.p_session_id);
  if (row) {
    if (row.status === 'completed') return { outcome: 'finished', version: row.version, session_id: row.id };
    if (row.version !== p.p_base_version && row.last_writer !== p.p_writer) {
      return { outcome: 'conflict', version: row.version, session_id: row.id };
    }
    row.version += 1;
    row.last_writer = p.p_writer as string;
    row.auto_seeded = p.p_auto_seeded as boolean;
    return apply(row);
  }
  const onDate = rows().filter((item) => item.workout_date === p.p_workout_date);
  const other = onDate.find((item) => item.status === 'active');
  if (other) {
    if (!other.auto_seeded || p.p_auto_seeded) {
      return { outcome: 'conflict', version: other.version, session_id: other.id };
    }
    rows().splice(rows().indexOf(other), 1);
  } else if (p.p_base_version != null) return { outcome: 'gone' };
  else if (p.p_auto_seeded && onDate.length > 0) return { outcome: 'finished' };
  const created: Row = {
    id: p.p_session_id as string,
    user_id: USER,
    workout_date: p.p_workout_date as string,
    status: 'active',
    started_at: null,
    created_at: now,
    updated_at: now,
    version: 1,
    last_writer: p.p_writer as string,
    auto_seeded: p.p_auto_seeded as boolean,
    exercises: [],
    cardio: [],
  };
  rows().push(created);
  return apply(created);
}

function nested(row: Row) {
  return {
    ...row,
    workout_exercises: row.exercises.map((exercise, index) => ({
      ...exercise,
      id: `${row.id}-e${index}`,
      workout_id: row.id,
      sort_order: index,
      log_type: exercise.log_type ?? 'weight_reps',
      workout_sets: (exercise.sets as Record<string, unknown>[]).map((set, setIndex) => ({
        set_type: 'working',
        duration_seconds: null,
        ...set,
        id: `${row.id}-e${index}-s${setIndex}`,
        workout_exercise_id: `${row.id}-e${index}`,
      })),
    })),
    workout_cardio: row.cardio.map((cardio, index) => ({ ...cardio, id: `c${index}`, workout_id: row.id, sort_order: index })),
  };
}

vi.mock('~/lib/supabase', () => {
  const failure = () => ({ data: null, error: { message: 'Failed to fetch' } });
  return {
    isSupabaseConfigured: true,
    supabase: {
      auth: {
        getSession: async () => ({
          data: { session: { user: { id: 'user-abc' }, access_token: 'synthetic' } },
          error: null,
        }),
      },
      rpc: (name: string, payload: Record<string, unknown>) => {
        const run = () => {
          if (server.offline) return failure();
          if (name !== 'sync_workout') return { data: null, error: null };
          server.writesUntilFailure -= 1;
          if (server.writesUntilFailure < 0) return failure();
          try {
            return { data: syncWorkout(payload), error: null };
          } catch {
            return failure();
          }
        };
        const builder = {
          setHeader: () => builder,
          then: (ok: (value: unknown) => unknown, bad: (reason: unknown) => unknown) =>
            Promise.resolve()
              .then(() => (name === 'sync_workout' ? server.holdBefore : null))
              .then(run)
              .then(async (result) => {
                if (name === 'sync_workout') await server.hold;
                return result;
              })
              .then(ok, bad),
        };
        return builder;
      },
      from: (table: string) => {
        const filters: [string, unknown][] = [];
        let counting = false;
        const run = () => {
          if (server.offline) return failure();
          if (table === 'routines') return { data: server.routines, error: null };
          if (table === 'routine_items') return { data: server.routineItems, error: null };
          const all = (server.rows as Row[]).map(nested);
          if (table === 'workout_exercises') return { data: all.flatMap((row) => row.workout_exercises), error: null };
          if (table === 'workout_sets') {
            return { data: all.flatMap((row) => row.workout_exercises.flatMap((e) => e.workout_sets)), error: null };
          }
          if (table !== 'workouts') return { data: [], error: null };
          const found = (server.rows as Row[]).filter((row) =>
            filters.every(([column, value]) => (row as unknown as Record<string, unknown>)[column] === value));
          return { data: found.map(nested), count: counting ? found.length : null, error: null };
        };
        const builder: Record<string, unknown> = {
          eq: (column: string, value: unknown) => {
            filters.push([column, value]);
            return builder;
          },
          select: (_columns: string, options?: { head?: boolean }) => {
            counting = options?.head === true;
            return builder;
          },
          maybeSingle: async () => ({ data: null, error: null }),
          then: (ok: (value: unknown) => unknown, bad: (reason: unknown) => unknown) =>
            Promise.resolve().then(run).then(ok, bad),
        };
        for (const chained of ['order', 'limit', 'in', 'range', 'setHeader']) builder[chained] = () => builder;
        return builder;
      },
    },
  };
});

const AUTH_VALUE = { user: { id: 'user-abc' }, session: null, loading: false };
vi.mock('~/context/AuthContext', () => ({ useAuth: () => AUTH_VALUE }));
vi.mock('~/lib/plan-repo', () => ({ recordOverloadDecision: vi.fn().mockResolvedValue(undefined) }));
vi.mock('~/lib/db', () => ({ getPreferredUnits: vi.fn().mockResolvedValue('us') }));

function exerciseRow(done: number, name = 'Bench Press') {
  return {
    exercise_id: name.toLowerCase().replace(/ /g, '-'),
    exercise_name: name,
    muscle_group: 'Chest',
    target_sets: 3,
    target_reps: 8,
    target_weight: 185,
    sets: [0, 1, 2].map((index) => ({
      set_number: index + 1, reps: 8, weight: 185, rir: null, completed: index < done,
    })),
  };
}

/** What the other device has saved. */
function otherDevice(done: number, overrides: Partial<Row> = {}): Row {
  const now = new Date().toISOString();
  const row: Row = {
    id: `other-${(nextId += 1)}`,
    user_id: USER,
    workout_date: today,
    status: 'active',
    started_at: null,
    created_at: now,
    updated_at: now,
    version: 3,
    last_writer: 'other-device',
    auto_seeded: false,
    exercises: [exerciseRow(done)],
    cardio: [],
    ...overrides,
  };
  rows().push(row);
  return row;
}

function local(done: number, sessionId: string, date = today): WorkoutState {
  return {
    date,
    sessionId,
    exercises: [
      {
        exercise: { id: 'bench-press', name: 'Bench Press', muscleGroup: 'Chest' },
        targetSets: 3,
        targetReps: 8,
        targetWeight: 185,
        sets: [0, 1, 2].map((index) => ({ reps: 8, weight: 185, rir: null, completed: index < done })),
      },
    ],
    cardioExercises: [],
    startedAt: new Date().toISOString(),
  };
}

/** This device last synced `synced` sets at version 2 and now holds `done`. */
function thisDevice(sessionId: string, synced: number, done: number) {
  setSyncBase(USER, sessionId, { version: 2, hash: workoutContentHash(local(synced, sessionId)) });
  persistWorkoutDraft(USER, local(done, sessionId));
}

const doneOnServer = (row: Row | undefined) =>
  (row?.exercises[0].sets as { completed: boolean }[]).filter((set) => set.completed).length;

function renderTraining() {
  return render(
    <MemoryRouter initialEntries={['/training']}>
      <TrainingPage />
    </MemoryRouter>,
  );
}

const conflictDialog = () => screen.findByRole('dialog', { name: 'Two versions of this workout' });
const pastDebounce = () => new Promise((resolve) => setTimeout(resolve, 1500));

function presetToday() {
  server.routines = [{ id: 'r1', user_id: USER, day_of_week: getTodayWeekday(), name: 'Push' }];
  server.routineItems = [
    {
      id: 'i1', routine_id: 'r1', item_type: 'strength', exercise_id: 'bench-press',
      exercise_name: 'Bench Press', muscle_group: 'Chest', target_sets: 3, target_reps: 8,
      target_weight: 185, set_targets: null, sort_order: 0,
    },
  ];
}

beforeEach(() => {
  localStorage.clear();
  server.rows = [];
  server.routines = [];
  server.routineItems = [];
  server.afterWrite = null;
  server.offline = false;
  server.hold = null;
  server.holdBefore = null;
  server.writesUntilFailure = Infinity;
});

describe('two devices, one workout', () => {
  it('asks when both changed, writes nothing first, and keeps this device\'s copy on request', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    thisDevice(row.id, 1, 2);
    renderTraining();

    const dialog = await conflictDialog();
    expect(within(dialog).getByRole('region', { name: 'This device' })).toHaveTextContent('2 of 3 sets done');
    expect(within(dialog).getByRole('region', { name: /other device/i })).toHaveTextContent('3 of 3 sets done');
    await user.keyboard('{Escape}');
    await pastDebounce();
    expect(screen.getByRole('dialog', { name: 'Two versions of this workout' })).toBeInTheDocument();
    expect(row).toMatchObject({ version: 3, last_writer: 'other-device' });

    await user.click(within(dialog).getByRole('button', { name: /keep this device/i }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(rows()).toHaveLength(1);
    expect(doneOnServer(rows()[0])).toBe(2);
    expect(screen.getByText('2/3 sets')).toBeInTheDocument();
  });

  it('shows the other copy when that one is chosen, and stays with it after a reload', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    thisDevice(row.id, 1, 2);
    const first = renderTraining();

    await user.click(within(await conflictDialog()).getByRole('button', { name: 'Keep the other one' }));
    expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
    first.unmount();
    renderTraining();
    expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row).toMatchObject({ version: 3, last_writer: 'other-device' });
  });

  it('asks when the other device saves while this page is open', async () => {
    const user = userEvent.setup();
    const row = otherDevice(0);
    renderTraining();
    await screen.findByText('0/3 sets');
    row.exercises = [exerciseRow(3)];
    row.version += 1;

    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Two versions of this workout' }, { timeout: 3000 });
    expect(doneOnServer(row)).toBe(3);
    await user.click(within(dialog).getByRole('button', { name: /keep this device/i }));
    await waitFor(() => expect(doneOnServer(row)).toBe(1));
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });

  it('keeps the question open when the chosen copy cannot be saved', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    thisDevice(row.id, 1, 2);
    renderTraining();
    const dialog = await conflictDialog();
    server.offline = true;
    await user.click(within(dialog).getByRole('button', { name: /keep this device/i }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/check your connection/i);
    expect(doneOnServer(row)).toBe(3);
    server.offline = false;
    await user.click(within(dialog).getByRole('button', { name: /keep this device/i }));
    await waitFor(() => expect(doneOnServer(row)).toBe(2));
  });

  it('follows the other device without asking when this one has nothing new', async () => {
    const row = otherDevice(3);
    thisDevice(row.id, 1, 1);
    const first = renderTraining();
    expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
    await pastDebounce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row.version).toBe(3);
    // The outdated draft must not pass for newer edits on the next visit.
    first.unmount();
    renderTraining();
    expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
    await pastDebounce();
    expect(doneOnServer(row)).toBe(3);
  });

  it('writes nothing just because an unchanged workout was opened', async () => {
    const row = otherDevice(1, { version: 2 });
    thisDevice(row.id, 1, 1);
    renderTraining();
    await screen.findByText('1/3 sets');
    await pastDebounce();
    expect(row).toMatchObject({ version: 2, last_writer: 'other-device' });
  });

  it('marks an auto-loaded routine as a real workout from the first logged set', async () => {
    const user = userEvent.setup();
    presetToday();
    renderTraining();
    await screen.findByText('0/3 sets');
    await waitFor(() => expect(rows()[0]?.auto_seeded).toBe(true), { timeout: 3000 });
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    await waitFor(() => expect(doneOnServer(rows()[0])).toBe(1), { timeout: 3000 });
    expect(rows()[0].auto_seeded).toBe(false);
  });

  it('keeps a set logged while the auto-loaded routine is being refused', async () => {
    const user = userEvent.setup();
    presetToday();
    renderTraining();
    await screen.findByText('0/3 sets');
    const row = otherDevice(2);
    let release!: () => void;
    server.hold = new Promise((resolve) => { release = resolve; });
    await screen.findByText('Saving…', undefined, { timeout: 3000 });
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    server.hold = null;
    release();
    const dialog = await conflictDialog();
    expect(within(dialog).getByRole('region', { name: 'This device' })).toHaveTextContent('1 of 3 sets done');
    expect(doneOnServer(row)).toBe(2);
  });

  it('does not ask when this device swaps its own workout for another', async () => {
    const user = userEvent.setup();
    otherDevice(3, { status: 'completed', workout_date: '2026-01-05', exercises: [exerciseRow(3, 'Deadlift')] });
    const row = otherDevice(0);
    renderTraining();
    await screen.findByText('0/3 sets');
    await user.click(screen.getByRole('button', { name: 'History' }));
    await user.click(await screen.findByRole('button', { name: /jan 5/i }));
    await user.click(await screen.findByRole('button', { name: /reload/i }));
    await waitFor(() => expect(row.exercises[0].exercise_name).toBe('Deadlift'), { timeout: 3000 });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(rows()).toHaveLength(2);
  });

  it('does not let today\'s auto-loaded routine replace a workout from another device', async () => {
    presetToday();
    const first = renderTraining();
    expect(await screen.findByText('0/3 sets')).toBeInTheDocument();
    first.unmount();
    // Logged elsewhere before this device's routine was ever saved.
    server.rows = [];
    otherDevice(2);
    renderTraining();
    expect(await screen.findByText('2/3 sets')).toBeInTheDocument();
    expect(rows()).toHaveLength(1);
  });
});

describe('a finished workout stays finished', () => {
  it('drops an old copy that adds nothing', async () => {
    const row = otherDevice(3, { status: 'completed' });
    thisDevice(row.id, 1, 2);
    renderTraining();
    expect(await screen.findByText(/workout is completed/i)).toBeInTheDocument();
    await pastDebounce();
    expect(rows()).toHaveLength(1);
    expect(doneOnServer(row)).toBe(3);
    expect(readWorkoutDraft(USER, today)).toBeNull();
  });

  it('offers a second workout for sets the finished one lacks', async () => {
    const user = userEvent.setup();
    const row = otherDevice(1, { status: 'completed' });
    thisDevice(row.id, 1, 3);
    renderTraining();
    const dialog = await screen.findByRole('dialog', { name: 'This workout is already finished' });
    await user.click(within(dialog).getByRole('button', { name: 'Save as a second workout' }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(doneOnServer(row)).toBe(1);
    expect(rows()[1]).toMatchObject({ status: 'active' });
    expect(rows()[1].id).not.toBe(row.id);
  });

  it('recovers when the reply to Finish is lost', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    thisDevice(row.id, 3, 3);
    renderTraining();
    await screen.findByText('3/3 sets');
    server.afterWrite = (payload) => {
      if (payload.p_finish) {
        server.afterWrite = null;
        throw new Error('reply lost');
      }
    };
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    expect(await screen.findByText(/already finished/i, undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(rows()).toHaveLength(1);
    expect(row.status).toBe('completed');
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });

  it('refuses to finish over newer sets and shows them instead', async () => {
    const user = userEvent.setup();
    const row = otherDevice(1);
    renderTraining();
    await screen.findByText('1/3 sets');
    row.exercises = [exerciseRow(3)];
    row.version += 1;
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
    expect(screen.getByText(/newer version from your other device/i)).toBeInTheDocument();
    expect(row.status).toBe('active');
  });

  it('silently drops an old offline copy that adds nothing', async () => {
    const row = otherDevice(3, { status: 'completed', workout_date: '2026-01-05' });
    enqueueWorkoutSave(USER, local(2, row.id, '2026-01-05'), 'offline');
    renderTraining();
    await waitFor(() => expect(getPendingWorkoutSaves(USER)).toHaveLength(0));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(rows()).toHaveLength(1);
  });

  it('asks about an old offline copy from another day and can discard it', async () => {
    const user = userEvent.setup();
    const row = otherDevice(1, { status: 'completed', workout_date: '2026-01-05' });
    enqueueWorkoutSave(USER, local(3, row.id, '2026-01-05'), 'offline');
    renderTraining();
    const dialog = await screen.findByRole('dialog', { name: 'This workout is already finished' });
    expect(dialog).toHaveTextContent(/Workout from .*Jan/);
    await user.click(within(dialog).getByRole('button', { name: /discard/i }));
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
    expect(rows()).toHaveLength(1);
  });
});

describe('starting from Routines', () => {
  it('confirms before replacing logged sets, then hands the new workout over', async () => {
    const user = userEvent.setup();
    presetToday();
    const row = otherDevice(2, { exercises: [exerciseRow(2, 'Deadlift')] });
    render(
      <MemoryRouter>
        <RoutinesPage />
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Start Workout from Routine' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm).toHaveTextContent('2 of 3 sets logged');
    expect(row.exercises[0].exercise_name).toBe('Deadlift');

    await user.click(within(confirm).getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(row.exercises[0].exercise_name).toBe('Bench Press'));
    expect(rows()).toHaveLength(1);
    expect(readWorkoutDraft(USER, today)).toMatchObject({ sessionId: row.id });
    expect(readWorkoutSourceDay(USER, today)).toBe(getTodayWeekday());
  });
});

describe('defects found in review', () => {
  it('leaves no Retry behind that could overwrite the copy it just switched to', async () => {
    presetToday();
    renderTraining();
    await screen.findByText('0/3 sets');
    // Logged elsewhere just before this device's untouched routine is saved.
    const row = otherDevice(3);
    expect(await screen.findByText('3/3 sets', undefined, { timeout: 3000 })).toBeInTheDocument();
    await pastDebounce();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.queryByText(/not saved/i)).not.toBeInTheDocument();
    expect(row).toMatchObject({ version: 3, last_writer: 'other-device' });
  });

  it('asks about the newest edits, not the ones in the refused request', async () => {
    const user = userEvent.setup();
    const row = otherDevice(0);
    renderTraining();
    await screen.findByText('0/3 sets');
    row.exercises = [exerciseRow(3)];
    row.version += 1;
    let release!: () => void;
    server.hold = new Promise((resolve) => { release = resolve; });
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    await screen.findByText('Saving…', undefined, { timeout: 3000 });
    await user.click(screen.getByRole('button', { name: /complete set 2/i }));
    server.hold = null;
    release();
    const dialog = await conflictDialog();
    expect(within(dialog).getByRole('region', { name: 'This device' })).toHaveTextContent('2 of 3 sets done');
    await user.click(within(dialog).getByRole('button', { name: 'Keep the other one' }));
    await pastDebounce();
    expect(doneOnServer(row)).toBe(3);
    expect(screen.getByText('3/3 sets')).toBeInTheDocument();
  });

  it('asks again after a choice that never reached the server', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    thisDevice(row.id, 1, 2);
    const first = renderTraining();
    const dialog = await conflictDialog();
    server.offline = true;
    await user.click(within(dialog).getByRole('button', { name: /keep this device/i }));
    await within(dialog).findByRole('alert');
    first.unmount();
    server.offline = false;
    renderTraining();
    await conflictDialog();
    await pastDebounce();
    expect(doneOnServer(row)).toBe(3);
  });

  it('keeps the other copy usable when it is chosen offline', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    thisDevice(row.id, 1, 2);
    renderTraining();
    const dialog = await conflictDialog();
    server.offline = true;
    await user.click(within(dialog).getByRole('button', { name: 'Keep the other one' }));
    expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('puts a kept workout from a past day into history', async () => {
    const user = userEvent.setup();
    const row = otherDevice(1, { workout_date: '2026-01-05' });
    setSyncBase(USER, row.id, { version: 2, hash: 'older' });
    enqueueWorkoutSave(USER, local(2, row.id, '2026-01-05'), 'offline');
    renderTraining();
    await user.click(within(await conflictDialog()).getByRole('button', { name: /keep this device/i }));
    await waitFor(() => expect(row.status).toBe('completed'));
    expect(doneOnServer(row)).toBe(2);
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });

  it('does not save a second workout twice when the reply is lost', async () => {
    const user = userEvent.setup();
    const row = otherDevice(1, { status: 'completed', workout_date: '2026-01-05' });
    enqueueWorkoutSave(USER, local(3, row.id, '2026-01-05'), 'offline');
    renderTraining();
    const dialog = await screen.findByRole('dialog', { name: 'This workout is already finished' });
    server.afterWrite = () => {
      server.afterWrite = null;
      throw new Error('reply lost');
    };
    await user.click(within(dialog).getByRole('button', { name: 'Save as a second workout' }));
    await within(dialog).findByRole('alert');
    await user.click(within(dialog).getByRole('button', { name: 'Save as a second workout' }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(rows()).toHaveLength(2);
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });

  it('asks about every conflicting day, one after the other', async () => {
    const user = userEvent.setup();
    for (const date of ['2026-01-05', '2026-01-06']) {
      const row = otherDevice(1, { status: 'completed', workout_date: date });
      enqueueWorkoutSave(USER, local(3, row.id, date), 'offline');
    }
    renderTraining();
    for (const day of [/Jan 5/, /Jan 6/]) {
      await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent(day));
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /discard/i }));
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });

  it('treats an old draft and old queued save without ids as one workout', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    const legacy = { ...local(2, ''), sessionId: undefined };
    persistWorkoutDraft(USER, legacy);
    enqueueWorkoutSave(USER, legacy, 'offline');
    renderTraining();
    await user.click(within(await conflictDialog()).getByRole('button', { name: 'Keep the other one' }));
    expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
    await pastDebounce();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
    expect(doneOnServer(row)).toBe(3);
  });

  it('does not overwrite after a failed and cancelled start from Routines', async () => {
    const user = userEvent.setup();
    presetToday();
    const row = otherDevice(3);
    thisDevice(row.id, 1, 2);
    const routines = render(
      <MemoryRouter>
        <RoutinesPage />
      </MemoryRouter>,
    );
    await user.click(await screen.findByRole('button', { name: 'Start Workout from Routine' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent('3 of 3 sets logged'));
    server.offline = true;
    await user.click(screen.getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    server.offline = false;
    routines.unmount();
    renderTraining();
    await conflictDialog();
    expect(doneOnServer(row)).toBe(3);
  });
});

describe('defects found in the second review', () => {
  function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open };
  }

  it('cancels a save still waiting in line when the page switches to the other copy', async () => {
    const user = userEvent.setup();
    const row = otherDevice(1, {
      version: 2,
      cardio: [
        { equipment_id: 'bike', equipment_name: 'Bike', equipment_category: 'Bike', duration_minutes: 10, distance_miles: 0 },
      ],
    });
    const mine: WorkoutState = {
      ...local(1, row.id),
      cardioExercises: [
        {
          equipment: { id: 'bike', name: 'Bike', category: 'Bike', description: '' },
          durationMinutes: 10,
          distanceMiles: 0,
        },
      ],
    };
    setSyncBase(USER, row.id, { version: 2, hash: workoutContentHash(mine) });
    persistWorkoutDraft(USER, mine);
    enqueueWorkoutSave(USER, mine, 'offline');
    const first = gate();
    server.holdBefore = first.promise;
    renderTraining();
    await screen.findByText('1/3 sets');
    // Checking off cardio saves the same stored content, behind the queued save.
    await user.click(screen.getByRole('checkbox', { name: /mark bike done/i }));
    await screen.findByText('Saving…', undefined, { timeout: 3000 });
    row.exercises = [exerciseRow(3)];
    row.version = 3;
    server.holdBefore = null;
    first.open();
    expect(await screen.findByText(/3\/3 sets/)).toBeInTheDocument();
    await pastDebounce();
    expect(doneOnServer(row)).toBe(3);
    expect(row.version).toBe(3);
  });

  it('does not ask again when a repeated save settles after the choice', async () => {
    const user = userEvent.setup();
    const row = otherDevice(0);
    renderTraining();
    await screen.findByText('0/3 sets');
    server.offline = true;
    await user.click(screen.getByRole('button', { name: /complete set 1/i }));
    const retry = await screen.findByRole('button', { name: 'Retry' }, { timeout: 3000 });
    server.offline = false;
    row.exercises = [exerciseRow(3)];
    row.version += 1;
    const live = gate();
    const queued = gate();
    server.hold = live.promise;
    await user.click(retry);
    await screen.findByText('Saving…');
    server.hold = queued.promise;
    live.open();
    await user.click(within(await conflictDialog()).getByRole('button', { name: 'Keep the other one' }));
    server.hold = null;
    queued.open();
    await pastDebounce();
    expect(screen.queryByRole('dialog', { name: 'Two versions of this workout' })).not.toBeInTheDocument();
    expect(screen.getByText('3/3 sets')).toBeInTheDocument();
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
    expect(doneOnServer(row)).toBe(3);
  });

  it('keeps the queued backup when an upgrade happens offline', async () => {
    const legacy = { ...local(3, ''), sessionId: undefined };
    persistWorkoutDraft(USER, legacy);
    enqueueWorkoutSave(USER, legacy, 'offline');
    server.offline = true;
    renderTraining();
    await screen.findByRole('button', { name: 'Retry' });
    expect(getPendingWorkoutSaves(USER)).toHaveLength(1);
  });

  it('saves an upgraded draft once, under one id', async () => {
    const legacy = { ...local(2, ''), sessionId: undefined };
    persistWorkoutDraft(USER, legacy);
    enqueueWorkoutSave(USER, legacy, 'offline');
    renderTraining();
    await screen.findByText('2/3 sets');
    await waitFor(() => expect(getPendingWorkoutSaves(USER)).toHaveLength(0), { timeout: 3000 });
    expect(rows()).toHaveLength(1);
    expect(readWorkoutDraft(USER, today)?.sessionId).toBe(rows()[0].id);
    expect(screen.queryByRole('dialog', { name: 'Two versions of this workout' })).not.toBeInTheDocument();
  });

  it('shows the sets on screen, not those of an older queued copy', async () => {
    const row = otherDevice(3);
    thisDevice(row.id, 0, 2);
    enqueueWorkoutSave(USER, local(1, row.id), 'offline');
    const queued = gate();
    server.hold = queued.promise;
    renderTraining();
    await conflictDialog();
    server.hold = null;
    queued.open();
    await pastDebounce();
    const dialog = await conflictDialog();
    expect(within(dialog).getByRole('region', { name: 'This device' })).toHaveTextContent('2 of 3 sets done');
  });

  it('stays on yesterday\'s workout after midnight when the other copy is kept', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(2026, 11, 21, 0, 15));
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const row = otherDevice(3, {
        workout_date: '2026-12-20',
        created_at: new Date(2026, 11, 20, 8, 0).toISOString(),
      });
      setSyncBase(USER, row.id, { version: 2, hash: 'older' });
      persistWorkoutDraft(USER, {
        ...local(2, row.id, '2026-12-20'),
        startedAt: new Date(2026, 11, 20, 23, 30).toISOString(),
      });
      renderTraining();
      await user.click(within(await conflictDialog()).getByRole('button', { name: 'Keep the other one' }));
      expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(2000);
      expect(screen.getByText('3/3 sets')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('defects found in the fourth review: unanswered questions', () => {
  it('asks again about an upgraded draft on a finished day, and can still discard it', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3, { status: 'completed' });
    const legacy = local(2, '');
    delete legacy.sessionId;
    persistWorkoutDraft(USER, legacy);
    const first = renderTraining();
    await screen.findByRole('dialog', { name: 'This workout is already finished' });
    first.unmount();
    renderTraining();
    const dialog = await screen.findByRole('dialog', { name: 'This workout is already finished' });
    await pastDebounce();
    expect(rows()).toEqual([row]);
    await user.click(within(dialog).getByRole('button', { name: /discard/i }));
    expect(await screen.findByText(/workout is completed/i)).toBeInTheDocument();
    await pastDebounce();
    expect(rows()).toHaveLength(1);
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });

  it('asks again when the other workout was finished in the meantime', async () => {
    const row = otherDevice(3);
    persistWorkoutDraft(USER, local(2, 'never-synced'));
    const first = renderTraining();
    await conflictDialog();
    first.unmount();
    row.status = 'completed';
    renderTraining();
    await screen.findByRole('dialog', { name: 'This workout is already finished' });
    await pastDebounce();
    expect(rows()).toHaveLength(1);
  });

  it('asks again on a later day and puts a kept copy into history', async () => {
    const user = userEvent.setup();
    otherDevice(3, { status: 'completed', workout_date: '2026-01-05' });
    enqueueWorkoutSave(USER, local(2, 'never-synced', '2026-01-05'), 'unanswered', 'choice-1');
    renderTraining();
    const dialog = await screen.findByRole('dialog', { name: 'This workout is already finished' });
    expect(dialog).toHaveTextContent(/Jan 5/);
    expect(rows()).toHaveLength(1);
    await user.click(within(dialog).getByRole('button', { name: 'Save as a second workout' }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().every((item) => item.status === 'completed')).toBe(true);
    await waitFor(() => expect(getPendingWorkoutSaves(USER)).toHaveLength(0));
  });

  it('keeps an unanswered copy queued while offline', async () => {
    enqueueWorkoutSave(USER, local(2, 'never-synced', '2026-01-05'), 'unanswered', 'choice-1');
    server.offline = true;
    renderTraining();
    await screen.findByRole('button', { name: 'Retry' });
    expect(getPendingWorkoutSaves(USER)).toHaveLength(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('defects found in the third review', () => {
  function gate() {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => { open = resolve; });
    return { promise, open };
  }

  it('does not take an earlier refusal for the result of Finish', async () => {
    const user = userEvent.setup();
    const row = otherDevice(2, {
      version: 2,
      cardio: [
        { equipment_id: 'bike', equipment_name: 'Bike', equipment_category: 'Bike', duration_minutes: 10, distance_miles: 0 },
      ],
    });
    const first = gate();
    server.holdBefore = first.promise;
    renderTraining();
    await screen.findByText('2/3 sets');
    await user.click(screen.getByRole('checkbox', { name: /mark bike done/i }));
    await screen.findByText('Saving…', undefined, { timeout: 3000 });
    // Finished elsewhere with two sets, while the third is logged here.
    row.status = 'completed';
    await user.click(screen.getByRole('button', { name: /complete set 3/i }));
    await user.click(screen.getByRole('button', { name: 'Finish Workout' }));
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    // The first save is answered, the connection drops right after it.
    server.writesUntilFailure = 1;
    server.holdBefore = null;
    first.open();
    await pastDebounce();
    const kept = readWorkoutDraft(USER, today);
    expect(kept?.exercises[0].sets.filter((set) => set.completed)).toHaveLength(3);
  });

  it('sends nothing while the question is open, even when history arrives late', async () => {
    const squat = {
      exercise: { id: 'squat', name: 'Squat', muscleGroup: 'Legs' },
      targetSets: 1,
      targetReps: 5,
      targetWeight: 100,
      sets: [{ reps: 5, weight: 100, rir: null, completed: false }],
    };
    const legacy = local(1, '');
    delete legacy.sessionId;
    legacy.exercises.push(squat);
    persistWorkoutDraft(USER, legacy, new Map([['squat', JSON.stringify(squat)]]));
    otherDevice(3, { status: 'completed', workout_date: '2026-01-05', exercises: [exerciseRow(3, 'Squat')] });
    otherDevice(3, { status: 'completed' });
    renderTraining();
    await screen.findByRole('dialog', { name: 'This workout is already finished' });
    await pastDebounce();
    expect(rows()).toHaveLength(2);
    expect(rows().every((row) => row.status === 'completed')).toBe(true);
  });

  it('stays on yesterday\'s workout after midnight when it follows the other device', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.setSystemTime(new Date(2026, 11, 21, 0, 15));
      const row = otherDevice(3, {
        workout_date: '2026-12-20',
        created_at: new Date(2026, 11, 20, 8, 0).toISOString(),
      });
      const mine = {
        ...local(1, row.id, '2026-12-20'),
        startedAt: new Date(2026, 11, 20, 23, 30).toISOString(),
      };
      setSyncBase(USER, row.id, { version: 2, hash: workoutContentHash(mine) });
      persistWorkoutDraft(USER, mine);
      renderTraining();
      expect(await screen.findByText('3/3 sets')).toBeInTheDocument();
      await vi.advanceTimersByTimeAsync(2000);
      expect(screen.getByText('3/3 sets')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never queues a discarded copy again when its save fails late', async () => {
    const user = userEvent.setup();
    const row = otherDevice(0, { version: 2 });
    thisDevice(row.id, 0, 1);
    enqueueWorkoutSave(USER, local(1, row.id), 'offline');
    const queued = gate();
    const live = gate();
    server.holdBefore = queued.promise;
    renderTraining();
    await screen.findByText('Saving…', undefined, { timeout: 3000 });
    row.exercises = [exerciseRow(3)];
    row.version = 3;
    server.holdBefore = live.promise;
    queued.open();
    const dialog = await conflictDialog();
    await user.click(within(dialog).getByRole('button', { name: 'Keep the other one' }));
    server.writesUntilFailure = 0;
    live.open();
    await pastDebounce();
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
    expect(doneOnServer(row)).toBe(3);
  });

  it('keeps an unanswered question for a later day', async () => {
    const user = userEvent.setup();
    const row = otherDevice(3);
    thisDevice(row.id, 1, 2);
    renderTraining();
    const dialog = await conflictDialog();
    // The draft only covers the day it belongs to; the queue covers every day.
    const [saved] = getPendingWorkoutSaves(USER);
    expect(saved?.snapshot.exercises[0].sets.filter((set) => set.completed)).toHaveLength(2);
    await user.click(within(dialog).getByRole('button', { name: 'Keep the other one' }));
    expect(getPendingWorkoutSaves(USER)).toHaveLength(0);
  });
});
