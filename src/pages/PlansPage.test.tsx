import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { format } from 'date-fns';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import PlansPage from '~/pages/PlansPage';
import { PlanChangedError, type PlanSummary, type TrainingPlan } from '~/lib/plan-repo';
import { isWorkoutFromHistory, persistWorkoutDraft } from '~/lib/workout-draft';
import type { PlanDayDraft } from '~/lib/training-surface';
import type { WorkoutState } from '~/lib/types';
import { WorkoutConflictError } from '~/lib/workout-sync';

const auth = vi.hoisted(() => ({ user: { id: 'user-1' } }));
vi.mock('~/context/AuthContext', () => ({ useAuth: () => ({ user: auth.user }) }));

const repo = vi.hoisted(() => ({
  listPlans: vi.fn(),
  listCustomExercises: vi.fn(),
  getPlan: vi.fn(),
  savePlan: vi.fn(),
  setActivePlan: vi.fn(),
  getWorkoutHistory: vi.fn(),
  saveWorkoutState: vi.fn(),
}));
vi.mock('~/lib/plan-repo', async (importActual) => ({
  ...(await importActual<typeof import('~/lib/plan-repo')>()),
  listPlans: repo.listPlans,
  listCustomExercises: repo.listCustomExercises,
  getPlan: repo.getPlan,
  savePlan: repo.savePlan,
  setActivePlan: repo.setActivePlan,
}));
vi.mock('~/lib/workout-repo', () => ({
  getWorkoutHistory: repo.getWorkoutHistory,
  saveWorkoutState: repo.saveWorkoutState,
}));

function day(dayIndex: number, weekday: string, lift: string | null, weekIndex = 1): PlanDayDraft {
  return {
    weekIndex,
    dayIndex,
    weekday,
    name: weekday,
    restDay: false,
    exercises: lift
      ? [{
          exerciseId: lift.toLowerCase(),
          name: lift,
          muscleGroup: 'Chest',
          equipment: 'Other',
          logType: 'weight_reps',
          restSeconds: 90,
          supersetGroup: null,
          notes: '',
          sets: [
            { setIndex: 1, setType: 'warmup', reps: 5, weight: 45, durationSeconds: null, restSeconds: null },
            { setIndex: 2, setType: 'working', reps: 8, weight: 100, durationSeconds: null, restSeconds: null },
          ],
        }]
      : [],
  };
}

let server: Record<string, TrainingPlan>;
function plan(id: string, name: string, overrides: Partial<TrainingPlan> = {}): TrainingPlan {
  return {
    id,
    name,
    focus: 'maintaining',
    level: 'intermediate',
    description: '',
    weekCount: 1,
    currentWeek: 1,
    active: false,
    updatedAt: 'v1',
    days: [day(0, 'Monday', `${name} lift`), day(6, 'Sunday', 'Sunday lift')],
    ...overrides,
  };
}

const loggedToday = (): WorkoutState => ({
  date: format(new Date(), 'yyyy-MM-dd'),
  cardioExercises: [],
  exercises: [{
    exercise: { id: 'row', name: 'Row', muscleGroup: 'Back' },
    targetSets: 1,
    targetReps: 8,
    targetWeight: 50,
    sets: [{ reps: 8, weight: 50, rir: null, completed: true }],
  }],
});

const page = () => (
  <MemoryRouter initialEntries={['/plans']}>
    <Link to="/other">Leave</Link>
    <Routes>
      <Route path="/other" element={<p>Other page</p>} />
      <Route path="/plans" element={<PlansPage />} />
      <Route path="/training" element={<p>Training page</p>} />
    </Routes>
  </MemoryRouter>
);
const renderPage = () => render(page());
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const nameField = () => screen.getByLabelText('Name');
const saved = () => repo.savePlan.mock.calls.at(-1)?.[0] as TrainingPlan;
const lifts = (item: TrainingPlan, week: number, dayIndex: number) =>
  item.days.find((d) => d.weekIndex === week && d.dayIndex === dayIndex)?.exercises.map((e) => e.name) ?? [];

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  auth.user = { id: 'user-1' };
  server = { a: plan('a', 'Alpha', { active: true }), b: plan('b', 'Beta') };
  repo.listPlans.mockImplementation(async () =>
    Object.values(server).map(({ days: _days, ...summary }): PlanSummary => summary));
  repo.listCustomExercises.mockResolvedValue([]);
  repo.getPlan.mockImplementation(async (id: string) => structuredClone(server[id]));
  repo.savePlan.mockImplementation(async (item: TrainingPlan) => {
    const id = item.id || 'new';
    server[id] = { ...item, id, updatedAt: 'v2' };
    return id;
  });
  repo.setActivePlan.mockImplementation(async (id: string) => {
    server[id] = { ...server[id], active: true, updatedAt: 'v3' };
  });
  repo.getWorkoutHistory.mockResolvedValue([]);
  repo.saveWorkoutState.mockResolvedValue(undefined);
});

describe('choosing and saving plans', () => {
  it('stays on the saved plan instead of jumping to the active one', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Beta' }));
    await waitFor(() => expect(nameField()).toHaveValue('Beta'));
    await user.type(nameField(), ' 2');
    await user.click(button('Save plan'));
    expect(await screen.findByText('Plan saved.')).toBeInTheDocument();
    expect(nameField()).toHaveValue('Beta 2');
    await user.click(button('Make active'));
    expect(repo.setActivePlan).toHaveBeenCalledWith('b');
  });

  it('asks before switching away from unsaved changes', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Name'), ' edited');
    await user.click(button('Beta'));
    const question = await screen.findByRole('alertdialog', { name: /unsaved changes/i });
    await user.click(within(question).getByRole('button', { name: 'Keep editing' }));
    expect(nameField()).toHaveValue('Alpha edited');
    expect(button('Beta')).toHaveFocus();
    await user.click(button('New plan'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard changes' }));
    expect(nameField()).toHaveValue('My plan');
  });

  it('keeps unsaved edits when making the plan active', async () => {
    const user = userEvent.setup();
    server.a.active = false;
    renderPage();
    await user.type(await screen.findByLabelText('Name'), ' edited');
    await user.click(button('Make active'));
    await screen.findByRole('button', { name: /· active$/ });
    expect(nameField()).toHaveValue('Alpha edited');
  });

  it.each([['v1', 'v3'], ['v2', 'v1']])(
    'after activating, treats the stored version %s correctly',
    async (stored, expected) => {
      const user = userEvent.setup();
      server.a.active = false;
      renderPage();
      await screen.findByLabelText('Name');
      // v2: saved on another device after this page opened it.
      server.a.updatedAt = stored;
      repo.setActivePlan.mockImplementation(async () => {
        server.a = { ...server.a, active: true, updatedAt: 'v3' };
      });
      await user.click(button('Make active'));
      await screen.findByRole('button', { name: /· active$/ });
      await user.type(nameField(), '!');
      await user.click(button('Save plan'));
      await waitFor(() => expect(repo.savePlan).toHaveBeenCalled());
      expect(saved().updatedAt).toBe(expected);
    },
  );

  it('keeps unsaved edits when the session refreshes', async () => {
    const user = userEvent.setup();
    const { rerender } = renderPage();
    await user.type(await screen.findByLabelText('Name'), ' edited');
    auth.user = { id: 'user-1' };
    rerender(page());
    await user.type(nameField(), '!');
    expect(nameField()).toHaveValue('Alpha edited!');
    expect(repo.listPlans).toHaveBeenCalledTimes(1);
  });

  it('keeps edits made while a save is running and does not switch plans under it', async () => {
    const user = userEvent.setup();
    let finish = () => {};
    renderPage();
    await user.type(await screen.findByLabelText('Name'), ' 2');
    repo.savePlan.mockImplementationOnce((item: TrainingPlan) => new Promise((resolve) => {
      finish = () => resolve(item.id);
    }));
    await user.click(button('Save plan'));
    expect(button('Beta')).toBeDisabled();
    await user.type(nameField(), '3');
    finish();
    await waitFor(() => expect(button('Beta')).toBeEnabled());
    expect(nameField()).toHaveValue('Alpha 23');
    expect(screen.queryByText('Plan saved.')).not.toBeInTheDocument();
    await user.click(button('Beta'));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
  });

  it('asks before replacing a plan that changed on another device', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Name'), ' mine');
    repo.savePlan.mockRejectedValueOnce(new PlanChangedError());
    await user.click(button('Save plan'));
    const question = await screen.findByRole('alertdialog', { name: /changed since you opened it/i });
    expect(nameField()).toHaveValue('Alpha mine');
    await user.click(within(question).getByRole('button', { name: 'Replace it with mine' }));
    await screen.findByText('Plan saved.');
    expect(repo.savePlan).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Alpha mine' }), { overwrite: true });
  });

  it('starts a new plan on week 1', async () => {
    const user = userEvent.setup();
    server.a.weekCount = 6;
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Week 6' }));
    expect(button('Week 6')).toHaveAttribute('aria-pressed', 'true');
    await user.click(button('New plan'));
    expect(button('Week 1')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Day name')).toHaveValue('Monday');
  });

  it('looking at a week is not an edit', async () => {
    const user = userEvent.setup();
    server.a.weekCount = 2;
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Week 2' }));
    await user.click(button('Beta'));
    await waitFor(() => expect(nameField()).toHaveValue('Beta'));
  });
});

describe('while a question is open', () => {
  it('replaces the stored plan with edits typed while the save ran', async () => {
    const user = userEvent.setup();
    let refuse = () => {};
    renderPage();
    await user.type(await screen.findByLabelText('Name'), ' 1');
    repo.savePlan.mockImplementationOnce(() => new Promise((_, reject) => {
      refuse = () => reject(new PlanChangedError());
    }));
    await user.click(button('Save plan'));
    await user.type(nameField(), '2');
    refuse();
    await user.click(await screen.findByRole('button', { name: 'Replace it with mine' }));
    await screen.findByText('Plan saved.');
    expect(saved().name).toBe('Alpha 12');
  });

  it('freezes the plan so the answer applies to what was asked about', async () => {
    const user = userEvent.setup();
    server.a.weekCount = 2;
    server.a.days.push(day(1, 'Tuesday', 'Keep me'));
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Copy to Tuesday' }));
    const question = await screen.findByRole('alertdialog', { name: /replace tuesday/i });
    expect(nameField()).toBeDisabled();
    expect(button('Week 2')).toBeDisabled();
    expect(button(/^Tue ·/)).toBeDisabled();
    expect(screen.getByLabelText('Day name')).toBeDisabled();
    expect(screen.getByLabelText('Exercise library')).toBeDisabled();
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(nameField()).toBeEnabled();
    expect(button('Copy to Tuesday')).toHaveFocus();
  });

  it('freezes the page while asking to replace a workout in progress', async () => {
    const user = userEvent.setup();
    persistWorkoutDraft('user-1', loggedToday());
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Start this day' }));
    const question = await screen.findByRole('alertdialog', { name: /replace the workout in progress/i });
    expect(button(/^Tue ·/)).toBeDisabled();
    expect(button('New plan')).toBeDisabled();
    await user.click(within(question).getByRole('button', { name: 'Keep it' }));
    expect(button('Start this day')).toHaveFocus();
    await user.click(button('Start this day'));
    await user.click(await screen.findByRole('button', { name: 'Replace' }));
    expect(await screen.findByText('Training page')).toBeInTheDocument();
  });

  it('starts clean for another account, whatever was open or still saving', async () => {
    const user = userEvent.setup();
    let finish = () => {};
    const { rerender } = renderPage();
    await user.type(await screen.findByLabelText('Name'), ' edited');
    repo.savePlan.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve('a');
    }));
    await user.click(button('Save plan'));
    auth.user = { id: 'user-2' };
    server = { z: plan('z', 'Zulu') };
    rerender(page());
    await waitFor(() => expect(nameField()).toHaveValue('Zulu'));
    finish();
    await user.type(nameField(), '!');
    await user.click(button('Save plan'));
    await screen.findByText('Plan saved.');
    expect(saved()).toMatchObject({ id: 'z', name: 'Zulu!' });

    await user.type(nameField(), '?');
    await user.click(button('New plan'));
    await screen.findByRole('alertdialog');
    auth.user = { id: 'user-3' };
    rerender(page());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });
});

describe('failures', () => {
  it('lists a new plan even when the list cannot be refreshed', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'New plan' }));
    repo.listPlans.mockRejectedValueOnce(new Error('Failed to fetch'));
    await user.click(button('Save plan'));
    await screen.findByText('Plan saved.');
    expect(button('My plan')).toBeInTheDocument();
  });

  it('clears an old error on a new plan', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.clear(await screen.findByLabelText('Name'));
    await user.click(button('Save plan'));
    expect(screen.getByRole('alert')).toHaveTextContent(/name/);
    await user.click(button('New plan'));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });


  it('offers Retry instead of an empty editor when plans cannot load', async () => {
    const user = userEvent.setup();
    repo.listPlans.mockRejectedValueOnce(new Error('Failed to fetch'));
    renderPage();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    await user.click(retry);
    expect(await screen.findByLabelText('Name')).toHaveValue('Alpha');
  });

  it('says so when opening or activating a plan fails', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole('button', { name: 'Beta' });
    repo.getPlan.mockRejectedValueOnce(new Error('Failed to fetch'));
    await user.click(button('Beta'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t load/i);
    expect(nameField()).toHaveValue('Alpha');
    await user.click(button('Beta'));
    await waitFor(() => expect(nameField()).toHaveValue('Beta'));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    repo.setActivePlan.mockRejectedValueOnce(new Error('Failed to fetch'));
    await user.click(button('Make active'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t save/i);
  });

  it('still shows plans when workout history is unavailable', async () => {
    const user = userEvent.setup();
    repo.getWorkoutHistory.mockRejectedValue(new Error('Failed to fetch'));
    renderPage();
    expect(await screen.findByLabelText('Name')).toHaveValue('Alpha');
    await user.click(button('Preview next week'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/couldn’t load/i);
  });
});

describe('editing days', () => {
  it('asks before a copy replaces a day, and copies Sunday into the next week', async () => {
    const user = userEvent.setup();
    server.a.weekCount = 2;
    server.a.days.push(day(1, 'Tuesday', 'Keep me'));
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Copy to Tuesday' }));
    const question = await screen.findByRole('alertdialog', { name: /replace tuesday/i });
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    await user.click(button(/^Sun ·/));
    await user.click(button('Copy to Monday, week 2'));
    await user.click(button('Save plan'));
    await screen.findByText('Plan saved.');
    expect(lifts(saved(), 1, 0)).toEqual(['Alpha lift']);
    expect(lifts(saved(), 1, 1)).toEqual(['Keep me']);
    expect(lifts(saved(), 2, 0)).toEqual(['Sunday lift']);
  });

  it('cannot copy past the end of the plan', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: /^Sun ·/ }));
    expect(screen.queryByRole('button', { name: /^Copy to/ })).not.toBeInTheDocument();
  });

  it('brings the exercises back when Rest day is unticked', async () => {
    const user = userEvent.setup();
    renderPage();
    const rest = await screen.findByRole('checkbox', { name: /rest day/i });
    await user.click(rest);
    expect(screen.queryByText('Alpha lift')).not.toBeInTheDocument();
    expect(screen.getByText(/1 exercise is removed when you save/i)).toBeInTheDocument();
    await user.click(rest);
    expect(screen.getByText('Alpha lift')).toBeInTheDocument();
  });
});

describe('next week', () => {
  const today = format(new Date(), 'yyyy-MM-dd');
  const logged = (date: string) => [{
    date,
    exercises: [{
      exercise: { id: 'alpha lift' },
      sets: [
        { reps: 5, weight: 45, completed: true, rir: null, setType: 'warmup' },
        { reps: 8, weight: 100, completed: true, rir: 0, setType: 'working' },
      ],
    }],
  }];

  it('creates the missing next week from this one', async () => {
    const user = userEvent.setup();
    repo.getWorkoutHistory.mockResolvedValue(logged(today));
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Preview next week' }));
    expect(await screen.findByText(/100 lb → 1 × 8 @ 105 lb/)).toBeInTheDocument();
    await user.click(button('Copy this week to week 2 with these changes'));
    expect(button('Week 2')).toHaveAttribute('aria-pressed', 'true');
    await user.click(button('Save plan'));
    await screen.findByText('Plan saved.');
    expect(saved().weekCount).toBe(2);
    expect(lifts(saved(), 2, 0)).toEqual(['Alpha lift']);
    expect(lifts(saved(), 2, 6)).toEqual(['Sunday lift']);
  });

  it('ignores sessions older than a week', async () => {
    const user = userEvent.setup();
    repo.getWorkoutHistory.mockResolvedValue(logged('2020-01-06'));
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Preview next week' }));
    expect(await screen.findByText(/no changes suggested/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /week 2/i })).not.toBeInTheDocument();
  });

  it('drops the preview once the plan or week it describes changes', async () => {
    const user = userEvent.setup();
    server.a.weekCount = 2;
    repo.getWorkoutHistory.mockResolvedValue(logged(today));
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Preview next week' }));
    await screen.findByLabelText('Next week preview');
    await user.click(button('Week 2'));
    expect(screen.queryByLabelText('Next week preview')).not.toBeInTheDocument();
  });
});

describe('starting a day', () => {
  it('uses the working sets as target and does not teach the weekly routine', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Start this day' }));
    expect(await screen.findByText('Training page')).toBeInTheDocument();
    const [, workout] = repo.saveWorkoutState.mock.calls[0];
    expect(workout.exercises[0]).toMatchObject({ targetReps: 8, targetWeight: 100 });
    expect(workout.exercises[0].sets).toHaveLength(2);
    expect(isWorkoutFromHistory('user-1', workout.date)).toBe(true);
  });

  describe('without planned weights', () => {
    beforeEach(() => {
      server.a.days[0].exercises[0].sets.forEach((set) => {
        set.weight = 0;
      });
    });
    const started = () => repo.saveWorkoutState.mock.calls[0][1].exercises[0];
    const weights = () => started().sets.map((set: { weight: number }) => set.weight);

    it('opens with the weights from last time', async () => {
      const user = userEvent.setup();
      repo.getWorkoutHistory.mockResolvedValue([{
        date: '2020-01-06',
        exercises: [{
          exercise: { id: 'alpha lift' },
          sets: [{ reps: 6, weight: 135, rir: 1, completed: true, setType: 'working' }],
        }],
      }]);
      renderPage();
      await user.click(await screen.findByRole('button', { name: 'Start this day' }));
      await screen.findByText('Training page');
      expect(weights()).toEqual([0, 135]);
      expect(started()).toMatchObject({ targetReps: 8, targetWeight: 135 });
    });

    const history = [{
      date: '2020-01-06',
      exercises: [{
        exercise: { id: 'alpha lift' },
        sets: [{ reps: 6, weight: 135, rir: 1, completed: true, setType: 'working' }],
      }],
    }];

    it('drops the start when the user leaves while history loads', async () => {
      const user = userEvent.setup();
      let answer = () => {};
      repo.getWorkoutHistory.mockReturnValue(new Promise((resolve) => {
        answer = () => resolve(history);
      }));
      renderPage();
      await user.click(await screen.findByRole('button', { name: 'Start this day' }));
      await waitFor(() => expect(repo.getWorkoutHistory).toHaveBeenCalled());
      await user.click(screen.getByRole('link', { name: 'Leave' }));
      answer();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(repo.saveWorkoutState).not.toHaveBeenCalled();
      expect(screen.getByText('Other page')).toBeInTheDocument();
    });

    it('does not pull the user back after leaving during the save', async () => {
      const user = userEvent.setup();
      let finish = () => {};
      repo.saveWorkoutState.mockReturnValue(new Promise<void>((resolve) => {
        finish = resolve;
      }));
      renderPage();
      await user.click(await screen.findByRole('button', { name: 'Start this day' }));
      await waitFor(() => expect(repo.saveWorkoutState).toHaveBeenCalled());
      await user.click(screen.getByRole('link', { name: 'Leave' }));
      finish();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByText('Other page')).toBeInTheDocument();
    });

    it('asks about a workout on this device before loading history', async () => {
      const user = userEvent.setup();
      persistWorkoutDraft('user-1', loggedToday());
      repo.getWorkoutHistory.mockResolvedValue(history);
      renderPage();
      await user.click(await screen.findByRole('button', { name: 'Start this day' }));
      const question = await screen.findByRole('alertdialog', { name: /replace the workout in progress/i });
      expect(repo.getWorkoutHistory).not.toHaveBeenCalled();
      await user.click(within(question).getByRole('button', { name: 'Replace' }));
      await screen.findByText('Training page');
      expect(weights()).toEqual([0, 135]);
    });

    it('loads history once when the workout in progress is on another device', async () => {
      const user = userEvent.setup();
      const remote = { ...loggedToday(), sessionId: 'other', version: 3 };
      repo.getWorkoutHistory.mockResolvedValue(history);
      repo.saveWorkoutState.mockImplementationOnce(async (_user: string, local: WorkoutState) => {
        throw new WorkoutConflictError({ kind: 'conflict', local, remote }, 'ask');
      });
      renderPage();
      await user.click(await screen.findByRole('button', { name: 'Start this day' }));
      await user.click(await screen.findByRole('button', { name: 'Replace' }));
      await screen.findByText('Training page');
      expect(repo.getWorkoutHistory).toHaveBeenCalledTimes(1);
      expect(repo.saveWorkoutState.mock.calls.at(-1)?.[1].exercises[0].sets[1].weight).toBe(135);
    });

    it('still starts when history cannot be loaded', async () => {
      const user = userEvent.setup();
      repo.getWorkoutHistory.mockRejectedValue(new Error('Failed to fetch'));
      renderPage();
      await user.click(await screen.findByRole('button', { name: 'Start this day' }));
      await screen.findByText('Training page');
      expect(weights()).toEqual([0, 0]);
    });

    it('does not wait forever for history', async () => {
      const user = userEvent.setup();
      repo.getWorkoutHistory.mockReturnValue(new Promise(() => {}));
      renderPage();
      await user.click(await screen.findByRole('button', { name: 'Start this day' }));
      expect(button('Start this day')).toBeDisabled();
      expect(await screen.findByText('Training page', {}, { timeout: 5000 })).toBeInTheDocument();
      expect(weights()).toEqual([0, 0]);
    }, 10_000);
  });

  it('does not load history when every working set has a weight', async () => {
    const user = userEvent.setup();
    const [first] = server.a.days[0].exercises;
    first.sets[0].weight = 0; // A warm-up.
    server.a.days[0].exercises.push({
      ...first,
      exerciseId: 'plank',
      logType: 'duration',
      sets: [{ ...first.sets[1], weight: 0, durationSeconds: 60 }],
    });
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Start this day' }));
    await screen.findByText('Training page');
    expect(repo.getWorkoutHistory).not.toHaveBeenCalled();
  });

  it('is unavailable for a day without exercises', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: /^Tue ·/ }));
    expect(button('Start this day')).toBeDisabled();
  });

  it('asks before leaving unsaved plan changes behind', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Name'), ' edited');
    await user.click(button('Start this day'));
    const question = await screen.findByRole('alertdialog', { name: /unsaved changes/i });
    expect(repo.saveWorkoutState).not.toHaveBeenCalled();
    await user.click(within(question).getByRole('button', { name: 'Start without saving' }));
    expect(await screen.findByText('Training page')).toBeInTheDocument();
  });
});
